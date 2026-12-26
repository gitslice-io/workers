import assert from "node:assert/strict";
import test from "node:test";
import {
  Code,
  GRPC_GET_RELEASE_PATH,
  GRPC_LIST_RELEASES_PATH,
  GRPC_RESOLVE_SLICE_PATH,
  GRPC_STATUS_OK,
  GRPC_WEB_PROTO_CONTENT_TYPE,
  ListReleasesRequestSchema,
  concatBytes,
  create,
  decodeGrpcWebUnary,
  encodeGrpcWebFrame,
  encodeGrpcWebTrailers,
  grpcMethodPath,
  grpcServicePrefix,
  toBinary,
} from "../src/grpc.ts";
import { BlobService } from "../src/gen/proto/core/v1/blob_pb.ts";
import { CodeIntelService } from "../src/gen/proto/core/v1/codeintel_pb.ts";
import { SliceRefSchema } from "../src/gen/proto/core/v1/common_pb.ts";
import { GetReleaseRequestSchema } from "../src/gen/proto/core/v1/release_pb.ts";
import { RepositoryService } from "../src/gen/proto/core/v1/repository_pb.ts";
import { RunnerService } from "../src/gen/proto/core/v1/runner_pb.ts";
import { ResolveSliceRequestSchema } from "../src/gen/proto/core/v1/slice_pb.ts";
import {
  createEdgeCacheHandler,
  type EdgeCacheLike,
  type Env,
  type ExecutionContextLike,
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

const SECRET = "shared-master-secret-key";

test("non-cached gRPC RPCs fail closed by default and passthrough via cf.grpcWeb='convert' when ENABLE_GRPC_PASSTHROUGH='true'", async () => {
  const { ctx } = makeCtx();
  const proxied: Array<{ url: string; cf: unknown; auth: string | null }> = [];
  const runnerConnectPath = grpcMethodPath(RunnerService.method.connect);
  const readBlobsPath = grpcMethodPath(BlobService.method.readBlobs);

  const handler = createEdgeCacheHandler({
    fetchImpl: async (input, init) => {
      proxied.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        cf: (init as { cf?: unknown } | undefined)?.cf,
        auth: new Headers(init?.headers).get("authorization"),
      });
      return new Response(encodeGrpcWebTrailers(GRPC_STATUS_OK), {
        status: 200,
        headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      });
    },
  });

  // Disabled by default -> UNIMPLEMENTED for both RunnerService and BlobService, never calls origin.
  for (const path of [runnerConnectPath, readBlobsPath]) {
    const disabledResp = await handler.fetch(
      new Request(`https://objects.gitslice.io${path}`, {
        method: "POST",
        headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer regular-api-key" },
        body: encodeGrpcWebFrame(new Uint8Array(0)),
      }),
      { ORIGIN_URL: "https://api.gitslice.io", SECRETS_KEY: SECRET },
      ctx,
    );
    assert.equal(
      decodeGrpcWebUnary(new Uint8Array(await disabledResp.arrayBuffer()), disabledResp.headers).trailers.status,
      Code.Unimplemented,
    );
  }
  assert.equal(proxied.length, 0);

  // Enabled -> transparently proxies to origin with cf.grpcWeb='convert'.
  const enabledResp = await handler.fetch(
    new Request(`https://api.gitslice.io${runnerConnectPath}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer regular-api-key" },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    { ORIGIN_URL: "https://origin.gitslice.internal", SECRETS_KEY: SECRET, ENABLE_GRPC_PASSTHROUGH: "true" },
    ctx,
  );
  assert.equal(enabledResp.status, 200);
  assert.equal(enabledResp.headers.get("X-Gitslice-Cache"), "BYPASS");
  assert.equal(enabledResp.headers.get("Content-Length"), null);
  assert.deepEqual(proxied, [
    {
      url: `https://origin.gitslice.internal${runnerConnectPath}`,
      cf: { grpcWeb: "convert" },
      auth: "Bearer regular-api-key",
    },
  ]);
});

test("gRPC public ReleaseService/{GetRelease,ListReleases} caches unauthenticated non-draft reads and bypasses auth/drafts", async () => {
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
    toBinary(
      ListReleasesRequestSchema,
      create(ListReleasesRequestSchema, {
        slice: create(SliceRefSchema, { account: "gitslice", slice: "cli" }),
        includeDrafts: false,
        limit: 10,
      }),
    ),
  );

  // 1. First public ListReleases call -> MISS + cached at edge (streaming response, no Content-Length).
  const r1 = await handler.fetch(
    new Request(`https://api.gitslice.io${GRPC_LIST_RELEASES_PATH}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: publicReqBody,
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(r1.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(r1.headers.get("Content-Length"), null);
  assert.equal(r1.headers.get("Cache-Control"), "no-store");
  assert.equal(originCalls, 1);

  // 2. Second identical public call -> HIT from edge cache, zero origin call.
  const r2 = await handler.fetch(
    new Request(`https://api.gitslice.io${GRPC_LIST_RELEASES_PATH}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: publicReqBody,
    }),
    env,
    ctx,
  );
  assert.equal(r2.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(r2.headers.get("Content-Length"), null);
  assert.equal(r2.headers.get("Cache-Control"), "no-store");
  assert.equal(originCalls, 1);
  assert.equal(
    new TextDecoder().decode(decodeGrpcWebUnary(new Uint8Array(await r2.arrayBuffer()), r2.headers).message),
    "release-payload-1",
  );

  // 3. Public GetRelease also caches cleanly.
  const getReleaseBody = encodeGrpcWebFrame(
    toBinary(
      GetReleaseRequestSchema,
      create(GetReleaseRequestSchema, {
        slice: create(SliceRefSchema, { account: "gitslice", slice: "cli" }),
        tagName: "v0.4.81",
      }),
    ),
  );
  const g1 = await handler.fetch(
    new Request(`https://api.gitslice.io${GRPC_GET_RELEASE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: getReleaseBody,
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(g1.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(originCalls, 2);

  const g2 = await handler.fetch(
    new Request(`https://api.gitslice.io${GRPC_GET_RELEASE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: getReleaseBody,
    }),
    env,
    ctx,
  );
  assert.equal(g2.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(originCalls, 2);

  // 4. Authenticated request bypasses public cache.
  const rAuth = await handler.fetch(
    new Request(`https://api.gitslice.io${GRPC_LIST_RELEASES_PATH}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer user-tok" },
      body: publicReqBody,
    }),
    env,
    ctx,
  );
  assert.equal(rAuth.headers.get("X-Gitslice-Cache"), "BYPASS");
  assert.equal(originCalls, 3);

  // 5. include_drafts=true bypasses public cache even without Authorization.
  const draftReqBody = encodeGrpcWebFrame(
    toBinary(
      ListReleasesRequestSchema,
      create(ListReleasesRequestSchema, {
        slice: create(SliceRefSchema, { account: "gitslice", slice: "cli" }),
        includeDrafts: true,
        limit: 10,
      }),
    ),
  );
  const rDraft = await handler.fetch(
    new Request(`https://api.gitslice.io${GRPC_LIST_RELEASES_PATH}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: draftReqBody,
    }),
    env,
    ctx,
  );
  assert.equal(rDraft.headers.get("X-Gitslice-Cache"), "BYPASS");
  assert.equal(originCalls, 4);

  // 6. Unauthenticated public SliceService/ResolveSlice caches (MISS -> HIT) and bypasses when authenticated.
  const resolveBody = encodeGrpcWebFrame(
    toBinary(
      ResolveSliceRequestSchema,
      create(ResolveSliceRequestSchema, {
        ref: create(SliceRefSchema, { account: "gitslice", slice: "gitslice" }),
      }),
    ),
  );
  const s1 = await handler.fetch(
    new Request(`https://api.gitslice.io${GRPC_RESOLVE_SLICE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: resolveBody,
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(s1.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(originCalls, 5);

  const s2 = await handler.fetch(
    new Request(`https://api.gitslice.io${GRPC_RESOLVE_SLICE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      body: resolveBody,
    }),
    env,
    ctx,
  );
  assert.equal(s2.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(originCalls, 5);

  const sAuth = await handler.fetch(
    new Request(`https://api.gitslice.io${GRPC_RESOLVE_SLICE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer user-tok" },
      body: resolveBody,
    }),
    env,
    ctx,
  );
  assert.equal(sAuth.headers.get("X-Gitslice-Cache"), "BYPASS");
  assert.equal(originCalls, 6);
});

test("gRPC edge auth hygiene, rate limiting, per-method route overrides, and zstd compression bypass", async () => {
  const { ctx } = makeCtx();
  const seenOrigins: string[] = [];

  const codeIntelPrefix = grpcServicePrefix(CodeIntelService);
  const searchSymbolsPath = grpcMethodPath(CodeIntelService.method.searchSymbols);
  const searchCodePath = grpcMethodPath(RepositoryService.method.searchCode);
  const getRefPath = grpcMethodPath(RepositoryService.method.getRef);

  const handler = createEdgeCacheHandler({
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
      [codeIntelPrefix]: "https://codeintel.internal",
      [searchCodePath]: "https://search.internal",
    }),
  };

  // 1. Malformed empty Bearer header rejected at edge without calling origin.
  const rBadAuth = await handler.fetch(
    new Request(`https://api.gitslice.io${getRefPath}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer   " },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    env,
    ctx,
  );
  assert.equal(
    decodeGrpcWebUnary(new Uint8Array(await rBadAuth.arrayBuffer()), rBadAuth.headers).trailers.status,
    Code.Unauthenticated,
  );
  assert.equal(seenOrigins.length, 0);

  // 2. Rate limiter rejection returns RESOURCE_EXHAUSTED without calling origin.
  const rLimited = await handler.fetch(
    new Request(`https://api.gitslice.io${getRefPath}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, "CF-Connecting-IP": "1.2.3.4" },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    {
      ...env,
      GRPC_RATE_LIMITER: {
        async limit({ key }) {
          assert.equal(key, `1.2.3.4:${RepositoryService.typeName}`);
          return { success: false };
        },
      },
    },
    ctx,
  );
  assert.equal(
    decodeGrpcWebUnary(new Uint8Array(await rLimited.arrayBuffer()), rLimited.headers).trailers.status,
    Code.ResourceExhausted,
  );
  assert.equal(seenOrigins.length, 0);

  // 3. Service prefix & exact method route overrides direct traffic to alternate origins.
  await handler.fetch(
    new Request(`https://api.gitslice.io${searchSymbolsPath}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer ok" },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    env,
    ctx,
  );
  await handler.fetch(
    new Request(`https://api.gitslice.io${searchCodePath}`, {
      method: "POST",
      headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE, Authorization: "Bearer ok" },
      body: encodeGrpcWebFrame(new Uint8Array(0)),
    }),
    env,
    ctx,
  );
  assert.deepEqual(seenOrigins, [
    `https://codeintel.internal${searchSymbolsPath}`,
    `https://search.internal${searchCodePath}`,
  ]);

  // 4. Compressed (zstd) public ReleaseService request cleanly bypasses edge decoding to origin.
  const rZstd = await handler.fetch(
    new Request(`https://api.gitslice.io${GRPC_LIST_RELEASES_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE,
        "grpc-encoding": "zstd",
      },
      body: encodeGrpcWebFrame(new Uint8Array([1, 2, 3]), 0x01),
    }),
    env,
    ctx,
  );
  assert.equal(rZstd.headers.get("X-Gitslice-Cache"), "BYPASS");
  assert.equal(seenOrigins.length, 3);
  assert.equal(seenOrigins[2], `https://api.gitslice.io${GRPC_LIST_RELEASES_PATH}`);
});
