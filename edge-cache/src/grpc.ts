// Zero-dependency gRPC-Web framing and proto3 codecs for Cloudflare Workers
// gRPC edge interception and transparent passthrough (`cf: { grpcWeb: "convert" }`).
//
// When gRPC is enabled on the Cloudflare zone, Cloudflare automatically converts
// inbound native HTTP/2 `application/grpc` requests into `application/grpc-web+proto`
// before invoking the Worker's `fetch()` handler, and converts outgoing
// `application/grpc-web+proto` requests with `cf: { grpcWeb: "convert" }` back
// into native HTTP/2 `application/grpc` to ORIGIN_URL.

export const GRPC_WEB_PROTO_CONTENT_TYPE = "application/grpc-web+proto";

export const GRPC_STATUS_OK = 0;
export const GRPC_STATUS_INVALID_ARGUMENT = 3;
export const GRPC_STATUS_NOT_FOUND = 5;
export const GRPC_STATUS_PERMISSION_DENIED = 7;
export const GRPC_STATUS_UNIMPLEMENTED = 12;
export const GRPC_STATUS_INTERNAL = 13;
export const GRPC_STATUS_UNAVAILABLE = 14;
export const GRPC_STATUS_UNAUTHENTICATED = 16;

export const BLOB_STREAM_CHUNK_BYTES = 256 * 1024;

export interface SliceRef {
  account: string;
  slice: string;
}

export interface ReadBlobsRequest {
  slice?: SliceRef;
  contentHashes: string[];
}

export interface ReadBlobsEntry {
  contentHash: string;
  data: Uint8Array;
}

export interface ReadBlobsResponse {
  blobs: ReadBlobsEntry[];
  missingHashes: string[];
}

export interface ReadBlobStreamRequest {
  slice?: SliceRef;
  contentHash: string;
  offset: number;
  length: number;
}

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

// ---------------------------------------------------------------------------
// Minimal proto3 writer / reader
// ---------------------------------------------------------------------------

class ProtoWriter {
  private readonly parts: Uint8Array[] = [];
  private totalLength = 0;

  writeVarint(value: number | bigint): void {
    let v = typeof value === "bigint" ? value : BigInt(value);
    if (v < 0n) {
      v = BigInt.asUintN(64, v);
    }
    const buf: number[] = [];
    while (v >= 0x80n) {
      buf.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    buf.push(Number(v));
    this.push(new Uint8Array(buf));
  }

  writeTag(fieldNumber: number, wireType: number): void {
    this.writeVarint((fieldNumber << 3) | wireType);
  }

  writeString(fieldNumber: number, value: string | undefined): void {
    if (!value) return;
    this.writeBytes(fieldNumber, textEncoder.encode(value));
  }

  writeBytes(fieldNumber: number, value: Uint8Array | undefined): void {
    if (!value || value.byteLength === 0) return;
    this.writeTag(fieldNumber, 2);
    this.writeVarint(value.byteLength);
    this.push(value);
  }

  writeMessage(fieldNumber: number, encoded: Uint8Array): void {
    this.writeTag(fieldNumber, 2);
    this.writeVarint(encoded.byteLength);
    if (encoded.byteLength > 0) {
      this.push(encoded);
    }
  }

  writeInt64(fieldNumber: number, value: number | undefined): void {
    if (!value) return;
    this.writeTag(fieldNumber, 0);
    this.writeVarint(value);
  }

  private push(chunk: Uint8Array): void {
    this.parts.push(chunk);
    this.totalLength += chunk.byteLength;
  }

  finish(): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(new ArrayBuffer(this.totalLength));
    let offset = 0;
    for (const part of this.parts) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    return out;
  }
}

class ProtoReader {
  private readonly data: Uint8Array;
  private pos = 0;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  eof(): boolean {
    return this.pos >= this.data.byteLength;
  }

  readVarintBigInt(): bigint {
    let result = 0n;
    let shift = 0n;
    while (this.pos < this.data.byteLength) {
      const byte = this.data[this.pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
      if (shift > 63n) {
        throw new Error("protobuf varint overflow");
      }
    }
    throw new Error("truncated protobuf varint");
  }

  readInt64Number(): number {
    return Number(BigInt.asIntN(64, this.readVarintBigInt()));
  }

  readTag(): { fieldNumber: number; wireType: number } {
    const raw = Number(this.readVarintBigInt());
    return { fieldNumber: raw >>> 3, wireType: raw & 0x07 };
  }

  readBytes(): Uint8Array {
    const len = Number(this.readVarintBigInt());
    if (len < 0 || this.pos + len > this.data.byteLength) {
      throw new Error("truncated protobuf length-delimited field");
    }
    const slice = this.data.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  readString(): string {
    return textDecoder.decode(this.readBytes());
  }

  skip(wireType: number): void {
    switch (wireType) {
      case 0:
        this.readVarintBigInt();
        return;
      case 1:
        if (this.pos + 8 > this.data.byteLength) throw new Error("truncated protobuf 64-bit field");
        this.pos += 8;
        return;
      case 2:
        this.readBytes();
        return;
      case 5:
        if (this.pos + 4 > this.data.byteLength) throw new Error("truncated protobuf 32-bit field");
        this.pos += 4;
        return;
      default:
        throw new Error(`unsupported protobuf wire type ${wireType}`);
    }
  }
}

// ---------------------------------------------------------------------------
// BlobService protobuf codecs (gitslice.core.v1.BlobService)
// ---------------------------------------------------------------------------

export function encodeSliceRef(slice: SliceRef): Uint8Array<ArrayBuffer> {
  const w = new ProtoWriter();
  w.writeString(1, slice.account);
  w.writeString(2, slice.slice);
  return w.finish();
}

export function decodeSliceRef(raw: Uint8Array): SliceRef {
  const r = new ProtoReader(raw);
  let account = "";
  let slice = "";
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      account = r.readString();
    } else if (fieldNumber === 2 && wireType === 2) {
      slice = r.readString();
    } else {
      r.skip(wireType);
    }
  }
  return { account, slice };
}

export function encodeReadBlobsRequest(req: ReadBlobsRequest): Uint8Array<ArrayBuffer> {
  const w = new ProtoWriter();
  if (req.slice) {
    w.writeMessage(1, encodeSliceRef(req.slice));
  }
  for (const hash of req.contentHashes) {
    w.writeString(2, hash);
  }
  return w.finish();
}

export function decodeReadBlobsRequest(raw: Uint8Array): ReadBlobsRequest {
  const r = new ProtoReader(raw);
  let slice: SliceRef | undefined;
  const contentHashes: string[] = [];
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      slice = decodeSliceRef(r.readBytes());
    } else if (fieldNumber === 2 && wireType === 2) {
      contentHashes.push(r.readString());
    } else {
      r.skip(wireType);
    }
  }
  return { slice, contentHashes };
}

export function encodeReadBlobsResponse(resp: ReadBlobsResponse): Uint8Array<ArrayBuffer> {
  const w = new ProtoWriter();
  for (const blob of resp.blobs) {
    const entry = new ProtoWriter();
    entry.writeString(1, blob.contentHash);
    entry.writeBytes(2, blob.data);
    w.writeMessage(1, entry.finish());
  }
  for (const missing of resp.missingHashes) {
    w.writeString(2, missing);
  }
  return w.finish();
}

export function decodeReadBlobsResponse(raw: Uint8Array): ReadBlobsResponse {
  const r = new ProtoReader(raw);
  const blobs: ReadBlobsEntry[] = [];
  const missingHashes: string[] = [];
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      const er = new ProtoReader(r.readBytes());
      let contentHash = "";
      let data: Uint8Array = new Uint8Array(0);
      while (!er.eof()) {
        const ef = er.readTag();
        if (ef.fieldNumber === 1 && ef.wireType === 2) {
          contentHash = er.readString();
        } else if (ef.fieldNumber === 2 && ef.wireType === 2) {
          data = new Uint8Array(er.readBytes());
        } else {
          er.skip(ef.wireType);
        }
      }
      blobs.push({ contentHash, data });
    } else if (fieldNumber === 2 && wireType === 2) {
      missingHashes.push(r.readString());
    } else {
      r.skip(wireType);
    }
  }
  return { blobs, missingHashes };
}

export function encodeReadBlobStreamRequest(req: ReadBlobStreamRequest): Uint8Array<ArrayBuffer> {
  const w = new ProtoWriter();
  if (req.slice) {
    w.writeMessage(1, encodeSliceRef(req.slice));
  }
  w.writeString(2, req.contentHash);
  w.writeInt64(3, req.offset);
  w.writeInt64(4, req.length);
  return w.finish();
}

export function decodeReadBlobStreamRequest(raw: Uint8Array): ReadBlobStreamRequest {
  const r = new ProtoReader(raw);
  let slice: SliceRef | undefined;
  let contentHash = "";
  let offset = 0;
  let length = 0;
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      slice = decodeSliceRef(r.readBytes());
    } else if (fieldNumber === 2 && wireType === 2) {
      contentHash = r.readString();
    } else if (fieldNumber === 3 && wireType === 0) {
      offset = r.readInt64Number();
    } else if (fieldNumber === 4 && wireType === 0) {
      length = r.readInt64Number();
    } else {
      r.skip(wireType);
    }
  }
  return { slice, contentHash, offset, length };
}

export function encodeReadBlobChunk(data: Uint8Array, offset: number, contentHash: string): Uint8Array<ArrayBuffer> {
  const w = new ProtoWriter();
  w.writeBytes(1, data);
  w.writeInt64(2, offset);
  w.writeString(3, contentHash);
  return w.finish();
}

// ---------------------------------------------------------------------------
// gRPC-Web framing helpers
// ---------------------------------------------------------------------------

export function encodeGrpcWebFrame(payload: Uint8Array, flags = 0x00): Uint8Array<ArrayBuffer> {
  const frame = new Uint8Array(new ArrayBuffer(5 + payload.byteLength));
  frame[0] = flags;
  new DataView(frame.buffer).setUint32(1, payload.byteLength, false);
  frame.set(payload, 5);
  return frame;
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
  let status = GRPC_STATUS_INTERNAL;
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
  const body = concatBytes(encodeGrpcWebFrame(message), encodeGrpcWebTrailers(GRPC_STATUS_OK));
  return new Response(body, { status: 200, headers });
}

export function grpcWebErrorResponse(
  grpcStatus: number,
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
  return new Response(encodeGrpcWebTrailers(grpcStatus, message), { status: 200, headers });
}
