# Simplification report: before and after the D2 revision and the validation/execution split (2026-12-07)

"Before" = the checkpoint commits that preserve the earlier work: ERC-4337-only and combined implementations as they were in earlier private development snapshots (not available as public commits) (readable `personal_sign` message, custom signature field, `BunkerAccountBase`, `ReadableMessage`, `BunkerSignature`, `BunkerNative`).
"After" = the final tree of 2026-12-07 (second revision: additional retirement moved out of validation into the self-only `retireKeys`; the intermediate state after the first revision is given in §1b). The current tree: `SimpleBunkerModeAccount` (minimal ERC-4337) and `NativeBunkerModeAccount` (the "combined" implementation: optional, experimental EIP-8141 support, extends the minimal account). All numbers were measured with the same harnesses (`scripts`, `FOUNDRY_PROFILE=bench`, `forge build --sizes`); "non-comment lines" counts non-blank, non-comment lines of production Solidity under `contracts/src` (the Yul helper is counted separately).

## 1. Summary table

| Metric | ERC-4337-only: before | ERC-4337-only: after (final) | Combined: before | Combined: after (final) |
|---|---|---|---|---|
| Production source, non-comment lines (Solidity, incl. factory) | 371 | **175** (−53 %) | 650 | **406** (−37 %) |
| of which custom assembly lines | 57 (54 in `ReadableMessage`, 3 slot accessor) | **3** (ERC-7201 slot accessor) | 60 | **6** (+ the 26-line Yul helper, first-party, unchanged) |
| Deployed runtime bytecode | 9,932 B | **8,312 B** (−16.3 %) | 20,033 B | **17,223 B** (−14.0 %) |
| Deployment gas, implementation (regular schedule) | 2,250,516 | **1,901,869** (−15.5 %) | 4,468,120 | **3,880,219** (−13.2 %) |
| `validateUserOp`, successful rotation (typed) | 70,778 | **66,035** | 70,933 | **66,119** |
| `handleOps`, normal rotation, first op | 136,862 | **133,348** | 137,061 | **133,432** |
| `handleOps`, recovery retiring 4 never-used keys (before: in validation; after: `retireKeys` in execution) | 238,707 | **222,671** | 239,015 | **222,777** |
| `handleOps` calldata, one op: rotation / recovery retiring 4 keys | 804 / 900 B | **932 / 1,156 B** | 804 / 900 B | **932 / 1,156 B** |
| `verificationGasLimit` depends on the retire count | yes (`base + n·step`) | **no** (single bound per implementation, schedule, counterfactual) | yes | **no** |
| Native rotation-frame calldata / state-gas bound / exec bound | n/a | n/a | 4 + 32·(4+n) B / (1+n)·97,920 / 250,000 + 40,000·n | **68 B (fixed) / 97,920 / 100,000** (measured 35,022 gas) |
| Native VERIFY (no application frames) / per application frame; supported limits | n/a | n/a | 52,540 / ≈ 7.6k; 3 frames, 4,096 B | **47,469 / ≈ 8.0k–8.1k; 4 frames, 4,096 B** (limits unchanged by decision; the re-derived formula would admit more, see `docs/native/NATIVE_FEASIBILITY.md` §4) |
| External dependencies (imported) | account-abstraction (`BaseAccount`, `Helpers`), OpenZeppelin (`Initializable`, `UUPSUpgradeable`, `ERC1967Proxy`, `Create2`, `IERC1271`) | + account-abstraction `TokenCallbackHandler` (SimpleAccount parity), OpenZeppelin `ECDSA`, `MessageHashUtils` | same + custom Yul helper | + OpenZeppelin `EIP712` (native only) |
| First-party libraries | `ReadableMessage`, `BunkerSignature` | none | + `NativeFrames`, `FrameHelperCode` | `NativeFrames` (typed struct hash + layout), `FrameHelperCode` |

Source-line and gas figures in this report are those measured on 2026-12-07/08 and were not all re-measured afterwards (see `GAS_BENCHMARKS.md` for the re-measured `_replacementOf` values). Gas figures are the regular (Prague-like) schedule on the EVM simulator (`FOUNDRY_PROFILE=bench`); the EIP-8037 schedule is separate (`GAS_ESTIMATION.md`). Calldata grows because the replacement signer now travels in `callData` (committed by the standard hash) rather than in the signature field; the old 85-byte signature field was hidden by ABI padding. The recovery cost moved from validation to execution (≈ 24k gas per never-used key) and is no longer part of `verificationGasLimit`.

**Addendum, 2026-12-07 (D11):** the self-only `addKeys(address[])` (0 → 1, shared `_authorizeKeys` with `initialize`) adds 6 non-comment lines and 65 bytes of runtime code to the minimal account (8,247 → 8,312 B) and the same to the combined one (17,158 → 17,223 B); deployment gas 1,887,807 → 1,901,869 (minimal) and 3,866,202 → 3,880,219 (combined). The mandatory-rotation path is unchanged (`validateUserOp` 66,035; `handleOps` rotation 133,348 / 116,277). The rows above for source lines, runtime bytes and deployment gas are the post-`addKeys` values; the other rows were unchanged by it. `InvalidInitialKey` is now `InvalidKey`.

### 1b. Intermediate state (after the first revision, before the validation/execution split)

Minimal: 178 lines, 8,950 B, 2,040,524 gas deployment, `validateUserOp` 67,252, `handleOps` rotation 135,130 / recovery(4) 233,669, calldata 996 / 1,124 B. Combined: 421 lines, 18,453 B, 4,147,080 gas, 67,330 / 135,342 / 233,881. The split removed another 9 lines of the minimal account, 701 bytes of runtime code, the dynamic-array decoding and memory allocation from validation, the four-entry bound and the canonical-layout rule, and 21 lines from the native extension.

### 1c. Concise comparison with `SimpleAccount` (v0.9.0)

`SimpleAccount` is 73 non-comment lines with one `owner`. The minimal bunker account is about 140 (+67; a simple recount of the current source gives 141, the table above gives the figures counted on 2026-12-07) and its differences are enumerated in `SIMPLEACCOUNT_DIFF.md`: key-state mapping in namespaced storage (+ initializer loop), `rotateAndExecute` + selector/clean-word check, `_recover` (two signature types), a two-write rotation, `retireKeys`, `addSignedHash`/`isValidSignature`, self-only `_requireForExecute`; no `owner`, no direct execution by any key, `withdrawDepositTo` removed.

## 2. Security-sensitive entry points

| | Before (4337-only) | After (4337-only) | Combined adds |
|---|---|---|---|
| validation | `validateUserOp` (EntryPoint) | `validateUserOp` (EntryPoint) | `verifyNativeV1` (only from `0xaa`, frame 0) |
| execution | `execute`, `executeBatch` (EntryPoint only; any calldata, no rotation requirement) | `rotateAndExecute` (EntryPoint); `execute`, `executeBatch` (account itself only) | `rotateNativeV1` (account itself, frame-1 context only) |
| configuration | `setImplementation`, `addSignedHash` (self), `upgradeToAndCall` (self) | `addSignedHash`, `retireKeys`, `upgradeToAndCall` (self; the account-configuration set, all through an ordinary authenticated execution) | `retireKeys` is shared, not duplicated |
| other state-changing | `initialize` (once) | `initialize` (once) | |
| open | `receive`, `addDeposit` | `receive`, `addDeposit`, token callbacks (pure) | `eip712Domain` (view) |

Removed: `setImplementation` (standard `upgradeToAndCall` already exists), the readable-message and signature-field parsers (a whole class of parsing/formatting bugs), and every function that accepted a key's direct authority.

## 3. What was deleted, what was added

Deleted: `ReadableMessage.sol` (245 lines, 54 lines of assembly), `BunkerSignature.sol`, `BunkerAccountBase.sol` (an abstract layer that existed only to separate pending decisions; merged into the account), the custom frames digest and native readable message, the `setImplementation` wrapper, the hand-rolled `onlySelf` modifier, the `implementation()` view (read ERC-1967 slot).
Added: ~12 lines in the account to read the replacement signer from `callData`, one execution entry point and the 9-line `retireKeys`; OpenZeppelin `ECDSA`/`MessageHashUtils` calls replace 60+ lines of recovery and parsing; `TokenCallbackHandler` (inherited, SimpleAccount parity).

## 4. The six further simplification proposals: maintainer decisions (2026-12-07)

| # | Proposal | Decision | Result |
|---|---|---|---|
| P1 | Revert (custom error) on malformed structure instead of `SIG_VALIDATION_FAILED` | **Approved and applied** | `MalformedOperation()` for wrong selector / truncated head / dirty address word; invalid signature and ineligible signer/replacement still return `SIG_VALIDATION_FAILED`; no state change either way; gas estimation with a well-formed dummy operation unchanged |
| P2 | Drop `TokenCallbackHandler` | **Rejected (kept)** | SimpleAccount functionality; safe NFT transfers |
| P3 | Drop `addDeposit`/`getDeposit` | **Rejected (kept)** | SimpleAccount functionality; tooling interoperability |
| P4 | Drop the events | **Rejected (kept)** | efficient signing-authority discovery, monitoring, independent recovery tooling |
| P5 | Replace OpenZeppelin `EIP712` in the native extension | **Rejected (kept)** | no custom replacement of established primitives to save bytecode |
| P6 | Reduce the native layout checks | **Rejected as a goal; the retire-related checks disappeared by themselves** | the checks that enforce the agreed properties and resource bounds stay; code 14 (retire bound), the retire-length arithmetic of code 13 and the `n`-dependent bounds are gone with the retire list; unconditional rotation is untouched |

Further decision of the same day: **storage stays ERC-7201 namespaced** (`docs/STORAGE_LAYOUT.md`) although a plain low-slot mapping would be a few lines shorter, because a future unrelated implementation behind the same address could interpret low slots as its own owner mapping (a retired key, value 2, could then look like an owner).
