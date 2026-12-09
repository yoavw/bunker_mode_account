# Gas benchmarks (full account, real EntryPoint v0.9.0)

Measured with Foundry in **isolate mode** (`FOUNDRY_PROFILE=bench forge test --match-contract GasTest -vv`; both `SimpleBunkerModeAccountGasTest` and `NativeBunkerModeAccountGasTest`), where every top-level call is its own transaction so storage pricing is realistic
(inside one ordinary Foundry test everything is a single transaction and storage writes are drastically under-priced). Gas is `gasTotalUsed` of the whole `handleOps` transaction (includes the 21,000 intrinsic and calldata cost), for a 1-wei ETH transfer, `solc 0.8.28`, `via_ir`, optimizer 1,000,000 runs,
EntryPoint v0.9.0 as compiled from the pinned submodule. The call target and the bundler beneficiary exist beforehand so no operation pays the 25,000 new-account surcharge. **These are local EVM-simulation figures:** not mainnet measurements, not L2 costs (calldata pricing differs), not a bundler's gas estimate.
**Baseline = the unmodified account-abstraction v0.9.0 `SimpleAccount`** behind an ERC-1967 proxy, owner signs the `userOpHash`.

## Current code (`rotateAndExecute(next, calls)` + self-only `retireKeys`), regular gas schedule

Minimal implementation; the combined (native-capable, optional) implementation was measured by the same suite and is within about 100 gas of these figures. **Figures in this section were measured before the `_replacementOf` decoder change; the final section of this file gives that change's re-measured values (about +3 gas for validation and for `handleOps` rotation). Recovery, deployment-through-`initCode` and calldata rows were not re-measured after it.**

| Operation | Minimal (`handleOps` gas) | vs. SimpleAccount baseline |
|---|---|---|
| Baseline: `SimpleAccount`, first op / second op | 103,038 / 85,950 | |
| **Normal rotation, first op / second op (same account)** | **133,348 / 116,277** | +30,310 / +30,327 |
| First op deploys the account through `initCode` (factory + proxy) + rotation | 290,773 | |
| Recovery, `retireKeys` of k never-used keys in execution, k = 1 | 150,030 | |
| k = 2 / 4 | 174,278 / 222,671 | |
| k = 8 / 16 | 319,499 / 513,191 | |

Retirement costs about 24.2k gas per never-used key (one 0→2 storage write plus an event) and is paid by `callGasLimit`, not by validation.

Validation only (`validateUserOp` called directly as the EntryPoint):

| | Minimal |
|---|---|
| successful rotation, typed / `personal_sign` | 66,035 / 66,041 |
| well-formed operation signed by an unauthorised key (no writes) | 38,287 |

The two signature types cost the same (the only difference is one `keccak256` of 64 bytes). Validation performs exactly two storage writes (1→2 for the signer, 0→1 for the replacement) whatever the operation retires afterwards. **Consequence for estimation:** the failure path stops before the storage writes, so a dummy/unauthorised signature sees about 28k less validation gas than a successful rotation; see `GAS_ESTIMATION.md` for the bounds that are actually used and for what the real bundler reported.

Calldata (`handleOps` with one operation, ABI-encoded): `SimpleAccount` 804 bytes; bunker rotation **932**; recovery retiring four keys **1,156**. Deployment (regular schedule): minimal implementation **1,887,807** gas (8,247 bytes of runtime code); combined implementation **3,866,202** gas (17,158 bytes; includes deploying the Yul helper). On an EIP-8037 chain code deposit is priced as state gas (≈ 1,530 per byte): see `GAS_ESTIMATION.md` and `docs/native/NATIVE_FEASIBILITY.md`.

What the rotation overhead consists of (approximate): `ecrecover` ≈ 3.3k (plus `keccak256` for the `personal_sign` type), a structure check that reads one `callData` word, one clean 1→2 write (≈ 5k), one 0→1 write (≈ 22k), events, EntryPoint bookkeeping.

## Earlier design versus the current design (minimal, regular schedule)

| | Earlier design (retire list in `callData`, validated during validation) | Current design (retirement in execution) |
|---|---|---|
| Rotation, first / second op | 135,130 / 118,050 (typed; second op `personal_sign`) | 133,348 / 116,277 |
| Overhead vs. `SimpleAccount` | +32,092 / +32,100 | +30,310 / +30,327 |
| `validateUserOp`, rotation typed / `personal_sign` | 67,252 / 67,258 | 66,035 / 66,041 |
| `validateUserOp`, unauthorised key | 39,407 | 38,287 |
| Recovery retiring 1 key (`handleOps`) | 159,519 | 150,030 |
| Recovery retiring 4 keys (`handleOps`) | 233,669 | 222,671 |
| Validation, recovery with 4 retired | 165,643 | not applicable (retirement is in execution; validation as for a rotation) |
| First op deploys the account | 292,399 | 290,773 |
| Calldata, rotation / recovery with 4 | 996 / 1,124 | 932 / 1,156 |
| Runtime code, minimal / combined | 8,950 / 18,453 bytes | 8,247 / 17,158 bytes (8,312 / 17,223 after `addKeys`, see below) |
| Deployment gas, minimal / combined | 2,040,524 / 4,147,080 | 1,887,807 / 3,866,202 (1,901,869 / 3,880,219 after `addKeys`) |
| Production source (non-blank, non-comment Solidity lines), minimal / combined | 178 / 421 | 169 / 400 |

(The recovery calldata is larger because the retired addresses now travel in the `calls` array as an encoded `retireKeys` call.)

## Withdrawn designs (earlier private development snapshots, same harness; for the report in `SIMPLIFICATION_REPORT.md`)

| Operation | ERC-4337-only, readable-message design (withdrawn) | Combined with native, readable-message design (withdrawn) |
|---|---|---|
| Normal rotation, first / second op | 136,862 / 119,774 | 137,061 / 119,973 |
| Recovery, 1 / 4 retired | 162,294 / 238,707 | 162,521 / 239,015 |
| First op deploys the account | 294,039 | 294,393 |
| `validateUserOp`, rotation / unauthorised / empty signature | 70,778 / 42,735 / 29,672 | 70,933 / 42,860 / 29,666 |
| `handleOps` calldata, no retire / 4 retired | 804 / 900 | 804 / 900 |
| Deployment gas of the implementation; runtime code | 2,250,516; 9,932 B | 4,468,120; 20,033 B |

## Not measured

Cold-account access in real blocks, L2 data costs, bundler gas-estimate behaviour (`BUNDLER_VALIDATION.md` has the run), gas under the paymaster flow. The optional EIP-8141 paths are measured on one client only and are described in `docs/native/NATIVE_FEASIBILITY.md`; they are not part of the tables above.

## Estimation versus benchmarks (kept apart)

* Everything above is **local EVM simulation** (Foundry, isolate mode).
* `BUNDLER_VALIDATION.md` and `GAS_ESTIMATION.md` add **bundler-reported estimates and local `eth_call` simulation on a geth dev chain** and the conservative per-implementation `verificationGasLimit` bounds.
* **Real network measurements: none.** Nothing has been deployed to a public network; public-network gas, calldata pricing on L2s and real bundler fee behaviour are untested.


## Addendum: `addKeys` (2026-12-07, D11)

Runtime 8,312 B (minimal, +65) and 17,223 B (combined); implementation deployment gas 1,901,869 and 3,880,219 (superseded, see the `_replacementOf` note below) (regular schedule, `FOUNDRY_PROFILE=bench`). Mandatory-rotation path unchanged: `validateUserOp` 66,035 / 66,041 (personal_sign); `handleOps` rotation 133,348 / 116,277; recovery with `retireKeys` k = 1/2/4/8/16: 150,052 / 174,300 / 222,693 / 319,521 / 513,213 (+22 gas each: one more selector in the dispatch). `addKeys` writes one new storage slot and emits one event per added key (cost not separately benchmarked; it is charged as call gas, not verification gas). The EIP-8037 and Rundler figures above were not re-derived for the +65 bytes (code-deposit state gas for the larger implementation is a one-time deployment cost); Rundler scenarios S9a–S9c exercise `addKeys` and independent nonce lanes.

## `_replacementOf` simplification (2026-12-08)
The replacement-signer word is now decoded with the standard `abi.decode(d[4:36], (address))` instead of a manual `word >> 160` check. Measured with the actual compiler settings (solc 0.8.28, via_ir, 1,000,000 runs): runtime 8,312 → **8,332 B** (minimal, +20) and 17,223 → **17,221 B** (combined, −2); deployment gas 1,901,869 → 1,906,184 and 3,880,219 → 3,879,811; `validateUserOp` successful rotation 66,035 → **66,038** (typed) and 66,041 → 66,044 (`personal_sign`); unauthorised signature 38,287 → 38,290; handleOps rotation 133,348 / 116,277 → 133,351 / 116,280. The optimized IR shows no new memory allocation (`mstore(64`: 3 and `mload(64)`: 30 before and after; the decoder reuses the existing `abi_decode_address` function). Behaviour: a dirty address word now reverts with the ABI decoder's plain revert (no return data) instead of `MalformedOperation()`; selector and length checks unchanged.
