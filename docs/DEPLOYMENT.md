# Deployment and bytecode reproducibility

Status: scripts and checks exist and were exercised **on a local geth dev chain (deployed through the canonical CREATE2 deployer) and by clean rebuilds on one machine**. No public-network or mainnet deployment has been made. **Every address in this document is either a CREATE2 prediction (computed by `predictImplementation()` / `predictFactory()` from the bytecode, constructor arguments and salts) or the result of a deployment on a local dev chain; none is a deployment on a public network, and none can be assumed to exist on one.** The contracts are not audited and not formally verified; do not use them with funds.

## What is deployed

Two independent choices (revised D2, 2026-12-07); each is an implementation plus its own instance of the same factory contract:

| Contract | Constructor argument | Salt (keccak256 of the text) |
|---|---|---|
| **Minimal (ERC-4337 only):** `SimpleBunkerModeAccount` (implementation) | EntryPoint v0.9.0 `0x433709009B8330FDa32311DF1C2AFA402eD8D009` (immutable) | `bunker-mode/SimpleBunkerModeAccount/v1` |
| `BunkerAccountFactory` for the minimal implementation | the implementation address | `bunker-mode/BunkerAccountFactory/v1` |
| **Combined (ERC-4337 + EIP-8141, optional):** `NativeBunkerModeAccount` (implementation; its constructor also deploys the stateless Yul helper) | the same EntryPoint (immutable) | `bunker-mode/NativeBunkerModeAccount/v1` |
| `BunkerAccountFactory` for the combined implementation | the combined implementation address | `bunker-mode/BunkerAccountFactory/native/v1` |

Accounts are ERC-1967 proxies created by the factory (CREATE2 over the initial key list and a salt chosen by the wallet), so a counterfactual address commits to its initial keys. Nothing is privileged: no owner, no admin, no upgrade authority other than the account itself. An account created from either factory can be upgraded to the other implementation and back (`upgradeToAndCall` from an authenticated execution) without changing address or losing key state (tested). The minimal deployment needs only `script/Deploy.s.sol`; `script/native/DeployNative.s.sol` is optional and removable.

## Deterministic addresses (predictions, not public deployments)

Both are deployed with CREATE2 through the canonical deterministic deployment proxy `0x4e59b44847b379578588920cA78FbF26c0B4956C`, so identical bytecode gives identical addresses on every chain that has the deployer and the canonical EntryPoint. For the source revision and toolchain of this repository (computed by the scripts' `predictImplementation()` / `predictFactory()`; the local dev-chain broadcasts described below produced exactly these addresses; they are not public-network deployments):

| | Address |
|---|---|
| minimal implementation | `0xf4750F7648b0F66F157a83A8132404d923AAfd3d` |
| minimal factory | `0x90f30dce29975014AB1D548ebA1f4823B12f1B90` |
| combined implementation | `0x00BF71fE3c74DBEB4c1A1956B0F99671F360E366` |
| combined factory | `0xb25f592b56b934B8334E512270Ee03C36249161f` |

**Any change to a contract, to the compiler settings or to the pinned dependencies changes them.** Re-run `contracts/script/check-reproducible.sh` after any change. The two factories differ because the implementation address is a constructor argument. Earlier addresses (`0x69D6…`, `0xE08d…`, and `0x3264…`/`0x81Bb…` of the retire-list-in-callData revision) belonged to superseded implementations.

## Scripts

* `contracts/script/Deploy.s.sol` (minimal) and `contracts/script/native/DeployNative.s.sol` (combined): each refuses to run unless the canonical EntryPoint is present **and its code hash equals the canonical v0.9.0 hash**, and the deterministic deployer exists; deploys only what is missing; checks the resulting addresses against the prediction. Dry run: `forge script script/Deploy.s.sol`. Broadcast: `forge script script/Deploy.s.sol --rpc-url <url> --broadcast --private-key <deployer>` (the deployer key pays gas only and gains no authority).
* `contracts/script/check-reproducible.sh`: removes `out/` and `cache/`, builds twice, compares the creation and runtime code hashes of the two deployable contracts, prints tool and submodule versions.
* `contracts/script/verify-deployment.sh <rpc-url> <Deploy.s.sol|native/DeployNative.s.sol> <AccountContract>` (run from `contracts/` after `forge build`; needs forge, cast, jq, python3): for the implementation and the factory it fetches the on-chain runtime code, masks the immutable regions listed in the compiler artifact, requires equality with the locally built `deployedBytecode`, and requires that the code sits at the address the script predicts; it prints the on-chain code hashes.
* `tests/bundler/env/verify-entrypoint.mjs`: after `forge build`, proves that the EntryPoint v0.9.0 compiled from the pinned submodule equals the canonical deployed one **byte for byte outside the immutables and the metadata trailer** (offline, against the genesis copied from Ethereum mainnet).

## Reproducibility evidence (what is and is not shown)

* Two clean builds on the same machine give identical hashes (forge 1.10.1, solc 0.8.28, `via_ir`, optimizer 1,000,000 runs, EVM `cancun`, `bytecode_hash = none`):
  `SimpleBunkerModeAccount` runtime `0xec36c8366bbcd970cec8d1582929c8f3de02b1b5240203739aa0927b8c8fa88c`, creation `0xf9ad20e4d1be2d72278fd71d1b62984d32bcbe9d7767b5e5b51b2cf080246391`; `NativeBunkerModeAccount` runtime `0xa1407f8a044ac8a7abc056a488b4c3820ecb23d481b988a0994115a95e7d1845`, creation `0x0a96e122abd476a2075a0749d11b9d40f2bc7d4565f2dd841d8838cc966ab35c`; `BunkerAccountFactory` runtime `0xf243032ce0f2bfbc9b47581e9e0d70f4ed806be95edad7e88ff90a9410a36b0b`, creation `0x9f5e3646005e6a012c9f41e76c11ffd10ecfb447cc87e53d3224b32845e5feab` (creation hashes are of the code without constructor arguments; the runtime hashes are of the build artifact, immutables zero). Runtime sizes: minimal 8,332 bytes, combined 17,221 bytes, factory 1,910 bytes.
* Pinned submodules: `account-abstraction` `b36a1ed52ae00da6f8a4c8d50181e2877e4fa410`, `forge-std` `f3dae6e6ee381f25eb6a246f7da9b85c91a68219`, `openzeppelin-contracts` `c64a1edb67b6e3f4a15cca8909c9482ad33a02b0`.
* **Limit:** reproducibility is established **only on this one machine and toolchain** (forge 1.10.1, solc 0.8.28). Second-machine reproducibility is **not** established.
* **Not shown:** reproduction on a different machine or operating system, with a different forge release, or in a containerised build; verification of the deployed bytes on a block explorer. Anyone deploying should run the check on their own machine and compare with the published hashes. The foundry toolchain download is not hash-pinned by this repository yet (open item).
* The compiled EntryPoint matching the canonical one (above) is a strong check that the toolchain settings reproduce a known deployment.

## Verifying a deployment

`contracts/script/verify-deployment.sh` (above) automates part of this. For the implementation and the factory it (1) takes the address the deploy script predicts, (2) fetches the on-chain runtime code, (3) masks the immutable regions listed in the compiler artifact, (4) requires equality with the locally built `deployedBytecode`, and (5) prints both on-chain code hashes. It does **not** read any account's proxy storage, does not check the factory's `ACCOUNT_IMPLEMENTATION` value (that is an immutable, hence masked in the comparison) and does not check the EntryPoint code hash (the deploy script does that before deploying).

By hand, with `<rpc>` and the addresses of your own deployment:

1. **Implementation code.** `cast code <implementation> --rpc-url <rpc>`; compare with `deployedBytecode.object` in `out/<Contract>.sol/<Contract>.json`. The implementation embeds the EntryPoint address as an immutable, so mask the regions in `deployedBytecode.immutableReferences` on both sides (as the script does) or compare code hashes (`cast codehash`) with a value you reproduced yourself.
2. **Factory binding.** `cast call <factory> "ACCOUNT_IMPLEMENTATION()(address)" --rpc-url <rpc>` must equal the implementation address from step 1; then verify the factory's code the same way (its immutable is this address).
3. **An account's implementation.** The accounts are ERC-1967 proxies and **do not expose an `implementation()` function** (the account is a UUPS implementation behind the proxy; calling `implementation()` on it is not a supported interface). Read the standard ERC-1967 implementation slot instead: `cast storage <account> 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc --rpc-url <rpc>` (or `eth_getStorageAt(<account>, 0x3608...82bbc, "latest")`); the low 20 bytes are the implementation address. Compare it with the implementation verified in step 1 (and with the factory's `ACCOUNT_IMPLEMENTATION` for an account the factory created, until an authenticated upgrade changes it). Read the slot at the same block as any key-state reading you rely on: an account may have been upgraded to another implementation, under which `keys()` means nothing (`THREAT_MODEL.md`).
4. **EntryPoint.** `cast codehash 0x433709009B8330FDa32311DF1C2AFA402eD8D009 --rpc-url <rpc>` must equal the canonical v0.9.0 code hash (`0x14ee3fe0191de027aecf20ffd7dbd985f5023b898fa429485d2dfe2286b42750`, see `BUNDLER_VALIDATION.md`).

The code hashes in the table below are those of the dev-chain run described there; they are reproduction targets for your own build, not evidence about any public chain.

## Exercised on a dev chain

*Refreshed again on 2026-12-08 after the `_replacementOf` simplification (standard `abi.decode`): runtime 8,332 B (minimal, +20) and 17,221 B (combined, −2); implementation deployment gas 1,906,184 / 3,879,811 (regular schedule); `validateUserOp` +3 gas. Both scripts were run twice on a dev chain (second run: "No transactions to broadcast"), `verify-deployment.sh` reports MATCH for both implementations and factories, and `check-reproducible.sh` reports REPRODUCIBLE (two clean builds, this machine only). The previous addresses (`0xD8c5…7e01`, `0x5148…2ED5`, `0xe1e5…3F1E`, `0xF5E5…0d12`) no longer correspond to the code.*

*Refreshed after `addKeys` (2026-12-07, D11): the figures below are those of the current tree. The first deployment of the previous revision (before `addKeys`) used the addresses `0xE308…Cb62` / `0x500f…d6B058` (minimal) and `0x6dfe…CAEcD` / `0x3cee…81A3` (combined); they no longer correspond to the code. On the fresh dev chain the canonical deployer was installed first with its keyless pre-signed transaction (`tests/bundler/env/install-create2-deployer.mjs`).*

The deterministic deployment scripts were **actually executed** (`forge script --broadcast`) through the canonical CREATE2 deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C` on the geth dev chain (chain id 1337) of `tests/bundler`, for both the minimal (`script/Deploy.s.sol`) and the combined (`script/native/DeployNative.s.sol`) deployment, **twice each**; the second run reported "No transactions to broadcast", i.e. the scripts are idempotent. Predicted and deployed addresses are equal (table above). `contracts/script/verify-deployment.sh` then reported MATCH for all four contracts:

| Contract | Runtime size | Immutable bytes masked | Result | On-chain code hash (immutables included) |
|---|---|---|---|---|
| minimal implementation | 8,332 B | 224 | MATCH | `0xb65dfec1a981bd7b33c3d811a0e165a74ed0b890a7320613dedfcd4b8e3e3fa0` |
| minimal factory | 1,910 B | 96 | MATCH | `0x319b2fff29f42d73f3f6a554522c2595610977200d9b15edc2e24221785aa408` |
| combined implementation | 17,221 B | 544 | MATCH | `0x53415d090d90e5ac4a69d0211ec10444b9585e8ba3bdbd5b2016231fc1fd6cb3` |
| combined factory | 1,910 B | 96 | MATCH | `0x4701408aa3208a9f5b82f93d9814379c304fa284bea7da6c0f08744c0ef6b1e2` |

Both implementations were additionally run through Rundler on that chain (`BUNDLER_VALIDATION.md`, accounts created by plain transactions) and deployed on the native-client chain (`docs/native/NATIVE_FEASIBILITY.md`; on an EIP-8037 schedule the code deposit is state gas: 13,062,409 gas for the minimal and 27,199,404 for the combined implementation, 3,165,620 for the factory; regular schedule: 1.89M and 3.87M, `GAS_BENCHMARKS.md`). `forge script` dry runs without an EntryPoint correctly refuse ("EntryPoint v0.9.0 is not deployed on this chain").

**Limits.** This is a **dev chain**, not a public network: **nothing was deployed to mainnet or any public network.** Reproducibility was established on this one machine and toolchain only. The contracts are not audited and not formally verified.

## Known build note (`forge build` lint)

**Update 2026-12-08:** `foundry.toml` now sets `[lint] lint_on_build = false`, so `forge build` exits 0. Linting is NOT abandoned: run `bash contracts/script/lint.sh` separately (it works on the whole tree, including the Yul-adjacent sources; summary by lint id and by file). The Yul crash in the post-build step remains a known forge 1.10 issue (checklist).


`forge build` on a tree whose cache is already populated may print `error: expected identifier, found <string>` for `src/native/yul/FrameHelper.yul` and exit non-zero with "post-build lint step failed" (Foundry's `solar` lint engine cannot parse Yul). Compilation itself succeeds and the artifacts in `out/` are written (checked with forge 1.10.1 here); `forge build --no-lint` skips the lint step. The condition is not caused by the revised contracts.
