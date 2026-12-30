#!/usr/bin/env bash
# Offline test suite for .gitslice/ops/deploy-workers.sh post-deploy smoke probes.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_SCRIPT="$SCRIPT_DIR/deploy-workers.sh"

bash -n "$DEPLOY_SCRIPT"

# Start a local loopback HTTP server simulating dispatcher, doorbell, edge-cache, and a 5xx target.
PORT_FILE="$(mktemp)"
SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -f "$PORT_FILE"
}
trap cleanup EXIT

node - "$PORT_FILE" <<'EOF' &
const fs = require("node:fs");
const http = require("node:http");

const portFile = process.argv[2];
const server = http.createServer((req, res) => {
  const url = req.url || "/";
  if (url === "/fail/" || url === "/fail/healthz" || url.startsWith("/fail/")) {
    res.writeHead(502, { "Content-Type": "text/plain" });
    res.end("bad gateway");
    return;
  }
  if (req.method === "GET" && url === "/dispatcher/") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Gitslice workflow dispatcher\n");
    return;
  }
  if (req.method === "POST" && url === "/dispatcher/run") {
    res.writeHead(401, { "Content-Type": "text/plain" });
    res.end("bad signature");
    return;
  }
  if (req.method === "GET" && url === "/doorbell/") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Gitslice CI doorbell\n");
    return;
  }
  if (req.method === "POST" && url === "/doorbell/alarm/status") {
    res.writeHead(401, { "Content-Type": "text/plain" });
    res.end("bad signature");
    return;
  }
  if (req.method === "GET" && url === "/edge-cache/healthz") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok\n");
    return;
  }
  if (req.method === "GET" && url.startsWith("/edge-cache/v1/objects/blobs/sha256:")) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end('{"error":"missing edge read token"}');
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  fs.writeFileSync(portFile, String(addr.port), "utf8");
});
EOF
SERVER_PID=$!

for _ in $(seq 1 50); do
  if [ -s "$PORT_FILE" ]; then
    break
  fi
  sleep 0.1
done
PORT="$(cat "$PORT_FILE")"
[ -n "$PORT" ] || { echo "test server failed to bind" >&2; exit 1; }
BASE="http://127.0.0.1:$PORT"

# 1. Passing smoke probes for all 3 workers.
OP=smoke-dispatcher DISPATCHER_URL="$BASE/dispatcher" SMOKE_RETRIES=2 SMOKE_RETRY_DELAY=0 bash "$DEPLOY_SCRIPT"
OP=smoke-doorbell DOORBELL_URL="$BASE/doorbell" SMOKE_RETRIES=2 SMOKE_RETRY_DELAY=0 bash "$DEPLOY_SCRIPT"
OP=smoke-edge-cache EDGE_CACHE_URL="$BASE/edge-cache" SMOKE_RETRIES=2 SMOKE_RETRY_DELAY=0 bash "$DEPLOY_SCRIPT"

# 2. Each smoke probe MUST fail loudly on 5xx responses.
for pair in \
  "smoke-dispatcher:DISPATCHER_URL" \
  "smoke-doorbell:DOORBELL_URL" \
  "smoke-edge-cache:EDGE_CACHE_URL"
do
  op="${pair%%:*}"
  var="${pair##*:}"
  if env "OP=$op" "$var=$BASE/fail" SMOKE_RETRIES=1 SMOKE_RETRY_DELAY=0 bash "$DEPLOY_SCRIPT" >/dev/null 2>&1; then
    echo "expected $op to fail against 5xx endpoint" >&2
    exit 1
  fi
done

echo "all deploy-workers.sh smoke probe tests passed"
