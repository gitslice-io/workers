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
            "Cache-Control": "private, max-age=31536000, immutable",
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

test("packed blobs and trees served via origin fallback are cached in caches.default without ACL bypass", async () => {
  const nowMs = Date.UTC(2026, 11, 4, 2, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const cache = new MemoryCache();

  let r2Calls = 0;
  let originCalls = 0;

  // Simulate an R2 bucket where packed objects have no loose keys (R2 always misses).
  const bucket: R2BucketLike = {
    async get() {
      r2Calls++;
      return null;
    },
  };

  const packedBlobBody = "packed-blob-from-origin-packfile";
  const packedTreeBody = '{"version":"gitslice.tree.v1","entries":[{"name":"readme.txt"}]}';

  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: async (input, init) => {
      originCalls++;
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      const verified = await verifyReadToken(
        { ORIGIN_URL: "https://origin.test", SECRETS_KEY: SECRET },
        auth.replace(/^Bearer /i, ""),
        nowMs,
      );
      if (!verified.ok || verified.claims.sid !== "slc_a") {
        return new Response(JSON.stringify({ error: "forbidden" }), {
          status: 403,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }
      if (url.endsWith(`/v1/objects/blobs/${BLOB_B}`)) {
        return new Response(packedBlobBody, {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "private, max-age=31536000, immutable",
            ETag: `"${BLOB_B}"`,
            "Content-Length": String(packedBlobBody.length),
            Vary: "Origin, Accept-Encoding",
            "Access-Control-Allow-Origin": "https://app.gitslice.io",
            "Set-Cookie": "session=must-not-cache",
          },
        });
      }
      if (url.endsWith(`/v1/objects/trees/${TREE_A}`)) {
        return new Response(packedTreeBody, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "private, max-age=31536000, immutable",
            ETag: `"${TREE_A}"`,
            "Content-Length": String(packedTreeBody.length),
            Vary: "Origin, Accept-Encoding",
          },
        });
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    },
  });

  const env: Env = {
    ORIGIN_URL: "https://origin.test",
    SECRETS_KEY: SECRET,
    OBJECTS_BUCKET: bucket,
    OBJECTS_PREFIX: "prod",
  };

  const scopedTok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_a",
    kind: "all",
    objs: [BLOB_B, TREE_A],
    iat: nowSec,
    exp: nowSec + 300,
  });

  const { ctx, drain } = makeCtx();

  // (a) Packed blob misses R2, falls back to origin, and is cached in caches.default.
  const b1 = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_B}`, {
      headers: { Authorization: `Bearer ${scopedTok}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(b1.status, 200);
  assert.equal(b1.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(b1.headers.get("Cache-Control"), "private, max-age=31536000, immutable");
  assert.equal(b1.headers.get("Vary"), "Authorization, X-Gitslice-Edge-Token, Accept-Encoding");
  assert.equal(await b1.text(), packedBlobBody);
  assert.equal(r2Calls, 1);
  assert.equal(originCalls, 1);

  // Verify stored cache entry has canonical headers (sanitized Vary, no Set-Cookie/ACAO).
  const storedBlob = await cache.match(
    `https://edge-cache.gitslice.internal/v1/objects/blobs/slc_a/${BLOB_B}`,
  );
  assert.ok(storedBlob);
  assert.equal(storedBlob.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  assert.equal(storedBlob.headers.get("ETag"), `"${BLOB_B}"`);
  assert.equal(storedBlob.headers.get("Vary"), "Accept-Encoding");
  assert.equal(storedBlob.headers.get("Set-Cookie"), null);
  assert.equal(storedBlob.headers.get("Access-Control-Allow-Origin"), null);

  // (b) Second authorized request for packed blob serves from edge cache with 0 R2 and 0 origin calls.
  const b2 = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_B}`, {
      headers: { Authorization: `Bearer ${scopedTok}` },
    }),
    env,
    ctx,
  );
  assert.equal(b2.status, 200);
  assert.equal(b2.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(b2.headers.get("Cache-Control"), "private, max-age=31536000, immutable");
  assert.equal(b2.headers.get("Vary"), "Authorization, X-Gitslice-Edge-Token, Accept-Encoding");
  assert.equal(await b2.text(), packedBlobBody);
  assert.equal(r2Calls, 1);
  assert.equal(originCalls, 1);

  // (c) Unauthorized requests are still rejected while BLOB_B is warm in caches.default.
  const bNoAuth = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_B}`),
    env,
    ctx,
  );
  assert.equal(bNoAuth.status, 401);
  assert.equal(r2Calls, 1);
  assert.equal(originCalls, 1);

  const expiredTok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_a",
    kind: "all",
    objs: [BLOB_B],
    iat: nowSec - 600,
    exp: nowSec - 1,
  });
  const bExpired = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_B}`, {
      headers: { Authorization: `Bearer ${expiredTok}` },
    }),
    env,
    ctx,
  );
  assert.equal(bExpired.status, 401);
  assert.equal(r2Calls, 1);
  assert.equal(originCalls, 1);

  const wrongKindTok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_a",
    kind: "trees",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const bWrongKind = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_B}`, {
      headers: { Authorization: `Bearer ${wrongKindTok}` },
    }),
    env,
    ctx,
  );
  assert.equal(bWrongKind.status, 403);
  assert.equal(r2Calls, 1);
  assert.equal(originCalls, 1);

  const wrongObjsTok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_a",
    kind: "blobs",
    objs: [BLOB_A],
    iat: nowSec,
    exp: nowSec + 300,
  });
  const bWrongObjs = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_B}`, {
      headers: { Authorization: `Bearer ${wrongObjsTok}` },
    }),
    env,
    ctx,
  );
  assert.equal(bWrongObjs.status, 403);
  assert.equal(r2Calls, 1);
  assert.equal(originCalls, 1);

  const otherSliceTok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_b",
    kind: "blobs",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const bOtherSlice = await handler.fetch(
    new Request(`https://edge.test/v1/objects/blobs/${BLOB_B}`, {
      headers: { Authorization: `Bearer ${otherSliceTok}` },
    }),
    env,
    ctx,
  );
  assert.equal(bOtherSlice.status, 403);
  assert.equal(r2Calls, 1);
  assert.equal(originCalls, 2);

  // Packed tree: R2 miss -> origin fallback -> cached in caches.default.
  const t1 = await handler.fetch(
    new Request(`https://edge.test/v1/objects/trees/${TREE_A}`, {
      headers: { Authorization: `Bearer ${scopedTok}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(t1.status, 200);
  assert.equal(t1.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(await t1.text(), packedTreeBody);
  assert.equal(r2Calls, 2);
  assert.equal(originCalls, 3);

  // Second authorized request for packed tree serves from edge cache with 0 R2/origin calls.
  const t2 = await handler.fetch(
    new Request(`https://edge.test/v1/objects/trees/${TREE_A}`, {
      headers: { Authorization: `Bearer ${scopedTok}` },
    }),
    env,
    ctx,
  );
  assert.equal(t2.status, 200);
  assert.equal(t2.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(t2.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(t2.headers.get("ETag"), `"${TREE_A}"`);
  assert.equal(await t2.text(), packedTreeBody);
  assert.equal(r2Calls, 2);
  assert.equal(originCalls, 3);

  // Unauthorized request for warm packed tree is rejected without touching R2/origin.
  const blobsOnlyTok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_a",
    kind: "blobs",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const tWrongKind = await handler.fetch(
    new Request(`https://edge.test/v1/objects/trees/${TREE_A}`, {
      headers: { Authorization: `Bearer ${blobsOnlyTok}` },
    }),
    env,
    ctx,
  );
  assert.equal(tWrongKind.status, 403);
  assert.equal(r2Calls, 2);
  assert.equal(originCalls, 3);
});
