import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Api, ApiError } from "../src/api.ts";
import { handleBridgeRequest } from "../src/bash_config.ts";

describe("Api restart-resilient retries", () => {
  it("retries FinishRun across transient 502/503 responses and succeeds", async () => {
    const origFetch = globalThis.fetch;
    let attempts = 0;
    const sleeps: number[] = [];
    try {
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 3) {
          return new Response("bad gateway", { status: 502 });
        }
        return new Response(JSON.stringify({ id: "run_1", phase: "completed", conclusion: "success" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      const api = new Api("https://api.gitslice.io", {
        delaysMs: [10, 20, 40],
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      const res = await api.call<{ id: string; phase: string; conclusion: string }>("FinishRun", {
        runToken: "gstr_tok",
        conclusion: "success",
      });
      assert.equal(res.phase, "completed");
      assert.equal(res.conclusion, "success");
      assert.equal(attempts, 3);
      assert.deepEqual(sleeps, [10, 20]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("does not retry non-retryable 4xx ApiError responses", async () => {
    const origFetch = globalThis.fetch;
    let attempts = 0;
    try {
      globalThis.fetch = async () => {
        attempts++;
        return new Response(JSON.stringify({ code: "failed_precondition", message: "already canceled" }), {
          status: 412,
          headers: { "content-type": "application/json" },
        });
      };
      const api = new Api("https://api.gitslice.io", {
        delaysMs: [10, 20],
        sleep: async () => {},
      });
      await assert.rejects(() => api.call("FinishRun", { runToken: "gstr_tok" }), (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.code, "failed_precondition");
        return true;
      });
      assert.equal(attempts, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("GsBridge artifact and cache proxying", () => {
  it("forwards artifact upload/download/list and cache plan/get/put with headers", async () => {
    const storedArtifacts = new Map<string, Uint8Array>();
    const storedCaches = new Map<string, Uint8Array>();

    const ctx = {
      api: {
        async call<T>() {
          return {} as T;
        },
        async fetchArchive() {
          return new Response("", { status: 200 });
        },
        async putArtifact(_tok: string, name: string, body: ArrayBuffer | ReadableStream<Uint8Array> | null) {
          assert.ok(body instanceof ReadableStream, "putArtifact should stream request.body without buffering");
          storedArtifacts.set(name, new Uint8Array(await new Response(body).arrayBuffer()));
          return Response.json({ name, sha256: "abc123" });
        },
        async fetchArtifact(_tok: string, name: string) {
          const data = storedArtifacts.get(name);
          if (!data) return new Response("not found", { status: 404 });
          return new Response(data, {
            status: 200,
            headers: { "content-type": "application/octet-stream", "x-artifact-sha256": "abc123" },
          });
        },
        async listArtifacts() {
          return Response.json({ artifacts: [...storedArtifacts.keys()].map((name) => ({ name })) });
        },
        async fetchCachePlan() {
          return Response.json({ caches: [{ key: "go-123", restore_keys: ["go-"], paths: ["/go/pkg/mod"] }] });
        },
        async putCache(_tok: string, qs: string, body: ArrayBuffer | ReadableStream<Uint8Array> | null) {
          assert.ok(body instanceof ReadableStream, "putCache should stream request.body without buffering");
          const key = new URLSearchParams(qs).get("key") ?? "";
          storedCaches.set(key, new Uint8Array(await new Response(body).arrayBuffer()));
          return Response.json({ key });
        },
        async fetchCache(_tok: string, qs: string) {
          const key = new URLSearchParams(qs).get("key") ?? "";
          const data = storedCaches.get(key);
          if (!data) return new Response("miss", { status: 404 });
          return new Response(data, {
            status: 200,
            headers: { "x-cache-hit": "exact", "x-cache-key": key },
          });
        },
      },
      runToken: "gstr_tok",
      secretValues: [],
      backend: {
        async consumeBootstrap() {
          return null;
        },
        async finishContainer() {},
      },
    };

    const up = await handleBridgeRequest(
      new Request("http://gitslice.internal/artifacts/server", { method: "PUT", body: new TextEncoder().encode("bin") }),
      ctx,
    );
    assert.equal(up.status, 200);

    const dl = await handleBridgeRequest(new Request("http://gitslice.internal/artifacts/server"), ctx);
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get("x-artifact-sha256"), "abc123");
    assert.equal(await dl.text(), "bin");

    const plan = await handleBridgeRequest(new Request("http://gitslice.internal/cache/plan"), ctx);
    assert.equal(plan.status, 200);
    assert.equal(((await plan.json()) as { caches: { key: string }[] }).caches[0].key, "go-123");

    const cPut = await handleBridgeRequest(
      new Request("http://gitslice.internal/cache?key=go-123", { method: "PUT", body: new TextEncoder().encode("tar") }),
      ctx,
    );
    assert.equal(cPut.status, 200);

    const cGet = await handleBridgeRequest(new Request("http://gitslice.internal/cache?key=go-123"), ctx);
    assert.equal(cGet.status, 200);
    assert.equal(cGet.headers.get("x-cache-hit"), "exact");
    assert.equal(await cGet.text(), "tar");
  });
});
