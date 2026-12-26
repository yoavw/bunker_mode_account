#!/usr/bin/env bash
# Removes ONLY this suite's own rundler container.
docker rm -f "${BUNKER_TEST_RUNDLER_NAME:-bunker-rundler-r1c}" >/dev/null 2>&1 || true
