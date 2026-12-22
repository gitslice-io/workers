import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { seal, sealKey } from "../src/crypto.ts";
import {
  formatGateUpstreamFailure,
  prepareGateRequest,
  readGateFailureSnippet,
  sanitizeGateUrl,
} from "../src/gate.ts";

const DISPATCH_SECRET = "dispatch-gate-test-secret-0123456789";

async function loadGateClass() {
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDir = resolve(here, "../src");
  const raw = readFileSync(join(srcDir, "index.ts"), "utf8");
  const rewritten = raw
    .replace(
      'import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";',
      `class RpcTarget {}
      class WorkerEntrypoint {
        ctx: any;
        env: any;
        constructor(ctx: any, env: any) { this.ctx = ctx; this.env = env; }
      }`,
    )
    .replaceAll('from "./api.ts"', `from "${pathToFileURL(join(srcDir, "api.ts")).href}"`)
    .replaceAll('from "./crypto.ts"', `from "${pathToFileURL(join(srcDir, "crypto.ts")).href}"`)
    .replaceAll('from "./entry.ts"', `from "${pathToFileURL(join(srcDir, "entry.ts")).href}"`)
    .replaceAll('from "./gate.ts"', `from "${pathToFileURL(join(srcDir, "gate.ts")).href}"`)
    .replaceAll('from "./mask.ts"', `from "${pathToFileURL(join(srcDir, "mask.ts")).href}"`)
    .replace('import { BashRunner, GsBridge } from "./bash_runner.ts";', "const BashRunner = class {}; const GsBridge = class {};");
  const dir = mkdtempSync(join(tmpdir(), "gs-gate-"));
  const file = join(dir, "index.ts");
  writeFileSync(file, rewritten);
  const mod = await import(pathToFileURL(file).href);
  return mod.Gate as new (ctx: unknown, env: unknown) => {
    fetch(request: Request): Promise<Response>;
  };
}

describe("Gate secret redaction", () => {
  it("prepareGateRequest redacts placeholders from logTarget and collects openedSecrets", async () => {
    const key = await sealKey(DISPATCH_SECRET);
    const scope = "acme:/app:hash1";
    const exp = Date.now() + 60_000;

    const pathSecret = "T000111/B222333/SlackPathSecret999";
    const querySecret = "query_secret_value_888";
    const headerSecret = "header_secret_token_777";
    const bodySecret = "body_secret_value_666";
    const shortPathSecret = "xy";

    const pathTok = await seal(key, { v: pathSecret, code: scope, exp });
    const queryTok = await seal(key, { v: querySecret, code: scope, exp });
    const headerTok = await seal(key, { v: headerSecret, code: scope, exp });
    const bodyTok = await seal(key, { v: bodySecret, code: scope, exp });
    const shortTok = await seal(key, { v: shortPathSecret, code: scope, exp });

    const req = new Request(
      `https://hooks.slack.com/services/${pathTok}/${shortTok}?api_key=${queryTok}&mode=strict`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${headerTok}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ client_secret: bodyTok }),
      },
    );

    const prepared = await prepareGateRequest(req, key, scope, ["hooks.slack.com"]);

    // Outbound target/headers/body still receive the unwrapped values.
    assert.equal(
      prepared.target,
      `https://hooks.slack.com/services/${pathSecret}/${shortPathSecret}?api_key=${querySecret}&mode=strict`,
    );
    assert.equal(prepared.headers.get("authorization"), `Bearer ${headerSecret}`);
    assert.equal(prepared.body, JSON.stringify({ client_secret: bodySecret }));

    // logTarget strips query params and replaces every placeholder (even short secrets).
    assert.equal(prepared.logTarget, "https://hooks.slack.com/services/[REDACTED]/[REDACTED]");
    assert.equal(prepared.logTarget.includes(pathSecret), false);
    assert.equal(prepared.logTarget.includes(querySecret), false);
    assert.equal(prepared.logTarget.includes(shortPathSecret), false);
    assert.equal(prepared.logTarget.includes("gs-secret:v1:"), false);

    assert.deepEqual(
      new Set(prepared.openedSecrets),
      new Set([pathSecret, querySecret, headerSecret, bodySecret, shortPathSecret]),
    );
  });

  it("formatGateUpstreamFailure masks path, query, echoed body secrets, encoded variants, and token patterns", () => {
    const pathSecret = "bot_secret_path/with space";
    const querySecret = "super_query_secret+val";
    const headerSecret = "super_header_secret_1234";
    const secrets = [pathSecret, querySecret, headerSecret];

    const postExpansionUrl = `https://api.example.com/v1/${encodeURI(pathSecret)}/send?token=${encodeURIComponent(querySecret)}`;
    const echoedBody = [
      `request failed for ${postExpansionUrl}`,
      `raw=${pathSecret}`,
      `b64=${btoa(headerSecret)}`,
      `urlenc=${encodeURIComponent(querySecret)}`,
      `auth=Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature_part_xyz`,
      `gh=ghp_1234567890abcdefghij1234567890abcd`,
      `json={"api_key":"inline_secret_value"}`,
    ].join("\n");

    const formatted = formatGateUpstreamFailure("POST", postExpansionUrl, 502, echoedBody, secrets);

    for (const forbidden of [
      pathSecret,
      encodeURI(pathSecret),
      encodeURIComponent(pathSecret),
      querySecret,
      encodeURIComponent(querySecret),
      headerSecret,
      btoa(headerSecret),
      "eyJhbGciOiJIUzI1NiJ9",
      "ghp_1234567890abcdefghij1234567890abcd",
      "inline_secret_value",
    ]) {
      assert.equal(
        formatted.includes(forbidden),
        false,
        `formatted failure must not leak ${JSON.stringify(forbidden)}: ${formatted}`,
      );
    }
    assert.match(formatted, /^gate upstream POST https:\/\/api\.example\.com\/v1\/\[REDACTED\]\/send -> 502:/);
    assert.equal(sanitizeGateUrl("not a url", secrets), "(invalid-url)");
    assert.equal(
      sanitizeGateUrl("https://api.example.com/hook/secretPrefix?k=v#frag", ["secretPrefix?k=v"]),
      "https://api.example.com/hook/[REDACTED]",
    );
  });

  it("readGateFailureSnippet does not leak a secret split across the truncation boundary", async () => {
    const secret = "boundary_secret_token_9876543210";
    // Leading whitespace collapses down, so a naive slice at byte 4096 would leave
    // a prefix of `secret` at the end of the buffer and emit it in the 300-char excerpt.
    const payload = " ".repeat(4086) + secret + " trailing";
    const res = new Response(payload, { status: 500 });

    const snippet = await readGateFailureSnippet(res, [secret], 4096);
    const formatted = formatGateUpstreamFailure("GET", "https://api.example.com/v1/check", 500, snippet, [secret]);

    assert.equal(formatted.includes("boundary_secret"), false, `partial secret leaked: ${formatted}`);
    assert.equal(formatted.includes(secret), false);
  });

  it("readGateFailureSnippet does not leak a >4 KiB secret truncated at maxBytes", async () => {
    const longSecret = "LONG_SA_SECRET_PREFIX_" + "X".repeat(5000) + "_SUFFIX";
    const res = new Response(`error: invalid credential ${longSecret}`, { status: 401 });

    const snippet = await readGateFailureSnippet(res, [longSecret], 4096);
    const formatted = formatGateUpstreamFailure("POST", "https://api.example.com/v1/auth", 401, snippet, [longSecret]);

    assert.equal(snippet, "");
    assert.equal(formatted.includes("LONG_SA_SECRET_PREFIX"), false, `truncated long secret leaked: ${formatted}`);
  });

  it("Gate.fetch never leaks path, query, header, or body secrets in console.warn or error responses", async () => {
    const Gate = await loadGateClass();
    const key = await sealKey(DISPATCH_SECRET);
    const scope = "acme:/app:hash-gate-e2e";
    const exp = Date.now() + 60_000;

    const pathSecret = "T999/B888/SecretWebhookPathToken";
    const querySecret = "query_api_key_supersecret";
    const headerSecret = "bearer_header_supersecret";
    const bodySecret = "body_payload_supersecret";
    const revealedSecret = "revealed_bash_secret_555";

    const pathTok = await seal(key, { v: pathSecret, code: scope, exp });
    const queryTok = await seal(key, { v: querySecret, code: scope, exp });
    const headerTok = await seal(key, { v: headerSecret, code: scope, exp });
    const bodyTok = await seal(key, { v: bodySecret, code: scope, exp });

    const warns: string[] = [];
    const origWarn = console.warn;
    const origFetch = globalThis.fetch;

    try {
      console.warn = (...args: unknown[]) => {
        warns.push(args.map((a) => String(a)).join(" "));
      };

      const gate = new Gate(
        { props: { network: ["api.example.com"], scope, secretValues: [revealedSecret] } },
        { DISPATCH_SECRET },
      );

      // 1. Upstream 401 and 500 responses echoing URL path, query, header, body, and revealed secrets.
      for (const status of [401, 500]) {
        warns.length = 0;
        globalThis.fetch = async (input) => {
          const target = String(input);
          return new Response(
            JSON.stringify({
              error: `rejected ${target}`,
              echoedHeader: headerSecret,
              echoedBody: bodySecret,
              echoedRevealed: revealedSecret,
            }),
            { status, headers: { "content-type": "application/json" } },
          );
        };

        const req = new Request(
          `https://api.example.com/hooks/${pathTok}/${revealedSecret}?key=${queryTok}`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${headerTok}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ secret: bodyTok }),
          },
        );
        const res = await gate.fetch(req);
        assert.equal(res.status, status);
        assert.equal(warns.length, 1);

        const logged = warns[0];
        assert.match(logged, new RegExp(`^gate upstream POST https://api\\.example\\.com/hooks/\\[REDACTED\\]/\\[REDACTED\\] -> ${status}:`));
        for (const secret of [pathSecret, querySecret, headerSecret, bodySecret, revealedSecret, "gs-secret:v1:"]) {
          assert.equal(logged.includes(secret), false, `console.warn leaked ${secret}: ${logged}`);
        }
      }

      // 2. Policy violation (origin smuggling via placeholder) returns 403 without leaking secret.
      const smuggleSecret = "evil.example.net#@secret-smuggle";
      const smuggleTok = await seal(key, { v: smuggleSecret, code: scope, exp });
      const policyRes = await gate.fetch(
        new Request(`https://api.example.com/path`, {
          method: "GET",
          headers: { host: "other.example.com", "x-tok": smuggleTok },
        }),
      );
      assert.equal(policyRes.status, 403);
      const policyBody = await policyRes.text();
      assert.equal(policyBody.includes(smuggleSecret), false);

      // 3. Upstream network throw echoing prepared.target is sanitized before propagating.
      globalThis.fetch = async (input) => {
        throw new TypeError(`network failure reaching ${String(input)} with ${headerSecret}`);
      };
      await assert.rejects(
        () =>
          gate.fetch(
            new Request(`https://api.example.com/hooks/${pathTok}?key=${queryTok}`, {
              method: "GET",
              headers: { authorization: `Bearer ${headerTok}` },
            }),
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message.includes(pathSecret), false, `thrown error leaked path secret: ${err.message}`);
          assert.equal(err.message.includes(querySecret), false, `thrown error leaked query secret: ${err.message}`);
          assert.equal(err.message.includes(headerSecret), false, `thrown error leaked header secret: ${err.message}`);
          assert.equal(err.message.includes("[REDACTED]"), true);
          return true;
        },
      );
    } finally {
      console.warn = origWarn;
      globalThis.fetch = origFetch;
    }
  });
});
