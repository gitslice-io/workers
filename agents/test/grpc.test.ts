import assert from "node:assert/strict";
import test from "node:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { encodeEnvelope } from "@connectrpc/connect/protocol";
import { Gitslice, GitsliceError } from "../src/gitslice.ts";
import { BlobService, Code, GRPC_WEB_PROTO_CONTENT_TYPE, RepositoryService } from "../src/grpc.ts";
import {
  ReadBlobChunkSchema,
  ReadBlobStreamRequestSchema,
  ReadBlobsEntrySchema,
  ReadBlobsRequestSchema,
  ReadBlobsResponseSchema,
  UploadBlobChunkSchema,
  UploadBlobRequestSchema,
  UploadBlobResponseSchema,
  UploadBlobsRequestSchema,
  UploadBlobsResponseSchema,
} from "../src/gen/proto/core/v1/blob_pb.ts";
import { EntryKind, TreeEntrySchema } from "../src/gen/proto/core/v1/common_pb.ts";
import {
  CheckoutEntriesSchema,
  CheckoutHeaderSchema,
  CheckoutRequestSchema,
  CheckoutResponseSchema,
  ReadFileRequestSchema,
  ReadFileResponseSchema,
  ReadFilesEntrySchema,
  ReadFilesRequestSchema,
  ReadFilesResponseSchema,
} from "../src/gen/proto/core/v1/repository_pb.ts";

function concatBytes(...chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function grpcWebTrailerFrame(status: number, message = ""): Uint8Array {
  let lines = `grpc-status:${status}\r\n`;
  if (message) {
    lines += `grpc-message:${encodeURIComponent(message)}\r\n`;
  }
  return encodeEnvelope(0x80, new TextEncoder().encode(lines));
}

function grpcWebOkResponse(messageBytes: Uint8Array): Response {
  return new Response(
    concatBytes(encodeEnvelope(0x00, messageBytes), grpcWebTrailerFrame(0)),
    {
      status: 200,
      headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
    },
  );
}

function splitEnvelopes(body: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  let offset = 0;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  while (offset + 5 <= body.byteLength) {
    const len = view.getUint32(offset + 1, false);
    offset += 5;
    frames.push(body.subarray(offset, offset + len));
    offset += len;
  }
  assert.equal(offset, body.byteLength);
  return frames;
}

const UPLOAD_BLOB_PATH = `/${BlobService.typeName}/${BlobService.method.uploadBlob.name}`;
const UPLOAD_BLOBS_PATH = `/${BlobService.typeName}/${BlobService.method.uploadBlobs.name}`;
const UPLOAD_BLOB_STREAM_PATH = `/${BlobService.typeName}/${BlobService.method.uploadBlobStream.name}`;
const READ_BLOBS_PATH = `/${BlobService.typeName}/${BlobService.method.readBlobs.name}`;
const READ_BLOB_STREAM_PATH = `/${BlobService.typeName}/${BlobService.method.readBlobStream.name}`;
const READ_FILE_PATH = `/${RepositoryService.typeName}/${RepositoryService.method.readFile.name}`;
const READ_FILES_PATH = `/${RepositoryService.typeName}/${RepositoryService.method.readFiles.name}`;
const CHECKOUT_PATH = `/${RepositoryService.typeName}/${RepositoryService.method.checkout.name}`;

test("Gitslice uploadBlobBinary and readFileBinary use typed Connect-ES descriptors and cf.grpcWeb='convert'", async () => {
  const calls: Array<{ url: string; contentType: string | null; auth: string | null; cf: unknown }> = [];
  const payload = new Uint8Array([0x00, 0xff, 0x10, 0x20, 0xde, 0xad, 0xbe, 0xef]);

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const cf = (init as { cf?: unknown } | undefined)?.cf;
      const body = new Uint8Array(await new Response(init?.body).arrayBuffer());
      calls.push({ url, contentType: headers.get("content-type"), auth: headers.get("authorization"), cf });

      if (url.endsWith(UPLOAD_BLOB_PATH)) {
        const [frame] = splitEnvelopes(body);
        const req = fromBinary(UploadBlobRequestSchema, frame);
        assert.equal(req.slice?.account, "demo");
        assert.equal(req.slice?.slice, "store");
        assert.deepEqual(req.data, payload);
        return grpcWebOkResponse(
          toBinary(
            UploadBlobResponseSchema,
            create(UploadBlobResponseSchema, {
              blobId: "blob_123",
              contentHash: "sha256:abc",
              size: BigInt(payload.byteLength),
            }),
          ),
        );
      }

      if (url.endsWith(READ_FILE_PATH)) {
        const [frame] = splitEnvelopes(body);
        const req = fromBinary(ReadFileRequestSchema, frame);
        assert.equal(req.commitId, "sha256:commit1");
        assert.equal(req.path, "/demo/store/bin.dat");
        assert.equal(req.slice?.account, "demo");
        assert.equal(req.slice?.slice, "store");
        return grpcWebOkResponse(
          toBinary(
            ReadFileResponseSchema,
            create(ReadFileResponseSchema, {
              data: payload,
              offset: 0n,
              contentHash: "sha256:abc",
            }),
          ),
        );
      }

      throw new Error(`unexpected URL ${url}`);
    };

    const client = new Gitslice("https://api.gitslice.io", "tok-123", { useGrpc: true });
    const uploaded = await client.uploadBlob({ account: "demo", slice: "store" }, payload);
    assert.deepEqual(uploaded, { blobId: "blob_123", contentHash: "sha256:abc" });

    const read = await client.readFile("sha256:commit1", "/demo/store/bin.dat", { account: "demo", slice: "store" });
    assert.deepEqual(read, payload);

    assert.equal(calls.length, 2);
    for (const c of calls) {
      assert.equal(c.contentType, GRPC_WEB_PROTO_CONTENT_TYPE);
      assert.equal(c.auth, "Bearer tok-123");
      assert.deepEqual(c.cf, { grpcWeb: "convert" });
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Gitslice uploadBlob and readFile fall back to Connect-JSON on HTTP 415", async () => {
  const contentTypes: Array<string | null> = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_input, init) => {
      const ct = new Headers(init?.headers).get("content-type");
      contentTypes.push(ct);
      if (ct === GRPC_WEB_PROTO_CONTENT_TYPE) {
        return new Response('invalid gRPC request content-type "application/grpc-web+proto"\n', { status: 415 });
      }
      return new Response(JSON.stringify({ blobId: "blob_fallback", contentHash: "sha256:fb" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = new Gitslice("https://api.gitslice.io", "tok-123", { useGrpc: true });
    const res = await client.uploadBlob({ account: "demo", slice: "store" }, new TextEncoder().encode("hi"));
    assert.deepEqual(res, { blobId: "blob_fallback", contentHash: "sha256:fb" });
    assert.deepEqual(contentTypes, [GRPC_WEB_PROTO_CONTENT_TYPE, "application/json"]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Gitslice uploadBlobStream, uploadBlobs, readBlobs, and readBlobStream work end-to-end", async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      assert.deepEqual((init as { cf?: unknown } | undefined)?.cf, { grpcWeb: "convert" });

      if (url.endsWith(UPLOAD_BLOB_STREAM_PATH)) {
        const rawBody = new Uint8Array(await new Response(init?.body).arrayBuffer());
        const chunks = splitEnvelopes(rawBody).map((frame) => fromBinary(UploadBlobChunkSchema, frame));
        assert.equal(chunks.length, 3);
        assert.equal(chunks[0].payload.case, "init");
        assert.equal(chunks[0].payload.value.slice?.account, "demo");
        assert.equal(chunks[0].payload.value.slice?.slice, "store");
        assert.equal(chunks[0].payload.value.contentHash, "sha256:stream");
        assert.equal(chunks[0].payload.value.size, 5n);
        assert.equal(chunks[1].payload.case, "data");
        assert.equal(new TextDecoder().decode(chunks[1].payload.value), "hel");
        assert.equal(chunks[2].payload.case, "data");
        assert.equal(new TextDecoder().decode(chunks[2].payload.value), "lo");
        return grpcWebOkResponse(
          toBinary(
            UploadBlobResponseSchema,
            create(UploadBlobResponseSchema, {
              blobId: "blob_s",
              contentHash: "sha256:stream",
              size: 5n,
            }),
          ),
        );
      }

      if (url.endsWith(UPLOAD_BLOBS_PATH)) {
        const [frame] = splitEnvelopes(new Uint8Array(await new Response(init?.body).arrayBuffer()));
        const req = fromBinary(UploadBlobsRequestSchema, frame);
        assert.equal(req.slice?.account, "demo");
        assert.equal(req.blobs.length, 2);
        assert.equal(new TextDecoder().decode(req.blobs[0].data), "a");
        assert.equal(req.blobs[1].contentHash, "sha256:b");
        return grpcWebOkResponse(
          toBinary(
            UploadBlobsResponseSchema,
            create(UploadBlobsResponseSchema, {
              blobs: [
                create(UploadBlobResponseSchema, { blobId: "b1", contentHash: "sha256:a", size: 1n }),
                create(UploadBlobResponseSchema, { blobId: "b2", contentHash: "sha256:b", size: 2n }),
              ],
            }),
          ),
        );
      }

      if (url.endsWith(READ_BLOBS_PATH)) {
        const [frame] = splitEnvelopes(new Uint8Array(await new Response(init?.body).arrayBuffer()));
        const req = fromBinary(ReadBlobsRequestSchema, frame);
        assert.deepEqual(req.contentHashes, ["sha256:a", "sha256:missing"]);
        return grpcWebOkResponse(
          toBinary(
            ReadBlobsResponseSchema,
            create(ReadBlobsResponseSchema, {
              blobs: [
                create(ReadBlobsEntrySchema, {
                  contentHash: "sha256:a",
                  data: new TextEncoder().encode("alpha"),
                }),
              ],
              missingHashes: ["sha256:missing"],
            }),
          ),
        );
      }

      if (url.endsWith(READ_BLOB_STREAM_PATH)) {
        const [frame] = splitEnvelopes(new Uint8Array(await new Response(init?.body).arrayBuffer()));
        const req = fromBinary(ReadBlobStreamRequestSchema, frame);
        assert.equal(req.contentHash, "sha256:a");
        assert.equal(req.offset, 0n);
        assert.equal(req.length, 0n);
        const c1 = toBinary(
          ReadBlobChunkSchema,
          create(ReadBlobChunkSchema, {
            data: new TextEncoder().encode("abc"),
            offset: 0n,
            contentHash: "sha256:a",
          }),
        );
        const c2 = toBinary(
          ReadBlobChunkSchema,
          create(ReadBlobChunkSchema, {
            data: new TextEncoder().encode("de"),
            offset: 3n,
            contentHash: "sha256:a",
          }),
        );
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encodeEnvelope(0x00, c1));
            controller.enqueue(encodeEnvelope(0x00, c2));
            controller.enqueue(grpcWebTrailerFrame(0));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
        });
      }

      throw new Error(`unexpected URL ${url}`);
    };

    const client = new Gitslice("https://api.gitslice.io", "tok-123");
    const streamed = await client.uploadBlobStream(
      { account: "demo", slice: "store" },
      [new TextEncoder().encode("hel"), new TextEncoder().encode("lo")],
      "sha256:stream",
      5,
    );
    assert.deepEqual(streamed, { blobId: "blob_s", contentHash: "sha256:stream", size: 5 });

    const batched = await client.uploadBlobs({ account: "demo", slice: "store" }, [
      { data: new TextEncoder().encode("a") },
      { contentHash: "sha256:b", data: new TextEncoder().encode("bb") },
    ]);
    assert.equal(batched.length, 2);
    assert.equal(batched[1].blobId, "b2");

    const readBatch = await client.readBlobs({ account: "demo", slice: "store" }, ["sha256:a", "sha256:missing"]);
    assert.equal(readBatch.blobs.length, 1);
    assert.equal(new TextDecoder().decode(readBatch.blobs[0].data), "alpha");
    assert.deepEqual(readBatch.missingHashes, ["sha256:missing"]);

    const chunks: string[] = [];
    for await (const chunk of client.readBlobStream({ account: "demo", slice: "store" }, "sha256:a")) {
      chunks.push(`${chunk.offset}:${new TextDecoder().decode(chunk.data)}`);
    }
    assert.deepEqual(chunks, ["0:abc", "3:de"]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Gitslice gRPC maps NOT_FOUND to null on readFileBinary and retries UNAVAILABLE errors", async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response(grpcWebTrailerFrame(Code.NotFound, "file not found"), {
        status: 200,
        headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
      });

    const client = new Gitslice("https://api.gitslice.io", "tok-123", { useGrpc: true });
    const missing = await client.readFileBinary("sha256:c1", "/demo/store/nope", { account: "demo", slice: "store" });
    assert.equal(missing, null);

    // Trailers-only header error (UNAVAILABLE) retries and succeeds on attempt 2.
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      if (attempts < 2) {
        return new Response(null, {
          status: 200,
          headers: {
            "content-type": GRPC_WEB_PROTO_CONTENT_TYPE,
            "grpc-status": String(Code.Unavailable),
            "grpc-message": "upstream%20restarting",
          },
        });
      }
      return grpcWebOkResponse(
        toBinary(
          UploadBlobResponseSchema,
          create(UploadBlobResponseSchema, { blobId: "blob_ok", contentHash: "sha256:ok", size: 2n }),
        ),
      );
    };

    const retried = await client.uploadBlobBinary({ account: "demo", slice: "store" }, new TextEncoder().encode("ok"));
    assert.equal(attempts, 2);
    assert.equal(retried.blobId, "blob_ok");

    // Non-retryable permission error surfaces as GitsliceError without retry.
    let permAttempts = 0;
    globalThis.fetch = async () => {
      permAttempts++;
      return new Response(grpcWebTrailerFrame(Code.PermissionDenied, "denied"), {
        status: 200,
        headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
      });
    };
    await assert.rejects(
      () => client.uploadBlobBinary({ account: "demo", slice: "store" }, new Uint8Array([1])),
      (err: unknown) => {
        assert.ok(err instanceof GitsliceError);
        assert.equal(err.code, "permission_denied");
        assert.equal(err.status, 403);
        return true;
      },
    );
    assert.equal(permAttempts, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Gitslice checkoutEntries and readFilesMap batch RepositoryService reads over gRPC with NOT_FOUND fallback", async () => {
  const seenUrls: string[] = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      assert.deepEqual((init as { cf?: unknown } | undefined)?.cf, { grpcWeb: "convert" });
      const [frame] = splitEnvelopes(new Uint8Array(await new Response(init?.body).arrayBuffer()));

      if (url.endsWith(CHECKOUT_PATH)) {
        const req = fromBinary(CheckoutRequestSchema, frame);
        assert.equal(req.slice?.account, "demo");
        assert.equal(req.slice?.slice, "store");
        assert.equal(req.commitId, "sha256:head1");
        assert.equal(req.includeContent, false);
        const headerMsg = toBinary(
          CheckoutResponseSchema,
          create(CheckoutResponseSchema, {
            part: {
              case: "header",
              value: create(CheckoutHeaderSchema, { commitId: "sha256:head1" }),
            },
          }),
        );
        const entriesMsg = toBinary(
          CheckoutResponseSchema,
          create(CheckoutResponseSchema, {
            part: {
              case: "entries",
              value: create(CheckoutEntriesSchema, {
                entries: [
                  create(TreeEntrySchema, {
                    path: "/demo/store/a.ts",
                    name: "a.ts",
                    kind: EntryKind.FILE,
                    mode: 0o100644,
                    blobId: "blob_a",
                    contentHash: "sha256:aaa",
                  }),
                  create(TreeEntrySchema, {
                    path: "/demo/store/sub",
                    name: "sub",
                    kind: EntryKind.DIRECTORY,
                  }),
                ],
              }),
            },
          }),
        );
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encodeEnvelope(0x00, headerMsg));
            controller.enqueue(encodeEnvelope(0x00, entriesMsg));
            controller.enqueue(grpcWebTrailerFrame(0));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
        });
      }

      if (url.endsWith(READ_FILES_PATH)) {
        const req = fromBinary(ReadFilesRequestSchema, frame);
        if (req.paths.includes("/demo/store/deleted.ts")) {
          return new Response(grpcWebTrailerFrame(Code.NotFound, "file not found"), {
            status: 200,
            headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
          });
        }
        return grpcWebOkResponse(
          toBinary(
            ReadFilesResponseSchema,
            create(ReadFilesResponseSchema, {
              files: [
                create(ReadFilesEntrySchema, {
                  path: "/demo/store/a.ts",
                  data: new TextEncoder().encode("aaa"),
                  contentHash: "sha256:aaa",
                }),
                create(ReadFilesEntrySchema, {
                  path: "/demo/store/b.ts",
                  data: new TextEncoder().encode("bbb"),
                  contentHash: "sha256:bbb",
                }),
              ],
            }),
          ),
        );
      }

      if (url.endsWith(READ_FILE_PATH)) {
        const req = fromBinary(ReadFileRequestSchema, frame);
        if (req.path === "/demo/store/deleted.ts") {
          return new Response(grpcWebTrailerFrame(Code.NotFound, "file not found"), {
            status: 200,
            headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
          });
        }
        return grpcWebOkResponse(
          toBinary(
            ReadFileResponseSchema,
            create(ReadFileResponseSchema, {
              data: new TextEncoder().encode("aaa"),
              contentHash: "sha256:aaa",
            }),
          ),
        );
      }

      throw new Error(`unexpected URL ${url}`);
    };

    const client = new Gitslice("https://api.gitslice.io", "tok-123", { useGrpc: true });

    // 1. Server-streaming Checkout returns typed TreeEntry items in 1 RPC.
    const entries = await client.checkoutEntries({ account: "demo", slice: "store" }, "sha256:head1");
    assert.equal(entries.length, 2);
    assert.equal(entries[0].path, "/demo/store/a.ts");
    assert.equal(entries[0].kind, "ENTRY_KIND_FILE");
    assert.equal(entries[0].blobId, "blob_a");
    assert.equal(entries[1].kind, "ENTRY_KIND_DIRECTORY");

    // 2. Batched ReadFiles reads multiple existing files in 1 RPC.
    const batch = await client.readFilesMap(
      "sha256:head1",
      ["/demo/store/a.ts", "/demo/store/b.ts"],
      { account: "demo", slice: "store" },
    );
    assert.equal(new TextDecoder().decode(batch.get("/demo/store/a.ts")!), "aaa");
    assert.equal(new TextDecoder().decode(batch.get("/demo/store/b.ts")!), "bbb");
    assert.equal(seenUrls.filter((u) => u.endsWith(READ_FILES_PATH)).length, 1);
    assert.equal(seenUrls.filter((u) => u.endsWith(READ_FILE_PATH)).length, 0);

    // 3. When a batch includes a missing/deleted file, readFilesMap falls back cleanly to per-file reads.
    const mixed = await client.readFilesMap(
      "sha256:head1",
      ["/demo/store/a.ts", "/demo/store/deleted.ts"],
      { account: "demo", slice: "store" },
    );
    assert.equal(new TextDecoder().decode(mixed.get("/demo/store/a.ts")!), "aaa");
    assert.equal(mixed.get("/demo/store/deleted.ts"), null);
    assert.equal(seenUrls.filter((u) => u.endsWith(READ_FILE_PATH)).length, 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});
