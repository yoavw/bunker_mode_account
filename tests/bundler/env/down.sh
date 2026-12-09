#!/usr/bin/env bash
docker rm -f bunker-rundler bunker-geth >/dev/null 2>&1 || true
docker volume rm -f bunker-geth-data >/dev/null 2>&1 || true
