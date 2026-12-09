# Local development environment (shared by SOFTWARE_E2E.md and HARDWARE_E2E.md)

A local geth `--dev` chain (chain id 1337, Prague gas schedule, canonical EntryPoint v0.9.0 in the genesis) and Rundler v0.11.0 in docker. **No real funds, no production network.** The dev funder key `0xac09…ff80` is a public, well-known key: never use it anywhere else.

Commands run from the **repository root**. Blocks marked as runnable are executed literally by `tests/wallet/rehearse-doc.mjs`.

## E1. Prerequisites
node ≥ 20, npm, docker (the daemon running), Foundry (`forge`; `cast` is optional), jq, python3, curl, git. First time only: `npm ci --include=dev`.

## E2. Build (every time the sources change)
Run both commands; each stops at the first failure.

<!-- run {"id":"E2","expect":["Compiler run successful|No files changed|Nothing to compile"]} -->
```bash
npm run build
(cd contracts && forge build)
```
(`forge build` no longer runs Foundry's lint step, which crashes on one Yul file in forge 1.10: `lint_on_build = false`. Lint is separate: `(cd contracts && bash script/lint.sh)`; it stays on the checklist.)

## E3. Start the chain and Rundler (first time, or after a reset)

<!-- run {"id":"E3","skip":"the dev chain is already running in this rehearsal; env:up recreates it (that is the reset path)"} -->
```bash
(cd tests/bundler && npm run env:up)
```
It pulls pinned images, starts geth on 8545 and Rundler on 3000, and prints the supported EntryPoint. `env:up` always starts from an EMPTY chain.

## E4. Deploy the bunker contracts (every fresh chain)
Deploys the current implementation and factory through the canonical CREATE2 deployer (installed if missing), verifies the on-chain bytes against the build, deploys test assets (a reverting contract, an ERC-20, an ERC-721, an ERC-1155) and records the addresses under `.bunker-dev/`. Safe to run again: nothing is redeployed.

<!-- run {"id":"E4","expect":["MATCH","\"factory\": \"0x90f30dce29975014AB1D548ebA1f4823B12f1B90\"","\"implementation\": \"0xf4750F7648b0F66F157a83A8132404d923AAfd3d\""]} -->
```bash
bash tests/wallet/dev-setup.sh
```
The implementation and factory addresses are deterministic for this source revision (`docs/DEPLOYMENT.md`); a different code revision gives different addresses.

<!-- run {"id":"E4b","expect":["chain id 1337","EntryPoint v0.9.0 code: present","CREATE2 deployer: present","code present \\(chain state survived\\)"]} -->
```bash
node tests/wallet/dev-tools.mjs chain
```

## E5. Stop, restart, reset
* **Stop** (keeps all chain state): `docker stop bunker-rundler bunker-geth`
* **Restart**: `docker start bunker-geth`, wait a few seconds, then `docker start bunker-rundler`. Check that the state survived: `node tests/wallet/dev-tools.mjs chain` must say `code present (chain state survived)` and a block number higher than before. If the factory shows `NO CODE`, the chain was reset.
* **Reset completely** (empty chain): `(cd tests/bundler && npm run env:up)` (or `npm run env:down` to remove the containers and the chain volume without restarting). Afterwards run E4 again.
* **After any reset, wallet state is stale**: its journal, account and addresses refer to a chain that no longer exists. The CLI detects this (it records an early block hash at `init` and refuses to run against a chain with a different one: *"this state directory belongs to a DIFFERENT chain …"*). Delete the state directory (`sw-reset-state` for the software test, or `rm -rf .bunker-dev/<profile>`) and start the test again from `init`. The disposable mnemonic file is kept, so the same seed can be reused (the new chain simply has no accounts for it yet).
* The block-1 hash is also printed by `dev-tools.mjs chain`, so you can see whether it changed.
