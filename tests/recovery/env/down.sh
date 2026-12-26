#!/usr/bin/env bash
# Removes ONLY this suite's own container and volume (never bunker-geth / bunker-rundler).
docker rm -f "${BUNKER_GETH_NAME:-bunker-geth-rec}" >/dev/null 2>&1 || true
docker volume rm -f "${BUNKER_GETH_NAME:-bunker-geth-rec}-data" >/dev/null 2>&1 || true
