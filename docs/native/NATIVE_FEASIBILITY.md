# EIP-8141 native-client feasibility results

Status: **protocol-semantic facts and implementation tests observed on ONE real EIP-8141 client at ONE protocol revision** (reth `bogota-devnet-2`, commit `9886f25`, EIP-8141 `f1bcca1b`). Sections 1–2 are the minimal-mechanism facts (F0–F8, probe contracts); section 3 are the tests of the **real accounts** after the D2' revision (EIP-712 authentication with Safe-style signature types, rotation parameters in `callData`, native code in a separate optional extension): the **combined** (optional native) implementation (`NativeBunkerModeAccount`) and the **minimal** ERC-4337-only implementation (`SimpleBunkerModeAccount`) on the same EIP-8141-enabled client; section 4 derives the supported limits. **Nothing here is formal verification, an audit, a second-client result, a hardware end-to-end test, or a claim of compatibility with the final EIP-8141.** Reproduce: `tests/native/README.md`.

**Scope: what exists and what does not.** *Exists:* native **account** support (`NativeBunkerModeAccount`: `verifyNativeV1`, `rotateNativeV1`, EIP-712 frame digest), the pure reference library `@bunker/core/native` (digest, layout rules, bounds) with cross-language vectors, and the client tests below. The native extension is **optional and experimental**: it is tied to one EIP-8141 draft revision and one client, and the ERC-4337 implementation does not depend on it. *Does not exist:* native **wallet** support (`@bunker/wallet`, the CLI and the browser extension are ERC-4337 only and never build, sign, submit or monitor a frame transaction), native support in the independent verifier and in the recovery tool, hardware signing of a native transaction, native counterfactual deployment, a second client.

## Pinned client and protocol revision

| Item | Value |
|---|---|
| Protocol revision | EIP-8141 `f1bcca1b56ee91fe115d2a8d8fd731fd6ca38bb3` (the revision bogota-devnet-2 targets) |
| Client | **reth 2.11.0-dev**, `ethpandaops/reth:bogota-devnet-2`, image `ethpandaops/reth@sha256:dd00cefcf2ed3c3bcc3cc16d955cdfb283d759b9075ef08f2c6d312080228602`, upstream commit `9886f25201af45c6cc157952a7853592acb0f8bc` (paradigmxyz/reth, 2026-12-02, "feat(ef-tests): support Bogota fixtures"), built 2026-12-02 |
| Run mode | `reth node --dev --dev.block-time 1s --chain genesis.json`, chain id 1337, Bogota active from genesis (`bogotaTime: 0`, Amsterdam and Osaka at 0), genesis state as in `tests/native/env/genesis.json` (derived from the bundler genesis plus the fork times) |
| Frame wire format actually used | `0x06 ‖ rlp([chain_id, nonce_keys, nonce, sender, frames, signatures, fees, blob_versioned_hashes])`; `nonce_keys` (EIP-8250) is an **optional list placed between `chain_id` and `nonce`** and present as `[]` in these tests; `frames = [[mode, flags, target, [exec, state], value, data]]`, `fees = [max_fee, max_priority_fee]`; `signatures = []` (our account carries its signature in VERIFY data). Source: `alloy-consensus` `TxEip8141` decode, checked against the node. |
| What this client implements beyond plain `f1bcca1b` | EIP-8250 keyed nonces, an `Assert` frame mode and expiry frames, recent roots; none is used by the account. |

## Observed semantics (all on the pinned client)

| Question | Result | Evidence |
|---|---|---|
| Opcode numbers and `TXPARAM`/`FRAMEPARAM` indices as in `f1bcca1b`? | **Yes.** Probed through the helper inside SENDER frames: `TXPARAM` 0 = type (6), 1 = nonce, 2 = sender, 3 = max priority fee, 4 = max fee, 7 = blob count, 8 = signature hash, 9 = frame count, 10 = current frame index, **11 = signature count (0)**, **12 = state gas left** (the newer draft moves state gas to 0x0B: the client follows `f1bcca1b`); `FRAMEPARAM` 0 = resolved target, 1 = exec limit, 2 = mode, 3 = flags, 4 = data length, 5 = status, 6 = allowed scope, 7 = atomic, 8 = value, 9 = state limit, 10/11 = gas used; `FRAMEDATALOAD` returns the first data word | `tests/native` probe batches (reports) |
| Yul helper argument order correct? | Yes: `verbatim_2i_1o(hex"b3", frame, param)` for `FRAMEPARAM`, `verbatim_2i_1o(hex"b1", offset, frame)` for `FRAMEDATALOAD` (first argument = top of stack) | same |
| **`APPROVE` through VERIFY → proxy → implementation → DELEGATECALL → Yul helper** | **Works.** The transaction was accepted by the node's **public-mempool policy** and included; VERIFY frame status 1, `payer` = the proxy, SENDER frames executed with `msg.sender` = the proxy | F1 |
| What does `APPROVE` exit, and does enclosing code continue? | `APPROVE` exits **only the delegatecall sub-frame**; the enclosing implementation continues executing. A revert in the implementation after the helper returned **discards the approval and makes the transaction invalid** (refused by the pool: `validation prefix execution failed`) | F2 |
| `APPROVE` through a plain `CALL` to the helper (ADDRESS is the helper) | does not approve; refused | F3 |
| Failure after approval | A SENDER frame that reverts: transaction included, VERIFY status 1 / SENDER status 0, payer charged, state of the reverted frame discarded. A SENDER frame that runs out of gas: same | F4, F5 |
| VERIFY without `APPROVE`; SENDER before VERIFY | refused (`validation prefix execution failed` / `unrecognized validation prefix`) | F6, F7 |
| Native opcodes outside a frame transaction **after** activation | `TXPARAM`, `FRAMEPARAM`, `APPROVE` halt: `eth_call` reverts and a mined legacy transaction reverts | F0 |
| Native opcodes **before** activation (geth 1.17.11 Prague, no EIP-8141) | the same opcodes are invalid: reverts (burning the forwarded gas) in `eth_call` and mined transactions; the `msg.sender == 0xaa` gate also reverts for ordinary callers | `test/prefork.mjs` |
| **State gas of a new storage slot** | exactly **97,920 state gas** (64 bytes × CPSB 1,530) plus ≈ 10k execution gas; an overwrite costs ≈ 3.5k execution and **0** state gas | F8 |
| **State-gas shortfall** | a frame whose state limit is one gas below the cost **halts exceptionally and burns (almost) all its execution gas** (196,912 of 200,000): the frame fails, the transaction is still valid and paid | F8 |

## Consequences for the design (see `EIP8141_DESIGN.md`)

* The Yul-helper structure is feasible on a real client; `APPROVE` semantics match the design's assumption, with the important refinement that **code after the helper's `APPROVE` still runs and can still invalidate the transaction by reverting**.
* **The rotation frame's state-gas budget is a hard correctness condition:** the never-used replacement slot costs 97,920 state gas (one slot; the rotation frame has no retire list). Additional retirement is an ordinary application frame calling `retireKeys`, costing n × 97,920 for n never-used keys (measured 97,920 / 391,680 / 1,566,720 for n = 1 / 4 / 16). A shortfall makes the rotation fail while the transaction is still included and paid, **violating the primary invariant**; VERIFY must therefore check the rotation frame's state limit against an analytic bound (`EIP8141_DESIGN.md` §6: state 97,920, execution 100,000).
* `FRAMEPARAM_STATUS`, current-frame index, and the other introspection reads behave as specified.

## 3. Account tests on the pinned client (`tests/native/test/account.mjs`, software keys)

Run on a fresh reth dev chain, `contracts/` built with the shipped limits. Both implementations deployed from their own bytecode behind the same `BunkerAccountFactory` contract (one instance per implementation). All **PASS** (N1–N12, N3b, S1, D1, M1, U1, R1, L1, report `tests/native/reports/native-account-2026-12-07T05-42-20-946Z.json`; reth bogota-devnet-2, commit `9886f25`, revision `f1bcca1b`).

| Test | What it shows (implementation) |
|---|---|
| N1 | Native rotation (VERIFY, SENDER rotation, SENDER application): accepted by the node's public pool, included, rotation applied, application executed, payer = the account (combined) |
| N2, N3, N3b, N4 | Application frame reverts / cannot pay its value / **runs out of gas** / second frame of an atomic batch reverts: **rotation persists**, transaction included and paid (combined) |
| N5 | Recovery with a **dedicated retirement frame** (ordinary non-atomic application frame calling `retireKeys`) for n = 1 / 4 / 16 never-used keys: the rotation frame stays within its bounds (execution 35,022, state 97,920); the retirement frame's state gas is exactly n × 97,920 (97,920 / 391,680 / 1,566,720), execution gas 15,103 / 57,412 / 226,648; all requested addresses verified in state 2 (combined) |
| N12 | A retirement frame inside a **failing atomic batch** is rolled back, the rotation persists (included and paid); the retry by the replacement signer retires the keys; key states verified at each step (combined) |
| N6 | Rotation frame state limit one gas below the bound is refused before inclusion; exactly the bound works (combined) |
| N7, N7b | Every tampered committed field, order or count is refused, keys unchanged; null vs explicit VERIFY target is one authenticated transaction (combined) |
| N8 | Unsupported layouts/fields refused, including `MAX_APP_FRAMES + 1` application frames, 10 frames, `MAX_APP_DATA_BYTES + 1` bytes and an unknown signer (combined) |
| N9 | Unauthorised native invocation refused: ordinary call; call from the account without a frame tx; `verifyNativeV1` from `0xaa` without a frame tx; a rotation call from application frame 2 (combined) |
| N10, N11 | ERC-4337 `handleOps` works on the EIP-8141 client (rotation parameters in `callData`, `verificationGasLimit` from the library's conservative bound); **alternating** ERC-4337 typed, native typed, ERC-4337 personal_sign, native personal_sign on ONE account without changing implementation or key storage (combined) |
| S1 | Native signature types: `v` 27/28 (typed) and `v` 31/32 (`personal_sign`) both included; every other `v` (0, 1, 29, 30, 33, 35) and a typed signature relabelled `v + 4` refused (combined) |
| D1 | Domain separation on the real client: a valid ERC-4337 signature of an operation of this account does not authenticate a frame transaction; the native signature does not authenticate a UserOperation (`AA24`) (combined) |
| M1 | **Minimal** implementation on the EIP-8141 client: ERC-4337 works (typed and personal_sign); `verifyNativeV1`, `rotateNativeV1` and `eip712Domain` revert with **empty** revert data; neither selector occurs in the runtime code; a frame transaction for the account is refused |
| U1 | **Upgrade minimal → combined → minimal at the same address** through authenticated operations (an ERC-4337 operation and a real frame transaction whose application frame calls `upgradeToAndCall`): key states, a retired never-used key and a registered ERC-1271 hash preserved; native rotation works while combined (typed and personal_sign); the native entry points are absent again afterwards; ERC-4337 works on the final minimal implementation |
| R1 | **Unconditional rotation:** 20 included transactions (application revert, out of gas, failed atomic batch, unpayable value, no application frame; typed and personal_sign): in every one the signing key is retired, the replacement authorised, rotation-frame status 1 (retirement is not part of this guarantee, see N12) |
| L1 | The worst permitted layout (4 application frames, 4,096 bytes) is admitted by the pool; VERIFY used 84,995 (typed) / 84,989 (personal_sign) gas (< 100,000) |

### Costs measured on the client

| Quantity | Value |
|---|---|
| Rotation frame execution gas / state gas | 35,022 / 97,920 (constant, independent of any list) |
| Retirement frame (`retireKeys`, n never-used keys), n = 1 / 4 / 16 | execution 15,103 / 57,412 / 226,648; state n × 97,920 = 97,920 / 391,680 / 1,566,720 |
| VERIFY execution gas, no application frame | 47,469 |
| Runtime code (as of this report; later source changes grew it to 17,221 / 8,332 bytes, see `docs/GAS_BENCHMARKS.md`) | combined 17,158 bytes, minimal 8,247 bytes |
| Deployment gas of the implementation on this EIP-8037 client (as of this report, before the later source changes) | combined **27,199,404**, minimal **13,062,409** (dominated by code-deposit state gas, ≈ 1,530 per byte; report `tests/native/reports/gas-eip8037-2026-12-07T05-48-35-598Z.json`) |

ERC-4337 verification gas on this schedule: see `docs/GAS_ESTIMATION.md` (the minimum `verificationGasLimit`, both implementations, deployed and counterfactual; it no longer depends on the number of retired keys, from `tests/native/test/measure-4337-gas.mjs`).

### Why the pre-D2' results are not reused

The earlier results (readable-message construction, limits 3 frames / 4096 bytes, VERIFY fixed cost 52,540 gas) belonged to a different implementation and were superseded; the numbers in this document are from the revised implementation only.

## 4. Derivation of the limits (`MAX_APP_FRAMES`, `MAX_APP_DATA_BYTES`)

Requirement: the VERIFY frame must fit `MAX_VERIFY_GAS = 100,000` [spec] in the public mempool for **every** transaction the account accepts, including the complete transaction commitment. Eight application frames is not a guarantee and does not fit.

### 4.1 What VERIFY does (counted from the code, `NativeBunkerModeAccount.verifyNativeV1`)

* **Fixed:** 8 transaction-level reads (`TXPARAM` type, current frame, blob count, sender, frame count, nonce, max fee, max priority fee); frames 0 and 1: 7 `FRAMEPARAM` reads each (data length, mode, flags, target, execution limit, state limit, value) plus two selector reads and one copy of frame 1's data; one `APPROVE`; layout check; `keccak256` of frame 1's data; ABI decoding of the rotation arguments (two addresses; there is no retire list and no canonical re-encoding check); EIP-712 domain separator (recomputed behind a proxy) and struct hashes; `ecrecover`; two cold `SLOAD`s; proxy dispatch; first (cold) helper `DELEGATECALL`.
* **Per application frame:** 7 `FRAMEPARAM` reads, one `FRAMEDATACOPY` through the helper when the frame has data (`FRAMEPARAM 4` is read first and over-limit transactions are refused before any copy), one `keccak256` of the data, one EIP-712 `Frame` struct hash (9 words) and the loop bookkeeping.
* **Per application byte:** the copy inside the helper, the return copy, memory expansion in two contexts (the Solidity allocator never frees), and the `keccak256` words.
* **No per-retire-entry cost:** the rotation frame carries no retire list (68 bytes of data); additional retirement is an application frame, bounded like any other (frames and bytes) and not decoded by VERIFY.

### 4.2 Unit prices measured on the client (`measure-unit-costs.mjs`, measurement build)

| Operation (through the helper, from a Solidity loop) | Gas |
|---|---|
| `TXPARAM` | 853 |
| `FRAMEPARAM` | 878 |
| `FRAMEDATACOPY` base (0 bytes) / 32 / 128 bytes | 792 / 953 / 1,003 |
| `FRAMEDATACOPY` marginal | ≈ 0.43 gas/byte at 1 to 4 KB, ≈ 0.57 gas/byte at 16 KB (memory expansion), one copy only |

The introspection opcodes themselves cost 2 (`TXPARAM`, `FRAMEPARAM`) and 3 (`FRAMEDATALOAD`, `FRAMEDATACOPY` as `CALLDATACOPY`) in the EIP text, so almost all of the ≈ 870 gas per read is client-independent EVM cost (`DELEGATECALL` to a warm account, ABI encode/decode, memory); the introspection opcodes' own price is not an uncertainty.

### 4.3 End-to-end measurements (`measure-verify-gas.mjs`, measurement build with limits 12 / 65,536, combined implementation)

VERIFY execution gas (public pool admits ≤ 100,000), pinned client, rotation frame without retire list:

| Application frames | Total application bytes | VERIFY gas |
|---|---|---|
| 0 / 1 / 2 / 3 / 4 / 5 / 6 | 0 | 47,469 / 55,464 / 63,458 / 71,502 / 79,569 / 87,660 / 95,774 |
| 8 | 0 | refused by the pool (model above 100,000) |
| 1 | 1,000 / 4,000 / 8,000 / 16,000 | 56,771 / 58,608 / 61,244 / 66,805 |
| 2 | 4,000 | 69,969 |
| 4 | 1,000 | 84,969 |
| 4 | 2,000 / 4,000 | 87,611 / 93,153 |
| 4 | 8,000 | refused by the pool (above 100,000) |

### 4.4 Worst-case model and the rule that fixes the limits

Three kinds of numbers appear here and are kept apart: **analytic bounds** (instruction accounting, section 6 of the design), a **model fitted to measurements** (this section; it is a fit, not a proof) and **observed costs** (the table above).

```
V(f, B) = 47,500 + 9,072 f + 0.7 B + 4e-6 B^2
```

The constant and the slope per frame are the measured values rounded up so that V dominates every included measurement; `0.7` gas per byte and the quadratic term cover the measured marginal cost and its growth with memory up to 16 KB. `fit-verify-limits.mjs` checks that **V dominates every included measurement** (smallest slack 14 gas). The points refused by the pool have model values above 100,000. The measurements are deterministic, so the remaining uncertainty is not randomness but **implementation drift**: the same VERIFY logic changed by +/-3.6k fixed and +0.4k per frame between earlier reviewed implementations, so a reserve of that size is kept:

> admitted iff **V(f, B) + 3,600 + 400·f ≤ 100,000**

The formula would admit, at the corner, **4 frames with up to 14,525 bytes, or 5 frames with up to 2,173 bytes**.

**Decision: the shipped limits stay `MAX_APP_FRAMES = 4` and `MAX_APP_DATA_BYTES = 4096`.** They are conservative and deliberately **not raised** on the strength of a few measurements on one client: at the permitted corner (4 frames, 4,096 bytes) the model plus reserve is 91,922 against `MAX_VERIFY_GAS = 100,000`, and the real-client boundary test L1 (4 frames, 4,096 bytes) is admitted with VERIFY under 100,000. The capacity above is documented so that the **maintainer may decide** to raise the limits; that would be a decision, not something these results establish. The limits are **not** a statement about other clients, schedules or implementations: re-derive after any change to the VERIFY logic, the compiler settings or the gas schedule (`MAX_VERIFY_GAS` is a draft constant). The account refuses larger transactions before copying frame data.

## 5. Native-specific checklist items established by this section (for `docs/CHECKLIST.md`)

* Real-client tests of the revised accounts: native rotation, application revert / OOG / failed atomic batch with persistent rotation (N2–N4, N3b, N12, R1), malformed / mispositioned / underfunded rotation (N6, N8), worst-case rotation and retirement-frame state gas (N5, N12), tamper tests (N7), unauthorised invocation (N9), alternation with ERC-4337 (N10, N11), signature types (S1), domain separation (D1), minimal implementation without native code on the EIP-8141 client (M1), upgrade minimal → combined → minimal (U1), unconditional rotation across application outcomes (R1), admission of the worst permitted layout (L1): **done on one client / revision**.
* Limits re-derived from the revised implementation (section 4): done; to be re-derived for other clients, revisions and schedules.
* Still open: revision `7188434` comparison (code only), a second client, native counterfactual deployment (deferred), PROOF/sponsored layouts (out of scope), formal verification of the native properties (N1–N8 plan), hardware end-to-end signing of a native transaction.

## Not yet established (do not claim)

* Unconditional execution of the rotation frame is argued analytically (about 55,900 gas worst case with a 100,000 limit, one state slot) and tested on one client; it is **not formally proven**.
* Retirement of additional keys is not part of the unconditional guarantee (it can be rolled back with its frame); the wallet must verify state 2 after inclusion.
* The limits (4 frames / 4,096 bytes) are a conservative choice from a model fitted to measurements on one client, not a derived guarantee.
* Any result on a second client, a second revision of EIP-8141, a second machine, or with a hardware signer.
* Formal verification of any native property (plan: `docs/FORMAL_VERIFICATION_PLAN.md`, native section).
* Behaviour on revision `7188434` (newer draft: `PROOF` frames, `HASCLAIM` at `0xb4`, state-gas `TXPARAM` index 0x0B): untested; code comparison only.
* A second client (nethermind/ethrex images exist for devnet-2); results are from one client implementation and one revision.
* Native counterfactual deployment, sponsored/paymaster layouts, PROOF frames: out of scope.
* Hardware end-to-end signing of a native transaction: not done, and no wallet component can currently build or submit a frame transaction. Only the signing primitives (`personal_sign` of 32 opaque bytes; EIP-712 typed data on one device model) were demonstrated on hardware in the Phase 0 diagnostics. Signing a digest through `personal_sign` is not clear signing.
* Gas-schedule changes (EIP-8037 constants, `MAX_VERIFY_GAS`) and EIP-7702 delegated-EOA interaction.
