#!/usr/bin/env bash
# Cloudflare Workers runbook for //gitslice/workers (.gitslice/automations.yaml).
# Runs on @gitslice/prod-vm-runners with checkout: folder (cwd is //gitslice/workers).
set -euo pipefail

op="${OP:?OP names the operation}"
account="02fa014ee5c259f9cb1e01cf224ae197"
export CLOUDFLARE_ACCOUNT_ID="$account" WRANGLER_SEND_METRICS=false CI=1
CACHE_ROOT="${HOME:-/tmp}/.cache/gitslice-deploy"
PNPM_VERSION="11.5.0"
export pnpm_config_store_dir="$CACHE_ROOT/pnpm-store"
export pnpm_config_verify_deps_before_run=false
mkdir -p "$pnpm_config_store_dir"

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
    fs.writeFileSync(dir + "/wrangler.automation.json", JSON.stringify(cfg, null, 2));
  ' "$1" "$2"
}

upload_and_deploy() {
  local dir="$1" out version
  out="$(cd "$dir" && pnpm exec wrangler versions upload -c wrangler.automation.json --message "gitslice automation $op" 2>&1)" || { echo "$out"; return 1; }
  echo "$out" | grep -v -i token | tail -4
  version="$(echo "$out" | sed -n 's/.*Worker Version ID: *\([0-9a-f-]\{36\}\).*/\1/p' | tail -1)"
  [ -n "$version" ] || { echo "no version id in wrangler's output" >&2; return 1; }
  echo "deploying version $version"
  (cd "$dir" && pnpm exec wrangler versions deploy "$version@100%" -c wrangler.automation.json -y 2>&1 | grep -v -i token | tail -3)
}

case "$op" in
  deploy-dispatcher)
    ensure_node_modules automation-dispatch automation-dispatch
    deploy_config automation-dispatch '
      const lock = JSON.parse(fs.readFileSync(dir + "/containers/images.lock.json", "utf8"));
      for (const c of cfg.containers ?? []) {
        c.images = Object.fromEntries(Object.keys(c.images ?? {}).map((name) => {
          if (!lock[name]) throw new Error("containers/images.lock.json has no image " + name);
          return [name, { image: lock[name] }];
        }));
      }'
    echo "deploying the dispatcher from VM runner"
    upload_and_deploy automation-dispatch
    ;;

  deploy-doorbell)
    ensure_node_modules doorbell doorbell
    deploy_config doorbell 'delete cfg.containers; cfg.vars.RUNNER_DAEMON_ID = "";'
    (cd doorbell && pnpm exec wrangler deploy -c wrangler.automation.json 2>&1 | grep -v -i token | tail -6)
    ;;

  deploy-edge-cache)
    ensure_node_modules edge-cache edge-cache
    (cd edge-cache && pnpm exec wrangler deploy --message "gitslice automation $op" 2>&1 | grep -v -i token | tail -6)
    curl -fsS -o /dev/null --retry 3 --retry-all-errors https://objects.gitslice.io/healthz && echo "https://objects.gitslice.io/healthz answers"
    ;;

  *)
    echo "not an operation: $op" >&2
    exit 1
    ;;
esac
