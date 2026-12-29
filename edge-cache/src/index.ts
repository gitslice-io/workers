// Gitslice Edge Cache Gateway (Cloudflare Worker).
//
// Thin entrypoint router & public API barrel. Immutable object reads live in
// `./objects.ts` (backed by HMAC read capability verification in `./token.ts`),
// while native gRPC-Web edge middleware lives in `./grpc_proxy.ts` + `./grpc.ts`.
// Immutable blob/tree caching stays strictly on HTTP `/v1/objects/*` so there
// is a single cached object data plane with zero duplicated BlobService logic.

import { isGrpcWebContentType } from "./grpc.ts";
import { handleGrpcWebRequest } from "./grpc_proxy.ts";
import {
  handleObjectBatch,
  handleSingleObjectRead,
  handleTokenMint,
  jsonError,
} from "./objects.ts";
import type { Env, ExecutionContextLike, HandlerDeps } from "./types.ts";

export type {
  EdgeCacheLike,
  Env,
  ExecutionContextLike,
  HandlerDeps,
  R2BucketLike,
  R2ObjectBodyLike,
  RateLimiterLike,
} from "./types.ts";
export {
  deriveEdgeTokenKeyBytes,
  encodeBase64Url,
  isValidObjectID,
  mintReadToken,
  objectStorageKey,
  verifyReadToken,
  type EdgeObjectKind,
  type EdgeReadClaims,
  type TokenVerifyResult,
} from "./token.ts";

function originBaseURL(env: Env): string {
  return (env.ORIGIN_URL ?? "").trim().replace(/\/+$/g, "");
}

export function createEdgeCacheHandler(deps: HandlerDeps = {}) {
  const fetchFn = deps.fetchImpl ?? fetch;
  const nowFn = deps.nowMs ?? Date.now;

  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
      const url = new URL(request.url);
      const pathname = url.pathname;

      if (pathname === "/healthz") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return jsonError(405, "method not allowed");
        }
        return new Response(request.method === "HEAD" ? null : "ok\n", {
          status: 200,
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
      }

      const origin = originBaseURL(env);
      if (!origin) {
        return jsonError(503, "ORIGIN_URL is not configured");
      }

      // Native gRPC over Cloudflare Workers (Cloudflare converts inbound HTTP/2
      // `application/grpc` to `application/grpc-web+proto` before calling fetch()).
      if (
        request.method === "POST" &&
        pathname.startsWith("/gitslice.") &&
        isGrpcWebContentType(request.headers.get("Content-Type"))
      ) {
        return handleGrpcWebRequest(request, url, pathname, origin, env, ctx, deps, fetchFn);
      }

      // Token mint endpoint: pass straight through to origin with normal auth; never cache.
      if (pathname === "/v1/objects/token") {
        return handleTokenMint(request, origin, fetchFn);
      }

      // Batched fetch endpoints: verify token & kind at the edge, serve cached items
      // from caches.default, and fetch only misses from origin.
      if (pathname === "/v1/objects/blobs:batch" || pathname === "/v1/objects/trees:batch") {
        return handleObjectBatch(request, url, pathname, origin, env, ctx, deps, fetchFn, nowFn);
      }

      // Single immutable blob or tree read: GET / HEAD /v1/objects/{blobs|trees}/{id}
      if (pathname.startsWith("/v1/objects/blobs/")) {
        return handleSingleObjectRead(
          request,
          url,
          "blobs",
          pathname.slice("/v1/objects/blobs/".length),
          origin,
          env,
          ctx,
          deps,
          fetchFn,
          nowFn,
        );
      }
      if (pathname.startsWith("/v1/objects/trees/")) {
        return handleSingleObjectRead(
          request,
          url,
          "trees",
          pathname.slice("/v1/objects/trees/".length),
          origin,
          env,
          ctx,
          deps,
          fetchFn,
          nowFn,
        );
      }

      return jsonError(404, "not found");
    },
  };
}

export default createEdgeCacheHandler();
