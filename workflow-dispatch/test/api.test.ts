import assert from "node:assert/strict";
import { test } from "node:test";

import {
  Api,
  ApiError,
  WORKFLOW_RUN_PATHS,
  WORKFLOW_RUN_SERVICE_PREFIX,
  WorkflowRunService,
  parseConnectErrorEnvelope,
  rpcMethodPath,
} from "../src/api.ts";

test("WorkflowRunService procedure paths derive from generated proto descriptors", () => {
  assert.equal(WORKFLOW_RUN_SERVICE_PREFIX, "/gitslice.core.v1.WorkflowRunService/");
  assert.equal(WORKFLOW_RUN_PATHS.StartRun, "/gitslice.core.v1.WorkflowRunService/StartRun");
  assert.equal(WORKFLOW_RUN_PATHS.StartCallback, "/gitslice.core.v1.WorkflowRunService/StartCallback");
  assert.equal(WORKFLOW_RUN_PATHS.FinishRun, "/gitslice.core.v1.WorkflowRunService/FinishRun");
  assert.equal(WORKFLOW_RUN_PATHS.ReportCheck, "/gitslice.core.v1.WorkflowRunService/ReportCheck");
  for (const method of WorkflowRunService.methods) {
    assert.equal(
      WORKFLOW_RUN_PATHS[method.name as keyof typeof WORKFLOW_RUN_PATHS],
      rpcMethodPath(method),
    );
  }
});

test("ApiError and parseConnectErrorEnvelope parse Connect JSON error details, code, message, and status", async () => {
  const body = JSON.stringify({
    code: "failed_precondition",
    message: "workflow run lease expired",
    details: [
      {
        type: "gitslice.core.v1.WorkflowRunDetail",
        value: "eyJydW5faWQiOiJydW5fMSJ9",
        debug: { runId: "run_1" },
      },
    ],
  });

  const env = parseConnectErrorEnvelope(body, "StartRun: HTTP 400");
  assert.equal(env.code, "failed_precondition");
  assert.equal(env.message, "workflow run lease expired");
  assert.equal(env.details.length, 1);
  assert.equal(env.details[0].type, "gitslice.core.v1.WorkflowRunDetail");

  const fromRes = ApiError.fromResponse(400, body, "StartRun: HTTP 400");
  assert.equal(fromRes.code, "failed_precondition");
  assert.equal(fromRes.status, 400);
  assert.equal(fromRes.message, "workflow run lease expired");
  assert.equal(fromRes.details.length, 1);

  const emptyJson = ApiError.fromResponse(503, "{}", "StartRun: HTTP 503");
  assert.equal(emptyJson.code, "unknown");
  assert.equal(emptyJson.message, "StartRun: HTTP 503");
  assert.equal(emptyJson.status, 503);
  assert.deepEqual(emptyJson.details, []);

  const nonJson = ApiError.fromResponse(502, "upstream gateway timeout", "StartRun: HTTP 502");
  assert.equal(nonJson.code, "unknown");
  assert.equal(nonJson.message, "upstream gateway timeout");
  assert.equal(nonJson.status, 502);
  assert.deepEqual(nonJson.details, []);

  const origFetch = globalThis.fetch;
  try {
    const seenUrls: string[] = [];
    globalThis.fetch = async (input) => {
      seenUrls.push(String(input));
      return new Response(body, {
        status: 409,
        headers: { "content-type": "application/json" },
      });
    };
    const api = new Api("https://api.gitslice.io/");
    await assert.rejects(
      () => api.call(WorkflowRunService.method.startRun, { runId: "run_1", dispatcherKey: "disp" }),
      (thrown: unknown) => {
        assert.ok(thrown instanceof ApiError);
        assert.equal(thrown.code, "failed_precondition");
        assert.equal(thrown.status, 409);
        assert.equal(thrown.message, "workflow run lease expired");
        assert.equal(thrown.details.length, 1);
        return true;
      },
    );
    assert.deepEqual(seenUrls, ["https://api.gitslice.io/gitslice.core.v1.WorkflowRunService/StartRun"]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Api.call retries transient 502/503 responses with backoff, validates proto schemas, and does not retry 4xx", async () => {
  const origFetch = globalThis.fetch;
  try {
    let attempts = 0;
    const seenUrls: string[] = [];
    globalThis.fetch = async (input) => {
      attempts++;
      seenUrls.push(String(input));
      if (attempts < 3) {
        return new Response("upstream unavailable", { status: attempts === 1 ? 502 : 503 });
      }
      return new Response(JSON.stringify({ stateJson: '{"step":2}' }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const api = new Api("https://api.gitslice.io", { retryDelaysMs: [0, 0] });
    const res = await api.call<{ stateJson?: string }>(WorkflowRunService.method.getRunState, {
      runToken: "gswr_1",
    });
    assert.deepEqual(res, { stateJson: '{"step":2}' });
    assert.equal(attempts, 3);
    assert.equal(seenUrls[0], "https://api.gitslice.io/gitslice.core.v1.WorkflowRunService/GetRunState");

    const protoRes = await api.callProto(WorkflowRunService.method.getRunState, { runToken: "gswr_1" });
    assert.equal(protoRes.stateJson, '{"step":2}');

    attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      return new Response(JSON.stringify({ code: "invalid_argument", message: "bad input" }), { status: 400 });
    };
    await assert.rejects(() => api.call("GetRunState", { runToken: "gswr_1" }), ApiError);
    assert.equal(attempts, 1);

    await assert.rejects(
      () => api.call("NoSuchMethod" as unknown as "StartRun", {}),
      /unknown gitslice\.core\.v1\.WorkflowRunService RPC method/,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});
