#!/usr/bin/env bash
cd "$(dirname "$0")"; source ./env.sh
docker rm -f "$BUNKER_TEST_CHROMIUM_NAME" >/dev/null 2>&1 || true
bash ../../../packages/recovery-app/test/env/down-bundler.sh; bash ../../../packages/recovery-app/test/env/down.sh
