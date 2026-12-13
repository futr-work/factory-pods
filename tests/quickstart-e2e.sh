#!/usr/bin/env bash
# Quickstart end to end, exactly as a new user runs it, from an empty directory.
#   default:                packs the kernel and scaffolder from this checkout (pre-publish gate)
#   QUICKSTART_REGISTRY=1:  uses the published @futr-work packages from npm (post-publish check)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
TEMPLATE="${TEMPLATE:-starter}"

if [[ "${QUICKSTART_REGISTRY:-0}" == "1" ]]; then
  echo "== scaffolding from the npm registry"
  (cd "$WORK" && npm create --yes @futr-work/factory-pod@latest my-pod -- --template "$TEMPLATE")
else
  echo "== packing kernel and scaffolder"
  mkdir -p "$WORK/pack"
  (cd "$ROOT/packages/kernel" && npm pack --silent --pack-destination "$WORK/pack" >/dev/null)
  (cd "$ROOT/packages/create-factory-pod" && npm pack --silent --pack-destination "$WORK/pack" >/dev/null)
  KERNEL_TGZ="$(ls "$WORK"/pack/futr-work-pod-kernel-*.tgz)"
  CLI_TGZ="$(ls "$WORK"/pack/futr-work-create-factory-pod-*.tgz)"
  echo "== scaffolding from the packed CLI in an empty directory"
  (cd "$WORK" && npx --yes --package "$CLI_TGZ" create-factory-pod my-pod --template "$TEMPLATE")
  # Pre-publish only: resolve the kernel from the packed tarball instead of the registry.
  (cd "$WORK/my-pod" && node -e '
    const fs = require("fs"); const p = JSON.parse(fs.readFileSync("package.json", "utf8"));
    p.dependencies["@futr-work/pod-kernel"] = "file:" + process.argv[1];
    fs.writeFileSync("package.json", JSON.stringify(p, null, 2));' "$KERNEL_TGZ")
fi

cd "$WORK/my-pod"
test -f .dev.vars || { echo "missing .dev.vars"; exit 1; }
grep -q '"name": "my-pod"' wrangler.jsonc || { echo "wrangler name not rewritten"; exit 1; }
grep -q '^name = "my-pod"' pod.toml || { echo "pod.toml name not rewritten"; exit 1; }

echo "== npm install"
npm install --no-audit --no-fund --loglevel=error
echo "== type check"
npx tsc --noEmit
echo "== tests"
npm test
echo "== Cloudflare-off SQLite boot (src/main.ts without Workers)"
QS_PORT="$(node -e 'const net=require("net");const s=net.createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')"
QS_TMP="$WORK/qs-sqlite"
mkdir -p "$QS_TMP"
QS_UNSET=()
while IFS='=' read -r k _; do
  case "$k" in
    CLOUDFLARE_*|WRANGLER_*|CF_*|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|http_proxy|https_proxy|all_proxy)
      QS_UNSET+=(-u "$k") ;;
  esac
done < <(env)
env "${QS_UNSET[@]}" PORT="$QS_PORT" TMPDIR="$QS_TMP" MEASUREMENT_DB_PATH="$QS_TMP/pod.sqlite" ACCOUNTS_DB_PATH="$QS_TMP/pod.sqlite" FACTORY_HUB_TOKEN="qs-test-token" npx --no-install tsx src/main.ts serve >"$QS_TMP/server.log" 2>&1 &
QS_PID=$!
QS_OK=0
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:${QS_PORT}/health" 2>/dev/null | grep -q '"healthy"'; then
    QS_OK=1
    break
  fi
  if ! kill -0 "$QS_PID" 2>/dev/null; then
    break
  fi
  sleep 0.25
done
kill "$QS_PID" 2>/dev/null || true
wait "$QS_PID" 2>/dev/null || true
if [[ "$QS_OK" != "1" ]]; then
  echo "Cloudflare-off boot failed for $TEMPLATE:"
  cat "$QS_TMP/server.log" || true
  exit 1
fi
if ! find "$QS_TMP" -name '*.sqlite' -size +0c | grep -q .; then
  echo "Cloudflare-off boot did not initialize a local SQLite database for $TEMPLATE:"
  cat "$QS_TMP/server.log" || true
  exit 1
fi
echo "== deploy dry run (bundles the worker; needs no Cloudflare account)"
npx wrangler deploy --dry-run --outdir "$WORK/dist" >/dev/null
echo "quickstart-e2e: OK ($TEMPLATE)"
