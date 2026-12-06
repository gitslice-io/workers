import assert from "node:assert/strict";
import test from "node:test";
import {
  createEdgeCacheHandler,
  deriveEdgeTokenKeyBytes,
  mintReadToken,
  objectStorageKey,
  verifyReadToken,
  type EdgeCacheLike,
  type EdgeReadClaims,
  type Env,
  type ExecutionContextLike,
  type R2BucketLike,
} from "../src/index.ts";

class MemoryCache implements EdgeCacheLike {
  private entries = new Map<string, { status: number; headers: [string, string][]; body: ArrayBuffer }>();

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    const key = typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url;
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    return new Response(hit.body.slice(0), { status: hit.status, headers: hit.headers });
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    const key = typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url;
    const body = await response.arrayBuffer();
    const headers: [string, string][] = [];
    response.headers.forEach((value, name) => {
      headers.push([name, value]);
    });
    this.entries.set(key, {
      status: response.status,
      headers,
      body,
    });
  }
}

function makeCtx(): { ctx: ExecutionContextLike; drain: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(p: Promise<unknown>) {
        pending.push(p);
      },
    },
    async drain() {
      await Promise.all(pending.splice(0));
    },
  };
}

const BLOB_A = `sha256:${"a".repeat(64)}`;
const BLOB_B = `sha256:${"b".repeat(64)}`;
const TREE_A = `sha256:${"c".repeat(64)}`;
const SECRET = "shared-master-secret-key";

test("verifyReadToken verifies valid tokens and rejects expired/tampered/missing-key", async () => {
  const nowMs = Date.UTC(2026, 11, 4, 2, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = await deriveEdgeTokenKeyBytes(SECRET);
  assert.ok(keyBytes && keyBytes.byteLength === 32);

  const claims: EdgeReadClaims = {
    v: 1,
    sub: "user_alice",
    acct: "sunny",
    slc: "neo",
    sid: "slc_neo",
    kind: "all",
    iat: nowSec,
    exp: nowSec + 300,
  };
  const token = await mintReadToken(keyBytes, claims);
  const env: Env = { ORIGIN_URL: "https://origin.test", SECRETS_KEY: SECRET };

  const ok = await verifyReadToken(env, token, nowMs + 60_000);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.claims.sid, "slc_neo");
  }

  // Expired.
  const exp = await verifyReadToken(env, token, nowMs + 300_000);
  assert.equal(exp.ok, false);
  if (!exp.ok) assert.equal(exp.status, 401);

  // Tampered.
  const tampered = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
  const bad = await verifyReadToken(env, tampered, nowMs);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.status, 401);

  // Missing key fails closed with 503.
  const noKey = await verifyReadToken({ ORIGIN_URL: "https://origin.test" }, token, nowMs);
  assert.equal(noKey.ok, false);
  if (!noKey.ok) assert.equal(noKey.status, 503);
});

test("slice-scoped edge cache prevents cross-slice leakage and caches immutable misses", async () => {
  const nowMs = Date.UTC(2026, 11, 4, 2, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const cache = new MemoryCache();
  let originCalls = 0;

  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: async (input, init) => {
      originCalls++;
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      // Simulate origin allowing slice_a to read BLOB_A, denying slice_b.
      const res = await verifyReadToken({ ORIGIN_URL: "https://origin.test", SECRETS_KEY: SECRET }, auth.replace(/^Bearer /i, ""), nowMs);
      if (res.ok && res.claims.sid === "slc_a" && url.endsWith(BLOB_A)) {
        return new Response("secret-slice-a-blob", {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "public, max-age=31536000, immutable",
            ETag: `"${BLOB_A}"`,
            Vary: "Accept-Encoding",
          },
        });
      }
      return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
    },
  });

  const tokA = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_a",
    kind: "blobs",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const tokB = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_b",
    kind: "blobs",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const env: Env = { ORIGIN_URL: "https://origin.test", SECRETS_KEY: SECRET };

  // 1. First read for slc_a misses cache, hits origin, fills cache.
  const { ctx, drain } = makeCtx();
  const r1 = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_A}`, {
      headers: { Authorization: `Bearer ${tokA}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(await r1.text(), "secret-slice-a-blob");
  assert.equal(originCalls, 1);

  // 2. Second read for slc_a is served from edge cache (zero origin calls).
  const r2 = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_A}`, {
      headers: { Authorization: `Bearer ${tokA}` },
    }),
    env,
    ctx,
  );
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(await r2.text(), "secret-slice-a-blob");
  assert.equal(originCalls, 1);

  // 3. Token for slc_b MUST NOT hit slc_a's cached blob — falls through to origin and gets 403!
  const r3 = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_A}`, {
      headers: { Authorization: `Bearer ${tokB}` },
    }),
    env,
    ctx,
  );
  assert.equal(r3.status, 403);
  assert.equal(originCalls, 2);
});

test("direct R2 binding serves objs-allowlisted objects and falls back to origin on R2 miss", async () => {
  const nowMs = Date.UTC(2026, 11, 4, 2, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const cache = new MemoryCache();
  let originCalls = 0;

  const r2Objects = new Map<string, string>([
    [objectStorageKey("blobs", BLOB_A, "prod"), "r2-direct-blob"],
    [objectStorageKey("trees", TREE_A, "prod"), '{"version":"gitslice.tree.v1","entries":[]}'],
  ]);
  const bucket: R2BucketLike = {
    async get(key: string) {
      const val = r2Objects.get(key);
      if (val === undefined) return null;
      return { body: val, size: val.length };
    },
  };

  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: async () => {
      originCalls++;
      return new Response("origin-packed-blob", {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "public, max-age=31536000, immutable",
          ETag: `"${BLOB_B}"`,
        },
      });
    },
  });

  const env: Env = {
    ORIGIN_URL: "https://origin.test",
    SECRETS_KEY: SECRET,
    OBJECTS_BUCKET: bucket,
    OBJECTS_PREFIX: "prod",
  };

  // Token explicitly allowlists BLOB_A, BLOB_B, TREE_A (pre-verified by origin).
  const scopedTok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_a",
    kind: "all",
    objs: [BLOB_A, BLOB_B, TREE_A],
    iat: nowSec,
    exp: nowSec + 300,
  });

  const { ctx, drain } = makeCtx();
  // Direct R2 hit for BLOB_A -> zero origin calls!
  const rBlob = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_A}`, {
      headers: { Authorization: `Bearer ${scopedTok}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(rBlob.status, 200);
  assert.equal(rBlob.headers.get("X-Gitslice-Cache"), "R2");
  assert.equal(await rBlob.text(), "r2-direct-blob");
  assert.equal(originCalls, 0);

  // Direct R2 hit for TREE_A -> JSON content-type, zero origin calls!
  const rTree = await handler.fetch(
    new Request(`https://edge.test/v1/objects/trees/${TREE_A}`, {
      headers: { Authorization: `Bearer ${scopedTok}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(rTree.status, 200);
  assert.equal(rTree.headers.get("X-Gitslice-Cache"), "R2");
  assert.equal(rTree.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(originCalls, 0);

  // R2 miss for BLOB_B (e.g. packed) -> falls back to origin!
  const rPacked = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_B}`, {
      headers: { Authorization: `Bearer ${scopedTok}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(rPacked.status, 200);
  assert.equal(rPacked.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(await rPacked.text(), "origin-packed-blob");
  assert.equal(originCalls, 1);

  // Batch endpoint rejects wrong-kind token at edge without hitting origin.
  const treeOnly = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_a",
    kind: "trees",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const rBatchDenied = await handler.fetch(
    new Request("https://edge.test/v1/objects/blobs:batch", {
      method: "POST",
      headers: { Authorization: `Bearer ${treeOnly}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [BLOB_A] }),
    }),
    env,
    ctx,
  );
  assert.equal(rBatchDenied.status, 403);
  assert.equal(originCalls, 1);
});

test("HEAD on direct R2 hit cancels unread body stream and still populates cache", async () => {
  const nowMs = Date.UTC(2026, 11, 4, 2, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const cache = new MemoryCache();

  let r2Reads = 0;
  let headStreamCanceled = false;
  const payload = new TextEncoder().encode("r2-head-stream-body");

  const bucket: R2BucketLike = {
    async get(key: string) {
      if (key !== objectStorageKey("blobs", BLOB_A)) return null;
      r2Reads++;
      let sent = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(payload);
            controller.close();
          }
        },
        cancel() {
          headStreamCanceled = true;
        },
      });
      return { body: stream, size: payload.byteLength };
    },
  };

  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: async () => {
      throw new Error("origin should not be called");
    },
  });

  const env: Env = {
    ORIGIN_URL: "https://origin.test",
    SECRETS_KEY: SECRET,
    OBJECTS_BUCKET: bucket,
  };
  const tok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_a",
    kind: "blobs",
    objs: [BLOB_A],
    iat: nowSec,
    exp: nowSec + 300,
  });

  const { ctx, drain } = makeCtx();
  const headResp = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_A}`, {
      method: "HEAD",
      headers: { Authorization: `Bearer ${tok}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(headResp.status, 200);
  assert.equal(headResp.headers.get("X-Gitslice-Cache"), "R2");
  assert.equal(headResp.headers.get("Content-Length"), String(payload.byteLength));
  assert.equal(await headResp.text(), "");
  assert.equal(r2Reads, 1);

  // Subsequent GET should hit the edge cache populated during the HEAD request.
  const getResp = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_A}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${tok}` },
    }),
    env,
    ctx,
  );
  assert.equal(getResp.status, 200);
  assert.equal(getResp.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(await getResp.text(), "r2-head-stream-body");
  assert.equal(r2Reads, 1);

  // Also test HEAD on R2 without cache so the underlying stream cancel hook fires directly.
  const noCacheHandler = createEdgeCacheHandler({
    nowMs: () => nowMs,
    fetchImpl: async () => {
      throw new Error("origin should not be called");
    },
  });
  const headNoCache = await noCacheHandler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_A}`, {
      method: "HEAD",
      headers: { Authorization: `Bearer ${tok}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(headNoCache.status, 200);
  assert.equal(headStreamCanceled, true);
});
