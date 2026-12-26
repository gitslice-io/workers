// Typed gRPC-Web framing, descriptor routing, and protobuf codecs for
// Cloudflare Workers gRPC edge interception and transparent passthrough
// (`cf: { grpcWeb: "convert" }`).
//
// When gRPC is enabled on the Cloudflare zone, Cloudflare automatically converts
// inbound native HTTP/2 `application/grpc` requests into `application/grpc-web+proto`
// before invoking the Worker's `fetch()` handler, and converts outgoing
// `application/grpc-web+proto` requests with `cf: { grpcWeb: "convert" }` back
// into native HTTP/2 `application/grpc` to ORIGIN_URL.
//
// All service/method descriptors and protobuf wire schemas are generated from
// `src/proto/core/v1/*.proto` via `buf generate --template buf.gen.workers.yaml`.

import {
  create,
  fromBinary,
  toBinary,
  type DescMethod,
  type DescService,
} from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { encodeEnvelope } from "@connectrpc/connect/protocol";
import {
  BlobService,
  ReadBlobChunkSchema,
  ReadBlobStreamRequestSchema,
  ReadBlobsEntrySchema,
  ReadBlobsRequestSchema,
  ReadBlobsResponseSchema,
  type ReadBlobsEntry,
} from "./gen/proto/core/v1/blob_pb.ts";
import { type SliceRef } from "./gen/proto/core/v1/common_pb.ts";
import {
  ListReleasesRequestSchema,
  ReleaseService,
} from "./gen/proto/core/v1/release_pb.ts";

export {
  BlobService,
  Code,
  ListReleasesRequestSchema,
  ReadBlobChunkSchema,
  ReadBlobStreamRequestSchema,
  ReadBlobsEntrySchema,
  ReadBlobsRequestSchema,
  ReadBlobsResponseSchema,
  ReleaseService,
  create,
  fromBinary,
  toBinary,
  type ReadBlobsEntry,
  type SliceRef,
};

export const GRPC_WEB_PROTO_CONTENT_TYPE = "application/grpc-web+proto";
export const GRPC_STATUS_OK = 0;

export function grpcMethodPath(method: DescMethod): string {
  return `/${method.parent.typeName}/${method.name}`;
}

export function grpcServicePrefix(service: DescService): string {
  return `/${service.typeName}/`;
}

// Compile-time type-safe method paths derived directly from generated proto descriptors.
export const GRPC_READ_BLOBS_PATH = grpcMethodPath(BlobService.method.readBlobs);
export const GRPC_READ_BLOB_STREAM_PATH = grpcMethodPath(BlobService.method.readBlobStream);
export const GRPC_GET_RELEASE_PATH = grpcMethodPath(ReleaseService.method.getRelease);
export const GRPC_LIST_RELEASES_PATH = grpcMethodPath(ReleaseService.method.listReleases);

export interface RateLimiterLike {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export const BLOB_STREAM_CHUNK_BYTES = 256 * 1024;

export interface GrpcTrailers {
  status: number;
  message: string;
}

export interface CloudflareGrpcRequestInit extends RequestInit {
  cf?: { grpcWeb?: "convert" | "passthrough" };
  duplex?: "half";
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function isGrpcWebContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/grpc-web" || mediaType === "application/grpc-web+proto";
}

export function grpcConvertInit(init: RequestInit & { duplex?: "half" }): CloudflareGrpcRequestInit {
  return {
    ...init,
    cf: { grpcWeb: "convert" },
  };
}

export function encodeReadBlobChunkMessage(
  data: Uint8Array,
  offset: bigint,
  contentHash: string,
): Uint8Array {
  return toBinary(
    ReadBlobChunkSchema,
    create(ReadBlobChunkSchema, { data, offset, contentHash }),
  );
}

export function isCompressedGrpcEncoding(headers: Headers): boolean {
  const enc = (headers.get("grpc-encoding") ?? "").trim().toLowerCase();
  return enc !== "" && enc !== "identity";
}

export function hasCompressedGrpcWebFrame(body: Uint8Array): boolean {
  return body.byteLength >= 5 && (body[0] & 0x01) !== 0;
}

const MAX_AUTH_HEADER_BYTES = 8 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function validateAuthorizationHeader(
  authHeader: string | null,
): { ok: true } | { ok: false; reason: string } {
  if (authHeader === null) return { ok: true };
  if (authHeader.length > MAX_AUTH_HEADER_BYTES) {
    return { ok: false, reason: "authorization header exceeds maximum length" };
  }
  if (CONTROL_CHAR_RE.test(authHeader)) {
    return { ok: false, reason: "invalid characters in authorization header" };
  }
  const trimmed = authHeader.trim();
  if (!trimmed) {
    return { ok: false, reason: "empty authorization header" };
  }
  if (trimmed.toLowerCase().startsWith("bearer")) {
    const rest = trimmed.slice(6).trim();
    if (!rest) {
      return { ok: false, reason: "empty bearer token" };
    }
  }
  return { ok: true };
}

const routeOverrideCache = new Map<string, Array<{ pattern: string; origin: string }>>();

export function parseGrpcRouteOverrides(
  raw: string | undefined,
): Array<{ pattern: string; origin: string }> {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return [];
  const cached = routeOverrideCache.get(trimmed);
  if (cached) return cached;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }
  const entries: Array<{ pattern: string; origin: string }> = [];
  for (const [pattern, target] of Object.entries(parsed as Record<string, unknown>)) {
    if (!pattern.startsWith("/gitslice.") || typeof target !== "string") continue;
    const cleanTarget = target.trim().replace(/\/+$/g, "");
    if (!cleanTarget.startsWith("https://") && !cleanTarget.startsWith("http://")) continue;
    entries.push({ pattern, origin: cleanTarget });
  }
  // Longest pattern wins so exact method overrides take precedence over service prefixes.
  entries.sort((a, b) => b.pattern.length - a.pattern.length);
  if (routeOverrideCache.size >= 8) {
    const oldest = routeOverrideCache.keys().next().value;
    if (oldest !== undefined) routeOverrideCache.delete(oldest);
  }
  routeOverrideCache.set(trimmed, entries);
  return entries;
}

export function resolveGrpcUpstreamOrigin(
  pathname: string,
  defaultOrigin: string,
  rawOverrides: string | undefined,
): string {
  for (const entry of parseGrpcRouteOverrides(rawOverrides)) {
    if (entry.pattern.endsWith("/")) {
      if (pathname.startsWith(entry.pattern)) return entry.origin;
    } else if (pathname === entry.pattern) {
      return entry.origin;
    }
  }
  return defaultOrigin;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
  let hex = "";
  for (let i = 0; i < digest.byteLength; i++) {
    hex += digest[i].toString(16).padStart(2, "0");
  }
  return hex;
}

// ---------------------------------------------------------------------------
// gRPC-Web framing helpers
// ---------------------------------------------------------------------------

export function encodeGrpcWebFrame(payload: Uint8Array, flags = 0x00): Uint8Array<ArrayBuffer> {
  const encoded = encodeEnvelope(flags, payload);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

export function encodeGrpcWebTrailers(status: number, message = ""): Uint8Array<ArrayBuffer> {
  let lines = `grpc-status:${status}\r\n`;
  if (message) {
    lines += `grpc-message:${encodeURIComponent(message)}\r\n`;
  }
  return encodeGrpcWebFrame(textEncoder.encode(lines), 0x80);
}

export function parseGrpcWebTrailers(payload: Uint8Array): GrpcTrailers {
  const text = textDecoder.decode(payload);
  let status: number = Code.Internal;
  let message = "";
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (key === "grpc-status" && /^\d+$/.test(val)) {
      status = Number(val);
    } else if (key === "grpc-message") {
      try {
        message = decodeURIComponent(val);
      } catch {
        message = val;
      }
    }
  }
  return { status, message };
}

export function decodeGrpcWebUnary(
  body: Uint8Array,
  responseHeaders?: Headers,
): { message: Uint8Array; trailers: GrpcTrailers } {
  let offset = 0;
  let message: Uint8Array = new Uint8Array(0);
  let trailers: GrpcTrailers | null = null;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);

  while (offset + 5 <= body.byteLength) {
    const flags = body[offset];
    const length = view.getUint32(offset + 1, false);
    offset += 5;
    if (offset + length > body.byteLength) {
      throw new Error("truncated gRPC-Web frame");
    }
    const payload = body.subarray(offset, offset + length);
    offset += length;
    if ((flags & 0x01) !== 0) {
      throw new Error("compressed gRPC-Web frame is unsupported");
    }
    if ((flags & 0x80) !== 0) {
      trailers = parseGrpcWebTrailers(payload);
    } else {
      message = payload;
    }
  }
  if (offset !== body.byteLength) {
    throw new Error("trailing bytes in gRPC-Web body");
  }
  if (!trailers && responseHeaders) {
    const rawStatus = responseHeaders.get("grpc-status");
    if (rawStatus !== null && /^\d+$/.test(rawStatus.trim())) {
      const rawMsg = responseHeaders.get("grpc-message") ?? "";
      let message = rawMsg;
      try {
        message = decodeURIComponent(rawMsg);
      } catch {
        // preserve raw header message
      }
      trailers = { status: Number(rawStatus.trim()), message };
    }
  }
  return {
    message,
    trailers: trailers ?? { status: GRPC_STATUS_OK, message: "" },
  };
}

export function concatBytes(...chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function bytesToReadableStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) {
        controller.enqueue(bytes);
      }
      controller.close();
    },
  });
}

// Always return a streaming ReadableStream body with no fixed Content-Length.
// Cloudflare Workers' native gRPC <-> gRPC-Web converter requires a streaming
// response (no fixed Content-Length) to strip the 0x80 trailer frame into
// HTTP/2 trailers; buffered responses with Content-Length leak flag 128 to
// native gRPC clients.
export function grpcWebUnaryResponse(
  message: Uint8Array,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  headers.delete("Content-Length");
  const body = concatBytes(encodeGrpcWebFrame(message), encodeGrpcWebTrailers(GRPC_STATUS_OK));
  return new Response(bytesToReadableStream(body), { status: 200, headers });
}

export function grpcWebErrorResponse(
  grpcStatus: Code,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "grpc-status": String(grpcStatus),
  });
  if (message) {
    headers.set("grpc-message", encodeURIComponent(message));
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  headers.delete("Content-Length");
  return new Response(bytesToReadableStream(encodeGrpcWebTrailers(grpcStatus, message)), {
    status: 200,
    headers,
  });
}
