// Minimal Connect-JSON + binary gRPC-Web client for the Gitslice API (gitslice.core.v1).
// Unary JSON RPCs use Connect-JSON; binary/streaming blob and file RPCs can use
// Cloudflare Workers' native gRPC conversion (`cf: { grpcWeb: "convert" }`) to
// avoid base64 payload overhead and unlock streaming BlobService methods.

import {
  Code,
  ConnectError,
  connectCodeToString,
  createGitsliceGrpcClients,
  extractConnectErrorHttpStatus,
  type GitsliceGrpcClients,
  type GrpcReadBlobChunk,
  type GrpcReadBlobsResult,
  type GrpcUploadBlobResult,
  type GrpcUploadBlobsEntry,
} from "./grpc.ts";
import type { UploadBlobChunk } from "./gen/proto/core/v1/blob_pb.ts";
import { create } from "@bufbuild/protobuf";
import { UploadBlobChunkSchema, UploadBlobInitSchema } from "./gen/proto/core/v1/blob_pb.ts";
import { EntryKind, SliceRefSchema } from "./gen/proto/core/v1/common_pb.ts";

export interface SliceRef {
  account: string;
  slice: string;
}

export interface FileEdit {
  op: "upsert" | "delete";
  path: string;
  blobId?: string;
  contentHash?: string;
  mode?: number;
}

export interface Changeset {
  id: string;
  handle?: string;
  status?: string;
  title?: string;
  description?: string;
  author?: string;
  baseCommitId?: string;
  currentPatchsetId?: string;
  currentPatchsetNumber?: string;
  commitId?: string;
  submitBlockedReason?: string;
  affectedPaths?: string[];
  patchsets?: PatchsetInfo[];
}

// What a review needs to know about one patchset.
export interface PatchsetInfo {
  id: string;
  number?: string;
  createdAt?: string;
  baseCommitId?: string;
  baseTreeId?: string;
  resultTreeId?: string;
  changedPaths?: string[];
}

export interface Patchset {
  id: string;
  number?: string;
}

export interface TreeEntry {
  path: string;
  name: string;
  kind?: "ENTRY_KIND_FILE" | "ENTRY_KIND_DIRECTORY" | "ENTRY_KIND_SYMLINK";
  mode?: number;
  treeId?: string;
  blobId?: string;
  contentHash?: string;
}

export interface Commit {
  id: string;
  message?: string;
  createdAt?: string;
}

export interface SubmitResult {
  status?: string;
  commitId?: string;
  newRefCommitId?: string;
}

export interface ConnectErrorDetail {
  type?: string;
  value?: string;
  debug?: unknown;
  [key: string]: unknown;
}

export interface ConnectErrorEnvelope {
  code: string;
  message: string;
  details: ConnectErrorDetail[];
}

export function parseConnectErrorEnvelope(text: string, fallbackMessage: string): ConnectErrorEnvelope {
  const trimmed = text.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as { code?: unknown; message?: unknown; details?: unknown };
        const code = typeof record.code === "string" && record.code.trim() ? record.code.trim() : "unknown";
        const message = typeof record.message === "string" && record.message.trim() ? record.message : fallbackMessage;
        const details = Array.isArray(record.details)
          ? record.details.filter((d): d is ConnectErrorDetail => Boolean(d && typeof d === "object" && !Array.isArray(d)))
          : [];
        return { code, message, details };
      }
    } catch {
      // not a Connect error body
    }
  }
  return {
    code: "unknown",
    message: trimmed || fallbackMessage,
    details: [],
  };
}

export const TARGET_REF = "refs/global/main";

export class GitsliceError extends Error {
  readonly httpStatus: number;
  readonly status: number;
  readonly code: string;
  readonly details: readonly ConnectErrorDetail[];

  constructor(
    httpStatus: number,
    code: string,
    message: string,
    details: readonly ConnectErrorDetail[] = [],
  ) {
    super(message);
    this.name = "GitsliceError";
    this.httpStatus = httpStatus;
    this.status = httpStatus;
    this.code = code;
    this.details = details;
  }

  static fromResponse(httpStatus: number, text: string, fallbackMessage = `HTTP ${httpStatus}`): GitsliceError {
    const env = parseConnectErrorEnvelope(text, fallbackMessage);
    return new GitsliceError(httpStatus, env.code, env.message, env.details);
  }

  get conflict(): boolean {
    // Stale path bases and same-path races surface as failed_precondition or
    // aborted with "conflict" in the message.
    return (
      (this.code === "failed_precondition" || this.code === "aborted") &&
      /conflict|stale|changed since|path base/i.test(this.message)
    );
  }

  get missingApproval(): boolean {
    return /required approvals/i.test(this.message);
  }
}

export interface GitsliceOptions {
  /**
   * Use Cloudflare Workers' native gRPC-Web -> gRPC conversion (`cf: { grpcWeb: "convert" }`)
   * for binary blob/file RPCs (`uploadBlob`, `readFile`, `readFileInTree`).
   * Automatically falls back to Connect-JSON if a non-Cloudflare origin responds with HTTP 415.
   */
  useGrpc?: boolean;
  /** Chunk size in bytes for client-streaming `uploadBlobStream` (default 256 KiB). */
  streamChunkBytes?: number;
}

const DEFAULT_STREAM_CHUNK_BYTES = 256 * 1024;
// Automatically stream single blobs above 4 MiB when binary gRPC is enabled.
const STREAM_UPLOAD_THRESHOLD_BYTES = 4 * 1024 * 1024;

export function gitsliceOptionsFromEnv(env: { GITSLICE_GRPC?: string } | undefined): GitsliceOptions {
  const raw = (env?.GITSLICE_GRPC ?? "").trim().toLowerCase();
  return {
    useGrpc: raw === "1" || raw === "true" || raw === "yes" || raw === "on",
  };
}

export class Gitslice {
  private readonly api: string;
  private readonly token: string;
  private readonly useGrpc: boolean;
  private readonly streamChunkBytes: number;
  private readonly grpc: GitsliceGrpcClients;

  constructor(api: string, token: string, opts: GitsliceOptions = {}) {
    this.api = api.replace(/\/+$/, "");
    this.token = token;
    this.useGrpc = opts.useGrpc ?? false;
    this.streamChunkBytes = opts.streamChunkBytes ?? DEFAULT_STREAM_CHUNK_BYTES;
    this.grpc = createGitsliceGrpcClients({ baseUrl: this.api, token: this.token });
  }

  get grpcEnabled(): boolean {
    return this.useGrpc;
  }

  private async callGrpcRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof ConnectError) {
          const httpStatus = extractConnectErrorHttpStatus(err);
          const code = connectCodeToString(err.code);
          const wrapped = new GitsliceError(httpStatus, code, err.rawMessage || code);
          lastError = wrapped;
          const retryable = err.code === Code.Unavailable || httpStatus === 502 || httpStatus === 503;
          if (!retryable || attempt === 3) {
            throw wrapped;
          }
          await sleep(250 * 2 ** attempt);
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  async call<T>(service: string, method: string, body: unknown): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetch(`${this.api}/gitslice.core.v1.${service}/${method}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (res.ok) {
        return (text ? JSON.parse(text) : {}) as T;
      }
      const err = GitsliceError.fromResponse(res.status, text, `${service}/${method}: HTTP ${res.status}`);
      lastError = err;
      // Cloud Run cold starts and overload: retry transient failures only.
      if (res.status !== 503 && res.status !== 502 && err.code !== "unavailable") {
        throw err;
      }
      await sleep(250 * 2 ** attempt);
    }
    throw lastError;
  }

  async uploadBlob(slice: SliceRef, data: Uint8Array): Promise<{ blobId: string; contentHash: string }> {
    if (this.useGrpc) {
      try {
        if (data.byteLength > STREAM_UPLOAD_THRESHOLD_BYTES) {
          const res = await this.uploadBlobStream(slice, chunkUint8Array(data, this.streamChunkBytes), "", data.byteLength);
          return { blobId: res.blobId, contentHash: res.contentHash };
        }
        const res = await this.uploadBlobBinary(slice, data);
        return { blobId: res.blobId, contentHash: res.contentHash };
      } catch (err) {
        if (!(err instanceof GitsliceError && err.httpStatus === 415)) {
          throw err;
        }
      }
    }
    return this.call("BlobService", "UploadBlob", { slice, data: toBase64(data) });
  }

  // Binary protobuf BlobService/UploadBlob via Cloudflare Workers gRPC conversion (no base64).
  uploadBlobBinary(slice: SliceRef, data: Uint8Array, contentHash = ""): Promise<GrpcUploadBlobResult> {
    return this.callGrpcRetry(async () => {
      const res = await this.grpc.blob.uploadBlob({ slice, data, contentHash });
      return { blobId: res.blobId, contentHash: res.contentHash, size: Number(res.size) };
    });
  }

  // Batched binary BlobService/UploadBlobs via Cloudflare Workers gRPC conversion.
  uploadBlobs(slice: SliceRef, blobs: readonly GrpcUploadBlobsEntry[]): Promise<GrpcUploadBlobResult[]> {
    return this.callGrpcRetry(async () => {
      const res = await this.grpc.blob.uploadBlobs({
        slice,
        blobs: blobs.map((blob) => ({ contentHash: blob.contentHash ?? "", data: blob.data })),
      });
      return res.blobs.map((b) => ({ blobId: b.blobId, contentHash: b.contentHash, size: Number(b.size) }));
    });
  }

  // Client-streaming BlobService/UploadBlobStream for large blobs without buffering base64.
  uploadBlobStream(
    slice: SliceRef,
    chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    contentHash = "",
    size?: number,
  ): Promise<GrpcUploadBlobResult> {
    const stream = async function* (): AsyncGenerator<UploadBlobChunk, void, void> {
      yield create(UploadBlobChunkSchema, {
        payload: {
          case: "init",
          value: create(UploadBlobInitSchema, {
            slice: create(SliceRefSchema, slice),
            contentHash,
            ...(size !== undefined ? { size: BigInt(size) } : {}),
          }),
        },
      });
      for await (const part of chunks) {
        if (part.byteLength > 0) {
          yield create(UploadBlobChunkSchema, {
            payload: { case: "data", value: part },
          });
        }
      }
    };
    return this.callGrpcRetry(async () => {
      const res = await this.grpc.blob.uploadBlobStream(stream());
      return { blobId: res.blobId, contentHash: res.contentHash, size: Number(res.size) };
    });
  }

  // Batched binary BlobService/ReadBlobs via Cloudflare Workers gRPC conversion.
  readBlobs(slice: SliceRef, contentHashes: readonly string[]): Promise<GrpcReadBlobsResult> {
    return this.callGrpcRetry(async () => {
      const res = await this.grpc.blob.readBlobs({ slice, contentHashes: [...contentHashes] });
      return {
        blobs: res.blobs.map((b) => ({ contentHash: b.contentHash, data: b.data })),
        missingHashes: res.missingHashes,
      };
    });
  }

  // Server-streaming BlobService/ReadBlobStream yielding raw binary chunks.
  async *readBlobStream(
    slice: SliceRef,
    contentHash: string,
    opts: { offset?: number; length?: number } = {},
  ): AsyncGenerator<GrpcReadBlobChunk, void, void> {
    try {
      for await (const chunk of this.grpc.blob.readBlobStream({
        slice,
        contentHash,
        offset: BigInt(opts.offset ?? 0),
        length: BigInt(opts.length ?? 0),
      })) {
        yield {
          data: chunk.data,
          offset: Number(chunk.offset),
          contentHash: chunk.contentHash,
        };
      }
    } catch (err) {
      if (err instanceof ConnectError) {
        const httpStatus = extractConnectErrorHttpStatus(err);
        const code = connectCodeToString(err.code);
        throw new GitsliceError(httpStatus, code, err.rawMessage || code);
      }
      throw err;
    }
  }

  // Binary protobuf RepositoryService/ReadFile (no base64). Returns null on NOT_FOUND.
  async readFileBinary(
    commitId: string,
    path: string,
    slice: SliceRef,
    rootTreeId?: string,
  ): Promise<Uint8Array | null> {
    try {
      return await this.callGrpcRetry(async () => {
        const res = await this.grpc.repository.readFile({
          commitId,
          path,
          slice,
          rootTreeId: rootTreeId ?? "",
        });
        return res.data;
      });
    } catch (err) {
      if (
        err instanceof GitsliceError &&
        (err.code === "not_found" || err.httpStatus === 404)
      ) {
        return null;
      }
      if (err instanceof ConnectError && err.code === Code.NotFound) {
        return null;
      }
      throw err;
    }
  }

  // Batched binary RepositoryService/ReadFiles (up to 1000 paths, 32 MiB total).
  async readFilesBinary(
    commitId: string,
    paths: readonly string[],
    slice: SliceRef,
    rootTreeId?: string,
  ): Promise<Map<string, Uint8Array>> {
    const out = new Map<string, Uint8Array>();
    if (paths.length === 0) return out;
    const res = await this.callGrpcRetry(() =>
      this.grpc.repository.readFiles({
        commitId,
        paths: [...paths],
        slice,
        rootTreeId: rootTreeId ?? "",
      }),
    );
    for (const file of res.files) {
      out.set(file.path, file.data);
    }
    return out;
  }

  // Reads a set of paths from a commit or rootTreeId, using a single batched
  // binary ReadFiles RPC when gRPC is enabled and transparently falling back to
  // per-file reads when a path is absent (added/deleted) or exceeds batch size.
  async readFilesMap(
    commitId: string,
    paths: readonly string[],
    slice: SliceRef,
    rootTreeId?: string,
  ): Promise<Map<string, Uint8Array | null>> {
    const out = new Map<string, Uint8Array | null>();
    if (paths.length === 0) return out;
    if (this.useGrpc && paths.length > 1) {
      try {
        const batched = await this.readFilesBinary(commitId, paths, slice, rootTreeId);
        for (const p of paths) {
          out.set(p, batched.get(p) ?? null);
        }
        return out;
      } catch (err) {
        const fallback =
          err instanceof GitsliceError &&
          (err.httpStatus === 415 ||
            err.httpStatus === 404 ||
            err.code === "not_found" ||
            err.code === "resource_exhausted");
        if (!fallback) {
          throw err;
        }
      }
    }
    const entries = await Promise.all(
      paths.map(async (p) => {
        const data = rootTreeId
          ? await this.readFileInTree(rootTreeId, commitId, p, slice)
          : await this.readFile(commitId, p, slice);
        return [p, data] as const;
      }),
    );
    for (const [p, data] of entries) {
      out.set(p, data);
    }
    return out;
  }

  // Server-streaming RepositoryService/Checkout listing all tree entries in a
  // slice at commitId in a single RPC (no recursive ListDirectory round-trips).
  async checkoutEntries(slice: SliceRef, commitId: string): Promise<TreeEntry[]> {
    const out: TreeEntry[] = [];
    try {
      for await (const msg of this.grpc.repository.checkout({
        slice,
        commitId,
        includeContent: false,
      })) {
        if (msg.part.case !== "entries") continue;
        for (const entry of msg.part.value.entries) {
          out.push({
            path: entry.path,
            name: entry.name,
            kind: entryKindToString(entry.kind),
            mode: entry.mode,
            treeId: entry.treeId || undefined,
            blobId: entry.blobId || undefined,
            contentHash: entry.contentHash || undefined,
          });
        }
      }
      return out;
    } catch (err) {
      if (err instanceof ConnectError) {
        const httpStatus = extractConnectErrorHttpStatus(err);
        const code = connectCodeToString(err.code);
        throw new GitsliceError(httpStatus, code, err.rawMessage || code);
      }
      throw err;
    }
  }

  createChangeset(slice: SliceRef, baseCommitId: string, title: string, description: string): Promise<Changeset> {
    return this.call("ChangesetService", "CreateChangeset", {
      authoringSlice: slice,
      targetRef: TARGET_REF,
      baseCommitId,
      title,
      description,
    });
  }

  updateChangeset(changesetId: string, baseCommitId: string, fileEdits: FileEdit[], expectedCurrentPatchsetId?: string): Promise<Patchset> {
    return this.call("ChangesetService", "UpdateChangeset", {
      changesetId,
      baseCommitId,
      fileEdits,
      ...(expectedCurrentPatchsetId ? { expectedCurrentPatchsetId } : {}),
    });
  }

  abandon(changesetId: string): Promise<unknown> {
    return this.call("ChangesetService", "AbandonChangeset", { changesetId });
  }

  approve(changesetId: string): Promise<unknown> {
    return this.call("ChangesetService", "ApproveChangeset", { changesetId });
  }

  submit(changesetId: string, expectedCurrentPatchsetId: string): Promise<SubmitResult> {
    return this.call("ChangesetService", "SubmitChangeset", { changesetId, expectedCurrentPatchsetId });
  }

  getChangeset(changesetId: string): Promise<Changeset> {
    return this.call<{ changeset?: Changeset } & Changeset>("ChangesetService", "GetChangeset", { changesetId }).then(
      (res) => res.changeset ?? res,
    );
  }

  // listChangesets returns a slice's changesets with their patchsets.
  async listChangesets(slice: SliceRef, status: string, limit = 200): Promise<Changeset[]> {
    const res = await this.call<{ changesets?: Changeset[] }>("ChangesetService", "ListChangesets", { authoringSlice: slice, status, limit });
    return res.changesets ?? [];
  }

  // readFileInTree reads a file from a patchset's result tree (a preview of
  // what the slice would look like), or null when the patchset deletes it.
  async readFileInTree(rootTreeId: string, commitId: string, path: string, slice: SliceRef): Promise<Uint8Array | null> {
    if (this.useGrpc) {
      try {
        return await this.readFileBinary(commitId, path, slice, rootTreeId);
      } catch (err) {
        if (!(err instanceof GitsliceError && err.httpStatus === 415)) {
          throw err;
        }
      }
    }
    try {
      const res = await this.call<{ data?: string }>("RepositoryService", "ReadFile", { commitId, rootTreeId, path, slice });
      return fromBase64(res.data ?? "");
    } catch (err) {
      if (err instanceof GitsliceError && (err.code === "not_found" || err.httpStatus === 404)) return null;
      throw err;
    }
  }

  async headCommit(): Promise<string> {
    const res = await this.call<{ ref?: { commitId?: string }; commitId?: string }>("RepositoryService", "GetRef", {
      refName: TARGET_REF,
    });
    const id = res.ref?.commitId ?? res.commitId;
    if (!id) throw new Error("GetRef returned no commit");
    return id;
  }

  async listDirectory(commitId: string, path: string, slice: SliceRef): Promise<TreeEntry[]> {
    const out: TreeEntry[] = [];
    let cursor = "";
    do {
      const res = await this.call<{ entries?: TreeEntry[]; nextCursor?: string }>("RepositoryService", "ListDirectory", {
        commitId,
        path,
        slice,
        cursor,
        pageSize: 500,
      });
      out.push(...(res.entries ?? []));
      cursor = res.nextCursor ?? "";
    } while (cursor);
    return out;
  }

  // listCommits returns the commits visible through the slice, newest first.
  async listCommits(slice: SliceRef): Promise<Commit[]> {
    const out: Commit[] = [];
    let pageToken = "";
    do {
      const res = await this.call<{ commits?: Commit[]; nextPageToken?: string }>("RepositoryService", "ListCommits", {
        refName: TARGET_REF,
        slice,
        limit: 200,
        pageToken,
      });
      out.push(...(res.commits ?? []));
      pageToken = res.nextPageToken ?? "";
    } while (pageToken);
    return out;
  }

  // readFile returns null when the path does not exist at that commit.
  async readFile(commitId: string, path: string, slice: SliceRef): Promise<Uint8Array | null> {
    if (this.useGrpc) {
      try {
        return await this.readFileBinary(commitId, path, slice);
      } catch (err) {
        if (!(err instanceof GitsliceError && err.httpStatus === 415)) {
          throw err;
        }
      }
    }
    try {
      const res = await this.call<{ data?: string }>("RepositoryService", "ReadFile", { commitId, path, slice });
      return fromBase64(res.data ?? "");
    } catch (err) {
      if (err instanceof GitsliceError && (err.code === "not_found" || err.httpStatus === 404)) {
        return null;
      }
      throw err;
    }
  }
}

function entryKindToString(kind: EntryKind): TreeEntry["kind"] {
  switch (kind) {
    case EntryKind.FILE:
      return "ENTRY_KIND_FILE";
    case EntryKind.DIRECTORY:
      return "ENTRY_KIND_DIRECTORY";
    case EntryKind.SYMLINK:
      return "ENTRY_KIND_SYMLINK";
    default:
      return undefined;
  }
}

function* chunkUint8Array(data: Uint8Array, chunkBytes: number): Generator<Uint8Array> {
  const size = Math.max(1, chunkBytes);
  for (let offset = 0; offset < data.byteLength; offset += size) {
    yield data.subarray(offset, Math.min(data.byteLength, offset + size));
  }
}

export function toBase64(data: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < data.length; i += chunk) {
    binary += String.fromCharCode(...data.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
