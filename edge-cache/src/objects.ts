// HTTP `/v1/objects/*` data plane for immutable content-addressed blobs & trees.
//
// Serves authorized reads from Cloudflare's slice-scoped edge cache
// (caches.default), direct R2 reads when pre-allowlisted, or origin fallback
// with streaming tee() cache population.

import {
  claimsAllowKind,
  claimsAllowObjectID,
  extractCapabilityToken,
  isValidObjectID,
  objectStorageKey,
  verifyReadToken,
} from "./token.ts";
import {
  defaultEdgeCache,
  type Env,
  type ExecutionContextLike,
  type HandlerDeps,
} from "./types.ts";

// Internal Cache-Control used strictly when storing into the worker's
// synthetic, verified-slice-ID-scoped caches.default key. Client-facing
// responses always emit CLIENT_IMMUTABLE_CACHE_CONTROL + CLIENT_VARY_HEADER so
// shared external proxies never cache authenticated objects across callers.
const INTERNAL_CACHE_CONTROL = "public, max-age=31536000, immutable";
const CLIENT_IMMUTABLE_CACHE_CONTROL = "private, max-age=31536000, immutable";
const CLIENT_VARY_HEADER = "Authorization, X-Gitslice-Edge-Token, Accept-Encoding";

export function jsonError(status: number, message: string, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify({ error: message }), { status, headers });
}

function etagMatches(headerValue: string | null, etag: string): boolean {
  if (!headerValue) return false;
  return headerValue
    .split(",")
    .map((s) => s.trim())
    .some((c) => c === "*" || c === etag || c === `W/${etag}`);
}

export async function handleTokenMint(
  request: Request,
  origin: string,
  fetchFn: typeof fetch,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonError(405, "method not allowed");
  }
  const upstreamHeaders = new Headers();
  const auth = request.headers.get("Authorization");
  if (auth) upstreamHeaders.set("Authorization", auth);
  upstreamHeaders.set("Content-Type", request.headers.get("Content-Type") || "application/json");
  const resp = await fetchFn(`${origin}/v1/objects/token`, {
    method: "POST",
    headers: upstreamHeaders,
    body: request.body,
  });
  const outHeaders = new Headers(resp.headers);
  outHeaders.set("Cache-Control", "no-store");
  return new Response(resp.body, { status: resp.status, headers: outHeaders });
}

export async function handleObjectBatch(
  request: Request,
  pathname: string,
  origin: string,
  env: Env,
  fetchFn: typeof fetch,
  nowFn: () => number,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonError(405, "method not allowed");
  }
  const kind: "blobs" | "trees" = pathname.includes("/blobs:") ? "blobs" : "trees";
  const token = extractCapabilityToken(request);
  const verified = await verifyReadToken(env, token, nowFn());
  if (!verified.ok) {
    return jsonError(
      verified.status,
      verified.reason,
      verified.status === 401 ? { "WWW-Authenticate": 'Bearer realm="gitslice-edge"' } : undefined,
    );
  }
  if (!claimsAllowKind(verified.claims, kind)) {
    return jsonError(403, "token scope does not allow this object kind");
  }
  const upstreamHeaders = new Headers();
  upstreamHeaders.set("Authorization", `Bearer ${token}`);
  upstreamHeaders.set("Content-Type", request.headers.get("Content-Type") || "application/json");
  const accept = request.headers.get("Accept");
  if (accept) upstreamHeaders.set("Accept", accept);
  const acceptEncoding = request.headers.get("Accept-Encoding");
  if (acceptEncoding) upstreamHeaders.set("Accept-Encoding", acceptEncoding);

  return fetchFn(`${origin}${pathname}`, {
    method: "POST",
    headers: upstreamHeaders,
    body: request.body,
  });
}

export async function handleSingleObjectRead(
  request: Request,
  url: URL,
  kind: "blobs" | "trees",
  objectID: string,
  origin: string,
  env: Env,
  ctx: ExecutionContextLike,
  deps: HandlerDeps,
  fetchFn: typeof fetch,
  nowFn: () => number,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonError(405, "method not allowed");
  }
  if (!isValidObjectID(objectID)) {
    return jsonError(400, "object id must have format sha256:<64-hex>");
  }

  const token = extractCapabilityToken(request);
  const verified = await verifyReadToken(env, token, nowFn());
  if (!verified.ok) {
    return jsonError(
      verified.status,
      verified.reason,
      verified.status === 401 ? { "WWW-Authenticate": 'Bearer realm="gitslice-edge"' } : undefined,
    );
  }
  const claims = verified.claims;
  if (!claimsAllowKind(claims, kind) || !claimsAllowObjectID(claims, objectID)) {
    return jsonError(403, "object is not accessible with this token");
  }

  const etag = `"${objectID}"`;
  const wantsRedirect =
    url.searchParams.get("redirect") === "1" || url.searchParams.get("redirect") === "true";

  // Scope edge cache key by verified SliceID so private objects cached for
  // one slice can never be served to a token minted for a different slice.
  const cacheKey = new Request(
    `https://edge-cache.gitslice.internal/v1/objects/${kind}/${encodeURIComponent(claims.sid)}/${objectID}`,
    { method: "GET" },
  );
  const cache = deps.cache ?? defaultEdgeCache();

  if (!wantsRedirect && cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      if (etagMatches(request.headers.get("If-None-Match"), etag)) {
        if (cached.body) ctx.waitUntil(cached.body.cancel());
        return new Response(null, {
          status: 304,
          headers: {
            "Cache-Control": CLIENT_IMMUTABLE_CACHE_CONTROL,
            ETag: etag,
            Vary: CLIENT_VARY_HEADER,
            "X-Gitslice-Cache": "HIT",
          },
        });
      }
      const hitHeaders = new Headers(cached.headers);
      hitHeaders.set("Cache-Control", CLIENT_IMMUTABLE_CACHE_CONTROL);
      hitHeaders.set("Vary", CLIENT_VARY_HEADER);
      hitHeaders.set("X-Gitslice-Cache", "HIT");
      if (request.method === "HEAD") {
        if (cached.body) ctx.waitUntil(cached.body.cancel());
        return new Response(null, { status: cached.status, headers: hitHeaders });
      }
      return new Response(cached.body, {
        status: cached.status,
        headers: hitHeaders,
      });
    }
  }

  // Direct R2 lookup is safe when origin pre-verified this exact object ID
  // into claims.objs, or when explicitly opted in for a single-tenant bucket.
  const explicitAllowlisted = Array.isArray(claims.objs) && claims.objs.includes(objectID);
  const allowDirectR2 =
    Boolean(env.OBJECTS_BUCKET) &&
    !wantsRedirect &&
    (explicitAllowlisted || env.ALLOW_DIRECT_R2_UNSCOPED === "true");

  if (allowDirectR2 && env.OBJECTS_BUCKET) {
    const r2Key = objectStorageKey(kind, objectID, env.OBJECTS_PREFIX ?? "");
    const obj = await env.OBJECTS_BUCKET.get(r2Key);
    if (obj) {
      const contentType =
        kind === "trees" ? "application/json; charset=utf-8" : "application/octet-stream";
      const cacheHeaders = new Headers({
        "Content-Type": contentType,
        "Cache-Control": INTERNAL_CACHE_CONTROL,
        ETag: etag,
        "Content-Length": String(obj.size),
        Vary: "Accept-Encoding",
        "X-Content-Type-Options": "nosniff",
      });
      const clientHeaders = new Headers({
        "Content-Type": contentType,
        "Cache-Control": CLIENT_IMMUTABLE_CACHE_CONTROL,
        ETag: etag,
        "Content-Length": String(obj.size),
        Vary: CLIENT_VARY_HEADER,
        "X-Content-Type-Options": "nosniff",
        "X-Gitslice-Cache": "R2",
      });
      if (etagMatches(request.headers.get("If-None-Match"), etag)) {
        if (obj.body instanceof ReadableStream) {
          ctx.waitUntil(obj.body.cancel());
        }
        return new Response(null, { status: 304, headers: clientHeaders });
      }
      const r2Resp = new Response(obj.body, { status: 200, headers: cacheHeaders });
      if (cache) {
        ctx.waitUntil(cache.put(cacheKey, r2Resp.clone()).catch(() => {}));
      }
      if (request.method === "HEAD") {
        if (r2Resp.body) {
          ctx.waitUntil(r2Resp.body.cancel());
        }
        return new Response(null, { status: 200, headers: clientHeaders });
      }
      return new Response(r2Resp.body, {
        status: 200,
        headers: clientHeaders,
      });
    }
    // R2 miss may indicate a packed object; fall through to origin.
  }

  // Cache miss (or redirect requested): fall back to origin server, which
  // enforces full slice-to-object ownership verification.
  const upstreamURL = `${origin}${url.pathname}${url.search}`;
  const upstreamHeaders = new Headers({
    Authorization: `Bearer ${token}`,
    // Fetch canonical uncompressed bytes for edge cache storage so cached
    // entries can serve any client Accept-Encoding safely.
    "Accept-Encoding": wantsRedirect ? request.headers.get("Accept-Encoding") || "identity" : "identity",
  });
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch && wantsRedirect) {
    upstreamHeaders.set("If-None-Match", ifNoneMatch);
  }

  const upstreamResp = await fetchFn(upstreamURL, {
    method: !wantsRedirect && cache ? "GET" : request.method,
    headers: upstreamHeaders,
    redirect: "manual",
  });

  const outHeaders = new Headers(upstreamResp.headers);
  outHeaders.set("X-Gitslice-Cache", "MISS");

  const upstreamCacheControl = (upstreamResp.headers.get("Cache-Control") ?? "").toLowerCase();
  const isImmutableCacheable =
    upstreamCacheControl.includes("immutable") &&
    !upstreamCacheControl.includes("no-store");

  if (
    !wantsRedirect &&
    cache &&
    upstreamResp.status === 200 &&
    !upstreamResp.headers.get("Content-Encoding") &&
    isImmutableCacheable
  ) {
    const contentType =
      upstreamResp.headers.get("Content-Type") ||
      (kind === "trees" ? "application/json; charset=utf-8" : "application/octet-stream");
    const cacheableHeaders = new Headers({
      "Content-Type": contentType,
      "Cache-Control": INTERNAL_CACHE_CONTROL,
      ETag: upstreamResp.headers.get("ETag") || etag,
      Vary: "Accept-Encoding",
      "X-Content-Type-Options": "nosniff",
    });
    outHeaders.set("Cache-Control", CLIENT_IMMUTABLE_CACHE_CONTROL);
    outHeaders.set("Vary", CLIENT_VARY_HEADER);
    const contentLength = upstreamResp.headers.get("Content-Length");
    if (contentLength) {
      cacheableHeaders.set("Content-Length", contentLength);
    }
    const [bodyForCache, bodyForClient] = upstreamResp.body
      ? upstreamResp.body.tee()
      : [null, null];
    ctx.waitUntil(
      cache
        .put(cacheKey, new Response(bodyForCache, { status: 200, headers: cacheableHeaders }))
        .catch(() => {}),
    );
    if (etagMatches(ifNoneMatch, etag)) {
      if (bodyForClient) ctx.waitUntil(bodyForClient.cancel());
      return new Response(null, {
        status: 304,
        headers: {
          "Cache-Control": CLIENT_IMMUTABLE_CACHE_CONTROL,
          ETag: etag,
          Vary: CLIENT_VARY_HEADER,
          "X-Gitslice-Cache": "MISS",
        },
      });
    }
    if (request.method === "HEAD") {
      if (bodyForClient) ctx.waitUntil(bodyForClient.cancel());
      return new Response(null, { status: 200, headers: outHeaders });
    }
    return new Response(bodyForClient, {
      status: 200,
      headers: outHeaders,
    });
  }
  if (upstreamResp.status === 200 && isImmutableCacheable) {
    outHeaders.set("Cache-Control", CLIENT_IMMUTABLE_CACHE_CONTROL);
    outHeaders.set("Vary", CLIENT_VARY_HEADER);
  }

  if (request.method === "HEAD") {
    if (upstreamResp.body) ctx.waitUntil(upstreamResp.body.cancel());
    return new Response(null, {
      status: upstreamResp.status,
      headers: outHeaders,
    });
  }
  return new Response(upstreamResp.body, {
    status: upstreamResp.status,
    headers: outHeaders,
  });
}
