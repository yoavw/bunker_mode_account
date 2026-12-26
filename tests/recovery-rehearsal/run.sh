#!/usr/bin/env bash
# `npm run test:rehearsals`: builds what the rehearsals need, brings up its OWN containers (geth bunker-geth-r4c :9068, Rundler bunker-rundler-r4c :3068; Chromium bunker-chromium-r4c :9768 is started by the
# tests, one at a time), runs the rehearsals, and tears everything down. Never touches bunker-geth / bunker-rundler. Usage: run.sh [node --test name pattern, e.g. '\(8\)']
set -uo pipefail
cd "$(dirname "$0")/../.."
source tests/recovery-rehearsal/env/env.sh
PATTERN="${1:-}"
(cd contracts && forge build >/dev/null 2>&1) || { echo "forge build failed" >&2; exit 1; }
npm run build:recovery >/dev/null && npm run build -w @bunker/signers-hw >/dev/null && npm run build -w @bunker/cli >/dev/null || { echo "build failed" >&2; exit 1; }
(cd packages/recovery-app && node scripts/build.mjs --test >/dev/null && node scripts/build.mjs --no-double >/dev/null) || { echo "recovery-app test build failed" >&2; exit 1; }
(cd packages/extension && node build.mjs --test >/dev/null) || { echo "extension test build failed" >&2; exit 1; }
bash tests/recovery-rehearsal/env/up.sh || { bash tests/recovery-rehearsal/env/down.sh; exit 1; }
status=0
ARGS=(--test --test-concurrency=1); [ -n "$PATTERN" ] && ARGS+=("--test-name-pattern=$PATTERN")
node "${ARGS[@]}" tests/recovery-rehearsal/rehearsals.test.mjs || status=1
# the extension rehearsal uses its own Chromium: strictly after the app rehearsals' Chromium has been stopped
docker rm -f "$BUNKER_TEST_CHROMIUM_NAME" >/dev/null 2>&1 || true
node "${ARGS[@]}" tests/recovery-rehearsal/extension.test.mjs || status=1
bash tests/recovery-rehearsal/env/down.sh
exit $status
