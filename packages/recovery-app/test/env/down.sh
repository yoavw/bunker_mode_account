#!/usr/bin/env bash
NAME="${BUNKER_TEST_GETH_NAME:-bunker-geth-r1c}"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker volume rm "$NAME-data" >/dev/null 2>&1 || true
