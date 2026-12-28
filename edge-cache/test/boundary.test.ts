import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const SRC_DIR = path.resolve(import.meta.dirname, "..", "src");

function listHandwrittenSrcFiles(): string[] {
  return fs
    .readdirSync(SRC_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => entry.name)
    .sort();
}

function parseModuleSpecifiers(filePath: string): string[] {
  const source = fs.readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.ES2022, true);
  const specifiers: string[] = [];
  for (const stmt of sf.statements) {
    if (
      (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      specifiers.push(stmt.moduleSpecifier.text);
    }
  }
  return specifiers;
}

test("edge-cache isolates generated protobuf stubs inside src/grpc.ts", () => {
  for (const name of listHandwrittenSrcFiles()) {
    const specifiers = parseModuleSpecifiers(path.join(SRC_DIR, name));
    for (const spec of specifiers) {
      if (spec.startsWith("./gen/") || spec.includes("/gen/")) {
        assert.equal(
          name,
          "grpc.ts",
          `src/${name} must not import generated proto stub ${spec}; re-export through src/grpc.ts`,
        );
      }
      assert.ok(
        !spec.startsWith("../"),
        `src/${name} must not import outside workers/edge-cache/src (${spec})`,
      );
    }
  }
});

test("edge-cache keeps HTTP object data plane decoupled from gRPC and protobuf", () => {
  const objectPlaneFiles = ["types.ts", "token.ts", "objects.ts"];
  const forbiddenPrefixes = [
    "./grpc",
    "./gen/",
    "@bufbuild/protobuf",
    "@connectrpc/connect",
  ];
  for (const name of objectPlaneFiles) {
    const specifiers = parseModuleSpecifiers(path.join(SRC_DIR, name));
    for (const spec of specifiers) {
      for (const prefix of forbiddenPrefixes) {
        assert.ok(
          !spec.startsWith(prefix),
          `src/${name} must stay decoupled from gRPC/protobuf (found ${spec})`,
        );
      }
    }
  }
});

test("edge-cache src modules form an acyclic dependency graph", () => {
  const files = listHandwrittenSrcFiles();
  const graph = new Map<string, string[]>();
  for (const name of files) {
    const deps = parseModuleSpecifiers(path.join(SRC_DIR, name))
      .filter((spec) => spec.startsWith("./") && spec.endsWith(".ts") && !spec.startsWith("./gen/"))
      .map((spec) => spec.slice(2));
    graph.set(name, deps);
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(node: string, trail: string[]): void {
    if (visited.has(node)) return;
    assert.ok(!visiting.has(node), `circular import in edge-cache/src: ${[...trail, node].join(" -> ")}`);
    visiting.add(node);
    for (const dep of graph.get(node) ?? []) {
      visit(dep, [...trail, node]);
    }
    visiting.delete(node);
    visited.add(node);
  }

  for (const name of files) {
    visit(name, []);
  }
});

test("gRPC-Web handlers never set fixed Content-Length headers on streamed responses", () => {
  for (const name of ["grpc.ts", "grpc_proxy.ts"]) {
    const source = fs.readFileSync(path.join(SRC_DIR, name), "utf8");
    assert.ok(
      !/\.set\(\s*["']content-length["']/i.test(source) &&
        !/["']content-length["']\s*:/i.test(source),
      `src/${name} must never set Content-Length on streamed gRPC-Web responses`,
    );
  }
});
