// Typed Connect-ES gRPC-Web transport for Cloudflare Workers.
//
// Cloudflare Workers natively translates outbound `application/grpc-web+proto`
// requests with `cf: { grpcWeb: "convert" }` into native HTTP/2 `application/grpc`
// (including client-streaming, server-streaming, and full-duplex bidirectional
// streaming) against Gitslice's Go gRPC server (`api.gitslice.io`), avoiding
// Connect-JSON's base64 bloat (+33%) and enabling streaming BlobService RPCs.
//
// Service descriptors, method paths, and protobuf wire codecs are generated from
// `src/proto/core/v1/*.proto` via `buf generate --template buf.gen.workers.yaml`.

import {
  Code,
  ConnectError,
  createClient,
  type Client,
  type Interceptor,
  type Transport,
} from "@connectrpc/connect";
import {
  universalClientResponseFromFetch,
  type UniversalClientFn,
  type UniversalClientRequest,
} from "@connectrpc/connect/protocol";
import { createTransport } from "@connectrpc/connect/protocol-grpc-web";
import { BlobService } from "./gen/proto/core/v1/blob_pb.ts";
import { RepositoryService } from "./gen/proto/core/v1/repository_pb.ts";

export { Code, ConnectError, BlobService, RepositoryService };

export const GRPC_WEB_PROTO_CONTENT_TYPE = "application/grpc-web+proto";
const HTTP_STATUS_META_HEADER = "x-gitslice-http-status";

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

export function connectCodeToString(code: Code): string {
  switch (code) {
    case Code.Canceled:
      return "canceled";
    case Code.Unknown:
      return "unknown";
    case Code.InvalidArgument:
      return "invalid_argument";
    case Code.DeadlineExceeded:
      return "deadline_exceeded";
    case Code.NotFound:
      return "not_found";
    case Code.AlreadyExists:
      return "already_exists";
    case Code.PermissionDenied:
      return "permission_denied";
    case Code.ResourceExhausted:
      return "resource_exhausted";
    case Code.FailedPrecondition:
      return "failed_precondition";
    case Code.Aborted:
      return "aborted";
    case Code.OutOfRange:
      return "out_of_range";
    case Code.Unimplemented:
      return "unimplemented";
    case Code.Internal:
      return "internal";
    case Code.Unavailable:
      return "unavailable";
    case Code.DataLoss:
      return "data_loss";
    case Code.Unauthenticated:
      return "unauthenticated";
    default:
      return "unknown";
  }
}

export function connectCodeToHttpStatus(code: Code): number {
  switch (code) {
    case Code.Canceled:
      return 499;
    case Code.InvalidArgument:
    case Code.FailedPrecondition:
    case Code.OutOfRange:
      return 400;
    case Code.DeadlineExceeded:
      return 504;
    case Code.NotFound:
      return 404;
    case Code.AlreadyExists:
    case Code.Aborted:
      return 409;
    case Code.PermissionDenied:
      return 403;
    case Code.ResourceExhausted:
      return 429;
    case Code.Unimplemented:
      return 501;
    case Code.Unavailable:
      return 503;
    case Code.Unauthenticated:
      return 401;
    default:
      return 500;
  }
}

export function extractConnectErrorHttpStatus(err: ConnectError): number {
  const raw = err.metadata.get(HTTP_STATUS_META_HEADER);
  if (raw && /^\d{3}$/.test(raw)) {
    return Number(raw);
  }
  return connectCodeToHttpStatus(err.code);
}

function asyncIterableToReadableStream(iterable: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = iterable[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
    async cancel(reason) {
      if (iterator.throw) {
        try {
          await iterator.throw(reason);
        } catch {
          // ignore generator cancellation errors
        }
      }
    },
  });
}

// Universal Connect HTTP client backed by Cloudflare Workers fetch() with
// `cf: { grpcWeb: "convert" }` and streaming request bodies (`duplex: "half"`).
// Resolves `globalThis.fetch` per request when `fetchFn` is omitted so test
// harnesses that stub `globalThis.fetch` work without recreating clients.
export function createCloudflareGrpcWebClient(fetchFn?: typeof fetch): UniversalClientFn {
  return async function cloudflareGrpcWebClient(req: UniversalClientRequest) {
    const body = req.body === undefined ? null : asyncIterableToReadableStream(req.body);
    const activeFetch = fetchFn ?? globalThis.fetch;
    const res = await activeFetch(
      req.url,
      grpcConvertInit({
        method: req.method,
        headers: req.header,
        signal: req.signal,
        body,
        duplex: "half",
        redirect: "manual",
      }),
    );
    const uRes = universalClientResponseFromFetch(res);
    if (!res.ok) {
      const headers = new Headers(uRes.header);
      headers.set(HTTP_STATUS_META_HEADER, String(res.status));
      return {
        ...uRes,
        header: headers,
      };
    }
    return uRes;
  };
}

export interface CloudflareGrpcWebTransportOptions {
  baseUrl: string;
  token: string;
  fetchFn?: typeof fetch;
}

export function createCloudflareGrpcWebTransport(opts: CloudflareGrpcWebTransportOptions): Transport {
  const authInterceptor: Interceptor = (next) => (req) => {
    if (opts.token) {
      req.header.set("authorization", `Bearer ${opts.token}`);
    }
    return next(req);
  };

  return createTransport({
    httpClient: createCloudflareGrpcWebClient(opts.fetchFn),
    baseUrl: opts.baseUrl,
    useBinaryFormat: true,
    interceptors: [authInterceptor],
    acceptCompression: [],
    sendCompression: null,
    compressMinBytes: Number.MAX_SAFE_INTEGER,
    readMaxBytes: 0xffffffff,
    writeMaxBytes: 0xffffffff,
  });
}

export interface GitsliceGrpcClients {
  blob: Client<typeof BlobService>;
  repository: Client<typeof RepositoryService>;
}

export function createGitsliceGrpcClients(opts: CloudflareGrpcWebTransportOptions): GitsliceGrpcClients {
  const transport = createCloudflareGrpcWebTransport(opts);
  return {
    blob: createClient(BlobService, transport),
    repository: createClient(RepositoryService, transport),
  };
}
