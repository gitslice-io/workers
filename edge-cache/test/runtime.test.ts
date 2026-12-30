import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import defaultHandler, {
  createEdgeCacheHandler,
  deriveEdgeTokenKeyBytes,
  mintReadToken,
  objectStorageKey,
  type Env,
  type R2BucketLike,
} from "../src/index.ts";
import { BATCH_BINARY_MIME, decodeBinaryBatch, encodeBinaryBatch } from "../src/objects.ts";
import { MemoryCache, makeCtx } from "./helpers.ts";

const BLOB_A = `sha256:${"1".repeat(64)}`;
const BLOB_B = `sha256:${"2".repeat(64)}`;
const TREE_A = `sha256:${"3".repeat(64)}`;
const SECRET = "edge-cache-runtime-secret";

function makeChunkedStream(chunks: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      // Yield across microtask/timer boundary to exercise real async tee()/clone() streaming.
      await new Promise((r) => setTimeout(r, 1));
      controller.enqueue(chunks[idx++]);
    },
    cancel() {
      onCancel?.();
    },
  });
}

function makePatternBytes(totalBytes: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(totalBytes));
  for (let i = 0; i < totalBytes; i++) {
    out[i] = (i * 31 + 17) & 0xff;
  }
  return out;
}

function splitIntoChunks(data: Uint8Array, chunkSize: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < data.byteLength; i += chunkSize) {
    chunks.push(data.slice(i, Math.min(i + chunkSize, data.byteLength)));
  }
  return chunks;
}

test("default.fetch() handles /healthz, missing ORIGIN_URL (503), invalid IDs (400), and 404", async () => {
  const { ctx } = makeCtx();

  // /healthz works even when ORIGIN_URL is empty.
  const hGet = await defaultHandler.fetch(
    new Request("https://objects.gitslice.io/healthz"),
    { ORIGIN_URL: "" },
    ctx,
  );
  assert.equal(hGet.status, 200);
  assert.equal(hGet.headers.get("Cache-Control"), "no-store");
  assert.equal(await hGet.text(), "ok\n");

  const hHead = await defaultHandler.fetch(
    new Request("https://objects.gitslice.io/healthz", { method: "HEAD" }),
    { ORIGIN_URL: "" },
    ctx,
  );
  assert.equal(hHead.status, 200);
  assert.equal(await hHead.text(), "");

  const hPost = await defaultHandler.fetch(
    new Request("https://objects.gitslice.io/healthz", { method: "POST" }),
    { ORIGIN_URL: "" },
    ctx,
  );
  assert.equal(hPost.status, 405);

  // Missing ORIGIN_URL -> 503 JSON error.
  const noOrigin = await defaultHandler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_A}`),
    { ORIGIN_URL: "   ", SECRETS_KEY: SECRET },
    ctx,
  );
  assert.equal(noOrigin.status, 503);
  assert.deepEqual(await noOrigin.json(), { error: "ORIGIN_URL is not configured" });

  // Invalid object ID -> 400 (before auth check).
  for (const badPath of [
    "/v1/objects/blobs/not-a-sha",
    "/v1/objects/blobs/sha256:ZZZZ",
    "/v1/objects/trees/sha256:1234",
  ]) {
    const badId = await defaultHandler.fetch(
      new Request(`https://objects.gitslice.io${badPath}`),
      { ORIGIN_URL: "https://origin.test", SECRETS_KEY: SECRET },
      ctx,
    );
    assert.equal(badId.status, 400, badPath);
    const body = (await badId.json()) as { error: string };
    assert.match(body.error, /sha256:/);
  }

  // Unknown route -> 404.
  const missing = await defaultHandler.fetch(
    new Request("https://objects.gitslice.io/v1/does-not-exist"),
    { ORIGIN_URL: "https://origin.test", SECRETS_KEY: SECRET },
    ctx,
  );
  assert.equal(missing.status, 404);
});

test("default.fetch() passes through /v1/objects/token over real HTTP with Cache-Control: no-store and rejects GET", async () => {
  const seen: { url: string; method: string; auth: string | undefined; ct: string | undefined; body: string }[] = [];
  const originServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    seen.push({
      url: req.url ?? "",
      method: req.method ?? "",
      auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      ct: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=3600", // Worker must override to no-store
    });
    res.end(JSON.stringify({ token: "gse1.abc.def", expires_at: 1800000000 }));
  });
  await new Promise<void>((resolve) => originServer.listen(0, "127.0.0.1", resolve));
  const addr = originServer.address();
  assert.ok(addr && typeof addr === "object");

  try {
    const env: Env = { ORIGIN_URL: `http://127.0.0.1:${addr.port}/`, SECRETS_KEY: SECRET };
    const { ctx } = makeCtx();

    const getToken = await defaultHandler.fetch(
      new Request("https://objects.gitslice.io/v1/objects/token", { method: "GET" }),
      env,
      ctx,
    );
    assert.equal(getToken.status, 405);

    const postToken = await defaultHandler.fetch(
      new Request("https://objects.gitslice.io/v1/objects/token", {
        method: "POST",
        headers: { Authorization: "Bearer user_session_tok", "Content-Type": "application/json" },
        body: JSON.stringify({ slice_id: "slc_1", kind: "all" }),
      }),
      env,
      ctx,
    );
    assert.equal(postToken.status, 200);
    assert.equal(postToken.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await postToken.json(), { token: "gse1.abc.def", expires_at: 1800000000 });
    assert.deepEqual(seen, [
      {
        url: "/v1/objects/token",
        method: "POST",
        auth: "Bearer user_session_tok",
        ct: "application/json",
        body: JSON.stringify({ slice_id: "slc_1", kind: "all" }),
      },
    ]);
  } finally {
    originServer.close();
  }
});

test("default.fetch() serves blobs:batch, trees:batch, ?redirect=1, and If-None-Match 304 via globalThis.caches.default over real HTTP", async () => {
  const origCaches = (globalThis as Record<string, unknown>).caches;
  const cache = new MemoryCache();
  const nowSec = Math.floor(Date.now() / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const tok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "acme",
    sid: "slc_default",
    kind: "all",
    objs: [BLOB_A, BLOB_B, TREE_A],
    iat: nowSec,
    exp: nowSec + 300,
  });

  let originCalls = 0;
  const originServer = http.createServer(async (req, res) => {
    originCalls++;
    const url = new URL(`http://127.0.0.1${req.url ?? "/"}`);
    for await (const _chunk of req) {
      // drain request body
    }
    if (url.pathname === "/v1/objects/blobs:batch") {
      const payload = encodeBinaryBatch([
        { id: BLOB_A, found: true, data: new Uint8Array(new TextEncoder().encode("alpha").buffer.slice(0)) },
      ]);
      res.writeHead(200, { "Content-Type": BATCH_BINARY_MIME });
      res.end(Buffer.from(payload));
      return;
    }
    if (url.pathname === "/v1/objects/trees:batch") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ objects: [{ id: TREE_A, found: true, tree: { version: "gitslice.tree.v1", entries: [] } }] }),
      );
      return;
    }
    if (url.pathname === `/v1/objects/blobs/${BLOB_B}` && url.searchParams.get("redirect") === "1") {
      res.writeHead(307, { Location: "https://r2.signed.test/b" });
      res.end();
      return;
    }
    if (url.pathname === `/v1/objects/blobs/${BLOB_B}`) {
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "private, max-age=31536000, immutable",
        ETag: `"${BLOB_B}"`,
      });
      res.end("beta-origin");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => originServer.listen(0, "127.0.0.1", resolve));
  const addr = originServer.address();
  assert.ok(addr && typeof addr === "object");

  try {
    (globalThis as Record<string, unknown>).caches = { default: cache };
    const env: Env = { ORIGIN_URL: `http://127.0.0.1:${addr.port}`, SECRETS_KEY: SECRET };
    const { ctx, drain } = makeCtx();

    // 1. blobs:batch through default.fetch() -> MISS then HIT.
    const b1 = await defaultHandler.fetch(
      new Request("https://objects.gitslice.io/v1/objects/blobs:batch", {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", Accept: BATCH_BINARY_MIME },
        body: JSON.stringify({ ids: [BLOB_A] }),
      }),
      env,
      ctx,
    );
    await drain();
    assert.equal(b1.status, 200);
    assert.equal(b1.headers.get("X-Gitslice-Cache"), "MISS");
    const decoded = decodeBinaryBatch(new Uint8Array(await b1.arrayBuffer()));
    assert.equal(new TextDecoder().decode(decoded[0].data), "alpha");

    const b2 = await defaultHandler.fetch(
      new Request("https://objects.gitslice.io/v1/objects/blobs:batch", {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", Accept: BATCH_BINARY_MIME },
        body: JSON.stringify({ ids: [BLOB_A] }),
      }),
      env,
      ctx,
    );
    assert.equal(b2.status, 200);
    assert.equal(b2.headers.get("X-Gitslice-Cache"), "HIT");
    assert.equal(originCalls, 1);

    // 2. trees:batch through default.fetch().
    const t1 = await defaultHandler.fetch(
      new Request("https://objects.gitslice.io/v1/objects/trees:batch", {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [TREE_A] }),
      }),
      env,
      ctx,
    );
    await drain();
    assert.equal(t1.status, 200);
    assert.equal(t1.headers.get("X-Gitslice-Cache"), "MISS");

    // 3. ?redirect=1 cold -> 307 MISS; If-None-Match on origin MISS -> 304 while populating cache; then ?redirect=1 warm -> 200 HIT!
    const rRedirectMiss = await defaultHandler.fetch(
      new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_B}?redirect=1`, {
        headers: { Authorization: `Bearer ${tok}` },
      }),
      env,
      ctx,
    );
    assert.equal(rRedirectMiss.status, 307);
    assert.equal(rRedirectMiss.headers.get("Location"), "https://r2.signed.test/b");

    const rMiss304 = await defaultHandler.fetch(
      new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_B}`, {
        headers: { Authorization: `Bearer ${tok}`, "If-None-Match": `W/"${BLOB_B}"` },
      }),
      env,
      ctx,
    );
    await drain();
    assert.equal(rMiss304.status, 304);
    assert.equal(rMiss304.headers.get("X-Gitslice-Cache"), "MISS");
    assert.equal(rMiss304.headers.get("ETag"), `"${BLOB_B}"`);

    const rWarmRedirect = await defaultHandler.fetch(
      new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_B}?redirect=1`, {
        headers: { Authorization: `Bearer ${tok}` },
      }),
      env,
      ctx,
    );
    assert.equal(rWarmRedirect.status, 200);
    assert.equal(rWarmRedirect.headers.get("X-Gitslice-Cache"), "HIT");
    assert.equal(await rWarmRedirect.text(), "beta-origin");
  } finally {
    originServer.close();
    if (origCaches === undefined) delete (globalThis as Record<string, unknown>).caches;
    else (globalThis as Record<string, unknown>).caches = origCaches;
  }
});

test("multi-chunk R2 ReadableStream + cache clone() and origin tee() preserve exact binary bytes and cancel cleanly", async () => {
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const cache = new MemoryCache();

  const r2Payload = makePatternBytes(64 * 1024 + 37);
  const originPayload = makePatternBytes(48 * 1024 + 19);
  let r2Reads = 0;
  let r2CanceledOn304 = false;

  const bucket: R2BucketLike = {
    async get(key: string) {
      if (key === objectStorageKey("blobs", BLOB_A, "prod")) {
        r2Reads++;
        const chunks = splitIntoChunks(r2Payload, 11_000);
        return {
          body: makeChunkedStream(chunks, () => {
            r2CanceledOn304 = true;
          }),
          size: r2Payload.byteLength,
        };
      }
      return null;
    },
  };

  let originReads = 0;
  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(BLOB_B)) {
        originReads++;
        const chunks = splitIntoChunks(originPayload, 9_500);
        return new Response(makeChunkedStream(chunks), {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "private, max-age=31536000, immutable",
            ETag: `"${BLOB_B}"`,
            "Content-Length": String(originPayload.byteLength),
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const env: Env = {
    ORIGIN_URL: "https://origin.test",
    SECRETS_KEY: SECRET,
    OBJECTS_BUCKET: bucket,
    OBJECTS_PREFIX: "prod",
  };
  const tok = await mintReadToken(keyBytes, {
    v: 1,
    acct: "acme",
    sid: "slc_stream",
    kind: "blobs",
    objs: [BLOB_A, BLOB_B],
    iat: nowSec,
    exp: nowSec + 300,
  });

  const { ctx, drain } = makeCtx();

  // 1. Direct R2 If-None-Match -> 304 cancels unread multi-chunk stream without caching or hitting origin.
  const rR2NotModified = await handler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_A}`, {
      headers: { Authorization: `Bearer ${tok}`, "If-None-Match": `"${BLOB_A}"` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(rR2NotModified.status, 304);
  assert.equal(rR2NotModified.headers.get("X-Gitslice-Cache"), "R2");
  assert.equal(r2CanceledOn304, true);

  // 2. Direct R2 GET streams all chunks to BOTH client AND caches.default via clone().
  const rR2Get = await handler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_A}`, {
      headers: { Authorization: `Bearer ${tok}` },
    }),
    env,
    ctx,
  );
  assert.equal(rR2Get.status, 200);
  assert.equal(rR2Get.headers.get("X-Gitslice-Cache"), "R2");
  const clientR2Bytes = new Uint8Array(await rR2Get.arrayBuffer());
  await drain();
  assert.deepEqual(clientR2Bytes, r2Payload);

  // Verify cache HIT serves exact same 64 KiB binary payload with 0 additional R2 calls.
  const rR2Cached = await handler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_A}`, {
      headers: { Authorization: `Bearer ${tok}` },
    }),
    env,
    ctx,
  );
  assert.equal(rR2Cached.status, 200);
  assert.equal(rR2Cached.headers.get("X-Gitslice-Cache"), "HIT");
  assert.deepEqual(new Uint8Array(await rR2Cached.arrayBuffer()), r2Payload);
  assert.equal(r2Reads, 2);

  // 3. Origin MISS streams multi-chunk ReadableStream through body.tee() to client + cache simultaneously.
  const rOrigGet = await handler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_B}`, {
      headers: { Authorization: `Bearer ${tok}` },
    }),
    env,
    ctx,
  );
  assert.equal(rOrigGet.status, 200);
  assert.equal(rOrigGet.headers.get("X-Gitslice-Cache"), "MISS");
  const clientOrigBytes = new Uint8Array(await rOrigGet.arrayBuffer());
  await drain();
  assert.deepEqual(clientOrigBytes, originPayload);
  assert.equal(originReads, 1);

  // Subsequent GET hits edge cache populated by the tee() cache branch.
  const rOrigCached = await handler.fetch(
    new Request(`https://objects.gitslice.io/v1/objects/blobs/${BLOB_B}`, {
      headers: { Authorization: `Bearer ${tok}` },
    }),
    env,
    ctx,
  );
  assert.equal(rOrigCached.status, 200);
  assert.equal(rOrigCached.headers.get("X-Gitslice-Cache"), "HIT");
  assert.deepEqual(new Uint8Array(await rOrigCached.arrayBuffer()), originPayload);
  assert.equal(originReads, 1);
});

test("edge-cache post-deploy smoke HTTP contract satisfies GET /healthz (200) and unauthenticated blob read (401)", async () => {
  const env: Env = { ORIGIN_URL: "https://origin.test", SECRETS_KEY: SECRET };

  const server = http.createServer(async (req, res) => {
    const webReq = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
      method: req.method,
      headers: req.headers as Record<string, string>,
    });
    const { ctx } = makeCtx();
    const webRes = await defaultHandler.fetch(webReq, env, ctx);
    res.statusCode = webRes.status;
    webRes.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(Buffer.from(await webRes.arrayBuffer()));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    assert.match(await healthRes.text(), /^ok/);

    const blobRes = await fetch(
      `${baseUrl}/v1/objects/blobs/sha256:0000000000000000000000000000000000000000000000000000000000000000`,
    );
    assert.equal(blobRes.status, 401);
  } finally {
    server.close();
  }
});
