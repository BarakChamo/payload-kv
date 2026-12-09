#!/usr/bin/env bash
# Runs the test suites against Payload 3 by copying the repo into .tmp/matrix-v3 and pinning all
# Payload packages to v3. Usage: scripts/test-payload3.sh [typecheck|unit|int|e2e|build|all] (default: all)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
V3="${PAYLOAD3_VERSION:-3.94.2}"
DIR="$ROOT/.tmp/matrix-v3"
WHAT="${1:-all}"

mkdir -p "$DIR"
EXCLUDES=(node_modules .git .tmp dist 'dev/.next' 'dev/*.db*' test-results playwright-report)
if command -v rsync >/dev/null; then
  rsync -a --delete "${EXCLUDES[@]/#/--exclude=}" "$ROOT/" "$DIR/"
else
  # No rsync (e.g. the Playwright CI container): clear everything but node_modules, then copy with tar.
  find "$DIR" -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} +
  (cd "$ROOT" && tar -cf - "${EXCLUDES[@]/#/--exclude=./}" .) | (cd "$DIR" && tar -xf -)
fi

node -e '
const fs = require("fs")
const p = JSON.parse(fs.readFileSync(process.argv[1] + "/package.json", "utf8"))
for (const name of Object.keys(p.devDependencies)) {
  if (name === "payload" || (name.startsWith("@payloadcms/") )) p.devDependencies[name] = process.argv[2]
}
fs.writeFileSync(process.argv[1] + "/package.json", JSON.stringify(p, null, 2) + "\n")
' "$DIR" "$V3"

cd "$DIR"
rm -f bun.lock
bun install >/dev/null
node -e 'const v=(n)=>JSON.parse(require("fs").readFileSync("node_modules/"+n+"/package.json","utf8")).version; console.log("[matrix] payload", v("payload"), "| @payloadcms/ui", v("@payloadcms/ui"), "| next", v("next"))'

run() { echo "[matrix] $*"; "$@"; }
# Typecheck against Payload 3's own generated types (dev/payload-types.ts is git-ignored)
gen_types() { npx cross-env PAYLOAD_CONFIG_PATH=./dev/payload.config.ts payload generate:types >/dev/null; }
case "$WHAT" in
  typecheck) gen_types && run npx tsc --noEmit -p tsconfig.json ;;
  unit) run npx vitest run --project unit ;;
  int) run npx vitest run --project int ;;
  e2e)
    npx cross-env PAYLOAD_CONFIG_PATH=./dev/payload.config.ts payload generate:importmap >/dev/null
    E2E_PORT=3200 run npx playwright test ;;
  build)
    npx cross-env PAYLOAD_CONFIG_PATH=./dev/payload.config.ts payload generate:importmap >/dev/null
    run npm run dev:build ;;
  all)
    gen_types && run npx tsc --noEmit -p tsconfig.json
    run npx vitest run --project unit
    for db in sqlite mongodb postgres; do TEST_DB=$db run npx vitest run --project int; done
    npx cross-env PAYLOAD_CONFIG_PATH=./dev/payload.config.ts payload generate:importmap >/dev/null
    E2E_PORT=3200 run npx playwright test ;;
esac
