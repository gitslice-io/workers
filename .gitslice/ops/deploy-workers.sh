#!/usr/bin/env bash
# Cloudflare Workers runbook for //gitslice/workers (.gitslice/workflows/deploy-*.yaml).
# Runs on @gitslice/prod-vm-runners with checkout: folder (cwd is //gitslice/workers).
set -euo pipefail

op="${OP:?OP names the operation}"
account="02fa014ee5c259f9cb1e01cf224ae197"
export CLOUDFLARE_ACCOUNT_ID="$account" WRANGLER_SEND_METRICS=false CI=1
if [ -n "${GITSLICE_DEPLOY_CACHE_ROOT:-}" ]; then
  CACHE_ROOT="$GITSLICE_DEPLOY_CACHE_ROOT"
elif [ -d /var/lib/gitslice-deployer ] && { [ -w /var/lib/gitslice-deployer/.cache ] || [ -w /var/lib/gitslice-deployer ]; }; then
  CACHE_ROOT="/var/lib/gitslice-deployer/.cache/gitslice-deploy"
else
  CACHE_ROOT="${HOME:-/tmp}/.cache/gitslice-deploy"
fi
PNPM_VERSION="11.5.0"
export pnpm_config_store_dir="$CACHE_ROOT/pnpm-store"
export pnpm_config_verify_deps_before_run=false
ensure_pnpm() {
  mkdir -p "$pnpm_config_store_dir"
  if command -v flock >/dev/null 2>&1; then
    exec 9>>"$CACHE_ROOT/.prune.lock"
    flock -s 9
  fi
  if ! command -v pnpm >/dev/null 2>&1; then
    pnpm_tool="$CACHE_ROOT/pnpm-tool-$PNPM_VERSION"
    if [ ! -x "$pnpm_tool/node_modules/.bin/pnpm" ]; then
      echo "[cache] installing pnpm@$PNPM_VERSION into $pnpm_tool"
      rm -rf "$pnpm_tool"
      mkdir -p "$pnpm_tool"
      npm --prefix "$pnpm_tool" install --no-audit --no-fund --loglevel=error "pnpm@$PNPM_VERSION"
    fi
    export PATH="$pnpm_tool/node_modules/.bin:$PATH"
  fi
}

SMOKE_RETRIES="${SMOKE_RETRIES:-5}"
SMOKE_RETRY_DELAY="${SMOKE_RETRY_DELAY:-2}"

# probe_http_status METHOD URL EXPECTED_STATUS [EXPECTED_SUBSTRING] [POST_BODY]
# EXPECTED_STATUS may be an exact HTTP code (e.g. 200, 401) or "non-5xx".
probe_http_status() {
  local method="$1" url="$2" expected="$3" expected_substr="${4:-}" post_body="${5:-}"
  local attempt=1 out status body
  while [ "$attempt" -le "$SMOKE_RETRIES" ]; do
    if [ -n "$post_body" ]; then
      out="$(curl -sS --max-time 15 -X "$method" -H 'Content-Type: application/json' --data "$post_body" -w '\n%{http_code}' "$url" 2>&1)" || out=""
    else
      out="$(curl -sS --max-time 15 -X "$method" -w '\n%{http_code}' "$url" 2>&1)" || out=""
    fi
    status="${out##*$'\n'}"
    body="${out%$'\n'*}"
    local ok=0
    if [ "$expected" = "non-5xx" ]; then
      if [[ "$status" =~ ^[0-9]{3}$ ]] && [ "$status" -ge 200 ] && [ "$status" -lt 500 ]; then
        ok=1
      fi
    elif [ "$status" = "$expected" ]; then
      ok=1
    fi
    if [ "$ok" -eq 1 ] && { [ -z "$expected_substr" ] || [[ "$body" == *"$expected_substr"* ]]; }; then
      echo "[smoke] $method $url -> HTTP $status (ok)"
      return 0
    fi
    echo "[smoke] attempt $attempt/$SMOKE_RETRIES: $method $url -> HTTP ${status:-curl-error} (expected $expected)" >&2
    if [ "$attempt" -lt "$SMOKE_RETRIES" ]; then
      sleep "$SMOKE_RETRY_DELAY"
    fi
    attempt=$((attempt + 1))
  done
  echo "[smoke] FAILED: $method $url did not satisfy expected status=$expected${expected_substr:+ body~=\"$expected_substr\"}" >&2
  return 1
}

smoke_dispatcher() {
  local base="${DISPATCHER_URL:-https://triggers.gitslice.io}"
  base="${base%/}"
  probe_http_status GET "$base/" 200 "Gitslice workflow dispatcher"
  probe_http_status POST "$base/run" 401 "" '{}'
}

smoke_doorbell() {
  local base="${DOORBELL_URL:-https://doorbell.gitslice.io}"
  base="${base%/}"
  probe_http_status GET "$base/" 200 "Gitslice CI doorbell"
  probe_http_status POST "$base/alarm/status" 401 "" '{}'
}

smoke_edge_cache() {
  local base="${EDGE_CACHE_URL:-https://objects.gitslice.io}"
  base="${base%/}"
  probe_http_status GET "$base/healthz" 200 "ok"
  probe_http_status GET "$base/v1/objects/blobs/sha256:0000000000000000000000000000000000000000000000000000000000000000" 401
}

copy_tree() {
  local src="$1" dst="$2"
  local dst_parent src_dev dst_dev
  dst_parent="$(dirname "$dst")"
  mkdir -p "$dst_parent"
  rm -rf "$dst"
  src_dev="$(stat -c '%d' "$src" 2>/dev/null || stat -f '%d' "$src" 2>/dev/null || true)"
  dst_dev="$(stat -c '%d' "$dst_parent" 2>/dev/null || stat -f '%d' "$dst_parent" 2>/dev/null || true)"
  if [ -n "$src_dev" ] && [ "$src_dev" = "$dst_dev" ]; then
    if cp -al "$src" "$dst" 2>/dev/null; then
      return 0
    fi
    rm -rf "$dst"
  fi
  cp -a "$src" "$dst"
}

ensure_node_modules() {
  local dir="$1" name="$2"
  local lock_hash cache_nm tmp_nm
  lock_hash="$(cat "$dir/pnpm-lock.yaml" "$dir/pnpm-workspace.yaml" 2>/dev/null | sha256sum | awk '{print substr($1,1,16)}')"
  cache_nm="$CACHE_ROOT/nm-${name}-${lock_hash}"
  if [ -d "$cache_nm" ]; then
    if [ -f "$cache_nm/.modules.yaml" ]; then
      echo "[cache] node_modules hit ($name/$lock_hash)"
      if copy_tree "$cache_nm" "$dir/node_modules" && [ -f "$dir/node_modules/.modules.yaml" ]; then
        return 0
      fi
      echo "[cache] node_modules restore failed ($name/$lock_hash); rebuilding"
    else
      echo "[cache] node_modules invalid ($name/$lock_hash); rebuilding"
    fi
    rm -rf "$cache_nm" "$dir/node_modules"
  fi
  echo "[cache] node_modules miss ($name/$lock_hash); running pnpm install"
  (cd "$dir" && pnpm install --frozen-lockfile --prefer-offline)
  tmp_nm="$CACHE_ROOT/.nm-${name}-${lock_hash}.$$"
  if copy_tree "$dir/node_modules" "$tmp_nm" && [ -f "$tmp_nm/.modules.yaml" ]; then
    if [ ! -d "$cache_nm" ]; then
      mv "$tmp_nm" "$cache_nm" || rm -rf "$tmp_nm"
    else
      rm -rf "$tmp_nm"
    fi
    ls -dt "$CACHE_ROOT"/nm-"${name}"-* 2>/dev/null | tail -n +3 | xargs -r rm -rf
  else
    rm -rf "$tmp_nm"
  fi
}

deploy_config() {
  node -e '
    const fs = require("fs");
    const [dir, edit] = process.argv.slice(1);
    const src = fs.readFileSync(dir + "/wrangler.jsonc", "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    const cfg = JSON.parse(src);
    delete cfg["$schema"];
    eval(edit);
    fs.writeFileSync(dir + "/wrangler.workflow.json", JSON.stringify(cfg, null, 2));
  ' "$1" "$2"
}

upload_and_deploy() {
  local dir="$1" out version
  out="$(cd "$dir" && pnpm exec wrangler versions upload -c wrangler.workflow.json --message "gitslice workflow $op" 2>&1)" || { echo "$out"; return 1; }
  echo "$out" | grep -v -i token | tail -4
  version="$(echo "$out" | sed -n 's/.*Worker Version ID: *\([0-9a-f-]\{36\}\).*/\1/p' | tail -1)"
  [ -n "$version" ] || { echo "no version id in wrangler's output" >&2; return 1; }
  echo "deploying version $version"
  (cd "$dir" && pnpm exec wrangler versions deploy "$version@100%" -c wrangler.workflow.json -y 2>&1 | grep -v -i token | tail -3)
}

case "$op" in
  deploy-dispatcher)
    ensure_pnpm
    ensure_node_modules workflow-dispatch workflow-dispatch
    deploy_config workflow-dispatch '
      const lock = JSON.parse(fs.readFileSync(dir + "/containers/images.lock.json", "utf8"));
      for (const c of cfg.containers ?? []) {
        c.images = Object.fromEntries(Object.keys(c.images ?? {}).map((name) => {
          if (!lock[name]) throw new Error("containers/images.lock.json has no image " + name);
          return [name, { image: lock[name] }];
        }));
      }'
    echo "deploying the workflow dispatcher from VM runner"
    upload_and_deploy workflow-dispatch
    smoke_dispatcher
    ;;

  deploy-doorbell)
    ensure_pnpm
    ensure_node_modules doorbell doorbell
    deploy_config doorbell 'delete cfg.containers; cfg.vars.RUNNER_DAEMON_ID = "";'
    (cd doorbell && pnpm exec wrangler deploy -c wrangler.workflow.json 2>&1 | grep -v -i token | tail -6)
    smoke_doorbell
    ;;

  deploy-edge-cache)
    ensure_pnpm
    ensure_node_modules edge-cache edge-cache
    (cd edge-cache && pnpm exec wrangler deploy --message "gitslice workflow $op" 2>&1 | grep -v -i token | tail -6)
    smoke_edge_cache
    ;;

  smoke-dispatcher)
    smoke_dispatcher
    ;;

  smoke-doorbell)
    smoke_doorbell
    ;;

  smoke-edge-cache)
    smoke_edge_cache
    ;;

  *)
    echo "not an operation: $op" >&2
    exit 1
    ;;
esac
