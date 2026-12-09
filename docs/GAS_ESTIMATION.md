# Gas estimation and signing-key exposure (requirement for the shared library, extension, CLI and recovery tool)

Status: **procedure decided by the maintainer (2026-12-06), updated for the revised D2 and the validation/execution split of retirement (2026-12-07).** The constants and tests exist (`@bunker/core` `gas.ts`, and `@bunker/core/native` for the combined implementation), and **the wallet code that applies them exists** (`packages/wallet/src/estimate/*`, called by `prepare()`; section 9 describes it): the conservative `verificationGasLimit` bound (never lowered by an estimate), the `preVerificationGas` bound, `callGasLimit` simulation with fallbacks and `NeedExplicitGas`, the fee policy, the outer `handleOps` gas bound, a bundler estimate that may only raise limits and accepts only an ephemeral dummy signature (`dummy.ts`, `bundler.ts`; an import-graph test keeps `estimate/` away from signers, the journal and signing), and a mandatory gas schedule (CLI `schedule` setting, extension `schedule` config; there is no default and no chain-to-schedule table: the user or configuration names it). The CLI, the extension and `bunker-recover` use this code. **Still only a documented procedure, not wallet code:** the optional local state-override simulation and the twin-account simulation of section 4 (implemented in `tests/bundler` only), automatic selection of the schedule for a chain, L2 data-fee modelling, and any validation of the outer-gas bound on the EIP-8037 schedule.
Evidence: `[auto]` automated tests against a real bundler (Rundler v0.11.0, `BUNDLER_VALIDATION.md`) and the wallet e2e (`tests/wallet`) on a local geth chain; the wallet's direct-submission outer-gas bound was also used in physical CLI runs on a Trezor Model T and a Ledger Nano S+ (`[device]`, user-performed, `docs/evidence/2026-12-09-physical-ledger-trezor/`), which show that real devices work with it, not that the bounds are tight. Nothing here was measured on a public network.

## 1. The requirement (unchanged)

**A signature from a currently authorised bunker key must never be sent to a remote RPC endpoint or bundler for gas estimation.** A signature discloses the signer's public key; in bunker mode that starts the key's exposure window. The signed digest also commits to the gas limits, so changing any gas value after estimation needs another signature.

Therefore: **finish gas estimation, fee selection and transaction construction first, then ask the real signer to sign exactly once.** After the signature exists, follow the pending-key-exposure workflow. Never loop "sign, estimate, adjust, re-sign". **A rejected submission that contained a real signature counts as a signing-key exposure event** (a bundler that refuses the operation, for example for insufficient verification gas, has already seen its signer).

## 2. Default strategy (conservative bounds; no estimation machinery required)

| Field | Default source | Notes |
|---|---|---|
| `verificationGasLimit` | **fixed conservative bound** for the account implementation (`minimal` or `native`), the **gas schedule** and whether the first operation deploys the account (`verificationGasBound({implementation, schedule, counterfactual})` in `@bunker/core`, `nativeVerificationGasBound({schedule, counterfactual})` for the combined implementation; the implementation and schedule are **required**, unknown or unmeasured cases throw). It does **not** depend on how many keys the operation retires: validation always performs the same two writes and retirement runs in execution. Prague schedule: deployed `120,000`, first operation with `initCode` `400,000`; EIP-8037 schedule: deployed `400,000`, first operation with `initCode` `1,250,000`. Same numbers for both implementations (their ERC-4337 paths measured within ~100 gas of each other); each is validated against its own measurements. A bundler estimate may **raise** it, never lower it |
| `callGasLimit`, `preVerificationGas` | bundler `eth_estimateUserOperationGas` with a **structured dummy signature** of the final shape: a plain 65-byte signature (`v` 27/28) from a throw-away key over the real digest; the real `callData` (with the real replacement signer and the real `calls`, including any `retireKeys` call) is already final, so the size-dependent `preVerificationGas` is right. Rotation parameters are in `callData`, hence **in the signed digest**: they must be fixed before estimating. **Retirement cost belongs here:** a recovery operation retiring k never-used keys needs a `callGasLimit` that grows by about 27k per key (section 3), so the recovery tool must allocate it generously | `preVerificationGas` depends on the exact calldata bytes; add headroom |
| fees | provider suggestion with headroom | part of the signed digest; cannot change after signing |

**The CLI and the static recovery tool remain usable without a bundler, a local full node or an RPC provider that supports state overrides:** with only a node that accepts `eth_sendRawTransaction`/direct `handleOps`, they use the bound for `verificationGasLimit` and caller-supplied generous values for the other fields.

## 3. What was measured (this repository's account; local EVM; Rundler v0.11.0; EntryPoint v0.9.0)

True minimum `verificationGasLimit` (binary search with a real signature, software test keys, local re-signing at every probe, **only ever done for test keys**; Prague schedule, 100-gas resolution) versus the bound and the bundler's own estimate (reports `tests/bundler/reports/`, scenarios S8a to S8d):

| | True minimum (minimal / native) | Conservative bound | Bound / minimum | Bundler estimate (minimal / native) | Bundler estimate as the limit |
|---|---|---|---|---|---|
| Deployed account | 74,649 / 74,740 | 120,000 | 1.61 | 85,948 / 85,966 | accepted, included, executed |
| First operation with `initCode` (twin simulation) | 256,398 / 256,488 | 400,000 | 1.56 | not measured | not measured |

**The Rundler estimate is above the true minimum** (by about 11.3k) for this account and bundler version: there is no undercount. This is a factual observation, not a guarantee: the conservative bound stays the default, it is implementation-specific, and an estimate may raise the limit but never lower it. The reason the estimate lies above the minimum was not investigated. The true minimum is the same with or without retirement in the operation, because retirement happens in execution (on the EIP-8037 client the minimum was unchanged for a recovery operation retiring four keys). The bounds are asserted to stay ≥ 1.4 × the committed measurements by `packages/core/test/gas.test.ts` (data in `test/vectors/gas-measurements.json`), and operations built from the bound are accepted, included and executed by the real bundler (`tests/bundler`, scenarios S8b and S8d).

**Retirement: `callGasLimit`.** Recovery operation by the emergency key, `retireKeys` of k never-used keys in execution; `callGasLimit` is the Rundler estimate (minimal; native is +25 gas each) and `handleOps` gas is measured by Foundry (regular schedule, `GAS_BENCHMARKS.md`) and, in the last column, taken from the bundler run:

| k | Rundler `callGasLimit` estimate | `handleOps` gas (Foundry) | actual gas used (Rundler run) |
|---|---|---|---|
| 1 | 36,367 | 150,030 | 151,093 |
| 2 | 63,477 | 174,278 | 175,551 |
| 4 | 117,697 | 222,671 | 224,366 |
| 8 | 226,135 | 319,499 | 322,037 |
| 16 | 443,017 | 513,191 | 522,825 |

All five operations were included and executed successfully with `verificationGasLimit = 120,000`. Each never-used key costs about 27k of `callGasLimit` (a new storage slot, the event and the loop), about 24.2k in `handleOps` gas. A recovery whose `callGasLimit` is too small still rotates the emergency key during validation and fails in execution without retiring anything (scenario S6b): verify the key states after inclusion (see the recovery workflow in the threat model), and retry with the replacement signer.

### What the earlier revision observed (superseded), and why it no longer applies

In the earlier revision the retire list was in `callData` and was validated, so validation wrote one slot per retired key on the success path only. Rundler's estimator (like any built the same way) binary-searches `verificationGasLimit` by **rewriting `accountGasLimits` and the fee fields for every probe** (`VerificationGasEstimationHelper._setVerificationGas`, read in the v0.11.0 source). That changes the `userOpHash`, so **every signature, valid or not, fails** during estimation and the account takes its failure path. With the old design that path was much cheaper than the success path and the estimate undercounted by up to ≈ 87k for four retire entries (operations built from it were rejected with `AA26`/`AA23`). That was a mismatch in an unwritten ERC-4337 convention, not an account compliance problem, and the account's "failed authentication is read-only" requirement (`FORMAL_VERIFICATION_PLAN.md` P9a) was not weakened to hide it. With retirement moved to execution, validation costs a fixed two writes, and the difference between the paths (~28k) no longer produces an undercount in the measured estimate. Do not rely on that for other bundlers.

## 4. Optional mechanisms (testing, benchmarking, and users who want tighter limits): not required by normal wallet operation

* **Local simulation with a throw-away dummy key and a state override** (binary search over `EntryPoint.handleOps` via `eth_call` against a node the wallet controls; the dummy key is made active by a `stateDiff` on the account's `keys` mapping; every probe is re-signed with the dummy key). Measured: identical to the true minimum (74,649 / 74,740) within the 100-gas search resolution. Implemented in `tests/bundler` only.
* **Twin account for the counterfactual case:** a state override cannot be placed on an address that is created in the same call (storage collision on `CREATE2`), so simulate a twin account (same factory, same emergency key, the dummy key as initial rotating key, a balance override). **A twin measures deployment and validation costs. It does NOT prove that the application call succeeds from the real account:** application contracts can depend on the sender address, its assets, permissions, allowances or existing positions. Never treat a successful twin execution as evidence that the real account's call will succeed; `callGasLimit` for the real call comes from the real account's context (simulation with the real sender address and a dummy signature, which uses no real signature) or an explicit generous bound.
* These need an RPC that supports `eth_call` state overrides and reveal the account address and the operation shape to that provider (not any key); prefer your own node.

## 5. Bounds are per implementation and gas schedule: document, test, re-evaluate

* **Per implementation:** the minimal and the combined implementation each have their own measured table, committed as `packages/core/test/vectors/gas-measurements.json` and `.../native/gas-measurements.json`; any change of the contracts, the library code, or the compiler settings needs a re-measurement. Deployed code hashes are in `DEPLOYMENT.md`.
* **Per gas schedule, with a measured example of why:** on a client with **EIP-8037 state-gas accounting** (reth `bogota-devnet-2`, `tests/native/test/measure-4337-gas.mjs`) every new storage slot costs **97,920 state gas** that, for an ERC-4337 operation, is drawn from the operation's own gas. The measured true minimum `verificationGasLimit` of the *same* account is:

| | Prague schedule (geth) | EIP-8037 schedule (reth devnet) | EIP-8037 bound | Prague bound on the EIP-8037 chain |
|---|---|---|---|---|
| Deployed account | 74,649 | 269,652 | 400,000 | 120,000 (**too small**) |
| First operation with `initCode` | 256,398 | 884,296 (minimal) / 885,026 (native) | 1,250,000 | 400,000 (too small) |

  Both implementations measured identically for the deployed account at the 1,000-gas resolution of this client; the minimum is unchanged for a recovery operation retiring four keys in execution. The cost of retirement natively is state gas in the execution (`GAS_BENCHMARKS.md` and `docs/native/NATIVE_FEASIBILITY.md`). Deploying the implementation itself costs 13,062,409 (minimal, 8,247 B) and 27,199,404 (combined, 17,158 B) gas on that client because code deposit is state gas (≈ 1,530 per byte), versus 1.89M and 3.87M on the regular schedule (`GAS_BENCHMARKS.md`; `tests/native/reports/gas-eip8037-2026-12-07T05-48-35-598Z.json`).
  The Prague-schedule bound would make **every** ERC-4337 operation fail on an EIP-8037 chain; the unit test asserts this. This is the "re-evaluate after protocol gas repricing" case, observed rather than hypothetical. A wallet must know which schedule a chain uses (a maintained chain→schedule table; an unknown chain is refused, or the user must pick a schedule explicitly) and must not apply constants to a chain or implementation they were not validated for. 
* **Re-evaluate** for chains with different storage pricing (L2s), after relevant protocol repricing (EIP-8037 and its successors) and when supporting any new chain.
* **Test:** `packages/core/test/gas.test.ts` (bounds ≥ 1.4 × committed measurements for both schedules, deployed and counterfactual, the Prague bound is shown insufficient on EIP-8037, implementation and schedule mandatory, estimates never lower a bound; the native tests do the same for the combined implementation), the bundler scenarios (Prague), the native-client run N10 (an ERC-4337 rotation using the EIP-8037 bound is accepted and included on the EIP-8141 client), and re-running the two measurement scripts for any new implementation, chain or schedule.

## 6. Distinctions that must be kept in reports and UI

Local EVM simulation (Foundry, geth `eth_call`): measured here. Bundler estimate: observed above the true minimum for this account in one bundler version, but never the sole source and never a reason to lower a bound. Real network measurement: none yet.

## 7. Assumptions and residual risks

State can change between preparation and inclusion: gas margins cover drift in gas, not a change of authority (if the key set changed, validation fails regardless of gas). A bundler's mempool, reputation and throttling rules were not stressed. A different bundler (Alto, the reference bundler) may estimate differently; the default procedure does not depend on any estimate for `verificationGasLimit`. Larger limits raise the prefund the account must hold (`(vgl + cgl + pvg) × maxFee`).

## 8. For each component

| Component | Must |
|---|---|
| Shared library | `prepareOperation()` returns an unsigned operation using `verificationGasBound` (never lowered by an estimate), refuses to call a signer before the operation is final, and exposes no API that sends a signature for estimation |
| CLI | same; works without a bundler or state-override RPC; prints the chosen limits and the prefund requirement |
| Browser extension | same, in the background page; sign only after the final check; show if a bundler estimate was used for the other fields |
| Recovery tool | static, offline-capable; uses the bound for `verificationGasLimit` and a generous `callGasLimit` sized for the largest retirement list selected up front (about 27k per never-used key); caller-supplied fees |

## 9. As implemented in `@bunker/wallet` (decisions U3, U4, U6, 2026-12-07)

Flow: **Prepare → Estimate → Review → Sign → Submit.** Everything needed is established before the real signature exists; after signing the operation is submitted promptly.

* **No remote request ever carries a real signature except the submission itself** (`eth_sendUserOperation` or the outer `handleOps` transaction). There is no pre-send simulation with the real signature, not even against the endpoint that will receive the operation: a bundler validates it inside `eth_sendUserOperation`; direct submission uses the limits computed before signing. A rejected submission is still treated as a potential exposure event. A *local* simulation with the real signature that discloses nothing is allowed. The `estimate/` module takes no signer and no signature; its remote transport accepts only an `EstimationUserOp` whose signature recovers to an ephemeral key registered in the process (allow-list); tests prove a real signature is refused before any network I/O. These are safeguards against implementation mistakes, not an isolation boundary.
* `verificationGasLimit`: the per-implementation, per-schedule bound (never lowered). `preVerificationGas`: 21,000 + calldata of `handleOps` with a worst-case 65-byte signature + 30,000 per-operation overhead (not modelled: L2 data fees; use a bundler estimate there). `callGasLimit`: (1) `eth_estimateGas` of the execution call from the EntryPoint with the post-rotation key states set by state override, margin 30 % + 20,000; (2) the same without the override; (3) inner calls simulated one by one (**not equivalent** to the full execution when calls depend on state changes of earlier calls; self-calls cannot be simulated this way) or an explicit user-supplied limit (`NeedExplicitGas`). An optional bundler estimate with a dummy signature can only **raise** these. No bundler or state-override RPC is required for direct submission or recovery.
* **Fees** (U3): default `maxFeePerGas = 2 × baseFee + maxPriorityFeePerGas`, multiplier, tip, floor and cap configurable per chain (`FeePolicy`); bundlers enforce their own minimum tip (Rundler required ≥ 0.05 gwei, so the geth dev-chain tests configure 1 gwei: a per-chain setting, not a library constant). The review shows the maximum potential fee `(verification + call + preVerification gas) × maxFeePerGas` and checks it against the EntryPoint deposit plus the account balance before signing.
* **Outer `handleOps` gas limit** (direct submission), computed before signing: `(21,000 + calldata gas with a worst-case signature) + (verificationGasLimit + callGasLimit + 10,000) × 64/63 + 120,000 EntryPoint overhead`, + 5 %, and never below the EIP-7623 floor. The 64/63 term is EIP-150 (a call forwards at most 63/64 of the remaining gas; the EntryPoint requires `gasleft()·63/64 ≥ callGasLimit + 10,000`). **Validated against the real EntryPoint v0.9.0 on a Prague-schedule geth chain only** (`tests/wallet` W8: with a call that burns its whole 400,000 `callGasLimit` the real minimum was 537,116 and the bound 719,641, ratio 1.34; a limit of verification + call gas alone fails). It refuses other gas schedules (`NeedExplicitGas`): on an EIP-8037 chain state gas changes the accounting and the bound is `[none]` there. Not exact and not meant to be; no fallback to `eth_estimateGas` with the real signature.
