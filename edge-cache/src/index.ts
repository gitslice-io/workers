// Gitslice Edge Cache Gateway (Cloudflare Worker).
//
// Verifies short-lived HMAC-SHA256 read capability tokens ("gse1.<payload>.<sig>")
// at the edge using WebCrypto, serves immutable content-addressed blobs & trees
// from Cloudflare's edge cache (caches.default) and an optional R2 bucket
// (OBJECTS_BUCKET), and falls back to ORIGIN_URL on miss.
//
// Also supports native gRPC over Cloudflare Workers (gRPC <-> gRPC-Web edge
// conversion): intercepts BlobService/{ReadBlobs,ReadBlobStream} for edge-cached
// / R2-backed blob reads and optionally proxies all other gRPC RPCs (including
// full-duplex bidirectional streaming) to ORIGIN_URL via `cf: { grpcWeb: "convert" }`.

import {
  BLOB_STREAM_CHUNK_BYTES,
  GRPC_STATUS_INVALID_ARGUMENT,
  GRPC_STATUS_NOT_FOUND,
  GRPC_STATUS_OK,
  GRPC_STATUS_PERMISSION_DENIED,
  GRPC_STATUS_RESOURCE_EXHAUSTED,
  GRPC_STATUS_UNAUTHENTICATED,
  GRPC_STATUS_UNAVAILABLE,
  GRPC_STATUS_UNIMPLEMENTED,
  GRPC_WEB_PROTO_CONTENT_TYPE,
  bytesToReadableStream,
  decodeGrpcWebUnary,
  decodeListReleasesRequest,
  decodeReadBlobStreamRequest,
  decodeReadBlobsRequest,
  encodeGrpcWebFrame,
  encodeGrpcWebTrailers,
  encodeReadBlobChunk,
  encodeReadBlobsResponse,
  grpcConvertInit,
  grpcWebErrorResponse,
  grpcWebUnaryResponse,
  hasCompressedGrpcWebFrame,
  isCompressedGrpcEncoding,
  isGrpcWebContentType,
  resolveGrpcUpstreamOrigin,
  sha256Hex,
  validateAuthorizationHeader,
  type RateLimiterLike,
  type ReadBlobsEntry,
  type SliceRef,
} from "./grpc.ts";

export type EdgeObjectKind = "all" | "blobs" | "trees";

export interface EdgeReadClaims {
  v: number;
  sub?: string;
  acct: string;
  slc?: string;
  sid: string;
  cid?: string;
  rtid?: string;
  kind: EdgeObjectKind;
  objs?: string[];
  iat: number;
  exp: number;
}

export interface R2ObjectBodyLike {
  body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array<ArrayBuffer> | string | null;
  size: number;
  etag?: string;
  httpEtag?: string;
  arrayBuffer?: () => Promise<ArrayBuffer>;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
}

export interface EdgeCacheLike {
  match(request: RequestInfo | URL): Promise<Response | undefined>;
  put(request: RequestInfo | URL, response: Response): Promise<void>;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  ORIGIN_URL: string;
  SECRETS_KEY?: string;
  EDGE_TOKEN_KEY_B64?: string;
  OBJECTS_BUCKET?: R2BucketLike;
  OBJECTS_PREFIX?: string;
  ALLOW_DIRECT_R2_UNSCOPED?: string;
  // When "true", transparently proxy non-intercepted /gitslice.* gRPC-Web
  // requests (and BlobService requests carrying standard non-gse1 bearer keys)
  // to ORIGIN_URL using Cloudflare's `cf: { grpcWeb: "convert" }`.
  ENABLE_GRPC_PASSTHROUGH?: string;
  // Optional JSON map of gRPC method or service prefix -> upstream origin URL
  // (e.g. '{"/gitslice.core.v1.CodeIntelService/":"https://codeintel.internal"}').
  GRPC_ROUTE_OVERRIDES?: string;
  // Edge cache TTL in seconds for unauthenticated public ReleaseService reads
  // (GetRelease / ListReleases with include_drafts=false). Default 60s; "0" disables.
  GRPC_PUBLIC_CACHE_TTL_SEC?: string;
  // Optional Cloudflare Workers Rate Limiting binding for gRPC edge protection.
  GRPC_RATE_LIMITER?: RateLimiterLike;
}

export interface HandlerDeps {
  cache?: EdgeCacheLike;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

const TOKEN_PREFIX = "gse1";
const TOKEN_KEY_DOMAIN = "gitslice edge read tokens v1";
const MAX_TOKEN_PAYLOAD_BYTES = 32 * 1024;
const MAX_TOKEN_TTL_SEC = 15 * 60;
const MAX_CLOCK_SKEW_SEC = 60;
const MAX_ALLOWED_OBJECTS = 256;
// Internal Cache-Control used strictly when storing into the worker's
// synthetic, verified-slice-ID-scoped caches.default key. Client-facing
// responses always emit CLIENT_IMMUTABLE_CACHE_CONTROL + CLIENT_VARY_HEADER so
// shared external proxies never cache authenticated objects across callers.
const INTERNAL_CACHE_CONTROL = "public, max-age=31536000, immutable";
const CLIENT_IMMUTABLE_CACHE_CONTROL = "private, max-age=31536000, immutable";
const CLIENT_VARY_HEADER = "Authorization, X-Gitslice-Edge-Token, Accept-Encoding";
const OBJECT_ID_RE = /^sha256:[0-9a-f]{64}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const derivedKeyCache = new Map<string, Promise<CryptoKey>>();
const MAX_CACHED_KEYS = 8;

export function isValidObjectID(id: string): boolean {
  return OBJECT_ID_RE.test(id);
}

export function objectStorageKey(kind: "blobs" | "trees", id: string, prefix = ""): string {
  const hex = id.slice("sha256:".length);
  const shard = `${hex.slice(0, 2)}/${hex.slice(2, 4)}`;
  const rel =
    kind === "blobs"
      ? `blobs/sha256/${shard}/${hex}`
      : `trees/sha256/${shard}/${hex}.json`;
  const cleanPrefix = prefix.trim().replace(/^\/+|\/+$/g, "");
  return cleanPrefix ? `${cleanPrefix}/${rel}` : rel;
}

function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) {
    return null;
  }
  const padded = input + "=".repeat((4 - (input.length % 4)) % 4);
  const std = padded.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const bin = atob(std);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function decodeBase64Flexible(input: string): Uint8Array<ArrayBuffer> | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

// Derive the exact same 32-byte HMAC-SHA256 subkey as Go's service.DeriveEdgeTokenKey.
export async function deriveEdgeTokenKeyBytes(secretsKey: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const trimmed = secretsKey.trim();
  if (!trimmed) return null;
  const masterKey = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(trimmed),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const derived = await crypto.subtle.sign("HMAC", masterKey, textEncoder.encode(TOKEN_KEY_DOMAIN));
  return new Uint8Array(derived);
}

async function resolveVerifyKey(env: Env): Promise<CryptoKey | null> {
  const b64 = (env.EDGE_TOKEN_KEY_B64 ?? "").trim();
  const secrets = (env.SECRETS_KEY ?? "").trim();
  if (!b64 && !secrets) return null;

  const cacheKey = b64 ? `b64:${b64}` : `sec:${secrets}`;
  let cached = derivedKeyCache.get(cacheKey);
  if (!cached) {
    if (derivedKeyCache.size >= MAX_CACHED_KEYS) {
      const oldest = derivedKeyCache.keys().next().value;
      if (oldest !== undefined) derivedKeyCache.delete(oldest);
    }
    cached = (async () => {
      let rawKey: Uint8Array<ArrayBuffer> | null = null;
      if (b64) {
        rawKey = decodeBase64Flexible(b64);
      } else {
        rawKey = await deriveEdgeTokenKeyBytes(secrets);
      }
      if (!rawKey || rawKey.byteLength === 0) {
        throw new Error("invalid edge token signing key");
      }
      return crypto.subtle.importKey(
        "raw",
        rawKey,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify", "sign"],
      );
    })().catch((err) => {
      derivedKeyCache.delete(cacheKey);
      throw err;
    });
    derivedKeyCache.set(cacheKey, cached);
  }
  return cached;
}

export type TokenVerifyResult =
  | { ok: true; claims: EdgeReadClaims }
  | { ok: false; status: 401 | 503; reason: string };

export async function verifyReadToken(
  env: Env,
  token: string,
  nowMs = Date.now(),
): Promise<TokenVerifyResult> {
  const key = await resolveVerifyKey(env).catch(() => null);
  if (!key) {
    return { ok: false, status: 503, reason: "edge read token signing key is not configured" };
  }
  if (!token) {
    return { ok: false, status: 401, reason: "missing edge read token" };
  }

  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }
  // Reject oversized payloads before decoding.
  if (Math.ceil((parts[1].length * 3) / 4) > MAX_TOKEN_PAYLOAD_BYTES) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }

  const sigBytes = decodeBase64Url(parts[2]);
  if (!sigBytes || sigBytes.byteLength !== 32) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  const validSig = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    textEncoder.encode(signingInput),
  );
  if (!validSig) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }

  const payloadBytes = decodeBase64Url(parts[1]);
  if (!payloadBytes || payloadBytes.byteLength > MAX_TOKEN_PAYLOAD_BYTES) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }

  let claims: EdgeReadClaims;
  try {
    claims = JSON.parse(textDecoder.decode(payloadBytes)) as EdgeReadClaims;
  } catch {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }

  if (
    claims.v !== 1 ||
    typeof claims.acct !== "string" ||
    !claims.acct.trim() ||
    typeof claims.sid !== "string" ||
    !claims.sid.trim() ||
    (claims.kind !== "all" && claims.kind !== "blobs" && claims.kind !== "trees") ||
    typeof claims.iat !== "number" ||
    typeof claims.exp !== "number" ||
    !Number.isFinite(claims.iat) ||
    !Number.isFinite(claims.exp) ||
    claims.iat <= 0 ||
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > MAX_TOKEN_TTL_SEC
  ) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }

  if (claims.objs !== undefined) {
    if (!Array.isArray(claims.objs) || claims.objs.length > MAX_ALLOWED_OBJECTS) {
      return { ok: false, status: 401, reason: "invalid edge read token" };
    }
    for (const id of claims.objs) {
      if (typeof id !== "string" || !isValidObjectID(id)) {
        return { ok: false, status: 401, reason: "invalid edge read token" };
      }
    }
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (claims.iat > nowSec + MAX_CLOCK_SKEW_SEC) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }
  if (nowSec >= claims.exp) {
    return { ok: false, status: 401, reason: "edge read token has expired" };
  }

  return { ok: true, claims };
}

// Helper for tests and tooling: signs a token in the exact gse1 format.
export async function mintReadToken(
  keyBytes: Uint8Array<ArrayBuffer>,
  claims: EdgeReadClaims,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const payload = encodeBase64Url(textEncoder.encode(JSON.stringify(claims)));
  const signingInput = `${TOKEN_PREFIX}.${payload}`;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, textEncoder.encode(signingInput)));
  return `${signingInput}.${encodeBase64Url(sig)}`;
}

function extractCapabilityToken(request: Request): string {
  const auth = request.headers.get("Authorization")?.trim() ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return request.headers.get("X-Gitslice-Edge-Token")?.trim() ?? "";
}

function claimsAllowKind(claims: EdgeReadClaims, kind: "blobs" | "trees"): boolean {
  return claims.kind === "all" || claims.kind === kind;
}

function claimsAllowObjectID(claims: EdgeReadClaims, id: string): boolean {
  if (!claims.objs || claims.objs.length === 0) {
    return true;
  }
  return claims.objs.includes(id);
}

function etagMatches(headerValue: string | null, etag: string): boolean {
  if (!headerValue) return false;
  return headerValue
    .split(",")
    .map((s) => s.trim())
    .some((c) => c === "*" || c === etag || c === `W/${etag}`);
}

function jsonError(status: number, message: string, extraHeaders?: Record<string, string>): Response {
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

function defaultEdgeCache(): EdgeCacheLike | undefined {
  const c = (globalThis as unknown as { caches?: { default?: EdgeCacheLike } }).caches;
  return c?.default;
}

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
      if (request.method === "POST" && pathname.startsWith("/gitslice.") && isGrpcWebContentType(request.headers.get("Content-Type"))) {
        return handleGrpcWebRequest(request, pathname, origin, env, ctx, deps, fetchFn, nowFn);
      }

      // Token mint endpoint: pass straight through to origin with normal auth; never cache.
      if (pathname === "/v1/objects/token") {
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

      // Batched fetch endpoints: verify token & kind at the edge, then proxy to origin.
      if (pathname === "/v1/objects/blobs:batch" || pathname === "/v1/objects/trees:batch") {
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

      // Single immutable blob or tree read: GET / HEAD /v1/objects/{blobs|trees}/{id}
      let kind: "blobs" | "trees" | null = null;
      let objectID = "";
      if (pathname.startsWith("/v1/objects/blobs/")) {
        kind = "blobs";
        objectID = pathname.slice("/v1/objects/blobs/".length);
      } else if (pathname.startsWith("/v1/objects/trees/")) {
        kind = "trees";
        objectID = pathname.slice("/v1/objects/trees/".length);
      }

      if (!kind) {
        return jsonError(404, "not found");
      }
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
      const upstreamURL = `${origin}${pathname}${url.search}`;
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
    },
  };
}

const GRPC_READ_BLOBS_PATH = "/gitslice.core.v1.BlobService/ReadBlobs";
const GRPC_READ_BLOB_STREAM_PATH = "/gitslice.core.v1.BlobService/ReadBlobStream";
const GRPC_GET_RELEASE_PATH = "/gitslice.core.v1.ReleaseService/GetRelease";
const GRPC_LIST_RELEASES_PATH = "/gitslice.core.v1.ReleaseService/ListReleases";
const MAX_GRPC_READ_BLOBS_COUNT = 1000;
const MAX_GRPC_CACHED_BLOB_BYTES = 16 * 1024 * 1024;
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

function sliceRefMatchesClaims(claims: EdgeReadClaims, slice: SliceRef | undefined): boolean {
  if (!slice) return true;
  if (slice.account && slice.account.trim() && slice.account.trim() !== claims.acct) {
    return false;
  }
  if (claims.slc && slice.slice && slice.slice.trim() && slice.slice.trim() !== claims.slc) {
    return false;
  }
  return true;
}

function blobCacheKey(sliceID: string, hash: string): Request {
  return new Request(
    `https://edge-cache.gitslice.internal/v1/objects/blobs/${encodeURIComponent(sliceID)}/${hash}`,
    { method: "GET" },
  );
}

async function readR2ObjectBytes(obj: R2ObjectBodyLike): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof obj.arrayBuffer === "function") {
    return new Uint8Array(await obj.arrayBuffer());
  }
  if (obj.body instanceof Uint8Array) {
    const out = new Uint8Array(new ArrayBuffer(obj.body.byteLength));
    out.set(obj.body);
    return out;
  }
  if (obj.body instanceof ArrayBuffer) {
    return new Uint8Array(obj.body.slice(0));
  }
  if (typeof obj.body === "string") {
    const encoded = textEncoder.encode(obj.body);
    const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
    out.set(encoded);
    return out;
  }
  if (obj.body) {
    return new Uint8Array(await new Response(obj.body).arrayBuffer());
  }
  return new Uint8Array(new ArrayBuffer(0));
}

function putBlobInEdgeCache(
  cache: EdgeCacheLike | undefined,
  ctx: ExecutionContextLike,
  sliceID: string,
  hash: string,
  bytes: Uint8Array,
): void {
  if (!cache || bytes.byteLength > MAX_GRPC_CACHED_BLOB_BYTES) return;
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Cache-Control": INTERNAL_CACHE_CONTROL,
    ETag: `"${hash}"`,
    "Content-Length": String(copy.byteLength),
    Vary: "Accept-Encoding",
    "X-Content-Type-Options": "nosniff",
  });
  ctx.waitUntil(
    cache.put(blobCacheKey(sliceID, hash), new Response(copy, { status: 200, headers })).catch(() => {}),
  );
}

async function lookupBlobAtEdge(
  hash: string,
  claims: EdgeReadClaims,
  env: Env,
  cache: EdgeCacheLike | undefined,
  ctx: ExecutionContextLike,
): Promise<{ data: Uint8Array; source: "HIT" | "R2" } | null> {
  if (cache) {
    const cached = await cache.match(blobCacheKey(claims.sid, hash));
    if (cached && cached.status === 200) {
      return { data: new Uint8Array(await cached.arrayBuffer()), source: "HIT" };
    }
  }
  const explicitAllowlisted = Array.isArray(claims.objs) && claims.objs.includes(hash);
  const allowDirectR2 =
    Boolean(env.OBJECTS_BUCKET) && (explicitAllowlisted || env.ALLOW_DIRECT_R2_UNSCOPED === "true");
  if (allowDirectR2 && env.OBJECTS_BUCKET) {
    const obj = await env.OBJECTS_BUCKET.get(objectStorageKey("blobs", hash, env.OBJECTS_PREFIX ?? ""));
    if (obj) {
      const data = await readR2ObjectBytes(obj);
      putBlobInEdgeCache(cache, ctx, claims.sid, hash, data);
      return { data, source: "R2" };
    }
  }
  return null;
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

async function handleGrpcWebRequest(
  request: Request,
  pathname: string,
  origin: string,
  env: Env,
  ctx: ExecutionContextLike,
  deps: HandlerDeps,
  fetchFn: typeof fetch,
  nowFn: () => number,
): Promise<Response> {
  // 1. Edge auth header hygiene check before touching rate limits or origin.
  const authCheck = validateAuthorizationHeader(request.headers.get("Authorization"));
  if (!authCheck.ok) {
    return grpcWebErrorResponse(GRPC_STATUS_UNAUTHENTICATED, authCheck.reason);
  }

  // 2. Optional Cloudflare Rate Limiting binding at the edge.
  if (env.GRPC_RATE_LIMITER) {
    const decision = await env.GRPC_RATE_LIMITER.limit({ key: grpcRateLimitKey(request, pathname) });
    if (!decision.success) {
      return grpcWebErrorResponse(GRPC_STATUS_RESOURCE_EXHAUSTED, "rate limit exceeded");
    }
  }

  const allowPassthrough = env.ENABLE_GRPC_PASSTHROUGH === "true";
  const targetOrigin = resolveGrpcUpstreamOrigin(pathname, origin, env.GRPC_ROUTE_OVERRIDES);
  const isBlobRead = pathname === GRPC_READ_BLOBS_PATH || pathname === GRPC_READ_BLOB_STREAM_PATH;
  const isPublicReleaseRead = pathname === GRPC_GET_RELEASE_PATH || pathname === GRPC_LIST_RELEASES_PATH;
  const token = extractCapabilityToken(request);

  // 3. Unauthenticated public ReleaseService/{GetRelease,ListReleases} edge caching.
  if (isPublicReleaseRead) {
    const publicTtlSec = parsePublicCacheTtlSec(env.GRPC_PUBLIC_CACHE_TTL_SEC);
    const cache = deps.cache ?? defaultEdgeCache();
    if (!token && publicTtlSec > 0 && !isCompressedGrpcEncoding(request.headers)) {
      const rawReqBody = new Uint8Array(await request.arrayBuffer());
      if (!hasCompressedGrpcWebFrame(rawReqBody)) {
        let canCache = true;
        let reqMsg: Uint8Array = new Uint8Array(0);
        try {
          reqMsg = decodeGrpcWebUnary(rawReqBody).message;
          if (pathname === GRPC_LIST_RELEASES_PATH && decodeListReleasesRequest(reqMsg).includeDrafts) {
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
            `https://edge-cache.gitslice.internal/grpc-public${pathname}/${digest}`,
            { method: "GET" },
          );
          if (cache) {
            const cached = await cache.match(cacheKey);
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
              cache.put(cacheKey, new Response(respBytes.slice(0), { status: 200, headers: cacheHeaders })).catch(() => {}),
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
        outHeaders.set("Cache-Control", "no-store");
        outHeaders.set("X-Gitslice-Cache", "BYPASS");
        return new Response(resp.body, { status: resp.status, headers: outHeaders });
      }
      return grpcWebErrorResponse(GRPC_STATUS_UNIMPLEMENTED, "gRPC passthrough is not enabled on this gateway");
    }
    if (allowPassthrough) {
      return proxyGrpcWebToOrigin(request, pathname, targetOrigin, fetchFn, { "X-Gitslice-Cache": "BYPASS" });
    }
    return grpcWebErrorResponse(GRPC_STATUS_UNIMPLEMENTED, "gRPC passthrough is not enabled on this gateway");
  }

  if (!isBlobRead) {
    if (allowPassthrough) {
      return proxyGrpcWebToOrigin(request, pathname, targetOrigin, fetchFn, { "X-Gitslice-Cache": "BYPASS" });
    }
    return grpcWebErrorResponse(GRPC_STATUS_UNIMPLEMENTED, "gRPC passthrough is not enabled on this gateway");
  }

  const isCapabilityToken = token.startsWith(`${TOKEN_PREFIX}.`);
  if (!isCapabilityToken) {
    if (allowPassthrough) {
      return proxyGrpcWebToOrigin(request, pathname, targetOrigin, fetchFn, { "X-Gitslice-Cache": "BYPASS" });
    }
    return grpcWebErrorResponse(GRPC_STATUS_UNAUTHENTICATED, "missing edge read token");
  }

  const verified = await verifyReadToken(env, token, nowFn());
  if (!verified.ok) {
    return grpcWebErrorResponse(
      verified.status === 503 ? GRPC_STATUS_UNAVAILABLE : GRPC_STATUS_UNAUTHENTICATED,
      verified.reason,
    );
  }
  const claims = verified.claims;
  if (!claimsAllowKind(claims, "blobs")) {
    return grpcWebErrorResponse(GRPC_STATUS_PERMISSION_DENIED, "token scope does not allow blobs");
  }

  // If the client uses compressed gRPC framing (e.g. zstd or gzip), bypass edge
  // protobuf decoding and forward directly to origin when passthrough is enabled.
  if (isCompressedGrpcEncoding(request.headers)) {
    if (allowPassthrough) {
      return proxyGrpcWebToOrigin(request, pathname, targetOrigin, fetchFn, { "X-Gitslice-Cache": "BYPASS" });
    }
    return grpcWebErrorResponse(GRPC_STATUS_UNIMPLEMENTED, "compressed gRPC-Web request requires passthrough");
  }

  const rawBody = new Uint8Array(await request.arrayBuffer());
  if (hasCompressedGrpcWebFrame(rawBody)) {
    if (allowPassthrough) {
      const upstreamHeaders = buildGrpcProxyHeaders(request);
      const resp = await fetchFn(
        `${targetOrigin}${pathname}`,
        grpcConvertInit({ method: "POST", headers: upstreamHeaders, body: rawBody }),
      );
      const outHeaders = new Headers(resp.headers);
      outHeaders.set("Cache-Control", "no-store");
      outHeaders.set("X-Gitslice-Cache", "BYPASS");
      return new Response(resp.body, { status: resp.status, headers: outHeaders });
    }
    return grpcWebErrorResponse(GRPC_STATUS_UNIMPLEMENTED, "compressed gRPC-Web frame requires passthrough");
  }
  let message: Uint8Array;
  try {
    message = decodeGrpcWebUnary(rawBody).message;
  } catch (err) {
    return grpcWebErrorResponse(
      GRPC_STATUS_INVALID_ARGUMENT,
      err instanceof Error ? err.message : "invalid gRPC-Web request frame",
    );
  }

  const cache = deps.cache ?? defaultEdgeCache();

  if (pathname === GRPC_READ_BLOBS_PATH) {
    let req;
    try {
      req = decodeReadBlobsRequest(message);
    } catch (err) {
      return grpcWebErrorResponse(
        GRPC_STATUS_INVALID_ARGUMENT,
        err instanceof Error ? err.message : "invalid ReadBlobsRequest protobuf",
      );
    }
    if (!sliceRefMatchesClaims(claims, req.slice)) {
      return grpcWebErrorResponse(GRPC_STATUS_PERMISSION_DENIED, "slice does not match edge read token");
    }
    if (req.contentHashes.length > MAX_GRPC_READ_BLOBS_COUNT) {
      return grpcWebErrorResponse(
        GRPC_STATUS_INVALID_ARGUMENT,
        `too many content_hashes (${req.contentHashes.length} > ${MAX_GRPC_READ_BLOBS_COUNT})`,
      );
    }
    for (const hash of req.contentHashes) {
      if (!isValidObjectID(hash)) {
        return grpcWebErrorResponse(GRPC_STATUS_INVALID_ARGUMENT, "content_hash must have format sha256:<64-hex>");
      }
      if (!claimsAllowObjectID(claims, hash)) {
        return grpcWebErrorResponse(GRPC_STATUS_PERMISSION_DENIED, "object is not accessible with this token");
      }
    }

    const uniqueHashes: string[] = [];
    const seen = new Set<string>();
    for (const h of req.contentHashes) {
      if (!seen.has(h)) {
        seen.add(h);
        uniqueHashes.push(h);
      }
    }

    const foundByHash = new Map<string, Uint8Array>();
    const missedHashes: string[] = [];
    let cacheHits = 0;
    let r2Hits = 0;

    for (const hash of uniqueHashes) {
      const hit = await lookupBlobAtEdge(hash, claims, env, cache, ctx);
      if (hit) {
        foundByHash.set(hash, hit.data);
        if (hit.source === "HIT") cacheHits++;
        else r2Hits++;
      } else {
        missedHashes.push(hash);
      }
    }

    const missingFromOrigin: string[] = [];
    if (missedHashes.length > 0) {
      // Origin's /v1/objects/blobs/{id} endpoint accepts gse1.* edge capability
      // tokens directly and enforces full slice-to-blob ACL verification.
      const fetches = await Promise.all(
        missedHashes.map(async (hash) => {
          const resp = await fetchFn(`${targetOrigin}/v1/objects/blobs/${hash}`, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${token}`,
              "Accept-Encoding": "identity",
            },
            redirect: "manual",
          });
          if (resp.status === 200) {
            const bytes = new Uint8Array(await resp.arrayBuffer());
            return { hash, status: 200 as const, bytes };
          }
          if (resp.body) ctx.waitUntil(resp.body.cancel().catch(() => {}));
          return { hash, status: resp.status, bytes: null };
        }),
      );
      for (const item of fetches) {
        if (item.status === 200 && item.bytes) {
          foundByHash.set(item.hash, item.bytes);
          putBlobInEdgeCache(cache, ctx, claims.sid, item.hash, item.bytes);
        } else if (item.status === 404) {
          missingFromOrigin.push(item.hash);
        } else {
          return grpcWebErrorResponse(
            item.status === 401
              ? GRPC_STATUS_UNAUTHENTICATED
              : item.status === 403
                ? GRPC_STATUS_PERMISSION_DENIED
                : GRPC_STATUS_UNAVAILABLE,
            `origin returned HTTP ${item.status}`,
          );
        }
      }
    }

    const orderedBlobs: ReadBlobsEntry[] = [];
    for (const hash of req.contentHashes) {
      const data = foundByHash.get(hash);
      if (data !== undefined) {
        orderedBlobs.push({ contentHash: hash, data });
      }
    }
    const cacheStatus =
      missedHashes.length === 0
        ? r2Hits > 0 && cacheHits === 0
          ? "R2"
          : "HIT"
        : cacheHits + r2Hits > 0
          ? "PARTIAL"
          : "MISS";

    const encodedResp = encodeReadBlobsResponse({
      blobs: orderedBlobs,
      missingHashes: missingFromOrigin,
    });
    return grpcWebUnaryResponse(encodedResp, { "X-Gitslice-Cache": cacheStatus });
  }

  // Server-streaming BlobService/ReadBlobStream
  let streamReq;
  try {
    streamReq = decodeReadBlobStreamRequest(message);
  } catch (err) {
    return grpcWebErrorResponse(
      GRPC_STATUS_INVALID_ARGUMENT,
      err instanceof Error ? err.message : "invalid ReadBlobStreamRequest protobuf",
    );
  }
  if (!sliceRefMatchesClaims(claims, streamReq.slice)) {
    return grpcWebErrorResponse(GRPC_STATUS_PERMISSION_DENIED, "slice does not match edge read token");
  }
  if (!isValidObjectID(streamReq.contentHash)) {
    return grpcWebErrorResponse(GRPC_STATUS_INVALID_ARGUMENT, "content_hash must have format sha256:<64-hex>");
  }
  if (!claimsAllowObjectID(claims, streamReq.contentHash)) {
    return grpcWebErrorResponse(GRPC_STATUS_PERMISSION_DENIED, "object is not accessible with this token");
  }
  if (streamReq.offset < 0 || streamReq.length < 0) {
    return grpcWebErrorResponse(GRPC_STATUS_INVALID_ARGUMENT, "offset and length must be non-negative");
  }

  const edgeHit = await lookupBlobAtEdge(streamReq.contentHash, claims, env, cache, ctx);
  if (edgeHit) {
    const full = edgeHit.data;
    const start = Math.min(streamReq.offset, full.byteLength);
    const end =
      streamReq.length > 0 ? Math.min(start + streamReq.length, full.byteLength) : full.byteLength;
    const sliced = full.subarray(start, end);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (sliced.byteLength === 0) {
          controller.enqueue(encodeGrpcWebFrame(encodeReadBlobChunk(new Uint8Array(0), start, streamReq.contentHash)));
        } else {
          for (let pos = 0; pos < sliced.byteLength; pos += BLOB_STREAM_CHUNK_BYTES) {
            const chunk = sliced.subarray(pos, Math.min(sliced.byteLength, pos + BLOB_STREAM_CHUNK_BYTES));
            controller.enqueue(
              encodeGrpcWebFrame(encodeReadBlobChunk(chunk, start + pos, streamReq.contentHash)),
            );
          }
        }
        controller.enqueue(encodeGrpcWebTrailers(GRPC_STATUS_OK));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Gitslice-Cache": edgeHit.source,
      },
    });
  }

  // Miss: fetch via origin's gse1-authenticated /v1/objects/blobs/{id} endpoint,
  // cache immutable bytes at the edge, and stream ReadBlobChunk frames back.
  const upstreamResp = await fetchFn(`${targetOrigin}/v1/objects/blobs/${streamReq.contentHash}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Accept-Encoding": "identity",
    },
    redirect: "manual",
  });
  if (upstreamResp.status === 404) {
    if (upstreamResp.body) ctx.waitUntil(upstreamResp.body.cancel().catch(() => {}));
    return grpcWebErrorResponse(GRPC_STATUS_NOT_FOUND, "blob not found");
  }
  if (!upstreamResp.ok) {
    if (upstreamResp.body) ctx.waitUntil(upstreamResp.body.cancel().catch(() => {}));
    return grpcWebErrorResponse(
      upstreamResp.status === 401
        ? GRPC_STATUS_UNAUTHENTICATED
        : upstreamResp.status === 403
          ? GRPC_STATUS_PERMISSION_DENIED
          : GRPC_STATUS_UNAVAILABLE,
      `origin returned HTTP ${upstreamResp.status}`,
    );
  }
  const full = new Uint8Array(await upstreamResp.arrayBuffer());
  putBlobInEdgeCache(cache, ctx, claims.sid, streamReq.contentHash, full);
  const start = Math.min(streamReq.offset, full.byteLength);
  const end = streamReq.length > 0 ? Math.min(start + streamReq.length, full.byteLength) : full.byteLength;
  const sliced = full.subarray(start, end);
  const missStream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (sliced.byteLength === 0) {
        controller.enqueue(encodeGrpcWebFrame(encodeReadBlobChunk(new Uint8Array(0), start, streamReq.contentHash)));
      } else {
        for (let pos = 0; pos < sliced.byteLength; pos += BLOB_STREAM_CHUNK_BYTES) {
          const chunk = sliced.subarray(pos, Math.min(sliced.byteLength, pos + BLOB_STREAM_CHUNK_BYTES));
          controller.enqueue(
            encodeGrpcWebFrame(encodeReadBlobChunk(chunk, start + pos, streamReq.contentHash)),
          );
        }
      }
      controller.enqueue(encodeGrpcWebTrailers(GRPC_STATUS_OK));
      controller.close();
    },
  });
  return new Response(missStream, {
    status: 200,
    headers: {
      "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Gitslice-Cache": "MISS",
    },
  });
}

export default createEdgeCacheHandler();
