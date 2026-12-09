# Real-bundler validation

Runs **both** `SimpleBunkerModeAccount` (minimal, `IMPL=minimal`, the default) and the optional, experimental `NativeBunkerModeAccount` (ERC-4337 path only, `IMPL=native`) through **Rundler v0.11.0** (a maintained ERC-4337 bundler supporting EntryPoint v0.9) in its **normal, safe mempool mode** (no `--unsafe`, no unsafe simulation fallback, default mempool) on a **geth 1.17.11 `--dev` chain** (Prague, chain id 1337) whose genesis contains the **canonical EntryPoint v0.9.0 bytes and state copied from Ethereum mainnet**. Results and analysis: [`docs/BUNDLER_VALIDATION.md`](../../docs/BUNDLER_VALIDATION.md); estimation procedure: [`docs/GAS_ESTIMATION.md`](../../docs/GAS_ESTIMATION.md). Software test keys only; everything runs on a local dev chain (nothing is deployed to a public network); nothing here touches a hardware device.

## Reproduce

```bash
# prerequisites: docker, node >= 20, forge (contracts built), npm ci --include=dev at the repository root
cd contracts && forge build && cd ../tests/bundler
npm run verify:entrypoint     # compiled EntryPoint == canonical deployed EntryPoint (offline)
npm run env:up                # pulls the pinned images, starts geth + rundler, funds the builder
npm run e2e                   # all scenarios; writes reports/rundler-e2e-<time>.json
IMPL=native npm run e2e       # the same scenarios against the optional native-capable implementation
node e2e/summarize.mjs [report.json]   # markdown tables from the given report (default: the newest)
npm run env:down
```

Pinned by digest in `env/up.sh`: `ethereum/client-go@sha256:052f659141f5683e2574c37d3115c8aa4eb0e0262fa18e222262aaadc24728ab` (Geth 1.17.11-stable), `alchemyplatform/rundler@sha256:ffdc5fca2d5566152af6fe96f88c50a4cf22ce88852bb626c591d3e8ea426178` (v0.11.0). Rundler runs `node --network dev --enabled_entry_points v0.9 --signer.private_keys <public dev key> --rpc.api eth,rundler` and nothing else; `RUST_LOG=info`. The geth dev chain mines a block per second (Rundler builds bundles on new blocks; a dev chain that mines only on transactions never triggers it).

`env/genesis.json` is committed; `env/make-genesis.mjs` regenerates it from a mainnet RPC (provenance of the EntryPoint, its SenderCreator and the Prague system contracts).

## What is checked

RPC acceptance (`eth_sendUserOperation`, `eth_estimateUserOperationGas`) is reported separately from inclusion (`eth_getUserOperationReceipt`, i.e. the EntryPoint's `UserOperationEvent`) and from the account's on-chain key states. The userOpHash computed by `@bunker/core` is compared with `EntryPoint.getUserOpHash` and with the hash the bundler returns. A negative control (an account that reads `TIMESTAMP` in validation) must be refused, proving that the environment enforces ERC-7562.

Scenarios S0 to S7 cover acceptance, inclusion and execution (including recovery with `retireKeys` in execution, S6b a failed retirement followed by a retry with the replacement signer, and refused malformed operations). S8a to S8d cover gas: `verificationGasLimit` is a single value per implementation (it does not depend on how many keys are retired), the Rundler estimate is compared with the true minimum and the conservative bound (default), and S8d measures the `callGasLimit` estimate for retiring k = 1, 2, 4, 8, 16 never-used keys, where the retirement cost belongs. Reports of the current revision: the two files in `reports/` (minimal and native).
