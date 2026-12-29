import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { StartResponse } from "../src/api.ts";
import {
  handleBridgeRequest,
  inputEnvName,
  prepareBashRun,
  resolveCheckoutLayout,
  validateAccountRelativeWorkingDir,
  type BashBootstrapPayload,
} from "../src/bash_config.ts";
import { openPlaceholders, sealKey } from "../src/crypto.ts";
import { expandSecretVariants, maskSecrets } from "../src/mask.ts";

const DISPATCH_SECRET = "dispatch-test-secret-0123456789";

function sampleStart(overrides: Partial<StartResponse> = {}): StartResponse {
  return {
    run: {
      id: "run_bash_1",
      account: "acme",
      workflowId: "infra/deploy",
      folder: "/acme/infra",
      phase: "running",
      eventKind: "manual",
      definitionCommitId: "sha256:def",
      targetRef: "refs/global/main",
    },
    action: "bash",
    eventJson: JSON.stringify({ event: "manual", inputs: { version: "v1.4.2" } }),
    modules: {},
    mainModule: "",
    codeHash: "abc123",
    secrets: { CF_TOKEN: "cf-real-token-xyz", SIGN_KEY: "sign-raw-secret-789" },
    reveal: ["SIGN_KEY"],
    network: ["api.cloudflare.com"],
    egress: "http-gate",
    runToken: "gstr_run_token_secret",
    deadlineUnixMs: Date.now() + 300_000,
    bashScript: "echo hi",
    bashRuntime: "cloud",
    bashSize: "basic",
    bashCheckout: "folder",
    bashWorkingDir: "deploy",
    bashEnv: { APP_ENV: "staging" },
    inputs: { version: "v1.4.2", "dry-run": "true" },
    timeoutMs: 600_000,
    ...overrides,
  };
}

describe("prepareBashRun", () => {
  it("seals non-revealed secrets for Gate and exposes revealed secrets verbatim", async () => {
    const scope = "acme:/acme/infra:abc123";
    const prepared = await prepareBashRun(DISPATCH_SECRET, sampleStart(), scope);

    assert.equal(prepared.egress, "http-gate");
    assert.equal(prepared.enableInternet, false);
    assert.equal(prepared.runtime, "cloud");
    assert.equal(prepared.size, "basic");
    assert.equal(prepared.bootstrap.folder_rel, "infra");
    assert.equal(prepared.bootstrap.working_dir, "deploy");
    assert.equal(prepared.bootstrap.env.INPUT_VERSION, "v1.4.2");
    assert.equal(prepared.bootstrap.env.INPUT_DRY_RUN, "true");
    assert.equal(prepared.bootstrap.env.APP_ENV, "staging");
    assert.equal(prepared.bootstrap.env.GITSLICE_WORKFLOW_ID, "infra/deploy");

    // CF_TOKEN is sealed (never plaintext in container env or secret file),
    // and unseals cleanly inside Gate with matching scope.
    assert.match(prepared.bootstrap.env.CF_TOKEN, /^gs-secret:v1:/);
    assert.equal(prepared.bootstrap.secret_files.CF_TOKEN, prepared.bootstrap.env.CF_TOKEN);
    const key = await sealKey(DISPATCH_SECRET);
    assert.equal(await openPlaceholders(key, prepared.bootstrap.env.CF_TOKEN, scope), "cf-real-token-xyz");

    // SIGN_KEY was explicitly listed in reveal -> plaintext in env + secret_files.
    assert.equal(prepared.bootstrap.env.SIGN_KEY, "sign-raw-secret-789");
    assert.equal(prepared.bootstrap.secret_files.SIGN_KEY, "sign-raw-secret-789");
    assert.equal(prepared.bootstrap.env.RUN_TOKEN, undefined);
  });

  it("enables direct internet only for egress=direct and stays offline when network is empty", async () => {
    const direct = await prepareBashRun(
      DISPATCH_SECRET,
      sampleStart({ egress: "direct", network: [], secrets: { DB: "pg://secret" }, reveal: ["DB"] }),
      "s",
    );
    assert.equal(direct.egress, "direct");
    assert.equal(direct.enableInternet, true);

    const offline = await prepareBashRun(
      DISPATCH_SECRET,
      sampleStart({ egress: "", network: [], secrets: {}, reveal: [] }),
      "s",
    );
    assert.equal(offline.egress, "offline");
    assert.equal(offline.enableInternet, false);
  });

  it("maps input names to INPUT_<UPPER_SNAKE>", () => {
    assert.equal(inputEnvName("dry-run"), "INPUT_DRY_RUN");
    assert.equal(inputEnvName("region"), "INPUT_REGION");
  });

  it("keeps unbound workspace layout unchanged without checkout_layout or slice env vars", async () => {
    const start = sampleStart({
      bashWorkingDir: "deploy",
    });
    assert.equal(resolveCheckoutLayout(start), "folder_relative");
    const prepared = await prepareBashRun(DISPATCH_SECRET, start, "acme:/acme/infra:abc123");
    assert.equal(prepared.bootstrap.checkout_layout, undefined);
    assert.equal(prepared.bootstrap.checkout_prefixes, undefined);
    assert.equal(prepared.bootstrap.pinned_commit_id, undefined);
    assert.equal(prepared.bootstrap.folder_rel, "infra");
    assert.equal(prepared.bootstrap.working_dir, "deploy");
    assert.equal(prepared.bootstrap.env.GITSLICE_CHECKOUT_LAYOUT, undefined);
    assert.equal(prepared.bootstrap.env.GITSLICE_TARGET_SLICE, undefined);
    assert.equal(prepared.bootstrap.env.GITSLICE_PINNED_COMMIT, undefined);
  });

  it("propagates account_relative layout for slice-bound runs with default root and disjoint defining folder", async () => {
    const start = sampleStart({
      run: {
        id: "run_bound_1",
        account: "acme",
        workflowId: "ops/deploy-checkout",
        folder: "/acme/ops",
        phase: "running",
        eventKind: "push",
        definitionCommitId: "sha256:def",
        targetRef: "refs/accounts/acme/main",
        targetSliceId: "sl_checkout",
        targetSliceHandle: "acme/checkout",
        targetSliceVersion: "7",
        checkoutPrefixes: ["/acme/services/checkout", "/acme/lib/payments"],
        checkoutScopeHash: "sha256:scope123",
        pinnedCommitId: "sha256:pinned999",
      },
      bashWorkingDir: "",
    });

    assert.equal(resolveCheckoutLayout(start), "account_relative");
    const prepared = await prepareBashRun(DISPATCH_SECRET, start, "acme:/acme/ops:abc123");
    assert.equal(prepared.bootstrap.checkout_layout, "account_relative");
    assert.deepEqual(prepared.bootstrap.checkout_prefixes, ["/acme/services/checkout", "/acme/lib/payments"]);
    assert.equal(prepared.bootstrap.pinned_commit_id, "sha256:pinned999");
    assert.equal(prepared.bootstrap.folder_rel, "");
    assert.equal(prepared.bootstrap.working_dir, ".");
    assert.equal(prepared.bootstrap.env.GITSLICE_FOLDER, "/acme/ops");
    assert.equal(prepared.bootstrap.env.GITSLICE_CHECKOUT_LAYOUT, "account_relative");
    assert.equal(prepared.bootstrap.env.GITSLICE_TARGET_SLICE, "acme/checkout");
    assert.equal(prepared.bootstrap.env.GITSLICE_TARGET_SLICE_ID, "sl_checkout");
    assert.equal(prepared.bootstrap.env.GITSLICE_PINNED_COMMIT, "sha256:pinned999");
    assert.equal(prepared.bootstrap.env.GITSLICE_COMMIT, "sha256:pinned999");
  });

  it("resolves explicit working_dir relative to account checkout root for bound runs", async () => {
    const start = sampleStart({
      run: {
        id: "run_bound_2",
        account: "acme",
        workflowId: "ops/deploy-checkout",
        folder: "/acme/ops",
        phase: "running",
        eventKind: "manual",
        targetSliceId: "sl_checkout",
        targetSliceHandle: "acme/checkout",
        checkoutPrefixes: ["/acme/services/checkout", "/acme/lib/payments"],
      },
      checkoutLayout: "account_relative",
      bashWorkingDir: "./services/checkout/scripts/",
    });

    const prepared = await prepareBashRun(DISPATCH_SECRET, start, "acme:/acme/ops:abc123");
    assert.equal(prepared.bootstrap.checkout_layout, "account_relative");
    assert.equal(prepared.bootstrap.folder_rel, "");
    assert.equal(prepared.bootstrap.working_dir, "services/checkout/scripts");

    // Account-root slice prefix covers any relative subpath.
    assert.equal(validateAccountRelativeWorkingDir("acme", "services/checkout", ["/acme"]), "services/checkout");
    assert.equal(validateAccountRelativeWorkingDir("acme", "./", ["/acme/services/checkout"]), ".");
    assert.equal(
      validateAccountRelativeWorkingDir("acme", "services/v1..v2", ["/acme/services"]),
      "services/v1..v2",
    );
  });

  it("rejects traversal, absolute paths, and out-of-prefix working_dir in account_relative layout", async () => {
    const prefixes = ["/acme/services/checkout", "/acme/lib/payments"];
    for (const bad of [
      "..",
      "../etc",
      "services/checkout/../../etc",
      "services/../services/checkout",
      "/etc/passwd",
      "/acme/services/checkout",
      "services\\checkout",
      "services/checkout\0bad",
    ]) {
      assert.throws(() => validateAccountRelativeWorkingDir("acme", bad, prefixes), /invalid working_dir/, bad);
    }

    // Disjoint defining folder and sibling prefix lookalike are rejected.
    for (const outside of ["ops", "services/checkout-v2", "other/dir"]) {
      assert.throws(
        () => validateAccountRelativeWorkingDir("acme", outside, prefixes),
        /outside authorized checkout_prefixes/,
        outside,
      );
    }

    // Cross-account prefix fails closed.
    assert.throws(
      () => validateAccountRelativeWorkingDir("acme", "services/checkout", ["/other/services/checkout"]),
      /outside authorized checkout_prefixes/,
    );

    const boundTraversal = sampleStart({
      run: {
        id: "run_bound_bad",
        account: "acme",
        workflowId: "ops/deploy-checkout",
        folder: "/acme/ops",
        phase: "running",
        targetSliceId: "sl_checkout",
        checkoutPrefixes: prefixes,
      },
      bashWorkingDir: "../escape",
    });
    await assert.rejects(() => prepareBashRun(DISPATCH_SECRET, boundTraversal, "acme:/acme/ops:abc123"), /path traversal/);
  });
});

describe("maskSecrets", () => {
  it("masks raw, multi-line, base64, and URL-encoded secret variants", () => {
    const secret = "top/secret+value";
    const variants = expandSecretVariants([secret, "abc"]); // "abc" < 4 chars ignored
    const b64 = btoa(secret);
    const urlEnc = encodeURIComponent(secret);
    const input = `raw=${secret} b64=${b64} url=${urlEnc} short=abc`;
    const masked = maskSecrets(input, variants);
    assert.equal(masked, "raw=*** b64=*** url=*** short=abc");
  });
});

describe("handleBridgeRequest", () => {
  it("burns bootstrap nonce after first read, masks logs, and destroys container on finish", async () => {
    let payload: BashBootstrapPayload | null = {
      script: "echo ok",
      event_json: "{}",
      env: { API_KEY: "real-secret-value" },
      secret_files: {},
      checkout: "none",
      folder_rel: "infra",
      working_dir: ".",
      timeout_ms: 60_000,
    };
    const expectedNonce = "nonce-123456";
    let destroyed = false;
    const calls: { method: string; body: unknown }[] = [];

    const ctx = {
      api: {
        async call<T>(method: string, body: unknown): Promise<T> {
          calls.push({ method, body });
          return { ok: true } as T;
        },
        async fetchArchive() {
          return new Response("tarbytes", { status: 200, headers: { "content-type": "application/gzip" } });
        },
      },
      runToken: "gstr_tok",
      secretValues: ["real-secret-value"],
      backend: {
        async consumeBootstrap(nonce: string) {
          if (!payload || nonce !== expectedNonce) return null;
          const out = payload;
          payload = null;
          return out;
        },
        async finishContainer() {
          destroyed = true;
        },
      },
    };

    // Wrong nonce rejected.
    const bad = await handleBridgeRequest(
      new Request("http://gitslice.internal/bootstrap", { headers: { "x-bootstrap-nonce": "wrong" } }),
      ctx,
    );
    assert.equal(bad.status, 403);

    // First valid bootstrap succeeds.
    const first = await handleBridgeRequest(
      new Request("http://gitslice.internal/bootstrap", { headers: { "x-bootstrap-nonce": expectedNonce } }),
      ctx,
    );
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as BashBootstrapPayload).script, "echo ok");

    // Second attempt with same nonce is rejected (already burned).
    const replay = await handleBridgeRequest(
      new Request("http://gitslice.internal/bootstrap", { headers: { "x-bootstrap-nonce": expectedNonce } }),
      ctx,
    );
    assert.equal(replay.status, 403);

    // Logs scrub secret before forwarding to AppendRunLog.
    const logRes = await handleBridgeRequest(
      new Request("http://gitslice.internal/logs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ lines: [{ stream: "stdout", text: "leaked real-secret-value here" }] }),
      }),
      ctx,
    );
    assert.equal(logRes.status, 200);
    assert.equal(calls[0].method, "AppendRunLog");
    assert.deepEqual((calls[0].body as { lines: unknown[] }).lines, [
      { stream: "stdout", text: "leaked *** here" },
    ]);

    // Output set scrubs secret values before forwarding to SetRunOutput.
    const outRes = await handleBridgeRequest(
      new Request("http://gitslice.internal/gs/output/set", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "release_note", value: "token=real-secret-value" }),
      }),
      ctx,
    );
    assert.equal(outRes.status, 200);
    assert.equal(calls[1].method, "SetRunOutput");
    assert.deepEqual(calls[1].body, {
      runToken: "gstr_tok",
      key: "release_note",
      value: "token=***",
    });

    // Details URL forwards to SetRunDetailsUrl and scrubs secrets.
    const detRes = await handleBridgeRequest(
      new Request("http://gitslice.internal/gs/details-url/set", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ detailsUrl: "https://dash.example.com/builds/42?tok=real-secret-value" }),
      }),
      ctx,
    );
    assert.equal(detRes.status, 200);
    assert.equal(calls[2].method, "SetRunDetailsUrl");
    assert.deepEqual(calls[2].body, {
      runToken: "gstr_tok",
      detailsUrl: "https://dash.example.com/builds/42?tok=***",
    });

    // Check report and state set scrub secret values before forwarding.
    const checkRes = await handleBridgeRequest(
      new Request("http://gitslice.internal/gs/check/report", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          checkKey: "infra/security",
          status: "failed",
          summary: "failed with real-secret-value",
          detailsUrl: "https://ci.example.com/real-secret-value",
          annotations: [{ path: "a.ts", title: "err real-secret-value", message: "got real-secret-value" }],
        }),
      }),
      ctx,
    );
    assert.equal(checkRes.status, 200);
    assert.equal(calls[3].method, "ReportCheck");
    assert.deepEqual(calls[3].body, {
      runToken: "gstr_tok",
      checkKey: "infra/security",
      status: "failed",
      summary: "failed with ***",
      detailsUrl: "https://ci.example.com/***",
      annotations: [{ path: "a.ts", title: "err ***", message: "got ***" }],
    });

    const stateRes = await handleBridgeRequest(
      new Request("http://gitslice.internal/gs/state/set", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ stateJson: JSON.stringify({ token: "real-secret-value" }) }),
      }),
      ctx,
    );
    assert.equal(stateRes.status, 200);
    assert.equal(calls[4].method, "SetRunState");
    assert.deepEqual(calls[4].body, {
      runToken: "gstr_tok",
      stateJson: JSON.stringify({ token: "***" }),
    });

    // Finish reports to FinishRun and triggers container destruction.
    const finRes = await handleBridgeRequest(
      new Request("http://gitslice.internal/finish", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outcome: "succeeded", exit_code: 0, error: "" }),
      }),
      ctx,
    );
    assert.equal(finRes.status, 200);
    assert.equal(destroyed, true);
    assert.equal(calls[5].method, "FinishRun");
  });
});

async function loadBashRunnerClass() {
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDir = resolve(here, "../src");
  const raw = readFileSync(join(srcDir, "bash_runner.ts"), "utf8");
  const rewritten = raw
    .replace(
      'import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";',
      `class DurableObject {
        ctx: any;
        env: any;
        constructor(ctx: any, env: any) { this.ctx = ctx; this.env = env; }
        async alarm(): Promise<void> {}
      }
      class WorkerEntrypoint {
        ctx: any;
        env: any;
        constructor(ctx: any, env: any) { this.ctx = ctx; this.env = env; }
      }`,
    )
    .replaceAll('from "./api.ts"', `from "${pathToFileURL(join(srcDir, "api.ts")).href}"`)
    .replaceAll('from "./bash_config.ts"', `from "${pathToFileURL(join(srcDir, "bash_config.ts")).href}"`)
    .replaceAll('from "./index.ts"', `from "${pathToFileURL(join(srcDir, "index.ts")).href}"`)
    .replaceAll('from "./mask.ts"', `from "${pathToFileURL(join(srcDir, "mask.ts")).href}"`);
  const dir = mkdtempSync(join(tmpdir(), "gs-bash-runner-"));
  const file = join(dir, "bash_runner.ts");
  writeFileSync(file, rewritten);
  const mod = await import(pathToFileURL(file).href);
  return mod.BashRunner as new (ctx: unknown, env: unknown) => {
    startRun(runId: string): Promise<void>;
    cancelRun(): Promise<void>;
    finishAndDestroy(): Promise<void>;
  };
}

describe("BashRunner lifecycle", () => {
  it("does not set alarm or start container when cancelRun arrives during startRun setup", async () => {
    const BashRunner = await loadBashRunnerClass();
    let releaseStartRun!: () => void;
    const startRunGate = new Promise<void>((r) => {
      releaseStartRun = r;
    });
    let setAlarmCalls = 0;
    let containerStartCalls = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/StartRun")) {
        await startRunGate;
        return new Response(JSON.stringify(sampleStart()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    try {
      const ctx = {
        storage: {
          setAlarm: async () => {
            setAlarmCalls++;
          },
          deleteAlarm: async () => {},
        },
        waitUntil: () => {},
        exports: {
          Gate: () => ({}),
          GsBridge: () => ({}),
        },
        container: {
          running: false,
          images: { cloud: "img-cloud", base: "img-base" },
          interceptOutboundHttp: async () => {},
          interceptOutboundHttps: async () => {},
          start: async () => {
            containerStartCalls++;
          },
          destroy: async () => {},
        },
      };
      const runner = new BashRunner(ctx, {
        GITSLICE_API: "https://api.example.test",
        DISPATCH_SECRET,
      });

      const startPromise = runner.startRun("trun_cancel_race");
      await runner.cancelRun();
      releaseStartRun();
      await startPromise;

      assert.equal(setAlarmCalls, 0);
      assert.equal(containerStartCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("calls FinishRun immediately when container.monitor resolves or rejects before completion", async () => {
    const BashRunner = await loadBashRunnerClass();

    for (const mode of ["resolve", "reject"] as const) {
      let resolveMonitor!: () => void;
      let rejectMonitor!: (err: unknown) => void;
      const monitorPromise = new Promise<void>((res, rej) => {
        resolveMonitor = res;
        rejectMonitor = rej;
      });
      const waitUntilPromises: Promise<unknown>[] = [];
      const finishCalls: unknown[] = [];
      let destroyCalls = 0;

      const origFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        if (url.endsWith("/StartRun")) {
          return new Response(JSON.stringify(sampleStart()), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/FinishRun")) {
          finishCalls.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      try {
        const ctx = {
          storage: {
            setAlarm: async () => {},
            deleteAlarm: async () => {},
          },
          waitUntil: (p: Promise<unknown>) => {
            waitUntilPromises.push(p);
          },
          exports: {
            Gate: () => ({}),
            GsBridge: () => ({}),
          },
          container: {
            running: true,
            images: { cloud: "img-cloud", base: "img-base" },
            interceptOutboundHttp: async () => {},
            interceptOutboundHttps: async () => {},
            start: async () => {},
            setInactivityTimeout: async () => {},
            monitor: () => monitorPromise,
            destroy: async () => {
              destroyCalls++;
            },
          },
        };
        const runner = new BashRunner(ctx, {
          GITSLICE_API: "https://api.example.test",
          DISPATCH_SECRET,
        });

        await runner.startRun(`trun_monitor_${mode}`);
        if (mode === "resolve") {
          resolveMonitor();
        } else {
          rejectMonitor({ exitCode: 137 });
        }
        await Promise.all(waitUntilPromises);

        assert.equal(finishCalls.length, 1);
        assert.equal((finishCalls[0] as { conclusion: string }).conclusion, "infra_error");
        assert.equal(destroyCalls, 1);
      } finally {
        globalThis.fetch = origFetch;
      }
    }
  });

  it("fails run cleanly without starting container when bound working_dir fails validation", async () => {
    const BashRunner = await loadBashRunnerClass();
    const finishCalls: unknown[] = [];
    let containerStartCalls = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/StartRun")) {
        return new Response(
          JSON.stringify(
            sampleStart({
              run: {
                id: "run_bound_invalid",
                account: "acme",
                workflowId: "ops/deploy",
                folder: "/acme/ops",
                phase: "running",
                targetSliceId: "sl_checkout",
                checkoutPrefixes: ["/acme/services/checkout"],
              },
              bashWorkingDir: "../escape",
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/FinishRun")) {
        finishCalls.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    };

    try {
      const ctx = {
        storage: {
          setAlarm: async () => {},
          deleteAlarm: async () => {},
        },
        waitUntil: () => {},
        exports: {
          Gate: () => ({}),
          GsBridge: () => ({}),
        },
        container: {
          running: false,
          images: { cloud: "img-cloud", base: "img-base" },
          interceptOutboundHttp: async () => {},
          interceptOutboundHttps: async () => {},
          start: async () => {
            containerStartCalls++;
          },
          destroy: async () => {},
        },
      };
      const runner = new BashRunner(ctx, {
        GITSLICE_API: "https://api.example.test",
        DISPATCH_SECRET,
      });

      await runner.startRun("trun_bound_invalid");
      assert.equal(containerStartCalls, 0);
      assert.equal(finishCalls.length, 1);
      assert.equal((finishCalls[0] as { conclusion: string }).conclusion, "infra_error");
      assert.match((finishCalls[0] as { error: string }).error, /path traversal/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
