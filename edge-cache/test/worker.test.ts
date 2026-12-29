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
  type R2BucketLike,
} from "../src/index.ts";
import {
  BATCH_BINARY_MIME,
  decodeBinaryBatch,
  encodeBinaryBatch,
} from "../src/objects.ts";
import { MemoryCache, makeCtx } from "./helpers.ts";

const BLOB_A = `sha256:${"a".repeat(64)}`;
const BLOB_B = `sha256:${"b".repeat(64)}`;
const BLOB_C = `sha256:${"d".repeat(64)}`;
const BLOB_EMPTY = `sha256:${"0".repeat(64)}`;
const BLOB_MISSING = `sha256:${"f".repeat(64)}`;
const TREE_A = `sha256:${"c".repeat(64)}`;
const TREE_B = `sha256:${"e".repeat(64)}`;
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

  // Verify stored cache entry uses request url.origin (never .internal) and has canonical headers.
  const storedBlob = await cache.match(
    `https://edge.test/__edge-cache/v1/objects/blobs/slc_a/${BLOB_B}`,
  );
  assert.ok(storedBlob);
  assert.ok(cache.keys().every((k) => k.startsWith("https://edge.test/__edge-cache/") && !k.includes(".internal")));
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

test("?redirect=1 checks caches.default first (HIT serves directly; MISS redirects 307)", async () => {
  const nowMs = Date.UTC(2026, 11, 4, 2, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const cache = new MemoryCache();
  let originCalls = 0;
  const seenOriginURLs: string[] = [];

  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: async (input) => {
      originCalls++;
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenOriginURLs.push(url);
      const parsed = new URL(url);
      if (parsed.searchParams.get("redirect") === "1" || parsed.searchParams.get("redirect") === "true") {
        return new Response(null, {
          status: 307,
          headers: {
            Location: "https://r2-presigned.example.com/blob-a?sig=xyz",
            "Cache-Control": "private, no-store",
          },
        });
      }
      return new Response("cached-blob-payload", {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "private, max-age=31536000, immutable",
          ETag: `"${BLOB_A}"`,
        },
      });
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
  const { ctx, drain } = makeCtx();

  // 1. Cold cache + ?redirect=1 -> MISS -> hits origin and returns 307 presigned redirect.
  const rMiss = await handler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_A}?redirect=1`, {
      headers: { Authorization: `Bearer ${tokA}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(rMiss.status, 307);
  assert.equal(rMiss.headers.get("Location"), "https://r2-presigned.example.com/blob-a?sig=xyz");
  assert.equal(rMiss.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(originCalls, 1);
  assert.equal(cache.keys().length, 0);

  // 2. Non-redirect GET populates caches.default under request url.origin.
  const rWarm = await handler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_A}`, {
      headers: { Authorization: `Bearer ${tokA}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(rWarm.status, 200);
  assert.equal(rWarm.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(await rWarm.text(), "cached-blob-payload");
  assert.equal(originCalls, 2);
  assert.deepEqual(cache.keys(), [
    `https://objects.gitslice.io/__edge-cache/v1/objects/blobs/slc_a/${BLOB_A}`,
  ]);

  // 3. Warm cache + ?redirect=1 -> HIT directly from caches.default (0 origin calls, 200 OK!).
  const rHit = await handler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_A}?redirect=1`, {
      headers: { Authorization: `Bearer ${tokA}` },
    }),
    env,
    ctx,
  );
  assert.equal(rHit.status, 200);
  assert.equal(rHit.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(await rHit.text(), "cached-blob-payload");
  assert.equal(originCalls, 2);

  // 4. Warm cache + ?redirect=true + If-None-Match -> 304 Not Modified from edge (0 origin calls).
  const r304 = await handler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_A}?redirect=true`, {
      headers: { Authorization: `Bearer ${tokA}`, "If-None-Match": `"${BLOB_A}"` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(r304.status, 304);
  assert.equal(r304.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(originCalls, 2);

  // 5. Different slice (slc_b) with ?redirect=1 MUST NOT hit slc_a's cache -> goes to origin.
  const rOtherSlice = await handler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_A}?redirect=1`, {
      headers: { Authorization: `Bearer ${tokB}` },
    }),
    env,
    ctx,
  );
  assert.equal(rOtherSlice.status, 307);
  assert.equal(rOtherSlice.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(originCalls, 3);
  assert.equal(seenOriginURLs[2], `https://origin.test/v1/objects/blobs/${BLOB_A}?redirect=1`);
});

test("blobs:batch serves edge hits without hitting origin, fetches only misses, and populates cache", async () => {
  const nowMs = Date.UTC(2026, 11, 4, 2, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const cache = new MemoryCache();

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const originBlobs = new Map<string, Uint8Array<ArrayBuffer>>([
    [BLOB_A, new Uint8Array(encoder.encode("blob-a-bytes").buffer.slice(0))],
    [BLOB_B, new Uint8Array(encoder.encode("blob-b-bytes").buffer.slice(0))],
    [BLOB_C, new Uint8Array(encoder.encode("blob-c-bytes").buffer.slice(0))],
    [BLOB_EMPTY, new Uint8Array(new ArrayBuffer(0))],
  ]);
  const originBatchCalls: Array<{ ids: string[]; acceptEncoding: string | null }> = [];

  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: async (_input, init) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get("Authorization") ?? "";
      const verified = await verifyReadToken(
        { ORIGIN_URL: "https://origin.test", SECRETS_KEY: SECRET },
        auth.replace(/^Bearer /i, ""),
        nowMs,
      );
      if (!verified.ok || verified.claims.sid !== "slc_a") {
        return new Response(JSON.stringify({ error: "forbidden" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      const reqBody = JSON.parse(typeof init?.body === "string" ? init.body : "") as { ids: string[] };
      originBatchCalls.push({ ids: reqBody.ids, acceptEncoding: headers.get("Accept-Encoding") });
      const items = reqBody.ids.map((id) => {
        const data = originBlobs.get(id);
        return data !== undefined
          ? { id, found: true, data }
          : { id, found: false, data: new Uint8Array(new ArrayBuffer(0)) };
      });
      const payload = encodeBinaryBatch(items);
      return new Response(payload, {
        status: 200,
        headers: {
          "Content-Type": BATCH_BINARY_MIME,
          "Cache-Control": "private, no-store",
        },
      });
    },
  });

  const env: Env = { ORIGIN_URL: "https://origin.test", SECRETS_KEY: SECRET };
  const tokA = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_a",
    kind: "all",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const tokB = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_b",
    kind: "all",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const { ctx, drain } = makeCtx();

  // 1. Cold GSB1 binary batch with 2 found + 1 missing -> MISS, populates only found items.
  const r1 = await handler.fetch(
    new Request("https://objects.gitslice.io/v1/objects/blobs:batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokA}`,
        "Content-Type": "application/json",
        Accept: `${BATCH_BINARY_MIME}, application/json`,
      },
      body: JSON.stringify({ ids: [BLOB_A, BLOB_B, BLOB_MISSING, BLOB_A] }),
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("Content-Type"), BATCH_BINARY_MIME);
  assert.equal(r1.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(originBatchCalls.length, 1);
  assert.deepEqual(originBatchCalls[0], {
    ids: [BLOB_A, BLOB_B, BLOB_MISSING],
    acceptEncoding: "identity",
  });
  const decoded1 = decodeBinaryBatch(new Uint8Array(await r1.arrayBuffer()));
  assert.equal(decoded1.length, 3);
  assert.equal(decoded1[0].id, BLOB_A);
  assert.equal(decoded1[0].found, true);
  assert.equal(decoder.decode(decoded1[0].data), "blob-a-bytes");
  assert.equal(decoded1[1].id, BLOB_B);
  assert.equal(decoded1[1].found, true);
  assert.equal(decoder.decode(decoded1[1].data), "blob-b-bytes");
  assert.equal(decoded1[2].id, BLOB_MISSING);
  assert.equal(decoded1[2].found, false);
  assert.equal(decoded1[2].data.byteLength, 0);

  // Only found items were cached, and under url.origin (never .internal).
  assert.deepEqual(cache.keys().sort(), [
    `https://objects.gitslice.io/__edge-cache/v1/objects/blobs/slc_a/${BLOB_A}`,
    `https://objects.gitslice.io/__edge-cache/v1/objects/blobs/slc_a/${BLOB_B}`,
  ]);

  // 2. 100% cache HIT skips origin completely!
  const r2 = await handler.fetch(
    new Request("https://objects.gitslice.io/v1/objects/blobs:batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokA}`,
        "Content-Type": "application/json",
        Accept: BATCH_BINARY_MIME,
      },
      body: JSON.stringify({ ids: [BLOB_B, BLOB_A] }),
    }),
    env,
    ctx,
  );
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(originBatchCalls.length, 1);
  const decoded2 = decodeBinaryBatch(new Uint8Array(await r2.arrayBuffer()));
  assert.deepEqual(
    decoded2.map((i) => [i.id, decoder.decode(i.data)]),
    [
      [BLOB_B, "blob-b-bytes"],
      [BLOB_A, "blob-a-bytes"],
    ],
  );

  // 3. Partial HIT forwards ONLY the missed IDs to origin and preserves requested order!
  const r3 = await handler.fetch(
    new Request("https://objects.gitslice.io/v1/objects/blobs:batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokA}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ blob_ids: [BLOB_A, BLOB_C, BLOB_EMPTY, BLOB_MISSING] }),
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(r3.headers.get("X-Gitslice-Cache"), "PARTIAL");
  assert.equal(originBatchCalls.length, 2);
  assert.deepEqual(originBatchCalls[1].ids, [BLOB_C, BLOB_EMPTY, BLOB_MISSING]);
  const json3 = (await r3.json()) as {
    objects: Array<{ id: string; found: boolean; size?: number; data_base64?: string }>;
    missing?: string[];
  };
  assert.deepEqual(json3.missing, [BLOB_MISSING]);
  assert.deepEqual(json3.objects, [
    { id: BLOB_A, found: true, size: 12, data_base64: btoa("blob-a-bytes") },
    { id: BLOB_C, found: true, size: 12, data_base64: btoa("blob-c-bytes") },
    { id: BLOB_EMPTY, found: true },
    { id: BLOB_MISSING, found: false },
  ]);

  // 4. Batch-warmed blob is immediately a HIT for single-object GET ?redirect=1 (0 origin calls)!
  const rSingle = await handler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_C}?redirect=1`, {
      headers: { Authorization: `Bearer ${tokA}` },
    }),
    env,
    ctx,
  );
  assert.equal(rSingle.status, 200);
  assert.equal(rSingle.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(await rSingle.text(), "blob-c-bytes");
  assert.equal(originBatchCalls.length, 2);

  // 5. Security: different slice (slc_b) NEVER hits slc_a's warm batch cache -> hits origin -> 403!
  const rOtherSlice = await handler.fetch(
    new Request("https://objects.gitslice.io/v1/objects/blobs:batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokB}`,
        "Content-Type": "application/json",
        Accept: BATCH_BINARY_MIME,
      },
      body: JSON.stringify({ ids: [BLOB_A] }),
    }),
    env,
    ctx,
  );
  assert.equal(rOtherSlice.status, 403);
  assert.equal(originBatchCalls.length, 2); // origin denied before recording call

  // 6. Security: objs-scoped token for slc_a requesting warm BLOB_A outside claims.objs -> 403 at edge!
  const restrictedTok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_a",
    kind: "blobs",
    objs: [BLOB_B],
    iat: nowSec,
    exp: nowSec + 300,
  });
  const rRestricted = await handler.fetch(
    new Request("https://objects.gitslice.io/v1/objects/blobs:batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${restrictedTok}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ids: [BLOB_A] }),
    }),
    env,
    ctx,
  );
  assert.equal(rRestricted.status, 403);
  assert.equal(originBatchCalls.length, 2);
});

test("trees:batch caches tree JSON items in caches.default for both JSON and GSB1 binary responses", async () => {
  const nowMs = Date.UTC(2026, 11, 4, 2, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const cache = new MemoryCache();

  const treeAJson = '{"version":"gitslice.tree.v1","entries":[{"name":"a.txt","kind":"file"}]}';
  const treeBJson = '{"version":"gitslice.tree.v1","entries":[{"name":"b.txt","kind":"file"}]}';
  const originCalls: string[][] = [];

  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: async (_input, init) => {
      const reqBody = JSON.parse(typeof init?.body === "string" ? init.body : "") as { ids: string[] };
      originCalls.push(reqBody.ids);
      // Simulate origin responding with JSON to verify Worker handles JSON upstream too.
      const objects = reqBody.ids.map((id) => {
        if (id === TREE_A) return { id, found: true, tree: JSON.parse(treeAJson) };
        if (id === TREE_B) return { id, found: true, tree: JSON.parse(treeBJson) };
        return { id, found: false };
      });
      return new Response(JSON.stringify({ objects }), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    },
  });

  const env: Env = { ORIGIN_URL: "https://origin.test", SECRETS_KEY: SECRET };
  const tok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "sunny",
    sid: "slc_trees",
    kind: "trees",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const { ctx, drain } = makeCtx();

  // 1. JSON trees:batch -> MISS, populates caches.default.
  const r1 = await handler.fetch(
    new Request("https://objects.gitslice.io/v1/objects/trees:batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ tree_ids: [TREE_A] }),
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("X-Gitslice-Cache"), "MISS");
  assert.deepEqual(await r1.json(), {
    objects: [{ id: TREE_A, found: true, tree: JSON.parse(treeAJson) }],
  });
  assert.deepEqual(originCalls, [[TREE_A]]);

  // 2. Partial HIT requesting [TREE_A, TREE_B] in GSB1 binary -> origin only receives [TREE_B]!
  const r2 = await handler.fetch(
    new Request("https://objects.gitslice.io/v1/objects/trees:batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok}`,
        "Content-Type": "application/json",
        Accept: BATCH_BINARY_MIME,
      },
      body: JSON.stringify({ ids: [TREE_A, TREE_B] }),
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("Content-Type"), BATCH_BINARY_MIME);
  assert.equal(r2.headers.get("X-Gitslice-Cache"), "PARTIAL");
  assert.deepEqual(originCalls, [[TREE_A], [TREE_B]]);
  const decoded = decodeBinaryBatch(new Uint8Array(await r2.arrayBuffer()));
  assert.equal(decoded.length, 2);
  assert.equal(new TextDecoder().decode(decoded[0].data), treeAJson);
  assert.equal(new TextDecoder().decode(decoded[1].data), treeBJson);

  // 3. Full HIT -> 0 origin calls!
  const r3 = await handler.fetch(
    new Request("https://objects.gitslice.io/v1/objects/trees:batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ids: [TREE_A, TREE_B] }),
    }),
    env,
    ctx,
  );
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(originCalls.length, 2);
  assert.ok(cache.keys().every((k) => k.startsWith("https://objects.gitslice.io/__edge-cache/v1/objects/trees/slc_trees/")));
});

test("cache.put failures log via console.warn instead of silently failing", async () => {
  const nowMs = Date.UTC(2026, 11, 4, 2, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;

  const failingCache: EdgeCacheLike = {
    async match() {
      return undefined;
    },
    async put() {
      throw new Error("simulated cache.put failure");
    },
  };

  const warnings: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    const handler = createEdgeCacheHandler({
      cache: failingCache,
      nowMs: () => nowMs,
      fetchImpl: async () =>
        new Response("blob-data", {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "private, max-age=31536000, immutable",
            ETag: `"${BLOB_A}"`,
          },
        }),
    });
    const tok = await mintReadToken(keyBytes, {
      v: 1,
      acct: "sunny",
      sid: "slc_warn",
      kind: "blobs",
      iat: nowSec,
      exp: nowSec + 300,
    });
    const { ctx, drain } = makeCtx();
    const resp = await handler.fetch(
      new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_A}`, {
        headers: { Authorization: `Bearer ${tok}` },
      }),
      { ORIGIN_URL: "https://origin.test", SECRETS_KEY: SECRET },
      ctx,
    );
    await drain();
    assert.equal(resp.status, 200);
    assert.equal(await resp.text(), "blob-data");
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0][0]), /cache\.put failed/);
    assert.match(String(warnings[0][0]), /https:\/\/objects\.gitslice\.io\/__edge-cache\//);
  } finally {
    console.warn = origWarn;
  }
});
