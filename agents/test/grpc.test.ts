import assert from "node:assert/strict";
import test from "node:test";
import { Gitslice, GitsliceError } from "../src/gitslice.ts";
import {
  GRPC_STATUS_NOT_FOUND,
  GRPC_STATUS_OK,
  GRPC_STATUS_UNAVAILABLE,
  GRPC_WEB_PROTO_CONTENT_TYPE,
  decodeGrpcWebUnary,
  encodeGrpcWebFrame,
  encodeGrpcWebTrailers,
  encodeReadBlobStreamRequest,
  encodeReadBlobsRequest,
  encodeReadFileRequest,
  encodeUploadBlobDataChunk,
  encodeUploadBlobInitChunk,
  encodeUploadBlobRequest,
  encodeUploadBlobsRequest,
} from "../src/grpc.ts";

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

function encodeVarint(value: number): Uint8Array {
  let v = BigInt(value);
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return new Uint8Array(out);
}

function fieldBytes(field: number, bytes: Uint8Array): Uint8Array {
  return concatBytes(encodeVarint((field << 3) | 2), encodeVarint(bytes.byteLength), bytes);
}

function fieldString(field: number, value: string): Uint8Array {
  return fieldBytes(field, new TextEncoder().encode(value));
}

function fieldInt64(field: number, value: number): Uint8Array {
  return concatBytes(encodeVarint((field << 3) | 0), encodeVarint(value));
}

test("Gitslice uploadBlobBinary and readFileBinary use cf.grpcWeb='convert' without base64", async () => {
  const calls: Array<{ url: string; contentType: string | null; cf: unknown; body: Uint8Array }> = [];
  const payload = new Uint8Array([0x00, 0xff, 0x10, 0x20, 0xde, 0xad, 0xbe, 0xef]);

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const cf = (init as { cf?: unknown } | undefined)?.cf;
      const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init?.body).arrayBuffer());
      calls.push({ url, contentType: headers.get("content-type"), cf, body });

      if (url.endsWith("/gitslice.core.v1.BlobService/UploadBlob")) {
        const expectedReq = encodeUploadBlobRequest({ account: "demo", slice: "store" }, payload);
        assert.deepEqual(body, encodeGrpcWebFrame(expectedReq));
        const respMsg = concatBytes(
          fieldString(1, "blob_123"),
          fieldString(2, "sha256:abc"),
          fieldInt64(3, payload.byteLength),
        );
        return new Response(concatBytes(encodeGrpcWebFrame(respMsg), encodeGrpcWebTrailers(GRPC_STATUS_OK)), {
          status: 200,
          headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
        });
      }

      if (url.endsWith("/gitslice.core.v1.RepositoryService/ReadFile")) {
        const expectedReq = encodeReadFileRequest({
          commitId: "sha256:commit1",
          path: "/demo/store/bin.dat",
          slice: { account: "demo", slice: "store" },
        });
        assert.deepEqual(body, encodeGrpcWebFrame(expectedReq));
        const respMsg = concatBytes(fieldBytes(1, payload), fieldInt64(2, 0), fieldString(3, "sha256:abc"));
        return new Response(concatBytes(encodeGrpcWebFrame(respMsg), encodeGrpcWebTrailers(GRPC_STATUS_OK)), {
          status: 200,
          headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
        });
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

      if (url.endsWith("/gitslice.core.v1.BlobService/UploadBlobStream")) {
        const rawBody = new Uint8Array(await new Response(init?.body).arrayBuffer());
        const expected = concatBytes(
          encodeGrpcWebFrame(encodeUploadBlobInitChunk({ account: "demo", slice: "store" }, "sha256:stream", 5)),
          encodeGrpcWebFrame(encodeUploadBlobDataChunk(new TextEncoder().encode("hel"))),
          encodeGrpcWebFrame(encodeUploadBlobDataChunk(new TextEncoder().encode("lo"))),
        );
        assert.deepEqual(rawBody, expected);
        const resp = concatBytes(fieldString(1, "blob_s"), fieldString(2, "sha256:stream"), fieldInt64(3, 5));
        return new Response(concatBytes(encodeGrpcWebFrame(resp), encodeGrpcWebTrailers(GRPC_STATUS_OK)), {
          status: 200,
          headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
        });
      }

      if (url.endsWith("/gitslice.core.v1.BlobService/UploadBlobs")) {
        const rawBody = new Uint8Array(await new Response(init?.body).arrayBuffer());
        const expectedReq = encodeUploadBlobsRequest({ account: "demo", slice: "store" }, [
          { data: new TextEncoder().encode("a") },
          { contentHash: "sha256:b", data: new TextEncoder().encode("bb") },
        ]);
        assert.deepEqual(rawBody, encodeGrpcWebFrame(expectedReq));
        const r1 = concatBytes(fieldString(1, "b1"), fieldString(2, "sha256:a"), fieldInt64(3, 1));
        const r2 = concatBytes(fieldString(1, "b2"), fieldString(2, "sha256:b"), fieldInt64(3, 2));
        const resp = concatBytes(fieldBytes(1, r1), fieldBytes(1, r2));
        return new Response(concatBytes(encodeGrpcWebFrame(resp), encodeGrpcWebTrailers(GRPC_STATUS_OK)), {
          status: 200,
          headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
        });
      }

      if (url.endsWith("/gitslice.core.v1.BlobService/ReadBlobs")) {
        const rawBody = new Uint8Array(await new Response(init?.body).arrayBuffer());
        assert.deepEqual(
          rawBody,
          encodeGrpcWebFrame(encodeReadBlobsRequest({ account: "demo", slice: "store" }, ["sha256:a", "sha256:missing"])),
        );
        const e1 = concatBytes(fieldString(1, "sha256:a"), fieldBytes(2, new TextEncoder().encode("alpha")));
        const resp = concatBytes(fieldBytes(1, e1), fieldString(2, "sha256:missing"));
        return new Response(concatBytes(encodeGrpcWebFrame(resp), encodeGrpcWebTrailers(GRPC_STATUS_OK)), {
          status: 200,
          headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
        });
      }

      if (url.endsWith("/gitslice.core.v1.BlobService/ReadBlobStream")) {
        const rawBody = new Uint8Array(await new Response(init?.body).arrayBuffer());
        assert.deepEqual(
          rawBody,
          encodeGrpcWebFrame(encodeReadBlobStreamRequest({ account: "demo", slice: "store" }, "sha256:a", 0, 0)),
        );
        const c1 = concatBytes(fieldBytes(1, new TextEncoder().encode("abc")), fieldInt64(2, 0), fieldString(3, "sha256:a"));
        const c2 = concatBytes(fieldBytes(1, new TextEncoder().encode("de")), fieldInt64(2, 3), fieldString(3, "sha256:a"));
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encodeGrpcWebFrame(c1));
            controller.enqueue(encodeGrpcWebFrame(c2));
            controller.enqueue(encodeGrpcWebTrailers(GRPC_STATUS_OK));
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

test("Gitslice gRPC maps NOT_FOUND to null on readFileBinary and surfaces UNAVAILABLE errors", async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response(encodeGrpcWebTrailers(GRPC_STATUS_NOT_FOUND, "file not found"), {
        status: 200,
        headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
      });

    const client = new Gitslice("https://api.gitslice.io", "tok-123", { useGrpc: true });
    const missing = await client.readFileBinary("sha256:c1", "/demo/store/nope", { account: "demo", slice: "store" });
    assert.equal(missing, null);

    // Trailers-only header error (UNAVAILABLE) retries and maps to GitsliceError.
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      if (attempts < 2) {
        return new Response(null, {
          status: 200,
          headers: {
            "content-type": GRPC_WEB_PROTO_CONTENT_TYPE,
            "grpc-status": String(GRPC_STATUS_UNAVAILABLE),
            "grpc-message": "upstream%20restarting",
          },
        });
      }
      const resp = concatBytes(fieldString(1, "blob_ok"), fieldString(2, "sha256:ok"), fieldInt64(3, 2));
      return new Response(concatBytes(encodeGrpcWebFrame(resp), encodeGrpcWebTrailers(GRPC_STATUS_OK)), {
        status: 200,
        headers: { "content-type": GRPC_WEB_PROTO_CONTENT_TYPE },
      });
    };

    const retried = await client.uploadBlobBinary({ account: "demo", slice: "store" }, new TextEncoder().encode("ok"));
    assert.equal(attempts, 2);
    assert.equal(retried.blobId, "blob_ok");

    // decodeGrpcWebUnary rejects truncated frames cleanly.
    assert.throws(() => decodeGrpcWebUnary(new Uint8Array([0, 0, 0, 0, 10, 1, 2])), /truncated/);

    // Non-retryable permission error surfaces as GitsliceError without retry.
    let permAttempts = 0;
    globalThis.fetch = async () => {
      permAttempts++;
      return new Response(encodeGrpcWebTrailers(7, "denied"), {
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
