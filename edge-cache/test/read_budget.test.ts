import assert from "node:assert/strict";
import test from "node:test";
import {
  GRPC_RESOLVE_SLICE_PATH,
  GRPC_STATUS_OK,
  GRPC_WEB_PROTO_CONTENT_TYPE,
  concatBytes,
  create,
  decodeGrpcWebUnary,
  encodeGrpcWebFrame,
  encodeGrpcWebTrailers,
  fromBinary,
  toBinary,
} from "../src/grpc.ts";
import { SliceRefSchema } from "../src/gen/proto/core/v1/common_pb.ts";
import {
  ResolveSliceRequestSchema,
  SliceSchema,
} from "../src/gen/proto/core/v1/slice_pb.ts";
import {
  createEdgeCacheHandler,
  deriveEdgeTokenKeyBytes,
  mintReadToken,
  objectStorageKey,
  verifyReadToken,
  type EdgeCacheLike,
  type Env,
  type R2BucketLike,
  type R2ObjectBodyLike,
} from "../src/index.ts";
import {
  BATCH_BINARY_MIME,
  decodeBinaryBatch,
  encodeBinaryBatch,
} from "../src/objects.ts";
import { makeCtx } from "./helpers.ts";

const SECRET = "edge-read-budget-master-secret";
const OBJECTS_ORIGIN = "https://objects.gitslice.io";
const API_ORIGIN = "https://api.gitslice.io";
const UPSTREAM_ORIGIN = "https://origin.test";
const R2_PREFIX = "prod";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeObjectID(prefixHex: string, index: number): string {
  const suffix = index.toString(16).padStart(4, "0");
  return `sha256:${prefixHex.repeat(15)}${suffix}`;
}

function toArrayBufferBytes(str: string): Uint8Array<ArrayBuffer> {
  const encoded = encoder.encode(str);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

function decodeBase64ToText(b64: string): string {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return decoder.decode(out);
}

interface CacheRejection {
  op: "match" | "put";
  url: string;
  reason: string;
}

/**
 * Production-faithful Cloudflare `caches.default` mock.
 *
 * Enforces the same zone-scoping and cacheability rules that Cloudflare applies
 * in production:
 *  - Cache keys MUST use a GET request on an allowed zone origin (never `.internal`
 *    or an unrelated host).
 *  - Stored responses MUST be HTTP 200 with public cacheable `Cache-Control`
 *    (`public` + `max-age=...`, neither `private` nor `no-store`) and no `Set-Cookie`.
 *
 * Any violation is recorded in `rejectedOps` AND refused (returns miss / does not
 * store), so a regression to `.internal` keys fails BOTH the explicit key assertions
 * and every warm-run read budget assertion.
 */
class ZoneValidatedEdgeCache implements EdgeCacheLike {
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly entries = new Map<
    string,
    { status: number; headers: [string, string][]; body: ArrayBuffer }
  >();

  public matchCalls = 0;
  public hits = 0;
  public misses = 0;
  public putCalls = 0;
  public readonly attemptedKeys: Array<{ op: "match" | "put"; url: string }> = [];
  public readonly rejectedOps: CacheRejection[] = [];

  constructor(allowedOrigins: Iterable<string>) {
    this.allowedOrigins = new Set(allowedOrigins);
  }

  storedKeys(): string[] {
    return [...this.entries.keys()];
  }

  private validateKey(
    op: "match" | "put",
    request: RequestInfo | URL,
  ): { ok: true; url: string } | { ok: false } {
    const rawUrl =
      typeof request === "string"
        ? request
        : request instanceof URL
          ? request.toString()
          : request.url;
    const method = request instanceof Request ? request.method.toUpperCase() : "GET";
    this.attemptedKeys.push({ op, url: rawUrl });

    if (method !== "GET") {
      this.rejectedOps.push({ op, url: rawUrl, reason: `non-GET cache key method ${method}` });
      return { ok: false };
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      this.rejectedOps.push({ op, url: rawUrl, reason: "malformed cache key URL" });
      return { ok: false };
    }

    if (parsed.hostname.endsWith(".internal") || parsed.hostname.includes(".internal")) {
      this.rejectedOps.push({
        op,
        url: rawUrl,
        reason: `non-zone .internal hostname "${parsed.hostname}" rejected by Cloudflare caches.default`,
      });
      return { ok: false };
    }

    if (!this.allowedOrigins.has(parsed.origin)) {
      this.rejectedOps.push({
        op,
        url: rawUrl,
        reason: `origin "${parsed.origin}" is outside allowed Worker zone origins`,
      });
      return { ok: false };
    }

    return { ok: true, url: parsed.toString() };
  }

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    this.matchCalls++;
    const validated = this.validateKey("match", request);
    if (!validated.ok) {
      this.misses++;
      return undefined;
    }
    const hit = this.entries.get(validated.url);
    if (!hit) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    return new Response(hit.body.slice(0), { status: hit.status, headers: hit.headers });
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    this.putCalls++;
    const validated = this.validateKey("put", request);
    if (!validated.ok) {
      if (response.body) await response.body.cancel().catch(() => {});
      return;
    }

    if (response.status !== 200) {
      this.rejectedOps.push({
        op: "put",
        url: validated.url,
        reason: `non-200 cache response status ${response.status}`,
      });
      if (response.body) await response.body.cancel().catch(() => {});
      return;
    }

    const cc = (response.headers.get("Cache-Control") ?? "").toLowerCase();
    if (!cc.includes("public") || !cc.includes("max-age=") || cc.includes("private") || cc.includes("no-store")) {
      this.rejectedOps.push({
        op: "put",
        url: validated.url,
        reason: `non-public or uncacheable Cache-Control "${cc}"`,
      });
      if (response.body) await response.body.cancel().catch(() => {});
      return;
    }

    if (response.headers.has("Set-Cookie")) {
      this.rejectedOps.push({
        op: "put",
        url: validated.url,
        reason: "response contains Set-Cookie header",
      });
      if (response.body) await response.body.cancel().catch(() => {});
      return;
    }

    const body = await response.arrayBuffer();
    const headers: [string, string][] = [];
    response.headers.forEach((value, name) => {
      headers.push([name, value]);
    });
    this.entries.set(validated.url, { status: response.status, headers, body });
  }
}

interface R2Snapshot {
  getCalls: number;
  headCalls: number;
  getHits: number;
  getMisses: number;
  totalReads: number;
}

/**
 * Strict counting R2 bucket mock covering both `get` and `head`.
 */
class CountingR2Bucket implements R2BucketLike {
  private readonly objects: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;

  public getCalls = 0;
  public headCalls = 0;
  public getHits = 0;
  public getMisses = 0;
  public readonly getByKey = new Map<string, number>();
  public readonly headByKey = new Map<string, number>();

  constructor(objects: ReadonlyMap<string, Uint8Array<ArrayBuffer>>) {
    this.objects = objects;
  }

  get totalReads(): number {
    return this.getCalls + this.headCalls;
  }

  snapshot(): R2Snapshot {
    return {
      getCalls: this.getCalls,
      headCalls: this.headCalls,
      getHits: this.getHits,
      getMisses: this.getMisses,
      totalReads: this.totalReads,
    };
  }

  static delta(after: R2Snapshot, before: R2Snapshot): R2Snapshot {
    return {
      getCalls: after.getCalls - before.getCalls,
      headCalls: after.headCalls - before.headCalls,
      getHits: after.getHits - before.getHits,
      getMisses: after.getMisses - before.getMisses,
      totalReads: after.totalReads - before.totalReads,
    };
  }

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    this.getCalls++;
    this.getByKey.set(key, (this.getByKey.get(key) ?? 0) + 1);
    const data = this.objects.get(key);
    if (!data) {
      this.getMisses++;
      return null;
    }
    this.getHits++;
    return { body: data.slice(0), size: data.byteLength };
  }

  async head(key: string): Promise<{ size: number } | null> {
    this.headCalls++;
    this.headByKey.set(key, (this.headByKey.get(key) ?? 0) + 1);
    const data = this.objects.get(key);
    if (!data) return null;
    return { size: data.byteLength };
  }
}

interface OriginSnapshot {
  totalCalls: number;
  singleBlobDirectCalls: number;
  singleBlobRedirectCalls: number;
  singleTreeDirectCalls: number;
  singleTreeRedirectCalls: number;
  blobsBatchCalls: number;
  blobsBatchObjectReads: number;
  treesBatchCalls: number;
  treesBatchObjectReads: number;
  grpcResolveSliceCalls: number;
  authDeniedCalls: number;
  unexpectedCalls: number;
}

class CountingOriginServer {
  private readonly blobs: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
  private readonly trees: ReadonlyMap<string, string>;
  private readonly allowedSliceID: string;
  private readonly nowMs: number;

  public totalCalls = 0;
  public singleBlobDirectCalls = 0;
  public singleBlobRedirectCalls = 0;
  public singleTreeDirectCalls = 0;
  public singleTreeRedirectCalls = 0;
  public blobsBatchCalls = 0;
  public blobsBatchObjectReads = 0;
  public treesBatchCalls = 0;
  public treesBatchObjectReads = 0;
  public grpcResolveSliceCalls = 0;
  public authDeniedCalls = 0;
  public unexpectedCalls = 0;
  public readonly objectReadsById = new Map<string, number>();

  constructor(opts: {
    blobs: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
    trees: ReadonlyMap<string, string>;
    allowedSliceID: string;
    nowMs: number;
  }) {
    this.blobs = opts.blobs;
    this.trees = opts.trees;
    this.allowedSliceID = opts.allowedSliceID;
    this.nowMs = opts.nowMs;
  }

  snapshot(): OriginSnapshot {
    return {
      totalCalls: this.totalCalls,
      singleBlobDirectCalls: this.singleBlobDirectCalls,
      singleBlobRedirectCalls: this.singleBlobRedirectCalls,
      singleTreeDirectCalls: this.singleTreeDirectCalls,
      singleTreeRedirectCalls: this.singleTreeRedirectCalls,
      blobsBatchCalls: this.blobsBatchCalls,
      blobsBatchObjectReads: this.blobsBatchObjectReads,
      treesBatchCalls: this.treesBatchCalls,
      treesBatchObjectReads: this.treesBatchObjectReads,
      grpcResolveSliceCalls: this.grpcResolveSliceCalls,
      authDeniedCalls: this.authDeniedCalls,
      unexpectedCalls: this.unexpectedCalls,
    };
  }

  static delta(after: OriginSnapshot, before: OriginSnapshot): OriginSnapshot {
    return {
      totalCalls: after.totalCalls - before.totalCalls,
      singleBlobDirectCalls: after.singleBlobDirectCalls - before.singleBlobDirectCalls,
      singleBlobRedirectCalls: after.singleBlobRedirectCalls - before.singleBlobRedirectCalls,
      singleTreeDirectCalls: after.singleTreeDirectCalls - before.singleTreeDirectCalls,
      singleTreeRedirectCalls: after.singleTreeRedirectCalls - before.singleTreeRedirectCalls,
      blobsBatchCalls: after.blobsBatchCalls - before.blobsBatchCalls,
      blobsBatchObjectReads: after.blobsBatchObjectReads - before.blobsBatchObjectReads,
      treesBatchCalls: after.treesBatchCalls - before.treesBatchCalls,
      treesBatchObjectReads: after.treesBatchObjectReads - before.treesBatchObjectReads,
      grpcResolveSliceCalls: after.grpcResolveSliceCalls - before.grpcResolveSliceCalls,
      authDeniedCalls: after.authDeniedCalls - before.authDeniedCalls,
      unexpectedCalls: after.unexpectedCalls - before.unexpectedCalls,
    };
  }

  private recordObjectRead(id: string): void {
    this.objectReadsById.set(id, (this.objectReadsById.get(id) ?? 0) + 1);
  }

  fetchImpl: typeof fetch = async (input, init) => {
    this.totalCalls++;
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl);
    const headers = new Headers(init?.headers);

    // Public gRPC-Web ResolveSlice endpoint.
    if (url.pathname === GRPC_RESOLVE_SLICE_PATH) {
      this.grpcResolveSliceCalls++;
      const bodyBytes =
        init?.body instanceof Uint8Array
          ? init.body
          : init?.body instanceof ArrayBuffer
            ? new Uint8Array(init.body)
            : new Uint8Array(0);
      const reqMsg = decodeGrpcWebUnary(bodyBytes).message;
      const decodedReq = fromBinary(ResolveSliceRequestSchema, reqMsg);
      const account = decodedReq.ref?.account ?? "gitslice";
      const sliceName = decodedReq.ref?.slice ?? "workers";
      this.recordObjectRead(`grpc:ResolveSlice:${account}/${sliceName}`);

      const sliceResp = create(SliceSchema, {
        id: this.allowedSliceID,
        ref: create(SliceRefSchema, { account, slice: sliceName }),
        headCommitId: `sha256:${"9".repeat(64)}`,
      });
      const respBytes = concatBytes(
        encodeGrpcWebFrame(toBinary(SliceSchema, sliceResp)),
        encodeGrpcWebTrailers(GRPC_STATUS_OK),
      );
      return new Response(respBytes, {
        status: 200,
        headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
      });
    }

    // All /v1/objects/* origin endpoints require valid slice-authorized read token.
    const auth = headers.get("Authorization") ?? "";
    const verified = await verifyReadToken(
      { ORIGIN_URL: UPSTREAM_ORIGIN, SECRETS_KEY: SECRET },
      auth.replace(/^Bearer /i, ""),
      this.nowMs,
    );
    if (!verified.ok || verified.claims.sid !== this.allowedSliceID) {
      this.authDeniedCalls++;
      return new Response(JSON.stringify({ error: "forbidden" }), {
        status: 403,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === "/v1/objects/blobs:batch") {
      this.blobsBatchCalls++;
      const reqBody = JSON.parse(typeof init?.body === "string" ? init.body : "") as { ids: string[] };
      this.blobsBatchObjectReads += reqBody.ids.length;
      const items = reqBody.ids.map((id) => {
        this.recordObjectRead(id);
        const data = this.blobs.get(id);
        return data !== undefined
          ? { id, found: true, data: data.slice(0) }
          : { id, found: false, data: new Uint8Array(new ArrayBuffer(0)) };
      });
      return new Response(encodeBinaryBatch(items), {
        status: 200,
        headers: {
          "Content-Type": BATCH_BINARY_MIME,
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (url.pathname === "/v1/objects/trees:batch") {
      this.treesBatchCalls++;
      const reqBody = JSON.parse(typeof init?.body === "string" ? init.body : "") as { ids: string[] };
      this.treesBatchObjectReads += reqBody.ids.length;
      const objects = reqBody.ids.map((id) => {
        this.recordObjectRead(id);
        const rawTree = this.trees.get(id);
        return rawTree !== undefined
          ? { id, found: true, tree: JSON.parse(rawTree) }
          : { id, found: false };
      });
      return new Response(JSON.stringify({ objects }), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (url.pathname.startsWith("/v1/objects/blobs/")) {
      const id = url.pathname.slice("/v1/objects/blobs/".length);
      const wantsRedirect =
        url.searchParams.get("redirect") === "1" || url.searchParams.get("redirect") === "true";
      if (wantsRedirect) {
        this.singleBlobRedirectCalls++;
        this.recordObjectRead(`redirect:${id}`);
        return new Response(null, {
          status: 307,
          headers: {
            Location: `https://r2-presigned.example.test/${id}?sig=budget-test`,
            "Cache-Control": "private, no-store",
          },
        });
      }
      this.singleBlobDirectCalls++;
      this.recordObjectRead(id);
      const data = this.blobs.get(id);
      if (!data) {
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      }
      return new Response(data.slice(0), {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "private, max-age=31536000, immutable",
          ETag: `"${id}"`,
          "Content-Length": String(data.byteLength),
          Vary: "Origin, Accept-Encoding",
        },
      });
    }

    if (url.pathname.startsWith("/v1/objects/trees/")) {
      const id = url.pathname.slice("/v1/objects/trees/".length);
      const wantsRedirect =
        url.searchParams.get("redirect") === "1" || url.searchParams.get("redirect") === "true";
      if (wantsRedirect) {
        this.singleTreeRedirectCalls++;
        this.recordObjectRead(`redirect:${id}`);
        return new Response(null, {
          status: 307,
          headers: {
            Location: `https://r2-presigned.example.test/${id}?sig=budget-test`,
            "Cache-Control": "private, no-store",
          },
        });
      }
      this.singleTreeDirectCalls++;
      this.recordObjectRead(id);
      const rawTree = this.trees.get(id);
      if (!rawTree) {
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      }
      return new Response(rawTree, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "private, max-age=31536000, immutable",
          ETag: `"${id}"`,
          "Content-Length": String(encoder.encode(rawTree).byteLength),
          Vary: "Origin, Accept-Encoding",
        },
      });
    }

    this.unexpectedCalls++;
    return new Response(JSON.stringify({ error: "unexpected route" }), { status: 404 });
  };
}

function buildWorkspaceFixture(): {
  blobIDs: string[];
  treeIDs: string[];
  blobs: Map<string, Uint8Array<ArrayBuffer>>;
  blobTexts: Map<string, string>;
  trees: Map<string, string>;
  r2LooseObjects: Map<string, Uint8Array<ArrayBuffer>>;
} {
  const blobIDs: string[] = [];
  const blobs = new Map<string, Uint8Array<ArrayBuffer>>();
  const blobTexts = new Map<string, string>();
  const r2LooseObjects = new Map<string, Uint8Array<ArrayBuffer>>();

  for (let i = 0; i < 20; i++) {
    const id = makeObjectID("1a2b", i);
    blobIDs.push(id);
    // Include an empty 0-byte blob (index 0) alongside realistic source/config payloads.
    const text =
      i === 0
        ? ""
        : `// workspace file ${i}\nexport const file_${i} = ${JSON.stringify("x".repeat(64 + i * 37))};\n`;
    const bytes = toArrayBufferBytes(text);
    blobs.set(id, bytes);
    blobTexts.set(id, text);
    // Blobs 14..16 live as loose objects in R2 (served directly by OBJECTS_BUCKET.get);
    // blobs 17..19 simulate packed objects absent from loose R2 keys (served via origin fallback).
    if (i >= 14 && i <= 16) {
      r2LooseObjects.set(objectStorageKey("blobs", id, R2_PREFIX), bytes.slice(0));
    }
  }

  const treeIDs: string[] = [];
  const trees = new Map<string, string>();
  for (let i = 0; i < 5; i++) {
    const id = makeObjectID("3c4d", i);
    treeIDs.push(id);
    const treeJson = JSON.stringify({
      version: "gitslice.tree.v1",
      entries: [
        { name: `pkg-${i}/mod.ts`, kind: "file", blob_id: blobIDs[i * 4] },
        { name: `pkg-${i}/lib.ts`, kind: "file", blob_id: blobIDs[i * 4 + 1] },
      ],
    });
    trees.set(id, treeJson);
  }

  return { blobIDs, treeIDs, blobs, blobTexts, trees, r2LooseObjects };
}

test("read budget: 5 repeated workspace/CI hydrations (20 blobs + 5 trees + ResolveSlice) incur 1 cold fill and 0 warm origin/R2 reads", async (t) => {
  const nowMs = Date.UTC(2026, 11, 29, 16, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const sliceID = "slc_ci_repo";

  const { blobIDs, treeIDs, blobs, blobTexts, trees, r2LooseObjects } = buildWorkspaceFixture();
  const cache = new ZoneValidatedEdgeCache([OBJECTS_ORIGIN, API_ORIGIN]);
  const r2 = new CountingR2Bucket(r2LooseObjects);
  const origin = new CountingOriginServer({
    blobs,
    trees,
    allowedSliceID: sliceID,
    nowMs,
  });

  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: origin.fetchImpl,
  });

  const env: Env = {
    ORIGIN_URL: UPSTREAM_ORIGIN,
    SECRETS_KEY: SECRET,
    OBJECTS_BUCKET: r2,
    OBJECTS_PREFIX: R2_PREFIX,
    ENABLE_GRPC_PASSTHROUGH: "true",
    GRPC_PUBLIC_CACHE_TTL_SEC: "60",
  };

  // Pre-allowlist all 25 workspace objects in claims.objs so loose R2 blobs use direct R2 binding.
  const token = await mintReadToken(keyBytes, {
    v: 1,
    acct: "gitslice",
    slc: "workers",
    sid: sliceID,
    kind: "all",
    objs: [...blobIDs, ...treeIDs],
    iat: nowSec,
    exp: nowSec + 600,
  });

  const resolveSliceReqBody = encodeGrpcWebFrame(
    toBinary(
      ResolveSliceRequestSchema,
      create(ResolveSliceRequestSchema, {
        ref: create(SliceRefSchema, { account: "gitslice", slice: "workers" }),
      }),
    ),
  );

  // Partition the 20 blobs and 5 trees across all real hydration access paths:
  // - 8 blobs via GSB1 binary blobs:batch
  // - 6 blobs via JSON blobs:batch
  // - 3 loose blobs via single-object GET (direct R2 fill)
  // - 3 packed blobs via single-object GET (R2 miss -> origin fallback fill)
  // - 3 trees via JSON trees:batch + 2 trees via GSB1 binary trees:batch
  // - Single-object GET ?redirect=1 reads across every fill source (batch GSB1, batch JSON, R2, packed, trees)
  const gsbBatchBlobs = blobIDs.slice(0, 8);
  const jsonBatchBlobs = blobIDs.slice(8, 14);
  const looseR2Blobs = blobIDs.slice(14, 17);
  const packedSingleBlobs = blobIDs.slice(17, 20);
  const jsonBatchTrees = treeIDs.slice(0, 3);
  const gsbBatchTrees = treeIDs.slice(3, 5);
  const redirectBlobSample = [
    blobIDs[0], // 0-byte blob warmed by GSB1 blobs:batch
    blobIDs[1], // non-empty blob warmed by GSB1 blobs:batch
    blobIDs[8], // blob warmed by JSON blobs:batch
    blobIDs[14], // loose blob warmed by direct R2 GET
    blobIDs[17], // packed blob warmed by origin GET
  ];
  const redirectTreeSample = [treeIDs[0], treeIDs[3]];

  const { ctx, drain } = makeCtx();
  const HYDRATION_RUNS = 5;

  for (let run = 1; run <= HYDRATION_RUNS; run++) {
    const originBefore = origin.snapshot();
    const r2Before = r2.snapshot();

    // 1. Public SliceService/ResolveSlice gRPC-Web read.
    const resolveResp = await handler.fetch(
      new Request(`${API_ORIGIN}${GRPC_RESOLVE_SLICE_PATH}`, {
        method: "POST",
        headers: { "Content-Type": GRPC_WEB_PROTO_CONTENT_TYPE },
        body: resolveSliceReqBody,
      }),
      env,
      ctx,
    );
    await drain();
    assert.equal(resolveResp.status, 200);
    assert.equal(resolveResp.headers.get("X-Gitslice-Cache"), run === 1 ? "MISS" : "HIT");
    const resolvedUnary = decodeGrpcWebUnary(
      new Uint8Array(await resolveResp.arrayBuffer()),
      resolveResp.headers,
    );
    assert.equal(resolvedUnary.trailers.status, GRPC_STATUS_OK);
    const resolvedSlice = fromBinary(SliceSchema, resolvedUnary.message);
    assert.equal(resolvedSlice.id, sliceID);

    // 2. POST /v1/objects/trees:batch (JSON for 3 trees, GSB1 binary for 2 trees).
    const treeJsonResp = await handler.fetch(
      new Request(`${OBJECTS_ORIGIN}/v1/objects/trees:batch`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ tree_ids: jsonBatchTrees }),
      }),
      env,
      ctx,
    );
    await drain();
    assert.equal(treeJsonResp.status, 200);
    assert.equal(treeJsonResp.headers.get("X-Gitslice-Cache"), run === 1 ? "MISS" : "HIT");
    const parsedTreeJson = (await treeJsonResp.json()) as {
      objects: Array<{ id: string; found: boolean; tree: unknown }>;
    };
    assert.equal(parsedTreeJson.objects.length, jsonBatchTrees.length);
    for (let i = 0; i < jsonBatchTrees.length; i++) {
      assert.equal(parsedTreeJson.objects[i].id, jsonBatchTrees[i]);
      assert.equal(parsedTreeJson.objects[i].found, true);
      assert.deepEqual(parsedTreeJson.objects[i].tree, JSON.parse(trees.get(jsonBatchTrees[i])!));
    }

    const treeGsbResp = await handler.fetch(
      new Request(`${OBJECTS_ORIGIN}/v1/objects/trees:batch`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: BATCH_BINARY_MIME,
        },
        body: JSON.stringify({ ids: gsbBatchTrees }),
      }),
      env,
      ctx,
    );
    await drain();
    assert.equal(treeGsbResp.status, 200);
    assert.equal(treeGsbResp.headers.get("Content-Type"), BATCH_BINARY_MIME);
    assert.equal(treeGsbResp.headers.get("X-Gitslice-Cache"), run === 1 ? "MISS" : "HIT");
    const decodedGsbTrees = decodeBinaryBatch(new Uint8Array(await treeGsbResp.arrayBuffer()));
    assert.equal(decodedGsbTrees.length, gsbBatchTrees.length);
    for (let i = 0; i < gsbBatchTrees.length; i++) {
      assert.equal(decodedGsbTrees[i].id, gsbBatchTrees[i]);
      assert.equal(decodedGsbTrees[i].found, true);
      assert.equal(decoder.decode(decodedGsbTrees[i].data), trees.get(gsbBatchTrees[i]));
    }

    // 3. POST /v1/objects/blobs:batch (GSB1 binary for 8 blobs, JSON for 6 blobs).
    const blobGsbResp = await handler.fetch(
      new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs:batch`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: `${BATCH_BINARY_MIME}, application/json`,
        },
        body: JSON.stringify({ ids: gsbBatchBlobs }),
      }),
      env,
      ctx,
    );
    await drain();
    assert.equal(blobGsbResp.status, 200);
    assert.equal(blobGsbResp.headers.get("Content-Type"), BATCH_BINARY_MIME);
    assert.equal(blobGsbResp.headers.get("X-Gitslice-Cache"), run === 1 ? "MISS" : "HIT");
    const decodedGsbBlobs = decodeBinaryBatch(new Uint8Array(await blobGsbResp.arrayBuffer()));
    assert.equal(decodedGsbBlobs.length, gsbBatchBlobs.length);
    for (let i = 0; i < gsbBatchBlobs.length; i++) {
      assert.equal(decodedGsbBlobs[i].id, gsbBatchBlobs[i]);
      assert.equal(decodedGsbBlobs[i].found, true);
      assert.equal(decoder.decode(decodedGsbBlobs[i].data), blobTexts.get(gsbBatchBlobs[i]));
    }

    const blobJsonResp = await handler.fetch(
      new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs:batch`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ blob_ids: jsonBatchBlobs }),
      }),
      env,
      ctx,
    );
    await drain();
    assert.equal(blobJsonResp.status, 200);
    assert.equal(blobJsonResp.headers.get("X-Gitslice-Cache"), run === 1 ? "MISS" : "HIT");
    const parsedBlobJson = (await blobJsonResp.json()) as {
      objects: Array<{ id: string; found: boolean; data_base64?: string }>;
    };
    assert.equal(parsedBlobJson.objects.length, jsonBatchBlobs.length);
    for (let i = 0; i < jsonBatchBlobs.length; i++) {
      assert.equal(parsedBlobJson.objects[i].id, jsonBatchBlobs[i]);
      assert.equal(parsedBlobJson.objects[i].found, true);
      const actual = parsedBlobJson.objects[i].data_base64
        ? decodeBase64ToText(parsedBlobJson.objects[i].data_base64!)
        : "";
      assert.equal(actual, blobTexts.get(jsonBatchBlobs[i]));
    }

    // 4. Single-object GET for 3 loose R2 blobs (direct R2 fill on cold run, HIT on warm runs)
    //    and 3 packed blobs (R2 miss -> origin fill on cold run, HIT on warm runs).
    for (const id of looseR2Blobs) {
      const resp = await handler.fetch(
        new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs/${id}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        env,
        ctx,
      );
      await drain();
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get("X-Gitslice-Cache"), run === 1 ? "R2" : "HIT");
      assert.equal(await resp.text(), blobTexts.get(id));
    }

    for (const id of packedSingleBlobs) {
      const resp = await handler.fetch(
        new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs/${id}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        env,
        ctx,
      );
      await drain();
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get("X-Gitslice-Cache"), run === 1 ? "MISS" : "HIT");
      assert.equal(await resp.text(), blobTexts.get(id));
    }

    // 5. Single-object GET ?redirect=1 reads across batch-warmed, R2-warmed, and
    //    origin-warmed blobs + trees -> MUST serve 200 HIT directly from caches.default
    //    with 0 origin calls and 0 R2 reads!
    for (const id of redirectBlobSample) {
      const resp = await handler.fetch(
        new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs/${id}?redirect=1`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        env,
        ctx,
      );
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get("X-Gitslice-Cache"), "HIT");
      assert.equal(await resp.text(), blobTexts.get(id));
    }
    for (const id of redirectTreeSample) {
      const resp = await handler.fetch(
        new Request(`${OBJECTS_ORIGIN}/v1/objects/trees/${id}?redirect=1`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        env,
        ctx,
      );
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get("X-Gitslice-Cache"), "HIT");
      assert.equal(await resp.text(), trees.get(id));
    }

    const originDelta = CountingOriginServer.delta(origin.snapshot(), originBefore);
    const r2Delta = CountingR2Bucket.delta(r2.snapshot(), r2Before);

    t.diagnostic(
      `hydration run ${run}/${HYDRATION_RUNS}: ` +
        `originCalls=${originDelta.totalCalls} (blobsBatch=${originDelta.blobsBatchCalls}/${originDelta.blobsBatchObjectReads}objs, ` +
        `treesBatch=${originDelta.treesBatchCalls}/${originDelta.treesBatchObjectReads}objs, ` +
        `singleBlob=${originDelta.singleBlobDirectCalls}, redirect=${originDelta.singleBlobRedirectCalls + originDelta.singleTreeRedirectCalls}, ` +
        `resolveSlice=${originDelta.grpcResolveSliceCalls}), ` +
        `r2Reads=${r2Delta.totalReads} (get=${r2Delta.getCalls}[hits=${r2Delta.getHits},misses=${r2Delta.getMisses}], head=${r2Delta.headCalls})`,
    );

    if (run === 1) {
      // Cold run: strictly 1 fill per unique object/query.
      assert.equal(originDelta.grpcResolveSliceCalls, 1, "cold run ResolveSlice origin budget");
      assert.equal(originDelta.treesBatchCalls, 2, "cold run trees:batch HTTP call budget");
      assert.equal(originDelta.treesBatchObjectReads, 5, "cold run trees:batch object budget");
      assert.equal(originDelta.blobsBatchCalls, 2, "cold run blobs:batch HTTP call budget");
      assert.equal(originDelta.blobsBatchObjectReads, 14, "cold run blobs:batch object budget");
      assert.equal(originDelta.singleBlobDirectCalls, 3, "cold run packed single-blob origin budget");
      assert.equal(originDelta.singleBlobRedirectCalls, 0, "warmed ?redirect=1 blobs must never hit origin");
      assert.equal(originDelta.singleTreeRedirectCalls, 0, "warmed ?redirect=1 trees must never hit origin");
      assert.equal(originDelta.totalCalls, 8, "cold run total origin HTTP call budget");

      assert.equal(r2Delta.getCalls, 6, "cold run R2 get budget (3 loose hits + 3 packed misses)");
      assert.equal(r2Delta.getHits, 3);
      assert.equal(r2Delta.getMisses, 3);
      assert.equal(r2Delta.headCalls, 0, "cold run R2 head budget");
      assert.equal(r2Delta.totalReads, 6, "cold run total R2 read budget");
    } else {
      // Warm runs 2..5: ZERO origin calls and ZERO R2 reads!
      assert.equal(originDelta.totalCalls, 0, `warm run ${run} must make 0 origin calls`);
      assert.equal(originDelta.blobsBatchObjectReads, 0, `warm run ${run} must fetch 0 batch blobs from origin`);
      assert.equal(originDelta.treesBatchObjectReads, 0, `warm run ${run} must fetch 0 batch trees from origin`);
      assert.equal(originDelta.grpcResolveSliceCalls, 0, `warm run ${run} must make 0 ResolveSlice origin calls`);
      assert.equal(r2Delta.getCalls, 0, `warm run ${run} must make 0 R2 get calls`);
      assert.equal(r2Delta.headCalls, 0, `warm run ${run} must make 0 R2 head calls`);
      assert.equal(r2Delta.totalReads, 0, `warm run ${run} must make 0 total R2 reads`);
    }
  }

  // Grand total read-budget assertions across all 5 hydrations.
  assert.equal(origin.totalCalls, 8, "5-run total origin HTTP call budget (<= 8)");
  assert.equal(origin.blobsBatchObjectReads, 14, "5-run total origin batch blob reads (<= 14)");
  assert.equal(origin.treesBatchObjectReads, 5, "5-run total origin batch tree reads (<= 5)");
  assert.equal(origin.singleBlobDirectCalls, 3, "5-run total origin single-blob reads (<= 3)");
  assert.equal(origin.singleBlobRedirectCalls, 0, "5-run total origin blob ?redirect=1 calls (=== 0)");
  assert.equal(origin.singleTreeRedirectCalls, 0, "5-run total origin tree ?redirect=1 calls (=== 0)");
  assert.equal(origin.grpcResolveSliceCalls, 1, "5-run total origin ResolveSlice calls (<= 1)");
  assert.equal(origin.unexpectedCalls, 0, "zero unexpected origin calls");

  assert.equal(r2.getCalls, 6, "5-run total R2 get budget (<= 6)");
  assert.equal(r2.headCalls, 0, "5-run total R2 head budget (=== 0)");
  assert.equal(r2.totalReads, 6, "5-run total R2 read budget (<= 6)");

  // Every unique object/query was fetched at most once from origin and at most once from R2.
  for (const [id, count] of origin.objectReadsById) {
    assert.equal(count, 1, `origin read count for ${id} must be exactly 1 across 5 hydrations`);
  }
  for (const [key, count] of r2.getByKey) {
    assert.equal(count, 1, `R2 get count for ${key} must be exactly 1 across 5 hydrations`);
  }

  // Strict Cloudflare zone-origin cache key invariants: every caches.default key uses url.origin, NEVER .internal.
  assert.deepEqual(cache.rejectedOps, [], "zone-validated caches.default must have 0 rejected ops");
  assert.equal(cache.storedKeys().length, 26, "20 blobs + 5 trees + 1 ResolveSlice stored in caches.default");
  assert.ok(cache.attemptedKeys.length > 0);
  for (const attempt of cache.attemptedKeys) {
    const parsed = new URL(attempt.url);
    assert.ok(
      !parsed.hostname.includes(".internal"),
      `caches.default ${attempt.op} key must never use .internal host: ${attempt.url}`,
    );
    if (parsed.pathname.startsWith("/__edge-cache/v1/objects/")) {
      assert.equal(parsed.origin, OBJECTS_ORIGIN, `object cache key must use request url.origin: ${attempt.url}`);
    } else if (parsed.pathname.startsWith("/__edge-cache/grpc-public/")) {
      assert.equal(parsed.origin, API_ORIGIN, `gRPC cache key must use request url.origin: ${attempt.url}`);
    } else {
      assert.fail(`unexpected caches.default key path: ${attempt.url}`);
    }
  }

  t.diagnostic(
    `5-run totals: originCalls=${origin.totalCalls}/8, originObjReads=${origin.blobsBatchObjectReads + origin.treesBatchObjectReads + origin.singleBlobDirectCalls + origin.grpcResolveSliceCalls}/23, ` +
      `r2Reads=${r2.totalReads}/6 (get=${r2.getCalls}, head=${r2.headCalls}), ` +
      `cacheHits=${cache.hits}, cacheMisses=${cache.misses}, cacheEntries=${cache.storedKeys().length}, rejectedKeys=${cache.rejectedOps.length}`,
  );
});

test("read budget: incremental batch hydration forwards only cache misses to origin and stays 0 on warm repeats", async (t) => {
  const nowMs = Date.UTC(2026, 11, 29, 16, 5, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;
  const sliceID = "slc_incremental";

  const { blobIDs, treeIDs, blobs, blobTexts, trees, r2LooseObjects } = buildWorkspaceFixture();
  const missingBlobID = makeObjectID("ffff", 99);
  const cache = new ZoneValidatedEdgeCache([OBJECTS_ORIGIN]);
  const r2 = new CountingR2Bucket(r2LooseObjects);
  const origin = new CountingOriginServer({
    blobs,
    trees,
    allowedSliceID: sliceID,
    nowMs,
  });

  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: origin.fetchImpl,
  });
  const env: Env = {
    ORIGIN_URL: UPSTREAM_ORIGIN,
    SECRETS_KEY: SECRET,
    OBJECTS_BUCKET: r2,
    OBJECTS_PREFIX: R2_PREFIX,
  };
  const token = await mintReadToken(keyBytes, {
    v: 1,
    acct: "gitslice",
    sid: sliceID,
    kind: "all",
    iat: nowSec,
    exp: nowSec + 600,
  });
  const { ctx, drain } = makeCtx();

  // Step 1: Initial hydration warms 15 blobs + 3 trees.
  const warmBlobsResp = await handler.fetch(
    new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs:batch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: BATCH_BINARY_MIME,
      },
      body: JSON.stringify({ ids: blobIDs.slice(0, 15) }),
    }),
    env,
    ctx,
  );
  const warmTreesResp = await handler.fetch(
    new Request(`${OBJECTS_ORIGIN}/v1/objects/trees:batch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ ids: treeIDs.slice(0, 3) }),
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(warmBlobsResp.status, 200);
  assert.equal(warmBlobsResp.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(warmTreesResp.status, 200);
  assert.equal(warmTreesResp.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(origin.blobsBatchObjectReads, 15);
  assert.equal(origin.treesBatchObjectReads, 3);

  // Step 2: Incremental hydration requests all 20 blobs (+ 1 missing) and all 5 trees.
  // Only the 5 newly added blobs (+ 1 missing) and 2 newly added trees may hit origin!
  const originBeforePartial = origin.snapshot();
  const partialBlobsResp = await handler.fetch(
    new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs:batch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: BATCH_BINARY_MIME,
      },
      body: JSON.stringify({ ids: [...blobIDs, missingBlobID] }),
    }),
    env,
    ctx,
  );
  const partialTreesResp = await handler.fetch(
    new Request(`${OBJECTS_ORIGIN}/v1/objects/trees:batch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ ids: treeIDs }),
    }),
    env,
    ctx,
  );
  await drain();

  assert.equal(partialBlobsResp.status, 200);
  assert.equal(partialBlobsResp.headers.get("X-Gitslice-Cache"), "PARTIAL");
  const partialDecoded = decodeBinaryBatch(new Uint8Array(await partialBlobsResp.arrayBuffer()));
  assert.equal(partialDecoded.length, 21);
  assert.equal(partialDecoded[20].id, missingBlobID);
  assert.equal(partialDecoded[20].found, false);

  assert.equal(partialTreesResp.status, 200);
  assert.equal(partialTreesResp.headers.get("X-Gitslice-Cache"), "PARTIAL");

  const partialDelta = CountingOriginServer.delta(origin.snapshot(), originBeforePartial);
  assert.equal(partialDelta.blobsBatchCalls, 1, "partial blobs:batch must make exactly 1 origin call");
  assert.equal(partialDelta.blobsBatchObjectReads, 6, "partial blobs:batch must forward ONLY 5 new + 1 missing IDs");
  assert.equal(partialDelta.treesBatchCalls, 1, "partial trees:batch must make exactly 1 origin call");
  assert.equal(partialDelta.treesBatchObjectReads, 2, "partial trees:batch must forward ONLY 2 new tree IDs");
  assert.equal(r2.totalReads, 0, "batch reads must make 0 direct R2 reads");

  // Step 3: 3 subsequent full warm hydrations (alternating JSON & GSB1 + ?redirect=1) -> 0 origin, 0 R2.
  const originBeforeWarm = origin.snapshot();
  for (let i = 0; i < 3; i++) {
    const bResp = await handler.fetch(
      new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs:batch`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: i % 2 === 0 ? "application/json" : BATCH_BINARY_MIME,
        },
        body: JSON.stringify({ ids: blobIDs }),
      }),
      env,
      ctx,
    );
    assert.equal(bResp.status, 200);
    assert.equal(bResp.headers.get("X-Gitslice-Cache"), "HIT");

    const tResp = await handler.fetch(
      new Request(`${OBJECTS_ORIGIN}/v1/objects/trees:batch`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: i % 2 === 0 ? BATCH_BINARY_MIME : "application/json",
        },
        body: JSON.stringify({ ids: treeIDs }),
      }),
      env,
      ctx,
    );
    assert.equal(tResp.status, 200);
    assert.equal(tResp.headers.get("X-Gitslice-Cache"), "HIT");

    for (const id of blobIDs.slice(15, 20)) {
      const rResp = await handler.fetch(
        new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs/${id}?redirect=1`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        env,
        ctx,
      );
      assert.equal(rResp.status, 200);
      assert.equal(rResp.headers.get("X-Gitslice-Cache"), "HIT");
      assert.equal(await rResp.text(), blobTexts.get(id));
    }
  }

  const warmDelta = CountingOriginServer.delta(origin.snapshot(), originBeforeWarm);
  assert.equal(warmDelta.totalCalls, 0, "warm full batches + ?redirect=1 must make 0 origin calls");
  assert.equal(r2.totalReads, 0, "warm full batches + ?redirect=1 must make 0 R2 reads");
  assert.deepEqual(cache.rejectedOps, [], "zone-validated caches.default must reject 0 ops");

  t.diagnostic(
    `incremental budget: partialBlobs=${partialDelta.blobsBatchObjectReads}/6, partialTrees=${partialDelta.treesBatchObjectReads}/2, warmOriginCalls=${warmDelta.totalCalls}/0, totalR2Reads=${r2.totalReads}/0`,
  );
});

test("read budget: zone-validated cache enforces origin rules, isolates slices, and bounds cold-to-warm ?redirect=1", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 16, 10, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const keyBytes = (await deriveEdgeTokenKeyBytes(SECRET))!;

  // 1. Self-check that ZoneValidatedEdgeCache genuinely rejects .internal / foreign origins and
  //    uncacheable headers (non-vacuousness guarantee for our production Cloudflare mock).
  const probeCache = new ZoneValidatedEdgeCache([OBJECTS_ORIGIN]);
  const publicResp = () =>
    new Response("ok", {
      status: 200,
      headers: { "Cache-Control": "public, max-age=31536000, immutable" },
    });

  await probeCache.put(
    new Request("https://edge-cache.gitslice.internal/__edge-cache/v1/objects/blobs/slc/id"),
    publicResp(),
  );
  assert.equal(
    await probeCache.match(
      new Request("https://edge-cache.gitslice.internal/__edge-cache/v1/objects/blobs/slc/id"),
    ),
    undefined,
  );
  await probeCache.put(
    new Request("https://wrong-zone.example/__edge-cache/v1/objects/blobs/slc/id"),
    publicResp(),
  );
  await probeCache.put(
    new Request(`${OBJECTS_ORIGIN}/__edge-cache/v1/objects/blobs/slc/private`),
    new Response("secret", { status: 200, headers: { "Cache-Control": "private, max-age=60" } }),
  );
  await probeCache.put(
    new Request(`${OBJECTS_ORIGIN}/__edge-cache/v1/objects/blobs/slc/cookie`),
    new Response("cookie", {
      status: 200,
      headers: { "Cache-Control": "public, max-age=60", "Set-Cookie": "sid=bad" },
    }),
  );
  assert.equal(probeCache.storedKeys().length, 0, "rejected entries must never be stored");
  assert.equal(probeCache.rejectedOps.length, 5, "all 5 invalid cache ops must be explicitly rejected");

  // 2. Cold ?redirect=1 falls back to origin 307 once (0 R2 reads); once warmed by non-redirect GET,
  //    subsequent GET/HEAD/If-None-Match ?redirect=1 stay at 0 origin & 0 R2 reads, and another slice
  //    cannot reuse the cached entry.
  const blobID = makeObjectID("abcd", 1);
  const blobBody = "cold-then-warm-redirect-blob";
  const cache = new ZoneValidatedEdgeCache([OBJECTS_ORIGIN]);
  const r2 = new CountingR2Bucket(
    new Map([[objectStorageKey("blobs", blobID, R2_PREFIX), toArrayBufferBytes(blobBody)]]),
  );
  const origin = new CountingOriginServer({
    blobs: new Map([[blobID, toArrayBufferBytes(blobBody)]]),
    trees: new Map(),
    allowedSliceID: "slc_a",
    nowMs,
  });

  const handler = createEdgeCacheHandler({
    cache,
    nowMs: () => nowMs,
    fetchImpl: origin.fetchImpl,
  });
  const env: Env = {
    ORIGIN_URL: UPSTREAM_ORIGIN,
    SECRETS_KEY: SECRET,
    OBJECTS_BUCKET: r2,
    OBJECTS_PREFIX: R2_PREFIX,
  };
  const tokA = await mintReadToken(keyBytes, {
    v: 1,
    acct: "gitslice",
    sid: "slc_a",
    kind: "blobs",
    objs: [blobID],
    iat: nowSec,
    exp: nowSec + 300,
  });
  const tokOther = await mintReadToken(keyBytes, {
    v: 1,
    acct: "gitslice",
    sid: "slc_b",
    kind: "blobs",
    iat: nowSec,
    exp: nowSec + 300,
  });
  const { ctx, drain } = makeCtx();

  // Cold ?redirect=1 -> 307 MISS from origin (1 origin redirect, 0 R2 reads, cache remains empty).
  const coldRedirect = await handler.fetch(
    new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs/${blobID}?redirect=1`, {
      headers: { Authorization: `Bearer ${tokA}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(coldRedirect.status, 307);
  assert.equal(coldRedirect.headers.get("X-Gitslice-Cache"), "MISS");
  assert.equal(origin.singleBlobRedirectCalls, 1);
  assert.equal(r2.totalReads, 0);
  assert.equal(cache.storedKeys().length, 0);

  // Non-redirect GET fills via direct R2 (1 R2 read, 0 additional origin calls) and populates caches.default.
  const fillResp = await handler.fetch(
    new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs/${blobID}`, {
      headers: { Authorization: `Bearer ${tokA}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(fillResp.status, 200);
  assert.equal(fillResp.headers.get("X-Gitslice-Cache"), "R2");
  assert.equal(await fillResp.text(), blobBody);
  assert.equal(r2.totalReads, 1);
  assert.equal(origin.totalCalls, 1);

  // Warm ?redirect=1 (GET, HEAD, If-None-Match) -> 0 origin calls, 0 R2 reads.
  const warmGet = await handler.fetch(
    new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs/${blobID}?redirect=1`, {
      headers: { Authorization: `Bearer ${tokA}` },
    }),
    env,
    ctx,
  );
  assert.equal(warmGet.status, 200);
  assert.equal(warmGet.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(await warmGet.text(), blobBody);

  const warmHead = await handler.fetch(
    new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs/${blobID}?redirect=1`, {
      method: "HEAD",
      headers: { Authorization: `Bearer ${tokA}` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(warmHead.status, 200);
  assert.equal(warmHead.headers.get("X-Gitslice-Cache"), "HIT");
  assert.equal(await warmHead.text(), "");

  const warm304 = await handler.fetch(
    new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs/${blobID}?redirect=true`, {
      headers: { Authorization: `Bearer ${tokA}`, "If-None-Match": `"${blobID}"` },
    }),
    env,
    ctx,
  );
  await drain();
  assert.equal(warm304.status, 304);
  assert.equal(warm304.headers.get("X-Gitslice-Cache"), "HIT");

  assert.equal(origin.totalCalls, 1, "warm ?redirect=1 GET/HEAD/304 must make 0 origin calls");
  assert.equal(r2.totalReads, 1, "warm ?redirect=1 GET/HEAD/304 must make 0 R2 reads");

  // Cross-slice isolation: slc_b must NOT hit slc_a's warm cache key (rejected 403 by origin).
  const crossSlice = await handler.fetch(
    new Request(`${OBJECTS_ORIGIN}/v1/objects/blobs/${blobID}?redirect=1`, {
      headers: { Authorization: `Bearer ${tokOther}` },
    }),
    env,
    ctx,
  );
  assert.equal(crossSlice.status, 403);
  assert.equal(origin.authDeniedCalls, 1);
  assert.equal(r2.totalReads, 1);
  assert.deepEqual(cache.rejectedOps, []);
});
