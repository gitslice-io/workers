# Gitslice Edge Cache Gateway (`edge-cache`)

Cloudflare Worker gateway that offloads immutable content-addressed blob and tree reads from the Gitslice origin server.

## How It Works

1. **Edge Capability Verification (`WebCrypto`)**: Validates short-lived HMAC-SHA256 `gse1.<payload>.<sig>` read capability tokens minted by `POST /v1/objects/token` before consulting caches, R2, or the origin. Rejects missing, tampered, expired, or wrong-kind tokens at the edge (`401`/`403`).
2. **Slice-Scoped Edge Cache (`caches.default`)**: Caches immutable `200 OK` responses (`Cache-Control: public, max-age=31536000, immutable`) keyed by `(slice_id, kind, object_id)` so a private object cached for one slice can never be read using a token minted for another slice.
3. **Optional Direct R2 Binding (`OBJECTS_BUCKET`)**: When a token carries an origin-verified `objs` allowlist (or `ALLOW_DIRECT_R2_UNSCOPED = "true"` for a dedicated single-tenant bucket), reads `blobs/sha256/<ab>/<cd>/<hash>` and `trees/sha256/<ab>/<cd>/<hash>.json` straight from R2 and fills `caches.default`. On R2 miss (e.g. packed blobs), transparently falls back to `ORIGIN_URL`.
4. **Origin Fallback & Batching**: Proxies `POST /v1/objects/token` (never cached) and edge-authenticated `POST /v1/objects/{blobs,trees}:batch` requests directly to `ORIGIN_URL`.
5. **Native gRPC on Cloudflare Workers (`gRPC <-> gRPC-Web` edge conversion)**: When gRPC is enabled on the Cloudflare zone, Cloudflare converts inbound native HTTP/2 `application/grpc` calls into `application/grpc-web+proto` before invoking `fetch()`:
   - Intercepts `POST /gitslice.core.v1.BlobService/ReadBlobs` and `POST /gitslice.core.v1.BlobService/ReadBlobStream` carrying `gse1.*` capability tokens, serving hits from the same slice-scoped `caches.default` keys and `OBJECTS_BUCKET` (R2) and batching only edge misses to `ORIGIN_URL` with `cf: { grpcWeb: "convert" }`.
   - Caches unauthenticated public `ReleaseService/{GetRelease,ListReleases}` (with `include_drafts=false`) responses at the edge for `GRPC_PUBLIC_CACHE_TTL_SEC` seconds (default `60s`), offloading `gs upgrade` and runner auto-upgrade checks.
   - Performs edge auth-header hygiene checks, optional Cloudflare Rate Limiting (`GRPC_RATE_LIMITER`), per-service/method upstream routing (`GRPC_ROUTE_OVERRIDES`), and graceful bypass for compressed (`zstd`/`gzip`) gRPC requests.
   - When `ENABLE_GRPC_PASSTHROUGH = "true"`, transparently proxies all other `/gitslice.*` gRPC methods (including bidirectional streaming) to `ORIGIN_URL` via `cf: { grpcWeb: "convert" }`, allowing this Worker to front `api.gitslice.io` directly.

## Configuration

Set `ORIGIN_URL` in `wrangler.toml` and provision one signing secret:

```sh
# Option A: share GITSLICE_SECRETS_KEY (Worker derives the same HMAC-SHA256 subkey)
wrangler secret put SECRETS_KEY

# Option B: provide only the pre-derived 32-byte base64/base64url edge token key
wrangler secret put EDGE_TOKEN_KEY_B64
```

## Development & Tests

```sh
npm test
npm run dev
npm run deploy
```
