import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Api, WORKFLOW_RUN_PATHS, normalizeAnnotations, type StartResponse } from "../src/api.ts";
import { entrySource, WHOLE_URL_SECRET_MESSAGE } from "../src/entry.ts";

async function loadGsClass() {
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDir = resolve(here, "../src");
  const raw = readFileSync(join(srcDir, "index.ts"), "utf8");
  const rewritten = raw
    .replace(
      'import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";',
      `class RpcTarget {}
      class WorkerEntrypoint {
        ctx: any;
        env: any;
        constructor(ctx: any, env: any) { this.ctx = ctx; this.env = env; }
      }`,
    )
    .replaceAll('from "./api.ts"', `from "${pathToFileURL(join(srcDir, "api.ts")).href}"`)
    .replaceAll('from "./crypto.ts"', `from "${pathToFileURL(join(srcDir, "crypto.ts")).href}"`)
    .replaceAll('from "./entry.ts"', `from "${pathToFileURL(join(srcDir, "entry.ts")).href}"`)
    .replaceAll('from "./gate.ts"', `from "${pathToFileURL(join(srcDir, "gate.ts")).href}"`)
    .replaceAll('from "./mask.ts"', `from "${pathToFileURL(join(srcDir, "mask.ts")).href}"`)
    .replace('import { BashRunner, GsBridge } from "./bash_runner.ts";', "const BashRunner = class {}; const GsBridge = class {};");
  const dir = mkdtempSync(join(tmpdir(), "gs-index-"));
  const file = join(dir, "index.ts");
  writeFileSync(file, rewritten);
  const mod = await import(pathToFileURL(file).href);
  return mod.Gs as new (api: Api, start: StartResponse, secretVariants?: readonly string[]) => unknown;
}

// loadEntry writes the generated entry module next to a script, with the
// Workers runtime import replaced by a stub, and returns its entrypoint.
async function loadEntry(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "gs-entry-"));
  writeFileSync(join(dir, "trigger.mjs"), script);
  const src = entrySource("trigger.mjs").replace(
    'import { WorkerEntrypoint } from "cloudflare:workers";',
    "class WorkerEntrypoint {}",
  );
  writeFileSync(join(dir, "entry.mjs"), src);
  const mod = await import(pathToFileURL(join(dir, "entry.mjs")).href);
  return new mod.default();
}

function fakeGs() {
  const calls: { method: string; args: unknown[] }[] = [];
  const record = (method: string) => (...args: unknown[]) => {
    calls.push({ method, args });
  };
  return {
    calls,
    gs: {
      log: async (lines: unknown) => record("log")(lines),
      finish: record("finish"),
      fail: record("fail"),
      waitForCallback: record("waitForCallback"),
      setDetailsUrl: async (url: string) => record("setDetailsUrl")(url),
      setOutput: async (key: string, value: string) => record("setOutput")(key, value),
      readFile: async (path: string, at: string) => {
        record("readFile")(path, at);
        return `content:${at}:${path}`;
      },
      listDirectory: async (path: string, at: string) => {
        record("listDirectory")(path, at);
        return [{ name: "a.md", path: `${path}/a.md`, kind: "file" }];
      },
      diffChangeset: async (opts: unknown) => {
        record("diffChangeset")(opts);
        return { changesetId: "cs_1", fromPatchsetId: "", toPatchsetId: "ps_1", changedPaths: ["/a/b.go"], diff: "+hi\n" };
      },
    },
  };
}

test("gs.fail, gs.setDetailsUrl, and gs.setOutput reach the dispatcher's gs", async () => {
  const entry = await loadEntry(`export default {
    async onEvent(event, gs) {
      await gs.setDetailsUrl("https://ci.example.com/builds/7");
      await gs.setOutput("image_tag", "v1.2.3");
      gs.fail("tests failed: 3 of 120");
    },
  };`);
  const { gs, calls } = fakeGs();
  await entry.run("event", "{}", gs, { runId: "trun_1", secrets: {}, callbackUrl: "" });
  assert.deepEqual(
    calls.filter((c) => c.method !== "log"),
    [
      { method: "setDetailsUrl", args: ["https://ci.example.com/builds/7"] },
      { method: "setOutput", args: ["image_tag", "v1.2.3"] },
      { method: "fail", args: ["tests failed: 3 of 120"] },
    ],
  );
});

test("a secret placeholder as the whole fetch URL fails with a plain explanation", async () => {
  const entry = await loadEntry(`export default {
    async onEvent(event, gs) {
      await fetch(gs.secret("HOOK_URL"), { method: "POST" });
    },
  };`);
  const { gs } = fakeGs();
  const run = { runId: "trun_1", secrets: { HOOK_URL: "gs-secret:v1:abc" }, callbackUrl: "" };
  await assert.rejects(entry.run("event", "{}", gs, run), (err: Error) => {
    assert.equal(err.message, WHOLE_URL_SECRET_MESSAGE);
    assert.doesNotMatch(err.message, /gs-secret:v1:abc/);
    return true;
  });
});

test("gs.files.readText({ ref }) and gs.changeset.diff() forward ref/options to the dispatcher", async () => {
  const entry = await loadEntry(`export default {
    async onEvent(event, gs) {
      const text = await gs.files.readText("design/42.md", { ref: "main" });
      await gs.files.list("design", { ref: "patchset" });
      const d = await gs.changeset.diff({ paths: ["service/a.go"], fromPatchset: "1" });
      await gs.setOutput("read", text);
      await gs.setOutput("diff", d.diff.trim());
    },
  };`);
  const { gs, calls } = fakeGs();
  await entry.run("event", "{}", gs, { runId: "trun_2", secrets: {}, callbackUrl: "" });
  assert.deepEqual(
    calls.filter((c) => c.method !== "log"),
    [
      { method: "readFile", args: ["design/42.md", "main"] },
      { method: "listDirectory", args: ["design", "patchset"] },
      { method: "diffChangeset", args: [{ paths: ["service/a.go"], fromPatchset: "1" }] },
      { method: "setOutput", args: ["read", "content:main:design/42.md"] },
      { method: "setOutput", args: ["diff", "+hi"] },
    ],
  );
});

test("normalizeAnnotations maps line shorthand to startLine and endLine", () => {
  assert.deepEqual(
    normalizeAnnotations([
      { path: "a.go", line: 42, level: "failure", message: "boom" },
      { path: "b.go", startLine: 10, endLine: 15, message: "range" },
    ]),
    [
      { path: "a.go", startLine: 42, endLine: 42, level: "failure", message: "boom" },
      { path: "b.go", startLine: 10, endLine: 15, level: undefined, message: "range" },
    ],
  );
});

test("gs.checks.report invokes WorkflowRunService.ReportCheck through the dynamic worker entry module", async () => {
  const Gs = await loadGsClass();
  const entry = await loadEntry(`export default {
    async onEvent(event, gs) {
      const verdict = await gs.checks.report({
        checkKey: "ci/unit",
        status: "passed",
        summary: "all 42 tests passed",
        detailsUrl: "https://ci.example.com/runs/42",
        annotations: [{ path: "src/app.ts", line: 17, level: "notice", message: "looks good" }],
      });
      if (verdict.status !== "passed" || verdict.checkKey !== "ci/unit") {
        throw new Error("unexpected verdict: " + JSON.stringify(verdict));
      }
    },
  };`);

  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return new Response(
      JSON.stringify({
        checkKey: "ci/unit",
        requirementSetId: "rset_1",
        subjectId: "subj_1",
        status: "passed",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    const api = new Api("https://api.gitslice.io", { delaysMs: [] });
    const start: StartResponse = {
      run: { id: "run_check_1", workflowId: "ci/test", phase: "running" },
      eventJson: "{}",
      modules: {},
      mainModule: "trigger.mjs",
      codeHash: "hash_1",
      runToken: "gswr_token_123",
      deadlineUnixMs: Date.now() + 60_000,
    };
    const gs = new Gs(api, start);
    await entry.run("event", "{}", gs, { runId: "run_check_1", secrets: {}, callbackUrl: "" });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, `https://api.gitslice.io${WORKFLOW_RUN_PATHS.ReportCheck}`);
    assert.equal(requests[0].url, "https://api.gitslice.io/gitslice.core.v1.WorkflowRunService/ReportCheck");
    assert.deepEqual(requests[0].body, {
      runToken: "gswr_token_123",
      checkKey: "ci/unit",
      status: "passed",
      summary: "all 42 tests passed",
      detailsUrl: "https://ci.example.com/runs/42",
      annotations: [{ path: "src/app.ts", startLine: 17, endLine: 17, level: "notice", message: "looks good" }],
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("empty eventJson falls back to {} and gs.callbackUrl formats base + query params", async () => {
  const entry = await loadEntry(`export default {
    async onEvent(event, gs) {
      await gs.setOutput("event", JSON.stringify(event));
      await gs.setOutput("cb_base", gs.callbackUrl());
      await gs.setOutput("cb_qs", gs.callbackUrl({ step: "check", n: 2 }));
    },
  };`);
  const { gs, calls } = fakeGs();
  await entry.run("event", "", gs, {
    runId: "wrun_empty1",
    secrets: {},
    callbackUrl: "https://triggers.gitslice.io/cb/wrun_empty1/abcdef",
  });
  assert.deepEqual(
    calls.filter((c) => c.method === "setOutput"),
    [
      { method: "setOutput", args: ["event", "{}"] },
      { method: "setOutput", args: ["cb_base", "https://triggers.gitslice.io/cb/wrun_empty1/abcdef"] },
      { method: "setOutput", args: ["cb_qs", "https://triggers.gitslice.io/cb/wrun_empty1/abcdef?step=check&n=2"] },
    ],
  );
});
