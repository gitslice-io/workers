// Minimal, zero-dependency gRPC-Web + proto3 binary transport for Cloudflare Workers.
//
// Cloudflare Workers natively translates outbound `application/grpc-web+proto`
// requests with `cf: { grpcWeb: "convert" }` into native HTTP/2 `application/grpc`
// (including client-streaming, server-streaming, and full-duplex bidirectional
// streaming) against Gitslice's Go gRPC server (`api.gitslice.io`), avoiding
// Connect-JSON's base64 bloat (+33%) and enabling streaming blob RPCs.

export const GRPC_WEB_PROTO_CONTENT_TYPE = "application/grpc-web+proto";

export const GRPC_STATUS_OK = 0;
export const GRPC_STATUS_CANCELLED = 1;
export const GRPC_STATUS_UNKNOWN = 2;
export const GRPC_STATUS_INVALID_ARGUMENT = 3;
export const GRPC_STATUS_DEADLINE_EXCEEDED = 4;
export const GRPC_STATUS_NOT_FOUND = 5;
export const GRPC_STATUS_ALREADY_EXISTS = 6;
export const GRPC_STATUS_PERMISSION_DENIED = 7;
export const GRPC_STATUS_RESOURCE_EXHAUSTED = 8;
export const GRPC_STATUS_FAILED_PRECONDITION = 9;
export const GRPC_STATUS_ABORTED = 10;
export const GRPC_STATUS_UNIMPLEMENTED = 12;
export const GRPC_STATUS_INTERNAL = 13;
export const GRPC_STATUS_UNAVAILABLE = 14;
export const GRPC_STATUS_UNAUTHENTICATED = 16;

export interface GrpcSliceRef {
  account: string;
  slice: string;
}

export interface GrpcUploadBlobResult {
  blobId: string;
  contentHash: string;
  size: number;
}

export interface GrpcUploadBlobsEntry {
  contentHash?: string;
  data: Uint8Array;
}

export interface GrpcReadBlobsEntry {
  contentHash: string;
  data: Uint8Array;
}

export interface GrpcReadBlobsResult {
  blobs: GrpcReadBlobsEntry[];
  missingHashes: string[];
}

export interface GrpcReadBlobChunk {
  data: Uint8Array;
  offset: number;
  contentHash: string;
}

export interface GrpcReadFileResult {
  data: Uint8Array;
  offset: number;
  contentHash: string;
}

export interface GrpcTrailers {
  status: number;
  message: string;
  headers: Map<string, string>;
}

export class GrpcStatusError extends Error {
  readonly grpcStatus: number;
  readonly code: string;
  readonly httpStatus: number;

  constructor(grpcStatus: number, message: string, httpStatus?: number) {
    super(message || grpcStatusToCode(grpcStatus));
    this.name = "GrpcStatusError";
    this.grpcStatus = grpcStatus;
    this.code = grpcStatusToCode(grpcStatus);
    this.httpStatus = httpStatus ?? grpcStatusToHttpStatus(grpcStatus);
  }
}

export function grpcStatusToCode(status: number): string {
  switch (status) {
    case 0:
      return "ok";
    case 1:
      return "canceled";
    case 2:
      return "unknown";
    case 3:
      return "invalid_argument";
    case 4:
      return "deadline_exceeded";
    case 5:
      return "not_found";
    case 6:
      return "already_exists";
    case 7:
      return "permission_denied";
    case 8:
      return "resource_exhausted";
    case 9:
      return "failed_precondition";
    case 10:
      return "aborted";
    case 11:
      return "out_of_range";
    case 12:
      return "unimplemented";
    case 13:
      return "internal";
    case 14:
      return "unavailable";
    case 15:
      return "data_loss";
    case 16:
      return "unauthenticated";
    default:
      return "unknown";
  }
}

export function grpcStatusToHttpStatus(status: number): number {
  switch (status) {
    case 0:
      return 200;
    case 1:
      return 499;
    case 3:
    case 9:
    case 11:
      return 400;
    case 4:
      return 504;
    case 5:
      return 404;
    case 6:
    case 10:
      return 409;
    case 7:
      return 403;
    case 8:
      return 429;
    case 12:
      return 501;
    case 14:
      return 503;
    case 16:
      return 401;
    default:
      return 500;
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---------------------------------------------------------------------------
// Minimal proto3 binary writer & reader (varint + length-delimited + skip)
// ---------------------------------------------------------------------------

class ProtoWriter {
  private readonly parts: Uint8Array[] = [];
  private totalLength = 0;

  writeVarint(value: number | bigint): void {
    let v = typeof value === "bigint" ? value : BigInt(value);
    if (v < 0n) {
      // Two's complement 64-bit encoding for negative int64 values.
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

  writeInt64(fieldNumber: number, value: number | undefined, emitZero = false): void {
    if (value === undefined) return;
    if (value === 0 && !emitZero) return;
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
// gitslice.core.v1 protobuf codecs
// ---------------------------------------------------------------------------

export function encodeSliceRef(slice: GrpcSliceRef): Uint8Array<ArrayBuffer> {
  const w = new ProtoWriter();
  w.writeString(1, slice.account);
  w.writeString(2, slice.slice);
  return w.finish();
}

export function encodeUploadBlobRequest(
  slice: GrpcSliceRef,
  data: Uint8Array,
  contentHash = "",
): Uint8Array<ArrayBuffer> {
  const w = new ProtoWriter();
  w.writeString(1, contentHash);
  w.writeBytes(2, data);
  w.writeMessage(3, encodeSliceRef(slice));
  return w.finish();
}

export function decodeUploadBlobResponse(raw: Uint8Array): GrpcUploadBlobResult {
  const r = new ProtoReader(raw);
  let blobId = "";
  let contentHash = "";
  let size = 0;
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      blobId = r.readString();
    } else if (fieldNumber === 2 && wireType === 2) {
      contentHash = r.readString();
    } else if (fieldNumber === 3 && wireType === 0) {
      size = r.readInt64Number();
    } else {
      r.skip(wireType);
    }
  }
  return { blobId, contentHash, size };
}

export function encodeUploadBlobsRequest(
  slice: GrpcSliceRef,
  blobs: readonly GrpcUploadBlobsEntry[],
): Uint8Array<ArrayBuffer> {
  const w = new ProtoWriter();
  w.writeMessage(1, encodeSliceRef(slice));
  for (const blob of blobs) {
    const entry = new ProtoWriter();
    entry.writeString(1, blob.contentHash);
    entry.writeBytes(2, blob.data);
    w.writeMessage(2, entry.finish());
  }
  return w.finish();
}

export function decodeUploadBlobsResponse(raw: Uint8Array): GrpcUploadBlobResult[] {
  const r = new ProtoReader(raw);
  const blobs: GrpcUploadBlobResult[] = [];
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      blobs.push(decodeUploadBlobResponse(r.readBytes()));
    } else {
      r.skip(wireType);
    }
  }
  return blobs;
}

export function encodeUploadBlobInitChunk(
  slice: GrpcSliceRef,
  contentHash = "",
  size?: number,
): Uint8Array<ArrayBuffer> {
  const init = new ProtoWriter();
  init.writeMessage(1, encodeSliceRef(slice));
  init.writeString(2, contentHash);
  if (size !== undefined) {
    init.writeInt64(3, size, true);
  }
  const chunk = new ProtoWriter();
  chunk.writeMessage(1, init.finish());
  return chunk.finish();
}

export function encodeUploadBlobDataChunk(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const chunk = new ProtoWriter();
  chunk.writeBytes(2, data);
  return chunk.finish();
}

export function encodeReadBlobsRequest(
  slice: GrpcSliceRef,
  contentHashes: readonly string[],
): Uint8Array<ArrayBuffer> {
  const w = new ProtoWriter();
  w.writeMessage(1, encodeSliceRef(slice));
  for (const hash of contentHashes) {
    w.writeString(2, hash);
  }
  return w.finish();
}

export function decodeReadBlobsResponse(raw: Uint8Array): GrpcReadBlobsResult {
  const r = new ProtoReader(raw);
  const blobs: GrpcReadBlobsEntry[] = [];
  const missingHashes: string[] = [];
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      const entryReader = new ProtoReader(r.readBytes());
      let contentHash = "";
      let data: Uint8Array = new Uint8Array(0);
      while (!entryReader.eof()) {
        const ef = entryReader.readTag();
        if (ef.fieldNumber === 1 && ef.wireType === 2) {
          contentHash = entryReader.readString();
        } else if (ef.fieldNumber === 2 && ef.wireType === 2) {
          data = new Uint8Array(entryReader.readBytes());
        } else {
          entryReader.skip(ef.wireType);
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

export function encodeReadBlobStreamRequest(
  slice: GrpcSliceRef,
  contentHash: string,
  offset = 0,
  length = 0,
): Uint8Array<ArrayBuffer> {
  const w = new ProtoWriter();
  w.writeMessage(1, encodeSliceRef(slice));
  w.writeString(2, contentHash);
  w.writeInt64(3, offset);
  w.writeInt64(4, length);
  return w.finish();
}

export function decodeReadBlobChunk(raw: Uint8Array): GrpcReadBlobChunk {
  const r = new ProtoReader(raw);
  let data: Uint8Array = new Uint8Array(0);
  let offset = 0;
  let contentHash = "";
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      data = new Uint8Array(r.readBytes());
    } else if (fieldNumber === 2 && wireType === 0) {
      offset = r.readInt64Number();
    } else if (fieldNumber === 3 && wireType === 2) {
      contentHash = r.readString();
    } else {
      r.skip(wireType);
    }
  }
  return { data, offset, contentHash };
}

export function encodeReadFileRequest(opts: {
  commitId?: string;
  path: string;
  offset?: number;
  length?: number;
  rootTreeId?: string;
  slice?: GrpcSliceRef;
}): Uint8Array<ArrayBuffer> {
  const w = new ProtoWriter();
  w.writeString(1, opts.commitId);
  w.writeString(2, opts.path);
  w.writeInt64(3, opts.offset);
  w.writeInt64(4, opts.length);
  w.writeString(5, opts.rootTreeId);
  if (opts.slice) {
    w.writeMessage(6, encodeSliceRef(opts.slice));
  }
  return w.finish();
}

export function decodeReadFileResponse(raw: Uint8Array): GrpcReadFileResult {
  const r = new ProtoReader(raw);
  let data: Uint8Array = new Uint8Array(0);
  let offset = 0;
  let contentHash = "";
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      data = new Uint8Array(r.readBytes());
    } else if (fieldNumber === 2 && wireType === 0) {
      offset = r.readInt64Number();
    } else if (fieldNumber === 3 && wireType === 2) {
      contentHash = r.readString();
    } else {
      r.skip(wireType);
    }
  }
  return { data, offset, contentHash };
}

// ---------------------------------------------------------------------------
// gRPC-Web framing (RFC / grpc-web specification)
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
  const headers = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const idx = rawLine.indexOf(":");
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim().toLowerCase();
    const val = rawLine.slice(idx + 1).trim();
    headers.set(key, val);
  }
  const statusRaw = headers.get("grpc-status");
  const status = statusRaw !== undefined && /^\d+$/.test(statusRaw) ? Number(statusRaw) : GRPC_STATUS_UNKNOWN;
  const msgRaw = headers.get("grpc-message") ?? "";
  let message = msgRaw;
  try {
    message = decodeURIComponent(msgRaw);
  } catch {
    // preserve raw trailer message if not valid percent-encoding
  }
  return { status, message, headers };
}

function readHeaderTrailers(headers: Headers): GrpcTrailers | null {
  const statusRaw = headers.get("grpc-status");
  if (statusRaw === null) return null;
  const status = /^\d+$/.test(statusRaw.trim()) ? Number(statusRaw.trim()) : GRPC_STATUS_UNKNOWN;
  const msgRaw = headers.get("grpc-message") ?? "";
  let message = msgRaw;
  try {
    message = decodeURIComponent(msgRaw);
  } catch {
    // preserve raw header message
  }
  const map = new Map<string, string>();
  map.set("grpc-status", statusRaw.trim());
  if (msgRaw) map.set("grpc-message", msgRaw);
  return { status, message, headers: map };
}

export interface DecodedGrpcWebUnary {
  message: Uint8Array;
  trailers: GrpcTrailers;
}

export function decodeGrpcWebUnary(body: Uint8Array, responseHeaders?: Headers): DecodedGrpcWebUnary {
  let offset = 0;
  let message: Uint8Array = new Uint8Array(0);
  let trailers: GrpcTrailers | null = null;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);

  while (offset + 5 <= body.byteLength) {
    const flags = body[offset];
    const length = view.getUint32(offset + 1, false);
    offset += 5;
    if (offset + length > body.byteLength) {
      throw new GrpcStatusError(GRPC_STATUS_INTERNAL, "truncated gRPC-Web frame");
    }
    const payload = body.subarray(offset, offset + length);
    offset += length;
    if ((flags & 0x80) !== 0) {
      if ((flags & 0x01) !== 0) {
        throw new GrpcStatusError(GRPC_STATUS_INTERNAL, "compressed gRPC-Web trailers are unsupported");
      }
      trailers = parseGrpcWebTrailers(payload);
    } else {
      if ((flags & 0x01) !== 0) {
        throw new GrpcStatusError(GRPC_STATUS_INTERNAL, "compressed gRPC-Web frame is unsupported");
      }
      message = payload;
    }
  }
  if (offset !== body.byteLength) {
    throw new GrpcStatusError(GRPC_STATUS_INTERNAL, "trailing bytes in gRPC-Web response");
  }

  if (!trailers && responseHeaders) {
    trailers = readHeaderTrailers(responseHeaders);
  }
  if (!trailers) {
    trailers = { status: GRPC_STATUS_OK, message: "", headers: new Map([["grpc-status", "0"]]) };
  }
  return { message, trailers };
}

// Streams gRPC-Web data frames incrementally from a Response body and enforces
// final grpc-status from either HTTP headers (trailers-only) or the 0x80 trailer frame.
export async function* decodeGrpcWebStream(response: Response): AsyncGenerator<Uint8Array, void, void> {
  const headerTrailers = readHeaderTrailers(response.headers);
  if (headerTrailers && headerTrailers.status !== GRPC_STATUS_OK) {
    if (response.body) {
      await response.body.cancel().catch(() => {});
    }
    throw new GrpcStatusError(headerTrailers.status, headerTrailers.message);
  }
  if (!response.body) {
    if (headerTrailers && headerTrailers.status !== GRPC_STATUS_OK) {
      throw new GrpcStatusError(headerTrailers.status, headerTrailers.message);
    }
    return;
  }

  const reader = response.body.getReader();
  let buf = new Uint8Array(0);
  let trailers: GrpcTrailers | null = null;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value && value.byteLength > 0) {
        const merged = new Uint8Array(buf.byteLength + value.byteLength);
        merged.set(buf, 0);
        merged.set(value, buf.byteLength);
        buf = merged;
      }

      while (buf.byteLength >= 5) {
        const flags = buf[0];
        const length = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(1, false);
        if (buf.byteLength < 5 + length) {
          break;
        }
        const payload = buf.slice(5, 5 + length);
        buf = buf.subarray(5 + length);
        if ((flags & 0x80) !== 0) {
          if ((flags & 0x01) !== 0) {
            throw new GrpcStatusError(GRPC_STATUS_INTERNAL, "compressed gRPC-Web trailers are unsupported");
          }
          trailers = parseGrpcWebTrailers(payload);
        } else {
          if ((flags & 0x01) !== 0) {
            throw new GrpcStatusError(GRPC_STATUS_INTERNAL, "compressed gRPC-Web frame is unsupported");
          }
          yield payload;
        }
      }

      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }

  if (buf.byteLength > 0) {
    throw new GrpcStatusError(GRPC_STATUS_INTERNAL, "truncated gRPC-Web stream");
  }
  const finalTrailers = trailers ?? headerTrailers;
  if (finalTrailers && finalTrailers.status !== GRPC_STATUS_OK) {
    throw new GrpcStatusError(finalTrailers.status, finalTrailers.message);
  }
}

// ---------------------------------------------------------------------------
// Outbound Cloudflare Workers gRPC-Web -> native gRPC fetch helpers
// ---------------------------------------------------------------------------

export interface CloudflareGrpcRequestInit extends RequestInit {
  cf?: { grpcWeb?: "convert" | "passthrough" };
  duplex?: "half";
}

export function grpcConvertInit(init: RequestInit & { duplex?: "half" }): CloudflareGrpcRequestInit {
  return {
    ...init,
    cf: { grpcWeb: "convert" },
  };
}

export async function callGrpcWebUnary(
  url: string,
  token: string,
  requestMessage: Uint8Array,
  fetchFn: typeof fetch = fetch,
): Promise<Uint8Array> {
  const res = await fetchFn(
    url,
    grpcConvertInit({
      method: "POST",
      headers: {
        "content-type": GRPC_WEB_PROTO_CONTENT_TYPE,
        accept: GRPC_WEB_PROTO_CONTENT_TYPE,
        authorization: `Bearer ${token}`,
      },
      body: encodeGrpcWebFrame(requestMessage),
    }),
  );
  if (!res.ok) {
    const headerTrailers = readHeaderTrailers(res.headers);
    const text = await res.text().catch(() => "");
    if (headerTrailers && headerTrailers.status !== GRPC_STATUS_OK) {
      throw new GrpcStatusError(headerTrailers.status, headerTrailers.message, res.status);
    }
    throw new GrpcStatusError(httpStatusToGrpcStatus(res.status), text.trim() || `HTTP ${res.status}`, res.status);
  }
  const body = new Uint8Array(await res.arrayBuffer());
  const decoded = decodeGrpcWebUnary(body, res.headers);
  if (decoded.trailers.status !== GRPC_STATUS_OK) {
    throw new GrpcStatusError(decoded.trailers.status, decoded.trailers.message);
  }
  return decoded.message;
}

export async function callGrpcWebClientStream(
  url: string,
  token: string,
  messages: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  fetchFn: typeof fetch = fetch,
): Promise<Uint8Array> {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const msg of messages) {
          controller.enqueue(encodeGrpcWebFrame(msg));
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });

  const res = await fetchFn(
    url,
    grpcConvertInit({
      method: "POST",
      headers: {
        "content-type": GRPC_WEB_PROTO_CONTENT_TYPE,
        accept: GRPC_WEB_PROTO_CONTENT_TYPE,
        authorization: `Bearer ${token}`,
      },
      body,
      duplex: "half",
    }),
  );
  if (!res.ok) {
    const headerTrailers = readHeaderTrailers(res.headers);
    const text = await res.text().catch(() => "");
    if (headerTrailers && headerTrailers.status !== GRPC_STATUS_OK) {
      throw new GrpcStatusError(headerTrailers.status, headerTrailers.message, res.status);
    }
    throw new GrpcStatusError(httpStatusToGrpcStatus(res.status), text.trim() || `HTTP ${res.status}`, res.status);
  }
  const respBytes = new Uint8Array(await res.arrayBuffer());
  const decoded = decodeGrpcWebUnary(respBytes, res.headers);
  if (decoded.trailers.status !== GRPC_STATUS_OK) {
    throw new GrpcStatusError(decoded.trailers.status, decoded.trailers.message);
  }
  return decoded.message;
}

export async function* callGrpcWebServerStream(
  url: string,
  token: string,
  requestMessage: Uint8Array,
  fetchFn: typeof fetch = fetch,
): AsyncGenerator<Uint8Array, void, void> {
  const res = await fetchFn(
    url,
    grpcConvertInit({
      method: "POST",
      headers: {
        "content-type": GRPC_WEB_PROTO_CONTENT_TYPE,
        accept: GRPC_WEB_PROTO_CONTENT_TYPE,
        authorization: `Bearer ${token}`,
      },
      body: encodeGrpcWebFrame(requestMessage),
    }),
  );
  if (!res.ok) {
    const headerTrailers = readHeaderTrailers(res.headers);
    const text = await res.text().catch(() => "");
    if (headerTrailers && headerTrailers.status !== GRPC_STATUS_OK) {
      throw new GrpcStatusError(headerTrailers.status, headerTrailers.message, res.status);
    }
    throw new GrpcStatusError(httpStatusToGrpcStatus(res.status), text.trim() || `HTTP ${res.status}`, res.status);
  }
  yield* decodeGrpcWebStream(res);
}

function httpStatusToGrpcStatus(status: number): number {
  switch (status) {
    case 400:
      return GRPC_STATUS_INVALID_ARGUMENT;
    case 401:
      return GRPC_STATUS_UNAUTHENTICATED;
    case 403:
      return GRPC_STATUS_PERMISSION_DENIED;
    case 404:
      return GRPC_STATUS_NOT_FOUND;
    case 409:
      return GRPC_STATUS_ABORTED;
    case 429:
      return GRPC_STATUS_RESOURCE_EXHAUSTED;
    case 501:
      return GRPC_STATUS_UNIMPLEMENTED;
    case 502:
    case 503:
      return GRPC_STATUS_UNAVAILABLE;
    case 504:
      return GRPC_STATUS_DEADLINE_EXCEEDED;
    default:
      return GRPC_STATUS_UNKNOWN;
  }
}
