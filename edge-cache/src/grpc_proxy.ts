// Native gRPC-Web edge middleware: auth header hygiene, optional rate limiting,
// opaque edge caching for unauthenticated public ReleaseService and
// SliceService reads, per-service/method route overrides, and transparent
// passthrough via Cloudflare's `cf: { grpcWeb: "convert" }`.

import {
  Code,
  GRPC_GET_RELEASE_PATH,
  GRPC_LIST_RELEASES_PATH,
  GRPC_RESOLVE_SLICE_PATH,
  GRPC_STATUS_OK,
  GRPC_WEB_PROTO_CONTENT_TYPE,
  ListReleasesRequestSchema,
  bytesToReadableStream,
  decodeGrpcWebUnary,
  fromBinary,
  grpcConvertInit,
  grpcWebErrorResponse,
  hasCompressedGrpcWebFrame,
  isCompressedGrpcEncoding,
  resolveGrpcUpstreamOrigin,
  sha256Hex,
  validateAuthorizationHeader,
} from "./grpc.ts";
import {
  defaultEdgeCache,
  type Env,
  type ExecutionContextLike,
  type HandlerDeps,
} from "./types.ts";

const textEncoder = new TextEncoder();

const DEFAULT_GRPC_PUBLIC_CACHE_TTL_SEC = 60;
const MAX_GRPC_PUBLIC_CACHE_TTL_SEC = 600;
const MAX_GRPC_PUBLIC_CACHE_RESP_BYTES = 2 * 1024 * 1024;

function parsePublicCacheTtlSec(raw: string | undefined): number {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return DEFAULT_GRPC_PUBLIC_CACHE_TTL_SEC;
  return Math.min(Number(trimmed), MAX_GRPC_PUBLIC_CACHE_TTL_SEC);
}

function grpcRateLimitKey(request: Request, pathname: string): string {
  const ip =
    request.headers.get("CF-Connecting-IP")?.trim() ||
    request.headers.get("X-Forwarded-For")?.split(",", 1)[0]?.trim() ||
    "unknown";
  const service = pathname.split("/", 3)[1] ?? "gitslice";
  return `${ip}:${service}`;
}

function buildGrpcProxyHeaders(request: Request): Headers {
  const headers = new Headers();
  const forwardNames = [
    "authorization",
    "content-type",
    "accept",
    "grpc-timeout",
    "grpc-encoding",
    "grpc-accept-encoding",
    "x-gitslice-edge-token",
    "x-gitslice-priority",
    "user-agent",
  ];
  for (const name of forwardNames) {
    const val = request.headers.get(name);
    if (val) headers.set(name, val);
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", GRPC_WEB_PROTO_CONTENT_TYPE);
  }
  return headers;
}

async function proxyGrpcWebToOrigin(
  request: Request,
  pathname: string,
  origin: string,
  fetchFn: typeof fetch,
  extraResponseHeaders?: Record<string, string>,
): Promise<Response> {
  const upstreamHeaders = buildGrpcProxyHeaders(request);
  const resp = await fetchFn(
    `${origin}${pathname}`,
    grpcConvertInit({
      method: "POST",
      headers: upstreamHeaders,
      body: request.body,
      duplex: "half",
    }),
  );
  const outHeaders = new Headers(resp.headers);
  outHeaders.delete("Content-Length");
  outHeaders.set("Cache-Control", "no-store");
  if (extraResponseHeaders) {
    for (const [k, v] of Object.entries(extraResponseHeaders)) {
      outHeaders.set(k, v);
    }
  }
  return new Response(resp.body, { status: resp.status, headers: outHeaders });
}

export async function handleGrpcWebRequest(
  request: Request,
  url: URL,
  pathname: string,
  origin: string,
  env: Env,
  ctx: ExecutionContextLike,
  deps: HandlerDeps,
  fetchFn: typeof fetch,
): Promise<Response> {
  // 1. Edge auth header hygiene check before touching rate limits or origin.
  const authCheck = validateAuthorizationHeader(request.headers.get("Authorization"));
  if (!authCheck.ok) {
    return grpcWebErrorResponse(Code.Unauthenticated, authCheck.reason);
  }

  // 2. Optional Cloudflare Rate Limiting binding at the edge.
  if (env.GRPC_RATE_LIMITER) {
    const decision = await env.GRPC_RATE_LIMITER.limit({ key: grpcRateLimitKey(request, pathname) });
    if (!decision.success) {
      return grpcWebErrorResponse(Code.ResourceExhausted, "rate limit exceeded");
    }
  }

  const allowPassthrough = env.ENABLE_GRPC_PASSTHROUGH === "true";
  const targetOrigin = resolveGrpcUpstreamOrigin(pathname, origin, env.GRPC_ROUTE_OVERRIDES);
  const isPublicCacheableRead =
    pathname === GRPC_GET_RELEASE_PATH ||
    pathname === GRPC_LIST_RELEASES_PATH ||
    pathname === GRPC_RESOLVE_SLICE_PATH;
  const hasAuth =
    Boolean(request.headers.get("Authorization")?.trim()) ||
    Boolean(request.headers.get("X-Gitslice-Edge-Token")?.trim());

  // 3. Opaque edge caching for unauthenticated public reads
  //    (ReleaseService/{GetRelease,ListReleases} and SliceService/ResolveSlice).
  if (isPublicCacheableRead) {
    const publicTtlSec = parsePublicCacheTtlSec(env.GRPC_PUBLIC_CACHE_TTL_SEC);
    const cache = deps.cache ?? defaultEdgeCache();
    if (!hasAuth && publicTtlSec > 0 && !isCompressedGrpcEncoding(request.headers)) {
      const rawReqBody = new Uint8Array(await request.arrayBuffer());
      if (!hasCompressedGrpcWebFrame(rawReqBody)) {
        let canCache = true;
        let reqMsg: Uint8Array = new Uint8Array(0);
        try {
          reqMsg = decodeGrpcWebUnary(rawReqBody).message;
          if (pathname === GRPC_LIST_RELEASES_PATH && fromBinary(ListReleasesRequestSchema, reqMsg).includeDrafts) {
            canCache = false;
          }
        } catch {
          canCache = false;
        }
        if (canCache) {
          const digest = await sha256Hex(
            new Uint8Array([...textEncoder.encode(`${pathname}\0`), ...reqMsg]),
          );
          const cacheKey = new Request(
            `${url.origin}/__edge-cache/grpc-public${pathname}/${digest}`,
            { method: "GET" },
          );
          if (cache) {
            let cached: Response | undefined;
            try {
              cached = await cache.match(cacheKey);
            } catch (err) {
              console.warn(`[edge-cache] cache.match failed for ${cacheKey.url}:`, err);
            }
            if (cached && cached.status === 200) {
              const cachedBytes = new Uint8Array(await cached.arrayBuffer());
              const hitHeaders = new Headers({
                "Content-Type": cached.headers.get("Content-Type") || GRPC_WEB_PROTO_CONTENT_TYPE,
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "X-Gitslice-Cache": "HIT",
              });
              return new Response(bytesToReadableStream(cachedBytes), { status: 200, headers: hitHeaders });
            }
          }
          const upstreamHeaders = buildGrpcProxyHeaders(request);
          const upstreamResp = await fetchFn(
            `${targetOrigin}${pathname}`,
            grpcConvertInit({
              method: "POST",
              headers: upstreamHeaders,
              body: rawReqBody,
            }),
          );
          const respBytes = new Uint8Array(await upstreamResp.arrayBuffer());
          let okToCache = false;
          if (
            cache &&
            upstreamResp.status === 200 &&
            respBytes.byteLength <= MAX_GRPC_PUBLIC_CACHE_RESP_BYTES &&
            !isCompressedGrpcEncoding(upstreamResp.headers)
          ) {
            try {
              const decoded = decodeGrpcWebUnary(respBytes, upstreamResp.headers);
              okToCache = decoded.trailers.status === GRPC_STATUS_OK;
            } catch {
              okToCache = false;
            }
          }
          const outHeaders = new Headers(upstreamResp.headers);
          outHeaders.delete("Content-Length");
          outHeaders.set("Cache-Control", "no-store");
          outHeaders.set("X-Gitslice-Cache", "MISS");
          if (okToCache && cache) {
            const cacheHeaders = new Headers({
              "Content-Type": upstreamResp.headers.get("Content-Type") || GRPC_WEB_PROTO_CONTENT_TYPE,
              "Cache-Control": `public, max-age=${publicTtlSec}`,
              "X-Content-Type-Options": "nosniff",
            });
            ctx.waitUntil(
              cache
                .put(cacheKey, new Response(respBytes.slice(0), { status: 200, headers: cacheHeaders }))
                .catch((err) => {
                  console.warn(`[edge-cache] cache.put failed for ${cacheKey.url}:`, err);
                }),
            );
          }
          return new Response(bytesToReadableStream(respBytes), { status: upstreamResp.status, headers: outHeaders });
        }
      }
      if (allowPassthrough) {
        const upstreamHeaders = buildGrpcProxyHeaders(request);
        const resp = await fetchFn(
          `${targetOrigin}${pathname}`,
          grpcConvertInit({ method: "POST", headers: upstreamHeaders, body: rawReqBody }),
        );
        const outHeaders = new Headers(resp.headers);
        outHeaders.delete("Content-Length");
        outHeaders.set("Cache-Control", "no-store");
        outHeaders.set("X-Gitslice-Cache", "BYPASS");
        return new Response(resp.body, { status: resp.status, headers: outHeaders });
      }
      return grpcWebErrorResponse(Code.Unimplemented, "gRPC passthrough is not enabled on this gateway");
    }
    if (allowPassthrough) {
      return proxyGrpcWebToOrigin(request, pathname, targetOrigin, fetchFn, { "X-Gitslice-Cache": "BYPASS" });
    }
    return grpcWebErrorResponse(Code.Unimplemented, "gRPC passthrough is not enabled on this gateway");
  }

  // 4. All other gRPC RPCs transparently proxy when passthrough is enabled, or fail closed.
  if (allowPassthrough) {
    return proxyGrpcWebToOrigin(request, pathname, targetOrigin, fetchFn, { "X-Gitslice-Cache": "BYPASS" });
  }
  return grpcWebErrorResponse(Code.Unimplemented, "gRPC passthrough is not enabled on this gateway");
}
