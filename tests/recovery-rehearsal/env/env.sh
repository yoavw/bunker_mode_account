# Own containers and ports of the R4c rehearsals (sourced by up.sh/down.sh/run.sh). Never touches bunker-geth / bunker-rundler (the maintainer's dev chain).
export BUNKER_TEST_GETH_NAME=bunker-geth-r4c BUNKER_TEST_GETH_PORT=9068 BUNKER_TEST_GETH_AUTHPORT=9069
export BUNKER_TEST_RUNDLER_NAME=bunker-rundler-r4c BUNKER_TEST_RUNDLER_PORT=3068 BUNKER_TEST_RUNDLER_POOL_PORT=50168 BUNKER_TEST_RUNDLER_BUILDER_PORT=50169 BUNKER_TEST_RUNDLER_METRICS_PORT=8168
export BUNKER_TEST_CHROMIUM_NAME=bunker-chromium-r4c BUNKER_TEST_CDP_PORT=9768 BUNKER_TEST_SERVE_PORT=9769 BUNKER_TEST_NOCORS_PORT=9770 BUNKER_TEST_SPY_RPC_PORT=9771 BUNKER_TEST_SPY_BUNDLER_PORT=9772 BUNKER_TEST_SERVE_PY_PORT=9773
# the wallet harness of tests/bundler/e2e/lib.mjs and the recovery harness of tests/recovery/e2e/lib.mjs read these
export BUNKER_TEST_GETH="http://127.0.0.1:$BUNKER_TEST_GETH_PORT" BUNKER_TEST_BUNDLER="http://127.0.0.1:$BUNKER_TEST_RUNDLER_PORT" BUNKER_REC_RPC="http://127.0.0.1:$BUNKER_TEST_GETH_PORT"
# Foundry (cast, forge) must be on PATH; if it is not, point BUNKER_FOUNDRY_BIN at its bin directory
[ -z "${BUNKER_FOUNDRY_BIN:-}" ] || export PATH="$PATH:$BUNKER_FOUNDRY_BIN"
