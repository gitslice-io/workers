// Shared runtime environment and dependency interfaces for the edge-cache Worker.

export interface RateLimiterLike {
  limit(options: { key: string }): Promise<{ success: boolean }>;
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
  // When "true", transparently proxy non-cached /gitslice.* gRPC-Web
  // requests to ORIGIN_URL using Cloudflare's `cf: { grpcWeb: "convert" }`.
  ENABLE_GRPC_PASSTHROUGH?: string;
  // Optional JSON map of gRPC method or service prefix -> upstream origin URL
  // (e.g. '{"/gitslice.core.v1.CodeIntelService/":"https://codeintel.internal"}').
  GRPC_ROUTE_OVERRIDES?: string;
  // Edge cache TTL in seconds for unauthenticated public ReleaseService
  // (GetRelease / ListReleases with include_drafts=false) and SliceService/ResolveSlice
  // reads. Default 60s; "0" disables.
  GRPC_PUBLIC_CACHE_TTL_SEC?: string;
  // Optional Cloudflare Workers Rate Limiting binding for gRPC edge protection.
  GRPC_RATE_LIMITER?: RateLimiterLike;
}

export interface HandlerDeps {
  cache?: EdgeCacheLike;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function defaultEdgeCache(): EdgeCacheLike | undefined {
  const c = (globalThis as unknown as { caches?: { default?: EdgeCacheLike } }).caches;
  return c?.default;
}
