# EIP-8141 (Frame Transaction) native path: design (optional, experimental)

Status: **design approved in principle by the maintainer (2026-12-06); authentication revised by decision D2' (2026-12-07): the native extension signs an EIP-712 `FrameTransaction` digest with the same Safe-style signature types as ERC-4337.** The native account logic, digest and rotation entry point are implemented in an OPTIONAL extension (`contracts/src/native/`, `NativeBunkerModeAccount`, which extends the minimal ERC-4337 `SimpleBunkerModeAccount`; nothing in the ERC-4337 implementation imports it) and pass protocol-level tests on ONE client (reth bogota-devnet-2, commit 9886f25) at ONE revision (`f1bcca1b`); see `NATIVE_FEASIBILITY.md`. **Scope: this is native *account* support only.** The wallet library, CLI, browser extension, independent verifier and recovery tool are ERC-4337 only: nothing in them builds, signs, submits, decodes or monitors a frame transaction (the pure digest/layout library `@bunker/core/native` and the account contract exist; see `NATIVE_FEASIBILITY.md`). The whole native part is optional, experimental and tied to one draft revision (`f1bcca1b`) and one client; the ERC-4337 account does not depend on it. **This is not formal verification, an audit, a second-client result, a hardware end-to-end test or a claim of compatibility with the final EIP-8141; the primary invariant is shown only for the tested cases.**
Labels: `[spec]` stated in the EIP text; `[repo]` observed in a repository; `[device-client]` observed on the pinned client (`NATIVE_FEASIBILITY.md`); `[inferred]` my deduction; `[untested]` needs implementation-phase tests on a client.

## 0. Decisions (maintainer, 2026-12-06)

| # | Decision |
|---|---|
| 1 | **Construction A approved** (2026-12-06), **revised by D2' (2026-12-07)**: ordinary `ecrecover` inside `VERIFY` over a digest computed by the account that commits to the whole frame transaction; **no dependency on `PROOF`, `HASCLAIM` or raw-digest hardware signing**. The digest is now the **EIP-712 hash of a native `FrameTransaction` struct** (§3.2), signed with the **same Safe-style signature types as ERC-4337** (`v` 27/28: the digest itself, i.e. `eth_signTypedData_v4`; `v` 31/32: EIP-191 `personal_sign` of the 32-byte digest). The readable-message construction no longer exists anywhere. Construction B (`PROOF` frame with explicit `msg` + `HASCLAIM`) stays a documented alternative and is **not** implemented. |
| 2 | **Layout approved**: `VERIFY, SENDER(rotation), application frames…`; application frames may form atomic batches among themselves provided they cannot roll back or skip the rotation frame. Restrictions: self-pay only, no `PROOF` frames, no expiry frames, `blob_count == 0`, no sponsored/paymaster layouts. **Native counterfactual deployment is deferred too**: native support assumes the account already exists (deployed through ERC-4337). |
| 3 | The frame-context-based rotation authorization is approved in principle; it must authenticate the **actual invocation and its arguments**, not merely "a frame transaction with a preceding successful VERIFY". `msg.sender == address(this)` alone is never relied on. |
| 4 | Yul-helper approach approved if its bytecode and semantics are independently testable and reviewable; all authentication, structure checks and rotation logic stay in Solidity. |
| 5 | **Pin `f1bcca1b`** (the revision the available devnet-2 client implements) for executable work; compare separately with `7188434` but do **not** claim executable compatibility with an untested revision. Retest at later revisions, especially before production. An incompatible final spec may require an implementation upgrade for native support; ERC-4337 stays safe and available regardless. |
| 6 | Proceed with native-client feasibility tests first (done, `NATIVE_FEASIBILITY.md`), then implementation; mocked introspection is useful for Solidity testing but is **not** evidence of native compatibility. If native-client availability or protocol semantics block progress, document the blocker and continue with the shared library, direct bundle submission and CLI. |

## 1. Protocol revisions

| Item | Value |
|---|---|
| Pinned executable revision | EIP-8141 **`f1bcca1b56ee91fe115d2a8d8fd731fd6ca38bb3`** |
| Pinned client | `ethpandaops/reth:bogota-devnet-2` (reth 2.11.0-dev, upstream commit `9886f25201af45c6cc157952a7853592acb0f8bc`, image digest in `NATIVE_FEASIBILITY.md`) `[repo]`; observed to follow `f1bcca1b` numbering (`TXPARAM 0x0B` = signature count, `0x0C` = state gas left) `[device-client]` |
| Newer draft compared (not executed) | `7188434` (2026-12-05): `PROOF` frames, protocol verifiers, `HASCLAIM` at `0xb4`, no `signatures` list, `TXPARAM 0x0B` = state gas left |
| Common subset the implementation may use | `APPROVE 0xaa`; `TXPARAM 0xb0` indices `0x00` type, `0x01` nonce, `0x02` sender, `0x03` max priority fee, `0x04` max fee, `0x07` blob count, `0x09` frame count, `0x0A` current frame index; `FRAMEDATALOAD 0xb1`; `FRAMEDATACOPY 0xb2`; `FRAMEPARAM 0xb3` indices `0x00` resolved target, `0x01` execution limit, `0x02` mode, `0x03` flags, `0x04` data length, `0x05` status, `0x08` value, `0x09` state limit. **Never read `TXPARAM 0x0B/0x0C`** (their meaning differs between the revisions). `ENTRY_POINT = 0xaa`, frame tx type `0x06`. |
| Client extras not used | EIP-8250 keyed nonces (`nonce_keys`), `Assert` frames, expiry frames, recent roots `[repo]` |

## 2. Layout and the restrictions that keep it small

| Index | Mode | Target | Flags | Data | Purpose |
|---|---|---|---|---|---|
| **0** | **VERIFY** | account (null = sender) | `0x3` (approve execution and payment) | `verifyNativeV1(bytes signature)` | static: authenticates, checks structure, calls `APPROVE(3)` |
| **1** | **SENDER** | account | `0` (no scope bits, **no atomic-batch bit**) | `rotateNativeV1(address signer, address next)` (exactly 68 bytes of frame data) | the rotation frame |
| **2…** | SENDER or DEFAULT | any | any (atomic batches allowed **only among frames ≥ 2**) | application | bounded by `MAX_APP_FRAMES` and `MAX_APP_DATA_BYTES` (§4.3) |

The account **rejects** (VERIFY fails, transaction invalid and unpaid): any frame before VERIFY (so VERIFY is exactly frame 0: no deploy, no proof, no expiry frame), any mode other than VERIFY at 0, SENDER at 1, DEFAULT/SENDER from 2 (so `PROOF`, `Assert` and unknown modes are rejected), `blob_count != 0`, any VERIFY after frame 0, a VERIFY frame whose flags are not `0x3`, a frame count above the bound. This is the public mempool's `self_verify` prefix [spec]. Layout error code 13 means "frame 1 is not exactly a `rotateNativeV1(address,address)` call (68 bytes of data)"; code 14 (formerly the retire-list bound) is reserved and unused. Counterfactual deployment, sponsored layouts and payer frames are future extensions that need their own review.

## 3. Signing construction A (EIP-712 digest, Safe-style signature types)

### 3.1 Questions answered

* **Ordinary ECDSA recovery inside `VERIFY` without `PROOF`: yes.** `VERIFY` runs as a static call; the `ecrecover` precompile is allowed in the public mempool's rules [spec]. The signature (65 bytes, ABI-encoded as `bytes`) is carried in the VERIFY frame's `data`.
* **Can native authentication be simplified further with a standard protocol primitive (the canonical signature hash `TXPARAM 0x08`)? No: it is circular, so an account-computed digest stays.** `compute_sig_hash` is `keccak256(0x06 || rlp(tx))` over the transaction with only *proof* data elided (`7188434` text: the draft text fetched 2026-12-05, function `compute_sig_hash`: "the proof of every proof frame is elided"); a VERIFY frame's `data` is **not** elided in `7188434`, and the EIP states that a signature over `compute_sig_hash(tx)` cannot commit to its own raw bytes [spec]. The only elided place is a `PROOF` frame's proof, which needs construction B (`PROOF` + `HASCLAIM`), a dependency this project declined (decision 1). Experiment on the pinned client for `f1bcca1b` (`tests/native/test/sighash-experiment.mjs`): on the pinned client `TXPARAM 0x08` returned exactly `keccak256(0x06 ‖ rlp(tx))` of the transaction **as sent, including the VERIFY frame's data**, for two transactions that differed only in ignored padding bytes after the ABI-encoded argument of the VERIFY frame's data; the value computed with the VERIFY frame's data elided did **not** match (both transactions: as-sent match, elided mismatch; report `tests/native/reports/sighash-*.json`). So in both revisions the canonical hash covers the signature bytes and signing it is circular. **Minimum machinery that remains:** (i) read the transaction and every frame through the helper (the commitment must include every field of §4.2, and nothing else exposes them), (ii) one EIP-712 `hashStruct` per frame plus the outer struct and domain (OpenZeppelin `EIP712`, `MessageHashUtils`), (iii) the same `_recover` as ERC-4337. There is no custom hash construction, no ASCII encoding and no memory assembly.
* **Can a PROOF frame authenticate an EIP-191 digest? yes (in `7188434`, explicit `msg`)**: construction B, not implemented.
* **Distinct native domain, same signing primitives as ERC-4337:** the digest is an EIP-712 digest with domain `{ name: "BunkerModeFrameTransaction", version: "1", chainId, verifyingContract: <the account> }` and primary type `FrameTransaction`; the ERC-4337 digest is the EntryPoint's EIP-712 hash (domain `ERC4337`, `verifyingContract = EntryPoint`, type `PackedUserOperation`). Different domain separator and different type hash, hence **a digest of one can never equal a digest of the other** (Keccak collision resistance), and a signature for one cannot authenticate the other (tested: `NativeAccount.t.sol::test_native_domainSeparatedFromErc4337`, native-client test D1).

### 3.2 Native signing (replaces the readable native message)

```
digest   = keccak256( 0x1901 || domainSeparator || hashStruct(FrameTransaction) )          (EIP-712; OpenZeppelin EIP712 + MessageHashUtils)
signature = 65 bytes r || s || v
  v = 27 | 28 : ECDSA over `digest`                                    (what eth_signTypedData_v4 produces; hardware wallets with EIP-712 support)
  v = 31 | 32 : ECDSA over keccak256("\x19Ethereum Signed Message:\n32" || digest), recovery id v - 4     (Safe's convention; personal_sign of the 32 opaque bytes)
anything else, a high-s signature or a length other than 65 is rejected
```

Signing the digest through `personal_sign` is **not clear signing** whatever the blind-signing setting of the device (the device shows 32 opaque bytes). The typed-data form lets a device that supports EIP-712 show the typed fields (`dataHash` values are hashes: the frame calldata is committed by hash). Domain, type definitions and the typed-data JSON object are produced by `packages/core/src/native` (`frameTypedData`) and checked by independent implementations (§4.1). The signer is recovered, not transmitted: the rotation arguments (`signer`, `next`) are frame 1's calldata, committed through `dataHash` of frame 1.

## 4. The frames digest `D`: exhaustive comparison with the pinned revision

### 4.1 What is committed (EIP-712 `FrameTransaction`, normative once vectored)

```
domain      = { name: "BunkerModeFrameTransaction", version: "1", chainId: CHAINID, verifyingContract: address(this) }     // address(this) must equal TXPARAM 0x02 (sender)
FrameTransaction(uint256 nonce, uint256 maxFee, uint256 maxPriorityFee, Frame[] frames)                                  // nonce TXPARAM 0x01, fees TXPARAM 0x04 / 0x03
Frame(uint8 mode, uint8 flags, address target, uint64 execGasLimit, uint64 stateGasLimit, uint256 value, uint256 dataLength, bytes32 dataHash)
   target = RESOLVED target (FRAMEPARAM 0); dataLength = FRAMEPARAM 4;
   dataHash = keccak256(data) for every frame except frame 0;  keccak256(data[0:4]) (the selector) for frame 0 (its data carries the signature)
hashStruct(array) = keccak256 of the concatenated hashStruct of the elements, in order (standard EIP-712); the frame count is the array length
```

One standard structured-data encoding; an independent TypeScript implementation (viem `hashTypedData`) and an independent Python implementation (own Keccak and EIP-712 encoder) agree with the Solidity (`NativeFrames.structHash` + OpenZeppelin `EIP712`) on shared vectors (`packages/core/test/vectors/native/native-frames.json`, 5 cases, 26 tamper cases, 22 layout rejections). **Formal property:** unambiguous commitment to the authenticated *transaction semantics*, assuming Keccak-256 collision resistance (not unconditional injectivity of a 256-bit hash): the encoding of each struct is fixed-size, the array hash is a hash of fixed-size 32-byte items, and the domain fixes chain and account.

### 4.2 Field-by-field comparison (revision `f1bcca1b`; `7188434` differences noted)

| Field (transaction or frame) | Treatment | Reason / note |
|---|---|---|
| `chain_id` | **committed** (`CHAINID`, in the EIP-712 domain) | cross-chain replay |
| `nonce` | **committed** (`TXPARAM 1`) | protocol also checks it |
| `nonce_keys` (EIP-8250, devnet client only, not in `f1bcca1b` text) | **not readable by any opcode**; **not committed**; replay under another key fails because the signing key is retired by the first inclusion | `[inferred]`; stated as an assumption; re-examine if the final spec exposes nonce keys |
| `sender` | **committed** (domain `verifyingContract`); required `== address(this)` | |
| `signatures` list (`f1bcca1b`) | **not committed**; only extra gas for the payer, bounded by the committed `max_fee`; the account does not use `SIGPARAM` | an attacker may append entries; effect limited to cost within `max_fee`. In `7188434` the list does not exist. `TXPARAM 0x0B` is **not read** (index differs between revisions). |
| `fees` (`max_fee`, `max_priority_fee_per_gas`) | **committed** | relayer cannot change fees |
| `blob_versioned_hashes` | **rejected** unless empty (`TXPARAM 7 == 0`) | individual hashes are not committed |
| frame `mode` | **committed**; only the values of §2 accepted | `PROOF`/`Assert`/unknown rejected |
| frame `flags` | **committed** (`FRAMEPARAM 3`); frame 0 must be `0x3`, frame 1 `0`, others validated (§2) | atomic-batch bits and approval scopes are authenticated |
| frame `target` | **committed as the resolved target** (`FRAMEPARAM 0`) | **intentionally equivalent**: an omitted (null) target and an explicit target equal to the sender resolve identically and execute identically; the digest commits to semantics, not to the raw serialization. Two serializations of the same semantics yield the same `D`, and either is authorised. |
| frame `limits.execution` | **committed** (`FRAMEPARAM 1`) | |
| frame `limits.state` | **committed** (`FRAMEPARAM 9`) | |
| frame `value` | **committed** (`FRAMEPARAM 8`) | |
| frame `data` | **committed by hash and length** (`FRAMEDATACOPY`/`FRAMEPARAM 4`); frame 0: selector only + length | the signature bytes (frame 0, after the selector) are excluded; their length is committed |
| frame count / order | **committed** | positions are authenticated |
| `ENTRY_POINT`-dependent caller, `ORIGIN` | derived from mode, committed through mode | |

### 4.3 Bounds (derived from native measurements and an analytic model, not assumed)

* The number of frames **and** the total bytes of inspected frame data are bounded: `MAX_APP_FRAMES` and `MAX_APP_DATA_BYTES` (total over all application frames) plus the fixed frames. `FRAMEPARAM 4` gives each length *before* any copy; the account rejects over-limit transactions before copying data (bounded work).
* Limiting application frames to eight was **not** a guarantee that VERIFY fits `MAX_VERIFY_GAS = 100,000` [spec]; it does not (measured). The supported limits are derived in `NATIVE_FEASIBILITY.md` ("Derivation of the limits") from unit-operation costs and end-to-end measurements of this EIP-712 construction on the pinned client, including the complete transaction commitment (VERIFY no longer decodes or hashes a retire list): **`MAX_APP_FRAMES = 4`, `MAX_APP_DATA_BYTES = 4096`** (the previous values 3 / 4096 belonged to the readable-message implementation and were not carried over; they were re-derived).
* Mempool admission of the **final** VERIFY frame is a test requirement (§9, test L1).

## 5. Rotation entry point authorization (no authentication bypass)

`rotateNativeV1(address signer, address next)` runs as a `SENDER` frame, so `msg.sender == address(this)` — **the same `msg.sender` an ERC-4337 `execute` self-call has; it proves nothing about authentication and is never relied on alone.** The function authenticates the **actual invocation and its arguments**:

1. **Context is a frame transaction (fail-closed).** The introspection reads below halt in any non-frame transaction and are invalid before activation `[device-client: F0 and prefork]`.
2. **This account, this frame.** `TXPARAM 2 == address(this)`; `TXPARAM 0x0A == 1` (the rotation frame is exactly frame 1); `FRAMEPARAM mode(1) == SENDER`; `FRAMEPARAM resolved target(1) == address(this)`; `FRAMEPARAM flags(1) == 0`, `value(1) == 0`.
3. **The previous frame is our approved VERIFY.** frame 0: mode VERIFY, resolved target `address(this)`, flags `0x3`, `FRAMEPARAM status(0) == 1`, data starts with the selector of `verifyNativeV1`. `verifyNativeV1` is the **only** code path that executes `APPROVE`.
4. **The arguments are exactly the committed bytes.** Read frame 1's data (`FRAMEPARAM 4` length, `FRAMEDATACOPY`) and require `keccak256(frameData) == keccak256(msg.data)`, i.e. the call being executed is byte-for-byte the frame the VERIFY frame hashed into `D`. Because `msg.data` is the transaction frame's own calldata for a top-level invocation, **a nested call, a self-call from another frame, a call through `execute`, a delegatecall or any other invocation context with different calldata fails this check**; the same calldata arriving from a nested context is excluded by check 2 (the *executing transaction frame* index is 1 even in nested calls, and frame 1's body is exactly this call, with no other external calls inside it).
5. `tx.origin == address(this)` (a SENDER frame's `ORIGIN` is the frame caller `tx.sender` at every depth [spec]; in ERC-4337 it is the bundler EOA): an independent gate that does not rely on opcode semantics.

Analysis of the contexts the maintainer listed: **ERC-4337 `execute(address(this), 0, rotateNativeV1…)`**: introspection halts (not a frame tx) and `tx.origin` differs; **direct call to the implementation**: `TXPARAM 2 != address(this)`; **delegatecall into the account from elsewhere**: `address(this)` is the delegating contract, mismatching `TXPARAM 2`; **proxy dispatch**: `address(this)` is the proxy in both `verifyNativeV1` and `rotateNativeV1` (the intended structure, `[device-client]` F1); **re-entry within frame 1**: the function makes no external calls other than the helper (stateless, delegatecall); **a second rotation frame (index ≥ 2)**: fails check 2 (`index != 1`); **replay**: `keys[signer] == 1` no longer holds.

Only then: `_rotationValid(signer, next)` again (read-only rules), then `_rotate(signer, next)`: the internal functions of `SimpleBunkerModeAccount` shared with the ERC-4337 path (same ERC-7201 storage). Nothing is passed between frames through storage or transient storage (transient storage is cleared between frames [spec]).

## 6. Unconditional rotation: analytical gas bound plus measurement

**Primary invariant:** every valid and included native transaction authenticated by a bunker signing key retires that key and installs the authenticated replacement, independently of the success or failure of subsequent application execution.

Ensured by `verifyNativeV1` (so a violating transaction is invalid and unpaid):

| Condition | Mechanism |
|---|---|
| state preconditions (`keys[signer]==1`, `keys[next]==0`) | checked in VERIFY; nothing can change state between VERIFY (static) and frame 1 `[spec]` |
| ordering / no intervening frames | VERIFY is frame 0, rotation frame 1: no other frame exists between them (§2) |
| atomic batching | rotation flags `0`; VERIFY cannot carry the batch flag; so frame 1 is in no batch and cannot be skipped or unrolled by later frames `[spec]` |
| payment | self-pay: collected by `APPROVE` before frame 1 |
| **execution gas** | `FRAMEPARAM 1(frame 1) ≥ ROTATE_EXEC_BOUND = 100,000` (analytic worst case times a margin, below) |
| **state gas (EIP-8037)** | `FRAMEPARAM 9(frame 1) ≥ ROTATE_STATE_BOUND`: **one slot, 97,920**: the never-used replacement is the only new storage slot `[device-client: F8]`; a shortfall by one gas makes the frame halt and burn its execution gas while the transaction is still included and paid, which would violate the invariant |

### 6.1 State-gas bound (analytic, matches the measurement)

**Protocol-derived versus observed (maintainer, 2026-12-07):** the state-gas requirement of the rotation frame is *derived* from the protocol text (EIP-8037 draft: a new storage slot allocates 64 state bytes, each costing `CPSB` = 1,530 state gas: 97,920), and that derivation, not a measurement, is what the unconditional-rotation guarantee rests on. The measured 97,920 on one client (F8) corroborates the derivation; it is never the argument. The execution-gas bound (100,000) is a deliberately conservative multiple of an analytic worst case (55,900), not a measured value either (the measured 35,022 only shows it is not tight). Both are re-derived, not re-measured, if the protocol constants change. Open: the constants are confirmed on one client and one draft revision only.

New storage slots written by one rotation: `keys[next]` (0→1) only; `keys[signer]` (1→2) is an overwrite (no state gas). `ROTATE_STATE_BOUND = STATE_BYTES_PER_SLOT · CPSB = 64 · 1,530 = 97,920` (one slot; measured exactly 97,920 on the client). The bound is a constant: it no longer depends on any list. Events cost no state gas. The rotation frame is outside the mempool's `MAX_VERIFY_STATE_GAS = 500,000` window (which covers only the validation prefix) `[spec]`. CPSB is a draft constant: the bound is recomputed if it changes (the account reads no CPSB; the wallet and the bound's constant change).

### 6.2 Execution-gas bound (analytic), all components, worst case

Priced with EIP-2929 cold costs and the EIP-8037 split; every term is a *worst-case* price, not a measurement. The rotation frame has no retire list: `rotateNativeV1(address signer, address next)` has 68 bytes of data and no per-entry work.

| Component | Worst case (gas) |
|---|---|
| frame-entry charge for the target account (`tx.sender` is warm; assume cold) | 2,600 |
| proxy: `SLOAD` implementation slot (cold) + `DELEGATECALL` to the implementation (cold) + stack/memory | 2,100 + 2,600 + 300 |
| ABI decoding of `rotateNativeV1(address,address)` (two address words, with the dirty-bits checks) and bounds checks | 1,500 |
| context checks: ≈ 10 helper reads (`DELEGATECALL` cold once 2,600, then ≥ 100 each, plus opcode, ABI encode/decode ≈ 600 each, EIP-150 63/64 forwarding assumed to leave sufficient gas: the helper's own need is < 3,000, so forward limit is irrelevant unless the frame is nearly exhausted) | 2,600 + 10·900 |
| `FRAMEDATACOPY` of frame 1's data (68 bytes) + `keccak256` of it and of `msg.data` | 1,500 |
| `keys[signer]`: `SLOAD` cold, `SSTORE` 1→2 (cold) | 2,100 + 5,000 |
| `keys[next]`: `SLOAD` cold, `SSTORE` 0→1 (execution part under EIP-8037; assume the legacy 20,000 as an alternative schedule) | 2,100 + 2,100 + 20,000 |
| `KeyRetired`/`KeyAuthorized` events for signer and next | 2 · 1,200 |
| **Total worst case** | **≈ 55,900** under the legacy 20,000 `SSTORE` price (less under EIP-8037 execution pricing) |

The frame must be given `ROTATE_EXEC_BOUND = 100,000`, about 1.8 times the analytic total. The margin is a deliberately rounded figure, not a derived quantity. The measured execution of the rotation frame on the client is **35,022** gas (state gas 97,920; `[device-client]`, N1/N5/R1), well inside the analytic bound. Three different things must not be confused: the **analytic bound** (≈ 55,900, an instruction-accounting argument with worst-case prices), the **limit imposed** (100,000, a rounded margin above it) and the **observed cost** (35,022, one client, one schedule). **Unconditional execution of the rotation frame is argued analytically and tested on one client (N2–N4, N3b, N5, N12, R1); it is not formally proven.** All numbers are to be re-done on the final implementation and on other clients and schedules before any stronger claim. Keeping the function free of external calls other than the stateless helper, of variable-length processing and of environmental reads (`TIMESTAMP`, `BASEFEE`, balances) is a design rule and a verification target (N5).

### 6.3 Additional retirement is an ordinary application frame

The native rotation frame retires only the authenticating signer and authorises the replacement. Retiring further keys is account management done by execution: an **ordinary application frame** (SENDER, target = the account, so `msg.sender == account`) that calls the `retireKeys(address[] signers)` function shared with the minimal account (self-only, idempotent: states 0→2, 1→2, 2→2; no zero-address check and no length limit, execution gas is the bound). The frames digest commits to every application frame's calldata by `dataHash`, so a `retireKeys` frame is bound by the native signature like any other application frame.

* **Recommended for emergency recovery:** a dedicated, non-atomic application frame carrying only the `retireKeys` call, outside any unrelated atomic batch, so that an unrelated failing frame cannot roll it back (N12).
* **Costs (measured, client):** state gas n × 97,920 for n never-used keys (97,920 / 391,680 / 1,566,720 for n = 1 / 4 / 16); execution gas 15,103 / 57,412 / 226,648. The application frame needs execution and state limits to match; they are not part of the rotation-frame bounds, and VERIFY does not decode or hash the list (the list is just frame calldata, bounded by `MAX_APP_DATA_BYTES`).
* **Tests:** N5 (recovery with a dedicated retirement frame, n = 1 / 4 / 16: states verified) and N12 (a retirement frame inside a failing atomic batch is rolled back while the rotation persists; the retry by the replacement signer retires; states verified) pass on the client.
* **Recovery caveat:** the rotation persists whatever happens to the application frames, but retirement may not (an out-of-gas or reverted frame, or a batch failure, rolls it back). After inclusion the wallet must **verify that every requested address is in state 2**; if not, the emergency signer is already rotated, so identify the new signer and retry with it. Retiring a compromised address does not establish that the attacker has not already used it or authorised another address.
* **Accepted trade-off** (maintainer decision: validation handles the security consequences of signing, execution handles account management): additional retirements are not part of the unconditional rotation guarantee. Retiring every active key, including the just-authorised `next`, bricks the account; the wallet library refuses such lists, the contract does not.

## 7. Yul helper and `APPROVE`

* The helper (`contracts/src/native/yul/FrameHelper.yul`): one opcode per call, **no storage, no external calls, no value**, reached by `DELEGATECALL` from the account; compiled with solc 0.8.28 strict assembly; its creation code and hash are recorded and a differential test compares behaviour with direct opcode use. Anyone may call it directly: harmless (`ADDRESS` would be the helper, so `APPROVE` reverts and introspection reads only the transaction).
* **Verified on the pinned client** (`NATIVE_FEASIBILITY.md`): `APPROVE` through VERIFY → proxy → implementation → helper works and is admitted by the public pool; `APPROVE` exits only the delegatecall sub-frame; **code after it still runs and can still invalidate the transaction** (so `verifyNativeV1` must do all checks *before* `APPROVE` and must not revert after it); `APPROVE` through a plain `CALL` does not approve; native opcodes halt outside frame transactions after activation and are invalid before.
* No alternative authorization path: `APPROVE` is reachable only from `verifyNativeV1` (guarded by `msg.sender == 0xaa`); the rotation entry point is guarded as in §5; ERC-4337 callers cannot reach either meaningfully.

## 8. Forward compatibility and deployment before activation

| Requirement | Design |
|---|---|
| ERC-4337 unaffected on chains without EIP-8141 | the minimal ERC-4337 implementation contains no native code at all; the combined implementation's native functions are extra external functions that fail closed (`NATIVE_FEASIBILITY.md`, prefork); the whole ERC-4337 test suite also passes against the combined implementation |
| Native entry points fail closed before activation / outside frame transactions | opcode invalidity or halt; `msg.sender == 0xaa` for VERIFY; frame-context and `tx.origin` gates for rotation |
| Dormant native support introduces no bypass | the only native state-changing function needs a frame context proven by the opcodes; to be formally verified (N1, N6) and fuzzed |
| ERC-4337 available if the final spec changes incompatibly | native selectors versioned (`verifyNativeV1`, `rotateNativeV1`); an incompatible revision means a new combined implementation installed with UUPS `upgradeToAndCall` (authenticated execution); ERC-4337 never depends on native code. **Honest limit:** native support under an incompatible final spec needs one upgrade; ERC-4337 never does. |
| Choosing the minimal implementation or the combined one | both are supported choices. Users who deploy the minimal implementation do not deploy or trust native code and can upgrade to the combined implementation (and back) at the same address, with the signing-authority storage and ERC-1271 registrations preserved (the extension adds no storage); tested in unit tests and on the real client (U1) |
| Reuse of signing-authority storage and rotation logic | same `keys` mapping, `_recover`, `_rotationValid`, `_rotate` (defined once in `SimpleBunkerModeAccount`) |
| Opcode reassignment risk | residual: independent `msg.sender == 0xaa` and `tx.origin == address(this)` gates remain |

## 9. Test plan and status (real client required for protocol semantics)

Done on the pinned client (`NATIVE_FEASIBILITY.md`, N1–N12, N3b, S1, D1, M1, U1, R1, L1, all passing on one client and one revision): opcode execution and helper (probe), `APPROVE` through proxy/implementation/delegatecall/helper, public-mempool admission of a minimal VERIFY+SENDER, application revert and out-of-gas after approval, ordering rejections, state-gas facts, fail-closed (before activation and non-frame after activation). **The following are covered by the account tests (N1–N12, N3b, S1, D1, M1, U1, R1, L1, all passing on the same client and revision, listed in `NATIVE_FEASIBILITY.md` §3):** native rotation then successful application execution; rotation then application revert / out-of-gas; atomic-batch failure of application frames without reverting rotation; rejection of missing, malformed, mispositioned or underfunded rotation frames (including state-gas one short); worst-case rotation frame execution and state gas, and recovery with a dedicated retirement frame (n = 1 / 4 / 16); authentication failure for every changed committed field (ordering, calldata, gas limits, value, mode, flags, target, fees) with cross-language digest vectors; rejection of unsupported layouts/fields (deploy/proof/expiry frames, blobs, extra VERIFY, over-limit frames and bytes); unauthorized invocation of both native entry points (direct, via `execute`, nested, delegatecall); normal ERC-4337 operation with dormant native code on an ordinary EVM and on the EIP-8141 client; **alternating ERC-4337 and native operations on one account without changing implementation or key storage**; mempool admission of the final VERIFY (gas under `MAX_VERIFY_GAS` for the supported frame/data bounds).

## 10. Formal verification requirements (also in `FORMAL_VERIFICATION_PLAN.md`)

N1 `rotateNativeV1` mutates `keys` only when all §5 checks hold; never in a non-frame transaction. N2 `verifyNativeV1` writes no state. N3 unambiguous commitment of `D` to transaction semantics (Keccak collision resistance assumed), including the null/explicit-target equivalence. N4 domain separation of the two EIP-712 digests (ERC-4337 `PackedUserOperation` under the EntryPoint domain, native `FrameTransaction` under the account domain). N5 **unconditional rotation**: if `verifyNativeV1` succeeded, `rotateNativeV1` at frame 1 cannot revert or halt for any state given the checked gas and state-gas limits ≥ the analytic bounds (bounds argued by instruction accounting, confirmed by measurement; not proven). N6 fail-closed with introspection stubbed to halt. N7 retirement invariants P2–P10 hold for both paths (additional retirement through `retireKeys` is execution-time and outside N5). N8 signature-type properties of the shared `_recover` (65 bytes, `v` in {27, 28, 31, 32}, low-s) as used for the native digest. The Yul helper is verified by review, bytecode pinning and differential tests on a client, not by proof.

## 11. Unresolved protocol assumptions (re-check at every revision)

1. Opcode assignments and parameter indices (identical in the two revisions for the common subset; `0xb4` and `TXPARAM 0x0B/0x0C` differ and are unused).
2. `ENTRY_POINT = 0xaa`, tx type `0x06`, `MAX_VERIFY_GAS`, mempool rules.
3. EIP-8037 constants (`CPSB = 1,530`, 64 bytes per slot) and rules: confirmed on one client only.
4. `APPROVE` inside a `DELEGATECALL` sub-frame: confirmed on the pinned client; the EIP text does not forbid it.
5. EIP-8250 nonce keys not exposed to the EVM.
6. EIP-7702 delegated-EOA interaction (the `tx.origin` gate needs review there).
7. The draft keeps moving; one client implementation was tested.

## 12. Tools `[repo]`

`ethpandaops/reth:bogota-devnet-2` (used), nethermind/ethrex devnet-2 images (not run), geth `frames-devnet-*` branches (older), `aalimsahin/foundry-eip8141` (anvil fork), EELS tracker and tests, `JustaLab-co/frametx-kit`, `jatinsahijwani/frame-tx-sdk`.
