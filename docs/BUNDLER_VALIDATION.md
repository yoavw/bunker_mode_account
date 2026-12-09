# Real bundler validation (ERC-7562 compatibility in practice)

Status: **evidence from one maintained bundler on a local chain.** Not audited, not formally verified, not a public-network test. Reproduce with `tests/bundler/README.md`; raw results in `tests/bundler/reports/`.

## Environment (recorded for reproduction)

| Item | Value |
|---|---|
| Bundler | **Rundler v0.11.0** (Alchemy, Rust), image `alchemyplatform/rundler@sha256:ffdc5fca2d5566152af6fe96f88c50a4cf22ce88852bb626c591d3e8ea426178`; v0.11.0 is the release that added EntryPoint v0.8/v0.9 support |
| Bundler configuration | `node --network dev --node_http http://127.0.0.1:8545 --enabled_entry_points v0.9 --signer.private_keys <public dev key> --rpc.host 127.0.0.1 --rpc.port 3000 --rpc.api eth,rundler`, `RUST_LOG=info`. Its own log dump confirms **`unsafe_mode: false`, `enable_unsafe_fallback: false`, default mempool config** (`Mempool config for ep V0_9: {}`), `max_verification_gas: 5000000`. **No validation rule was disabled, no unsafe mode, no alternative mempool.** |
| Execution client | **Geth 1.17.11-stable** `--dev`, image `ethereum/client-go@sha256:052f659141f5683e2574c37d3115c8aa4eb0e0262fa18e222262aaadc24728ab` (needed: Rundler requires `debug_traceCall` with a JavaScript tracer, which geth provides and Anvil does not); chain id 1337, all forks through Prague from block 0, a block per second |
| EntryPoint | **v0.9.0 at the canonical address `0x433709009B8330FDa32311DF1C2AFA402eD8D009`, with the exact bytes and state copied from Ethereum mainnet into the genesis** (code hash `0x14ee3fe0191de027aecf20ffd7dbd985f5023b898fa429485d2dfe2286b42750`), its SenderCreator and the Prague system contracts. The EntryPoint that *this repository compiles* is byte-identical to it outside immutables and the metadata trailer (`tests/bundler/env/verify-entrypoint.mjs`) |
| Account under test | **both** `SimpleBunkerModeAccount` (minimal) and `NativeBunkerModeAccount` (combined), each with `BunkerAccountFactory` + ERC-1967 proxies, deployed by plain transactions; software test keys derived from public strings. Bytecode of the current design (`rotateAndExecute(address next, Call[] calls)`; retirement of additional keys is the separate self-only `retireKeys` call in execution). Earlier runs against the readable-message implementation and against the retire-list-in-callData revision are superseded |
| Shared library | `@bunker/core` computes the userOpHash, encodes `rotateAndExecute` calldata and produces the 65-byte signatures (typed and `personal_sign` types); the userOpHash was checked against `EntryPoint.getUserOpHash` and against the hash the bundler returns in every scenario |

## Results (both implementations, same scenarios)

RPC acceptance (`eth_sendUserOperation` returned a hash) is reported separately from **inclusion and execution through the real EntryPoint** (`UserOperationEvent`, `eth_getUserOperationReceipt`) and from the account's **on-chain key states**. `IMPL=minimal` runs `SimpleBunkerModeAccount`; `IMPL=native` runs `NativeBunkerModeAccount` (ERC-4337 path only: Rundler cannot exercise the native path). Raw reports: `tests/bundler/reports/` (the two files there: `rundler-e2e-2026-12-07T05-16-29-428Z.json` minimal, `rundler-e2e-2026-12-07T05-20-14-415Z.json` native). Each implementation: 0 FAIL in every scenario of its table.

### Implementation: minimal

Report: `rundler-e2e-2026-12-07T05-16-29-428Z.json`  (2026-12-07T05:16:29.428Z); implementation under test: **minimal**

geth: Geth/v1.17.11-stable-8f1cb155/linux-amd64/go1.27.4; images: bunker-rundler=ffdc5fca2d55, bunker-geth=052f659141f5; chain 1337; supported EntryPoints: 0x433709009B8330FDa32311DF1C2AFA402eD8D009; EntryPoint code hash 0x14ee3fe0191de027aecf20ffd7dbd985f5023b898fa429485d2dfe2286b42750

| Scenario | Bundler RPC accepted | Included | Execution success | Result |
|---|---|---|---|---|
| **S0** negative control: an account that reads TIMESTAMP in validation is REJECTED (the bundler really enforces ERC-7562 in this configuration) | no: -32502 account uses banned opcode: TIMESTAMP | n/a | n/a | **PASS** |
| **S1** counterfactual account deployed by the first UserOp (initCode) and rotated in the same operation; conservative default bound | yes | true | true | **PASS** |
| **S2** consecutive rotations 2..4 on the same account (each op waits for the previous inclusion; each signed by the then-active key) | 3/3 accepted | 3/3 | 3/3 | **PASS** |
| **S2b** an op signed by a key that is not active yet (its installing rotation is not included) is refused by the bundler | no: -32507 Invalid account signature | n/a | n/a | **PASS** |
| **S3** application execution reverts but the key rotation persists (receipt success=false) | yes | true | false | **PASS** |
| **S4** recovery op by the emergency key: rotates itself in validation and retires two never-used keys (0->2) in execution; the requested states are verified after inclusion | yes | true | true | **PASS** |
| **S5** any active key may retire another active key (1->2): the documented equal-authority property (D3); signed with the personal_sign type (v 31/32) | yes | true | true | **PASS** |
| **S6** idempotent retirement: the list contains two already-retired keys (2->2) and one never-used key (0->2) | yes | true | true | **PASS** |
| **S6b** recovery whose retirement execution fails: the emergency key is still rotated (validation), the requested retirement did NOT happen, and the retry signed by the replacement signer retires the keys (state 2 verified) | n/a | n/a | n/a | **PASS** |
| **S7** invalid signatures, unsupported signature types, malformed rotation parameters and retired authorities are all refused at the bundler RPC | 10/10 refused | true | n/a | **PASS** |

**S8a** verificationGasLimit (independent of the number of retired keys)

| true minimum | local simulation (dummy key + override) | bundler estimate | bundler undercount | conservative bound |
|---|---|---|---|---|
| 74649 | 74649 | 85948 | -11299 | 120000 |

**S8b** real operations with each strategy

| strategy | verificationGasLimit | RPC accepted | included | execution success |
|---|---|---|---|---|
| bundler estimate as is | 85948 | yes | yes | yes |
| conservative bound (default) | 120000 | yes | yes | yes |
| local simulation + 10% (optional) | 82113 | yes | yes | yes |

**S8c** counterfactual first operation (twin simulation)

| smallest verificationGasLimit | conservative bound |
|---|---|
| 256398 | 400000 |

**S8d** recovery: retireKeys of k never-used keys in execution (callGasLimit from the bundler estimate)

| k | estimated callGasLimit | verificationGasLimit | included | success | actual gas used |
|---|---|---|---|---|---|
| 1 | 36367 | 120000 | yes | yes | 151093 |
| 2 | 63477 | 120000 | yes | yes | 175551 |
| 4 | 117697 | 120000 | yes | yes | 224366 |
| 8 | 226135 | 120000 | yes | yes | 322037 |
| 16 | 443017 | 120000 | yes | yes | 522825 |


### Implementation: native

Report: `rundler-e2e-2026-12-07T05-20-14-415Z.json`  (2026-12-07T05:20:14.415Z); implementation under test: **native**

geth: Geth/v1.17.11-stable-8f1cb155/linux-amd64/go1.27.4; images: bunker-rundler=ffdc5fca2d55, bunker-geth=052f659141f5; chain 1337; supported EntryPoints: 0x433709009B8330FDa32311DF1C2AFA402eD8D009; EntryPoint code hash 0x14ee3fe0191de027aecf20ffd7dbd985f5023b898fa429485d2dfe2286b42750

| Scenario | Bundler RPC accepted | Included | Execution success | Result |
|---|---|---|---|---|
| **S0** negative control: an account that reads TIMESTAMP in validation is REJECTED (the bundler really enforces ERC-7562 in this configuration) | no: -32502 account uses banned opcode: TIMESTAMP | n/a | n/a | **PASS** |
| **S1** counterfactual account deployed by the first UserOp (initCode) and rotated in the same operation; conservative default bound | yes | true | true | **PASS** |
| **S2** consecutive rotations 2..4 on the same account (each op waits for the previous inclusion; each signed by the then-active key) | 3/3 accepted | 3/3 | 3/3 | **PASS** |
| **S2b** an op signed by a key that is not active yet (its installing rotation is not included) is refused by the bundler | no: -32507 Invalid account signature | n/a | n/a | **PASS** |
| **S3** application execution reverts but the key rotation persists (receipt success=false) | yes | true | false | **PASS** |
| **S4** recovery op by the emergency key: rotates itself in validation and retires two never-used keys (0->2) in execution; the requested states are verified after inclusion | yes | true | true | **PASS** |
| **S5** any active key may retire another active key (1->2): the documented equal-authority property (D3); signed with the personal_sign type (v 31/32) | yes | true | true | **PASS** |
| **S6** idempotent retirement: the list contains two already-retired keys (2->2) and one never-used key (0->2) | yes | true | true | **PASS** |
| **S6b** recovery whose retirement execution fails: the emergency key is still rotated (validation), the requested retirement did NOT happen, and the retry signed by the replacement signer retires the keys (state 2 verified) | n/a | n/a | n/a | **PASS** |
| **S7** invalid signatures, unsupported signature types, malformed rotation parameters and retired authorities are all refused at the bundler RPC | 10/10 refused | true | n/a | **PASS** |

**S8a** verificationGasLimit (independent of the number of retired keys)

| true minimum | local simulation (dummy key + override) | bundler estimate | bundler undercount | conservative bound |
|---|---|---|---|---|
| 74740 | 74740 | 85966 | -11226 | 120000 |

**S8b** real operations with each strategy

| strategy | verificationGasLimit | RPC accepted | included | execution success |
|---|---|---|---|---|
| bundler estimate as is | 85966 | yes | yes | yes |
| conservative bound (default) | 120000 | yes | yes | yes |
| local simulation + 10% (optional) | 82214 | yes | yes | yes |

**S8c** counterfactual first operation (twin simulation)

| smallest verificationGasLimit | conservative bound |
|---|---|
| 256488 | 400000 |

**S8d** recovery: retireKeys of k never-used keys in execution (callGasLimit from the bundler estimate)

| k | estimated callGasLimit | verificationGasLimit | included | success | actual gas used |
|---|---|---|---|---|---|
| 1 | 36392 | 120000 | yes | yes | 151225 |
| 2 | 63502 | 120000 | yes | yes | 175607 |
| 4 | 117721 | 120000 | yes | yes | 224498 |
| 8 | 226160 | 120000 | yes | yes | 322169 |
| 16 | 443042 | 120000 | yes | yes | 522957 |


### What each scenario establishes

* **S0 (negative control).** The bundler refuses an account whose validation reads `TIMESTAMP` with `account uses banned opcode: TIMESTAMP`: the environment really enforces ERC-7562, so the acceptances below are meaningful.
* **S1.** First UserOp deploys the account through `initCode` and rotates in the same operation: accepted by the bundler under its normal rules for an unstaked factory, included, executed; `SimpleBunkerModeAccount` code present, keys `rot→2`, `next→1`, `emg` untouched.
* **S2, S2b.** Three consecutive rotations, each signed by the then-active key; an operation signed by a key that is not yet active (its rotation not included) is refused at the RPC (`-32507 Invalid account signature`).
* **S3.** The application call reverts (`success=false` in the receipt) and the rotation persisted. Estimating a reverting call is refused by the bundler (`execution reverted`, expected); gas limits were set manually.
* **S4, S5, S6, S6b.** Recovery: the emergency key rotates itself during validation and retires two never-used keys (0→2) through `retireKeys` in execution; the requested states are verified after inclusion. An active key retired by the other authority (1→2, documented equal-authority property, signed with the `personal_sign` type). Idempotent retirement: already-retired keys (2→2) in the same list as a never-used key. S6b: a recovery whose retirement execution fails (insufficient `callGasLimit`): the emergency key is still rotated, the requested retirement did **not** happen, and the retry signed by the replacement signer retires the keys (state 2 verified). Success of the operation or of the rotation is therefore not evidence of retirement; the states must be read back.
* **S7.** Ten invalid cases are refused at the RPC: unknown signer, replacement signer already active, replacement signer with dirty upper address bits (malformed structure, `AA23 reverted` from the ABI decoder's plain revert since 2026-12-08; `MalformedOperation()` before), zero replacement signer, 66-byte signature, unsupported `v = 29`, empty signature, `callData` that is `BaseAccount.execute` (no rotation parameters, `AA23 reverted`), **signature by a retired key** after its rotation was included, **replacement signer that is a retired key**. The others return the signature-validation-failed result (`-32507 Invalid account signature`).
* **S8.** Gas estimation: see `GAS_ESTIMATION.md`. `verificationGasLimit` does not depend on the number of retired keys (retirement happens in execution). True minimum (Prague, real signature, binary search with 100-gas resolution): minimal 74,649, native 74,740. Rundler's estimate (85,948 / 85,966) is **above** the true minimum in this revision (no undercount); the operation built from the estimate as is was accepted, included and executed. The local dummy-key simulation matches the true minimum exactly. The conservative bound (120,000 deployed, 400,000 counterfactual) stays the default and an estimate may raise it but never lower it, because the bound is implementation-specific and the estimator's behaviour is not a guarantee (it is an observation on this bundler version for this account). The reason the estimate is above the minimum was not investigated here.
* **S8d.** Retirement cost belongs to `callGasLimit`: with `retireKeys` of k never-used keys in execution, the Rundler `callGasLimit` estimate is 36,367 / 63,477 / 117,697 / 226,135 / 443,017 for k = 1 / 2 / 4 / 8 / 16 (minimal; native +25 each: 36,392 / 63,502 / 117,721 / 226,160 / 443,042). All five operations were included and executed successfully with `verificationGasLimit = 120,000`; actual `handleOps` gas used 151,093 / 175,551 / 224,366 / 322,037 / 522,825 (minimal; native 151,225 / 175,607 / 224,498 / 322,169 / 522,957).

### Finding: estimation behaviour (superseded classification)

The earlier revision carried retirement lists in `callData` and validation wrote one storage slot per retired key on the success path only. Rundler's estimator rewrites the gas fields for every probe, which changes the signed `userOpHash`, so ANY signature fails during estimation and the account takes its failure path (read-only, `SIG_VALIDATION_FAILED`). With the old design the success path cost far more than the failure path and the estimate was **below** the true minimum for every non-empty retire list (rejected with `AA26`/`AA23` at the RPC). That was classified as a mismatch with the unwritten assumption that dummy-signature estimation sees about the same cost on both paths, not as an account compliance issue.

In the current design validation performs a fixed two writes regardless of retirement and retirement moved to execution. The estimate (85,948 / 85,966) is now above the true minimum (74,649 / 74,740) and operations built from it were included. This is an observation for this bundler version and this account, not a guarantee; the procedure in `GAS_ESTIMATION.md` is unchanged: conservative bound by default, estimate may raise but never lower it, and no real authorised signature is ever used for remote estimation.

## Limits of this evidence (stated, not softened)

* **One bundler (Rundler v0.11.0).** Alto, the reference bundler and others were not run; they may estimate and validate differently.
* **One local chain**, not a public network: no real mempool propagation, no reputation/throttling stress (single sender, few operations), no P2P mempool, no real MEV/builder behaviour, no real fee market. The dev chain mines a block per second.
* The EntryPoint and system contracts are the real mainnet bytes, but the chain, its gas limit and fee dynamics are local.
* The factory and account used the default Rundler policies for unstaked entities; staked-entity paths and paymasters were not exercised.
* **Scope of this document.** Everything above concerns submission through a bundler (`eth_sendUserOperation`). Direct `handleOps` submission by the submission EOA without any bundler is implemented in `@bunker/wallet` (`packages/wallet/src/submit.ts`: `sendDirect`, `retransmitDirect`, `checkDirectReadiness`) and exercised separately from these Rundler scenarios: `[auto]` on the dev chain (`tests/wallet`, e.g. W8 outer-gas bound against the real EntryPoint, direct flow, replacement, retransmission; Rundler stopped in the CLI and extension e2e), and `[device]` through the CLI with Rundler stopped on a Trezor Model T and a Ledger Nano S+ (user-performed; `docs/evidence/2026-12-09-physical-ledger-trezor/`, earlier revisions), and in the production browser extension with a software signer and Rundler stopped (`docs/evidence/2026-12-09-interactive-browser/`; not yet with a hardware device in the browser). It was not tested on a public network, and bundler-free direct submission has no mempool or builder evidence beyond the local chain.
