#!/usr/bin/env bash
docker rm -f bunker-reth8141 >/dev/null 2>&1 || true
docker volume rm -f bunker-reth8141-data >/dev/null 2>&1 || true
