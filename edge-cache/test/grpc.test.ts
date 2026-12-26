import assert from "node:assert/strict";
import test from "node:test";
import {
  GRPC_STATUS_INVALID_ARGUMENT,
  GRPC_STATUS_OK,
  GRPC_STATUS_PERMISSION_DENIED,
  GRPC_STATUS_RESOURCE_EXHAUSTED,
  GRPC_STATUS_UNAUTHENTICATED,
  GRPC_STATUS_UNIMPLEMENTED,
  GRPC_WEB_PROTO_CONTENT_TYPE,
  concatBytes,
  decodeGrpcWebUnary,
  decodeReadBlobsResponse,
  encodeGrpcWebFrame,
  encodeGrpcWebTrailers,
  encodeListReleasesRequest,
  encodeReadBlobStreamRequest,
  encodeReadBlobsRequest,
} from "../src/grpc.ts";
import {
  createEdgeCacheHandler,
  deriveEdgeTokenKeyBytes,
  mintReadToken,
  objectStorageKey,
  type EdgeCacheLike,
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
    this.entries.set(key, { status: response.status, headers, body });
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

function decodeAllGrpcWebFrames(body: Uint8Array): { dataFrames: Uint8Array[]; trailerStatus: number } {
  const dataFrames: Uint8Array[] = [];
  let trailerStatus = -1;
  let offset = 0;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  while (offset + 5 <= body.byteLength) {
    const flags = body[offset];
    const len = view.getUint32(offset + 1, false);
    offset += 5;
    const payload = body.subarray(offset, offset + len);
    offset += len;
    if ((flags & 0x80) !== 0) {
      const text = new TextDecoder().decode(payload);
      const m = /grpc-status:(\d+)/i.exec(text);
      if (m) trailerStatus = Number(m[1]);
    } else {
      dataFrames.push(payload);
    }
  }
  return { dataFrames, trailerStatus };
}

const BLOB_A = `sha256:${"a".repeat(64)}`;
const BLOB_B = `sha256:${"b".repeat(64)}`;
const SECRET = "shared-master-secret-key";

test("gRPC BlobService/ReadBlobs serves allowlisted R2 hits, populates shared cache, and batches partial misses via cf.grpcWeb='convert'", async () => {
  const nowMs = Date.UTC(2026, 11, 25, 18, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const cache = new MemoryCache();
  const { ctx, drain } = makeCtx();

  const r2Data = new TextEncoder().encode("blob-a-from-r2");
  let r2Gets = 0;
  const bucket: R2BucketLike = {
    async get(key) {
      r2Gets++;
      if (key === objectStorageKey("blobs", BLOB_A, "prod")) {
        return {
          body: r2Data,
          size: r2Data.byteLength,
          async arrayBuffer() {
            return r2Data.buffer.slice(r2Data.byteOffset, r2Data.byteOffset + r2Data.byteLength);
          },
        };
      }
      return null;
    },
  };

  const originCalls: Array<{ url: string; auth: string | null }> = [];
  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get("Authorization");
      originCalls.push({ url, auth });
      if (url.endsWith(`/v1/objects/blobs/${BLOB_B}`)) {
        return new Response("blob-b-from-origin", {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "private, max-age=31536000, immutable",
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const tokA = await mintReadToken(keyBytes, {
    v: 1,
    acct: "gitslice",
    slc: "cli",
    sid: "slc_cli",
    kind: "blobs",
    objs: [BLOB_A, BLOB_B],
    iat: nowSec,
    exp: nowSec + 300,
  });

  const env: Env = {
    ORIGIN_URL: "https://api.gitslice.io",
    SECRETS_KEY: SECRET,
    OBJECTS_BUCKET: bucket,
    OBJECTS_PREFIX: "prod",
  };

  // 1. Request BLOB_A only -> R2 hit, zero origin calls.
  const req1 = new Request("https://objects.gitslice.io/gitslice.core.v1.BlobService/ReadBlobs", {
    method: "POST",
    headers: {
      "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE,
      Authorization: `Bearer ${tokA}`,
    },
    body: encodeGrpcWebFrame(encodeReadBlobsRequest({ slice: { account: "gitslice", slice: "cli" }, contentHashes: [BLOB_A] })),
  });
  const resp1 = await handler.fetch(req1, env, ctx);
  await drain();
  assert.equal(resp1.status, 200);
  assert.equal(resp1.headers.get("X-Gitslice-Cache"), "R2");
  assert.equal(originCalls.length, 0);
  assert.equal(r2Gets, 1);
  const decoded1 = decodeReadBlobsResponse(decodeGrpcWebUnary(new Uint8Array(await resp1.arrayBuffer()), resp1.headers).message);
  assert.equal(decoded1.blobs.length, 1);
  assert.equal(new TextDecoder().decode(decoded1.blobs[0].data), "blob-a-from-r2");

  // 2. Request [BLOB_A, BLOB_B] -> BLOB_A hits caches.default, only BLOB_B goes to origin via cf.grpcWeb='convert'.
  const req2 = new Request("https://objects.gitslice.io/gitslice.core.v1.BlobService/ReadBlobs", {
    method: "POST",
    headers: {
      "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE,
      Authorization: `Bearer ${tokA}`,
    },
    body: encodeGrpcWebFrame(
      encodeReadBlobsRequest({ slice: { account: "gitslice", slice: "cli" }, contentHashes: [BLOB_A, BLOB_B] }),
    ),
  });
  const resp2 = await handler.fetch(req2, env, ctx);
  await drain();
  assert.equal(resp2.status, 200);
  assert.equal(resp2.headers.get("X-Gitslice-Cache"), "PARTIAL");
  assert.equal(resp2.headers.get("Content-Length"), null);
  assert.equal(originCalls.length, 1);
  assert.equal(originCalls[0].url, `https://api.gitslice.io/v1/objects/blobs/${BLOB_B}`);
  assert.equal(originCalls[0].auth, `Bearer ${tokA}`);
  const decoded2 = decodeReadBlobsResponse(decodeGrpcWebUnary(new Uint8Array(await resp2.arrayBuffer()), resp2.headers).message);
  assert.deepEqual(
    decoded2.blobs.map((b) => [b.contentHash, new TextDecoder().decode(b.data)]),
    [
      [BLOB_A, "blob-a-from-r2"],
      [BLOB_B, "blob-b-from-origin"],
    ],
  );

  // 3. Third request for [BLOB_A, BLOB_B] is 100% edge cache HIT (zero origin, zero extra R2).
  const req3 = new Request("https://objects.gitslice.io/gitslice.core.v1.BlobService/ReadBlobs", {
    method: "POST",
    headers: {
      "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE,
      Authorization: `Bearer ${tokA}`,
    },
    body: encodeGrpcWebFrame(
      encodeReadBlobsRequest({ slice: { account: "gitslice", slice: "cli" }, contentHashes: [BLOB_A, BLOB_B] }),
    ),
  });
  const resp3 = await handler.fetch(req3, env, ctx);
  assert.equal(resp3.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(originCalls.length, 1);

  // 4. Shared cache works across HTTP GET /v1/objects/blobs/{id} for the same slice!
  const httpResp = await handler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_B}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${tokA}` },
    }),
    env,
    ctx,
  );
  assert.equal(httpResp.status, 200);
  assert.equal(httpResp.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(await httpResp.text(), "blob-b-from-origin");
});

test("gRPC BlobService/ReadBlobs enforces slice isolation, token scope, and hash validation", async () => {
  const nowMs = Date.UTC(2026, 11, 25, 18, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const cache = new MemoryCache();
  const { ctx } = makeCtx();
  let originCalls = 0;

  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: async () => {
      originCalls++;
      return new Response("unexpected", { status: 500 });
    },
  });

  const env: Env = { ORIGIN_URL: "https://api.gitslice.io", SECRETS_KEY: SECRET };

  // Trees-only token rejected on BlobService/ReadBlobs.
  const treeTok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "gitslice",
    slc: "cli",
    sid: "slc_cli",
    kind: "trees",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const rTree = await handler.fetch(
    new Request("https://objects.gitslice.io/gitslice.core.v1.BlobService/ReadBlobs", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: `Bearer ${treeTok}` },
      body: encodeGrpcWebFrame(encodeReadBlobsRequest({ contentHashes: [BLOB_A] })),
    }),
    env,
    ctx,
  );
  assert.equal(decodeGrpcWebUnary(new Uint8Array(await rTree.arrayBuffer()), rTree.headers).trailers.status, GRPC_STATUS_PERMISSION_DENIED);

  // Mismatched SliceRef rejected with PERMISSION_DENIED.
  const blobTok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "gitslice",
    slc: "cli",
    sid: "slc_cli",
    kind: "blobs",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const rMismatch = await handler.fetch(
    new Request("https://objects.gitslice.io/gitslice.core.v1.BlobService/ReadBlobs", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: `Bearer ${blobTok}` },
      body: encodeGrpcWebFrame(encodeReadBlobsRequest({ slice: { account: "other", slice: "priv" }, contentHashes: [BLOB_A] })),
    }),
    env,
    ctx,
  );
  assert.equal(decodeGrpcWebUnary(new Uint8Array(await rMismatch.arrayBuffer()), rMismatch.headers).trailers.status, GRPC_STATUS_PERMISSION_DENIED);

  // Invalid hash rejected with INVALID_ARGUMENT.
  const rBadHash = await handler.fetch(
    new Request("https://objects.gitslice.io/gitslice.core.v1.BlobService/ReadBlobs", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: `Bearer ${blobTok}` },
      body: encodeGrpcWebFrame(encodeReadBlobsRequest({ contentHashes: ["not-a-sha256"] })),
    }),
    env,
    ctx,
  );
  assert.equal(decodeGrpcWebUnary(new Uint8Array(await rBadHash.arrayBuffer()), rBadHash.headers).trailers.status, GRPC_STATUS_INVALID_ARGUMENT);

  // Missing token rejected with UNAUTHENTICATED when passthrough is disabled.
  const rNoTok = await handler.fetch(
    new Request("https://objects.gitslice.io/gitslice.core.v1.BlobService/ReadBlobs", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: encodeGrpcWebFrame(encodeReadBlobsRequest({ contentHashes: [BLOB_A] })),
    }),
    env,
    ctx,
  );
  assert.equal(decodeGrpcWebUnary(new Uint8Array(await rNoTok.arrayBuffer()), rNoTok.headers).trailers.status, GRPC_STATUS_UNAUTHENTICATED);
  assert.equal(originCalls, 0);
});

test("gRPC BlobService/ReadBlobStream serves sliced range chunks from edge cache and proxies misses via cf.grpcWeb='convert'", async () => {
  const nowMs = Date.UTC(2026, 11, 25, 18, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const cache = new MemoryCache();
  const { ctx, drain } = makeCtx();

  const fullBlob = new TextEncoder().encode("0123456789abcdefghij");
  const bucket: R2BucketLike = {
    async get(key) {
      if (key === objectStorageKey("blobs", BLOB_A, "prod")) {
        return {
          body: fullBlob,
          size: fullBlob.byteLength,
          async arrayBuffer() {
            return fullBlob.buffer.slice(fullBlob.byteOffset, fullBlob.byteOffset + fullBlob.byteLength);
          },
        };
      }
      return null;
    },
  };

  let originStreamUrl = "";
  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: async (input) => {
      originStreamUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return new Response("from-origin", {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      });
    },
  });

  const tok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "gitslice",
    slc: "cli",
    sid: "slc_cli",
    kind: "blobs",
    objs: [BLOB_A, BLOB_B],
    iat: nowSec,
    exp: nowSec + 300,
  });
  const env: Env = {
    ORIGIN_URL: "https://api.gitslice.io",
    SECRETS_KEY: SECRET,
    OBJECTS_BUCKET: bucket,
    OBJECTS_PREFIX: "prod",
  };

  // Edge R2 hit with offset=5, length=8 -> "56789abc".
  const respHit = await handler.fetch(
    new Request("https://objects.gitslice.io/gitslice.core.v1.BlobService/ReadBlobStream", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: `Bearer ${tok}` },
      body: encodeGrpcWebFrame(
        encodeReadBlobStreamRequest({ slice: { account: "gitslice", slice: "cli" }, contentHash: BLOB_A, offset: 5, length: 8 }),
      ),
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(respHit.status, 200);
  assert.equal(respHit.headers.get("X-Gitslice-Cache"), "R2");
  const { dataFrames, trailerStatus } = decodeAllGrpcWebFrames(new Uint8Array(await respHit.arrayBuffer()));
  assert.equal(trailerStatus, GRPC_STATUS_OK);
  assert.equal(dataFrames.length, 1);
  assert.ok(new TextDecoder().decode(dataFrames[0]).includes("56789abc"));

  // Miss on BLOB_B streams through origin with cf.grpcWeb='convert'.
  const respMiss = await handler.fetch(
    new Request("https://objects.gitslice.io/gitslice.core.v1.BlobService/ReadBlobStream", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: `Bearer ${tok}` },
      body: encodeGrpcWebFrame(
        encodeReadBlobStreamRequest({ slice: { account: "gitslice", slice: "cli" }, contentHash: BLOB_B, offset: 0, length: 0 }),
      ),
    }),
    env,
    ctx,
  );
  assert.equal(respMiss.status, 200);
  assert.equal(respMiss.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(originStreamUrl, `https://api.gitslice.io/v1/objects/blobs/${BLOB_B}`);
  const missDecoded = decodeAllGrpcWebFrames(new Uint8Array(await respMiss.arrayBuffer()));
  assert.equal(missDecoded.trailerStatus, GRPC_STATUS_OK);
  assert.ok(new TextDecoder().decode(missDecoded.dataFrames[0]).includes("from-origin"));
});

test("non-intercepted gRPC RPCs fail closed by default and passthrough via cf.grpcWeb='convert' when ENABLE_GRPC_PASSTHROUGH='true'", async () => {
  const { ctx } = makeCtx();
  let proxied: { url: string; cf: unknown; auth: string | null } | null = null;

  const handler = createEdgeCacheHandler({
    fetchImpl: async (input, init) => {
      proxied = {
        url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        cf: (init as { cf?: unknown } | undefined)?.cf,
        auth: new Headers(init?.headers).get("authorization"),
      };
      return new Response(encodeGrpcWebTrailers(GRPC_STATUS_OK), {
        status: 200,
        headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      });
    },
  });

  // Disabled by default -> UNIMPLEMENTED, never calls origin.
  const disabledResp = await handler.fetch(
    new Request("https://objects.gitslice.io/gitslice.core.v1.RunnerService/Connect", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer regular-api-key" },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    { ORIGIN_URL: "https://api.gitslice.io", SECRETS_KEY: SECRET },
    ctx,
  );
  assert.equal(
    decodeGrpcWebUnary(new Uint8Array(await disabledResp.arrayBuffer()), disabledResp.headers).trailers.status,
    GRPC_STATUS_UNIMPLEMENTED,
  );
  assert.equal(proxied, null);

  // Enabled -> transparently proxies to origin with cf.grpcWeb='convert'.
  const enabledResp = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.RunnerService/Connect", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer regular-api-key" },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    { ORIGIN_URL: "https://origin.gitslice.internal", SECRETS_KEY: SECRET, ENABLE_GRPC_PASSTHROUGH: "true" },
    ctx,
  );
  assert.equal(enabledResp.status, 200);
  assert.equal(enabledResp.headers.get("X-Gitslice-Cache"), "BYPASS");
  assert.deepEqual(proxied, {
    url: "https://origin.gitslice.internal/gitslice.core.v1.RunnerService/Connect",
    cf: { grpcWeb: "convert" },
    auth: "Bearer regular-api-key",
  });
});

test("gRPC public ReleaseService/ListReleases caches unauthenticated non-draft reads and bypasses auth/drafts", async () => {
  const cache = new MemoryCache();
  const { ctx, drain } = makeCtx();
  let originCalls = 0;

  const handler = createEdgeCacheHandler({
    cache,
    fetchImpl: async () => {
      originCalls++;
      const payload = new TextEncoder().encode(`release-payload-${originCalls}`);
      return new Response(concatBytes(encodeGrpcWebFrame(payload), encodeGrpcWebTrailers(GRPC_STATUS_OK)), {
        status: 200,
        headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      });
    },
  });

  const env: Env = {
    ORIGIN_URL: "https://api.gitslice.io",
    ENABLE_GRPC_PASSTHROUGH: "true",
    GRPC_PUBLIC_CACHE_TTL_SEC: "60",
  };
  const publicReqBody = encodeGrpcWebFrame(
    encodeListReleasesRequest({ slice: { account: "gitslice", slice: "cli" }, includeDrafts: false, limit: 10 }),
  );

  // 1. First public call -> MISS + cached at edge.
  const r1 = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.ReleaseService/ListReleases", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: publicReqBody,
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(r1.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(originCalls, 1);

  // 2. Second identical public call -> HIT from edge cache, zero origin call.
  const r2 = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.ReleaseService/ListReleases", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: publicReqBody,
    }),
    env,
    ctx,
  );
  assert.equal(r2.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(originCalls, 1);
  assert.equal(
    new TextDecoder().decode(decodeGrpcWebUnary(new Uint8Array(await r2.arrayBuffer()), r2.headers).message),
    "release-payload-1",
  );

  // 3. Authenticated request bypasses public cache.
  const rAuth = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.ReleaseService/ListReleases", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer user-tok" },
      body: publicReqBody,
    }),
    env,
    ctx,
  );
  assert.equal(rAuth.headers.get("X-Gitslice-Cache"), "BYPASS");
  assert.equal(originCalls, 2);

  // 4. include_drafts=true bypasses public cache even without Authorization.
  const draftReqBody = encodeGrpcWebFrame(
    encodeListReleasesRequest({ slice: { account: "gitslice", slice: "cli" }, includeDrafts: true, limit: 10 }),
  );
  const rDraft = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.ReleaseService/ListReleases", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: draftReqBody,
    }),
    env,
    ctx,
  );
  assert.equal(rDraft.headers.get("X-Gitslice-Cache"), "BYPASS");
  assert.equal(originCalls, 3);
});

test("gRPC edge auth hygiene, rate limiting, per-method route overrides, and zstd compression bypass", async () => {
  const nowMs = Date.UTC(2026, 11, 25, 18, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const { ctx } = makeCtx();
  const seenOrigins: string[] = [];

  const handler = createEdgeCacheHandler({
    nowMs: () => nowMs,
    fetchImpl: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenOrigins.push(url);
      return new Response(encodeGrpcWebTrailers(GRPC_STATUS_OK), {
        status: 200,
        headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      });
    },
  });

  const env: Env = {
    ORIGIN_URL: "https://api.gitslice.io",
    SECRETS_KEY: SECRET,
    ENABLE_GRPC_PASSTHROUGH: "true",
    GRPC_ROUTE_OVERRIDES: JSON.stringify({
      "/gitslice.core.v1.CodeIntelService/": "https://codeintel.internal",
      "/gitslice.core.v1.RepositoryService/SearchCode": "https://search.internal",
    }),
  };

  // 1. Malformed empty Bearer header rejected at edge without calling origin.
  const rBadAuth = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.RepositoryService/GetRef", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer   " },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    env,
    ctx,
  );
  assert.equal(
    decodeGrpcWebUnary(new Uint8Array(await rBadAuth.arrayBuffer()), rBadAuth.headers).trailers.status,
    GRPC_STATUS_UNAUTHENTICATED,
  );
  assert.equal(seenOrigins.length, 0);

  // 2. Rate limiter rejection returns RESOURCE_EXHAUSTED without calling origin.
  const rLimited = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.RepositoryService/GetRef", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, "CF-Connecting-IP": "1.2.3.4" },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    {
      ...env,
      GRPC_RATE_LIMITER: {
        async limit({ key }) {
          assert.equal(key, "1.2.3.4:gitslice.core.v1.RepositoryService");
          return { success: false };
        },
      },
    },
    ctx,
  );
  assert.equal(
    decodeGrpcWebUnary(new Uint8Array(await rLimited.arrayBuffer()), rLimited.headers).trailers.status,
    GRPC_STATUS_RESOURCE_EXHAUSTED,
  );
  assert.equal(seenOrigins.length, 0);

  // 3. Service prefix & exact method route overrides direct traffic to alternate origins.
  await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.CodeIntelService/SearchSymbols", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer ok" },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    env,
    ctx,
  );
  await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.RepositoryService/SearchCode", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer ok" },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    env,
    ctx,
  );
  assert.deepEqual(seenOrigins, [
    "https://codeintel.internal/gitslice.core.v1.CodeIntelService/SearchSymbols",
    "https://search.internal/gitslice.core.v1.RepositoryService/SearchCode",
  ]);

  // 4. Compressed (zstd) BlobService/ReadBlobs cleanly bypasses edge decoding to origin.
  const tok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "gitslice",
    slc: "cli",
    sid: "slc_cli",
    kind: "blobs",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const rZstd = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.BlobService/ReadBlobs", {
      method: "POST",
      headers: {
        "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE,
        "grpc-encoding": "zstd",
        Authorization: `Bearer ${tok}`,
      },
      body: encodeGrpcWebFrame(new Uint8Array([1, 2, 3]), 0x01),
    }),
    env,
    ctx,
  );
  assert.equal(rZstd.headers.get("X-Gitslice-Cache"), "BYPASS");
  assert.equal(seenOrigins.length, 3);
  assert.equal(seenOrigins[2], "https://api.gitslice.io/gitslice.core.v1.BlobService/ReadBlobs");
});

test("gRPC public ReleaseService/ListReleases caches unauthenticated non-draft reads and bypasses auth/drafts", async () => {
  const cache = new MemoryCache();
  const { ctx, drain } = makeCtx();
  let originCalls = 0;

  const handler = createEdgeCacheHandler({
    cache,
    fetchImpl: async () => {
      originCalls++;
      const payload = new TextEncoder().encode(`release-payload-${originCalls}`);
      return new Response(concatBytes(encodeGrpcWebFrame(payload), encodeGrpcWebTrailers(GRPC_STATUS_OK)), {
        status: 200,
        headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      });
    },
  });

  const env: Env = {
    ORIGIN_URL: "https://api.gitslice.io",
    ENABLE_GRPC_PASSTHROUGH: "true",
    GRPC_PUBLIC_CACHE_TTL_SEC: "60",
  };
  const publicReqBody = encodeGrpcWebFrame(
    encodeListReleasesRequest({ slice: { account: "gitslice", slice: "cli" }, includeDrafts: false, limit: 10 }),
  );

  // 1. First public call -> MISS + cached at edge.
  const r1 = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.ReleaseService/ListReleases", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: publicReqBody,
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(r1.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(originCalls, 1);

  // 2. Second identical public call -> HIT from edge cache, zero origin call.
  const r2 = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.ReleaseService/ListReleases", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: publicReqBody,
    }),
    env,
    ctx,
  );
  assert.equal(r2.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(originCalls, 1);
  assert.equal(
    new TextDecoder().decode(decodeGrpcWebUnary(new Uint8Array(await r2.arrayBuffer()), r2.headers).message),
    "release-payload-1",
  );

  // 3. Authenticated request bypasses public cache.
  const rAuth = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.ReleaseService/ListReleases", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer user-tok" },
      body: publicReqBody,
    }),
    env,
    ctx,
  );
  assert.equal(rAuth.headers.get("X-Gitslice-Cache"), "BYPASS");
  assert.equal(originCalls, 2);

  // 4. include_drafts=true bypasses public cache even without Authorization.
  const draftReqBody = encodeGrpcWebFrame(
    encodeListReleasesRequest({ slice: { account: "gitslice", slice: "cli" }, includeDrafts: true, limit: 10 }),
  );
  const rDraft = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.ReleaseService/ListReleases", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: draftReqBody,
    }),
    env,
    ctx,
  );
  assert.equal(rDraft.headers.get("X-Gitslice-Cache"), "BYPASS");
  assert.equal(originCalls, 3);
});

test("gRPC edge auth hygiene, rate limiting, per-method route overrides, and zstd compression bypass", async () => {
  const nowMs = Date.UTC(2026, 11, 25, 18, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const { ctx } = makeCtx();
  const seenOrigins: string[] = [];

  const handler = createEdgeCacheHandler({
    nowMs: () => nowMs,
    fetchImpl: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenOrigins.push(url);
      return new Response(encodeGrpcWebTrailers(GRPC_STATUS_OK), {
        status: 200,
        headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      });
    },
  });

  const env: Env = {
    ORIGIN_URL: "https://api.gitslice.io",
    SECRETS_KEY: SECRET,
    ENABLE_GRPC_PASSTHROUGH: "true",
    GRPC_ROUTE_OVERRIDES: JSON.stringify({
      "/gitslice.core.v1.CodeIntelService/": "https://codeintel.internal",
      "/gitslice.core.v1.RepositoryService/SearchCode": "https://search.internal",
    }),
  };

  // 1. Malformed empty Bearer header rejected at edge without calling origin.
  const rBadAuth = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.RepositoryService/GetRef", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer   " },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    env,
    ctx,
  );
  assert.equal(
    decodeGrpcWebUnary(new Uint8Array(await rBadAuth.arrayBuffer()), rBadAuth.headers).trailers.status,
    GRPC_STATUS_UNAUTHENTICATED,
  );
  assert.equal(seenOrigins.length, 0);

  // 2. Rate limiter rejection returns RESOURCE_EXHAUSTED without calling origin.
  const rLimited = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.RepositoryService/GetRef", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, "CF-Connecting-IP": "1.2.3.4" },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    {
      ...env,
      GRPC_RATE_LIMITER: {
        async limit({ key }) {
          assert.equal(key, "1.2.3.4:gitslice.core.v1.RepositoryService");
          return { success: false };
        },
      },
    },
    ctx,
  );
  assert.equal(
    decodeGrpcWebUnary(new Uint8Array(await rLimited.arrayBuffer()), rLimited.headers).trailers.status,
    GRPC_STATUS_RESOURCE_EXHAUSTED,
  );
  assert.equal(seenOrigins.length, 0);

  // 3. Service prefix & exact method route overrides direct traffic to alternate origins.
  await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.CodeIntelService/SearchSymbols", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer ok" },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    env,
    ctx,
  );
  await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.RepositoryService/SearchCode", {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer ok" },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    env,
    ctx,
  );
  assert.deepEqual(seenOrigins, [
    "https://codeintel.internal/gitslice.core.v1.CodeIntelService/SearchSymbols",
    "https://search.internal/gitslice.core.v1.RepositoryService/SearchCode",
  ]);

  // 4. Compressed (zstd) BlobService/ReadBlobs cleanly bypasses edge decoding to origin.
  const tok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "gitslice",
    slc: "cli",
    sid: "slc_cli",
    kind: "blobs",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const rZstd = await handler.fetch(
    new Request("https://api.gitslice.io/gitslice.core.v1.BlobService/ReadBlobs", {
      method: "POST",
      headers: {
        "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE,
        "grpc-encoding": "zstd",
        Authorization: `Bearer ${tok}`,
      },
      body: encodeGrpcWebFrame(new Uint8Array([1, 2, 3]), 0x01),
    }),
    env,
    ctx,
  );
  assert.equal(rZstd.headers.get("X-Gitslice-Cache"), "BYPASS");
  assert.equal(seenOrigins.length, 3);
  assert.equal(seenOrigins[2], "https://api.gitslice.io/gitslice.core.v1.BlobService/ReadBlobs");
});
