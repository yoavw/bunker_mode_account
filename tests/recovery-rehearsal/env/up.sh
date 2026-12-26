#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"; source ./env.sh
APP=../../../packages/recovery-app/test/env
bash $APP/up.sh && bash $APP/up-bundler.sh
