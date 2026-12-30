import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { register } from "node:module";
import { before, describe, it } from "node:test";

import type { StartResponse } from "../src/api.ts";
import { sign, verifyDispatch } from "../src/crypto.ts";

// Canonical Go-verified golden vectors from server/service/workflow_dispatch_contract_test.go.
const GOLDEN_SECRET = "golden-dispatch-secret-v1";

const CF_SHIM_HOOK = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "cloudflare:workers") {
    return { url: "cf-dispatch-contract-shim:workers", shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (url === "cf-dispatch-contract-shim:workers") {
    return {
      format: "module",
      shortCircuit: true,
      source: \`
        export class DurableObject {
          constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          async alarm() {}
        }
        export class WorkerEntrypoint {
          constructor(ctx, env) { this.ctx = ctx; this.env = env; }
        }
        export class RpcTarget {}
      \`,
    };
  }
  return nextLoad(url, context);
}
`;

register("data:text/javascript," + encodeURIComponent(CF_SHIM_HOOK));

interface DispatchModule {
  default: {
    fetch(request: Request, env: unknown, ctx: unknown): Promise<Response>;
  };
}

let dispatchMod: DispatchModule;

before(async () => {
  dispatchMod = (await import("../src/index.ts")) as unknown as DispatchModule;
});

describe("workflow-dispatch Go <-> TS wire-contract golden vectors", () => {
  it("verifies Go-signed X-Gitslice-Dispatch-Signature for POST /run (worker & bash) and POST /cancel", async () => {
    const vectors = [
      {
        name: "POST /run (worker)",
        body: '{"account":"acme","action":"worker","attempt":1,"run_id":"wrun_01abc","ts":1900000000}',
        sig: "fe57ea3b9de2537551ebf0196b32c3628a90e216515ce317d15508c55fa7bc9a",
      },
      {
        name: "POST /run (bash)",
        body: '{"account":"acme","action":"bash","attempt":2,"run_id":"run_02xyz","ts":1900000000}',
        sig: "eda87a1736918803ba49f39e77f7d312c64e6aa80bd265ced34291aefdedf552",
      },
      {
        name: "POST /cancel",
        body: '{"run_id":"wrun_01abc","ts":1900000000}',
        sig: "9f8a91f8f4b2c5570bcf53144d73f9a5d3d3819b33cdb1955db662f807d1024e",
      },
    ];

    for (const tc of vectors) {
      assert.equal(await sign(GOLDEN_SECRET, "dispatch", tc.body), tc.sig, tc.name);
      assert.equal(await verifyDispatch(GOLDEN_SECRET, tc.body, tc.sig), true, tc.name);
      assert.equal(await verifyDispatch("wrong-secret", tc.body, tc.sig), false, tc.name);
      assert.equal(await verifyDispatch(GOLDEN_SECRET, tc.body + " ", tc.sig), false, tc.name);
    }
  });

  it("enforces POST /run ts window with exact Go-signed dispatch payload", async () => {
    const body = '{"account":"acme","action":"worker","attempt":1,"run_id":"wrun_01abc","ts":1900000000}';
    const sig = "fe57ea3b9de2537551ebf0196b32c3628a90e216515ce317d15508c55fa7bc9a";
    const origDateNow = Date.now;
    const waitUntils: Promise<unknown>[] = [];
    const origFetch = globalThis.fetch;

    try {
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ code: "failed_precondition", message: "duplicate" }), { status: 412 });

      const env = { DISPATCH_SECRET: GOLDEN_SECRET, GITSLICE_API: "https://api.test" };
      const ctx = { waitUntil: (p: Promise<unknown>) => waitUntils.push(p), exports: {} };

      // Within +-300s of ts=1900000000 -> accepted with 202.
      Date.now = () => 1_900_000_000 * 1000 + 299_000;
      const okRes = await dispatchMod.default.fetch(
        new Request("https://triggers.gitslice.io/run", {
          method: "POST",
          headers: { "content-type": "application/json", "x-gitslice-dispatch-signature": sig },
          body,
        }),
        env,
        ctx,
      );
      assert.equal(okRes.status, 202);
      await Promise.all(waitUntils.splice(0));

      // Outside +-300s window -> rejected with 400 (signature still valid, timestamp stale).
      Date.now = () => 1_900_000_000 * 1000 + 301_000;
      const staleRes = await dispatchMod.default.fetch(
        new Request("https://triggers.gitslice.io/run", {
          method: "POST",
          headers: { "content-type": "application/json", "x-gitslice-dispatch-signature": sig },
          body,
        }),
        env,
        ctx,
      );
      assert.equal(staleRes.status, 400);
    } finally {
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
    }
  });

  it("routes Go-generated /cb/<run>/<sig> paths for both wrun_ and run_ and matches tokenHash derivation", async () => {
    const tokenKeyHex = createHash("sha256").update(`gitslice-wf-v2-token:${GOLDEN_SECRET}`).digest("hex");
    assert.equal(tokenKeyHex, "7cb53d054e39e9f06c495f3501c6fb21ef5e6e402fdb0cf94f8406e2dffeda8b");

    const callbacks = [
      {
        runId: "wrun_01abc",
        sig: "51b718525834b0ebefff1de806a2da5339d7300ec9f8ccab8798d99098a73438",
        path: "/cb/wrun_01abc/51b718525834b0ebefff1de806a2da5339d7300ec9f8ccab8798d99098a73438",
        tokenHash: "sha256:e216ac0193cbf15a664e52f32c95c9de78018831e01a692c96d0af661389f8dc",
      },
      {
        runId: "run_02xyz",
        sig: "39310dd19f33c79684047a2ab78594e27605f01c6c674a9459a3298153a4ce8c",
        path: "/cb/run_02xyz/39310dd19f33c79684047a2ab78594e27605f01c6c674a9459a3298153a4ce8c",
        tokenHash: "sha256:ab999022113d829a28d190f612a6df170292dda53561f5ee8c81cf9fde6a86c3",
      },
    ];

    const seenStartCallbacks: { runId: string; callbackToken: string; dispatcherKey: string }[] = [];
    const origFetch = globalThis.fetch;

    try {
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (url.pathname.endsWith("/StartCallback")) {
          seenStartCallbacks.push({
            runId: String(body.runId),
            callbackToken: String(body.callbackToken),
            dispatcherKey: String(body.dispatcherKey),
          });
          return Response.json({
            run: { id: String(body.runId), account: "acme", workflowId: "ops/cb", folder: "/acme/ops", phase: "waiting" },
            eventJson: "",
            mainModule: "cb.mjs",
            modules: { "cb.mjs": "" },
            codeHash: "h1",
            runToken: "gswr_tok",
            callbackUrl: `https://triggers.gitslice.io/cb/${body.runId}/${body.callbackToken}`,
            deadlineUnixMs: Date.now() + 60_000,
          } satisfies StartResponse);
        }
        return Response.json({});
      };

      const env = {
        DISPATCH_SECRET: GOLDEN_SECRET,
        GITSLICE_API: "https://api.test",
        LOADER: {
          get() {
            return {
              getEntrypoint() {
                return {
                  async run() {
                    return { status: 200, body: "cb-handled" };
                  },
                };
              },
            };
          },
        },
      };
      const ctx = { waitUntil: () => {}, exports: { Gate: () => ({}) } };

      for (const tc of callbacks) {
        const computedHash = "sha256:" + createHash("sha256").update(tc.sig).digest("hex");
        assert.equal(computedHash, tc.tokenHash);

        const res = await dispatchMod.default.fetch(
          new Request(`https://triggers.gitslice.io${tc.path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: '{"outcome":"succeeded"}',
          }),
          env,
          ctx,
        );
        assert.equal(res.status, 200, tc.path);
        assert.equal(await res.text(), "cb-handled", tc.path);
      }

      assert.deepEqual(seenStartCallbacks, [
        { runId: callbacks[0].runId, callbackToken: callbacks[0].sig, dispatcherKey: GOLDEN_SECRET },
        { runId: callbacks[1].runId, callbackToken: callbacks[1].sig, dispatcherKey: GOLDEN_SECRET },
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
