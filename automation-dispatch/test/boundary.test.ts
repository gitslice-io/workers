import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const WORKER_ROOT = path.resolve(import.meta.dirname, "..");
const SRC_DIR = path.join(WORKER_ROOT, "src");
const TEST_DIR = path.join(WORKER_ROOT, "test");

function listTsFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => entry.name)
    .sort();
}

function parseSourceFile(filePath: string): ts.SourceFile {
  return ts.createSourceFile(filePath, fs.readFileSync(filePath, "utf8"), ts.ScriptTarget.ES2022, true);
}

function moduleSpecifiers(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  for (const stmt of sf.statements) {
    if (
      (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      out.push(stmt.moduleSpecifier.text);
    }
  }
  return out;
}

test("automation-dispatch isolates Cloudflare runtime imports to Worker entrypoints", () => {
  const runtimeEntrypoints = new Set(["index.ts", "bash_runner.ts"]);
  for (const name of listTsFiles(SRC_DIR)) {
    const sf = parseSourceFile(path.join(SRC_DIR, name));
    for (const spec of moduleSpecifiers(sf)) {
      if (spec === "cloudflare:workers" || spec.startsWith("@cloudflare/")) {
        assert.ok(
          runtimeEntrypoints.has(name),
          `src/${name} must stay Node-testable without importing ${spec}`,
        );
      }
      assert.ok(
        !spec.startsWith("../"),
        `src/${name} must not import outside workers/automation-dispatch/src (${spec})`,
      );
    }
  }
});

test("automation-dispatch src modules form an acyclic dependency graph", () => {
  const files = listTsFiles(SRC_DIR);
  const graph = new Map<string, string[]>();
  for (const name of files) {
    const sf = parseSourceFile(path.join(SRC_DIR, name));
    const deps = moduleSpecifiers(sf)
      .filter((spec) => spec.startsWith("./") && spec.endsWith(".ts"))
      .map((spec) => spec.slice(2));
    graph.set(name, deps);
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(node: string, trail: string[]): void {
    if (visited.has(node)) return;
    assert.ok(!visiting.has(node), `circular import in automation-dispatch/src: ${[...trail, node].join(" -> ")}`);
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

test("automation-dispatch TypeScript stays compatible with node --experimental-strip-types", () => {
  for (const [label, dir] of [
    ["src", SRC_DIR],
    ["test", TEST_DIR],
  ] as const) {
    for (const name of listTsFiles(dir)) {
      const sf = parseSourceFile(path.join(dir, name));
      function walk(node: ts.Node): void {
        assert.ok(
          !ts.isEnumDeclaration(node),
          `${label}/${name} uses TypeScript enum (unsupported by node --experimental-strip-types)`,
        );
        assert.ok(
          !ts.isParameterPropertyDeclaration(node, node.parent),
          `${label}/${name} uses constructor parameter property (unsupported by node --experimental-strip-types)`,
        );
        ts.forEachChild(node, walk);
      }
      walk(sf);
    }
  }
});
