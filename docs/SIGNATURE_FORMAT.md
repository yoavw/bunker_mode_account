# Authentication format (ERC-4337): the standard `userOpHash`, rotation parameters in `callData`

Status: **revised D2, requested by the maintainer 2026-12-07; implemented** in `contracts/src/SimpleBunkerModeAccount.sol` and `packages/core/src/{signature,rotation,userop}.ts`.
Evidence labels as in `PHASE0_FINDINGS.md`: `[device]` physically observed, `[auto]` automated tests (real EntryPoint v0.9.0 where stated), `[none]` not done.
Nothing here is formally verified or audited (see `FORMAL_VERIFICATION_PLAN.md`). This **replaces** the earlier approved readable-`personal_sign` format
(`ReadableMessage.sol`, the custom signature field `next ‖ r ‖ s ‖ v [‖ n ‖ retire]`). That format was never deployed; it is removed from the production implementation and is **not** retained as a third option.

## 1. Decision

Reuse what ERC-4337 already provides. EntryPoint v0.9.0 computes an EIP-712 digest, `userOpHash`, and hands it to `validateUserOp`; `SimpleAccount` recovers the signer directly from it.
The only reason the previous design needed an extra digest was that the replacement signer and retirement list lived in `userOp.signature`, which `userOpHash` excludes.
**The replacement signer now lives in `userOp.callData`**, as the first argument of the account's execution entry point, so the standard hash already commits to it.
**Additional key retirement is not a validation parameter at all** (revision of 2026-12-07): it is an ordinary self-call of `retireKeys(address[])` inside `calls`, bound by the same hash like every other call.
Principle: *validation handles the security consequences of signing; execution handles account management.*

Not implemented (by requirement): a bunker EIP-712 domain, a bunker operation type, an extra hash over the rotation parameters, a custom signature-field encoding, a scheme discriminator beyond Safe's `v` convention, any custom cryptographic primitive.

## 2. What is signed

`userOpHash = keccak256(0x1901 ‖ domainSeparator ‖ hashStruct(PackedUserOperation))` with domain `{name: "ERC4337", version: "1", chainId, verifyingContract: EntryPoint}`, exactly as `EntryPoint.getUserOpHash`
(`UserOperationLib.PACKED_USEROP_TYPEHASH`; fields: sender, nonce, `keccak(initCode)`, `keccak(callData)`, accountGasLimits, preVerificationGas, gasFees, `keccak(paymasterAndData)`). The signature is bound to the gas limits and fees.
`packages/core` computes it independently and its output equals `EntryPoint.getUserOpHash` on 11+ vectors `[auto]` (`UserOpHashVectors.t.sol`, `SimpleBunkerModeAccountVectors.t.sol`).

## 3. Rotation parameter in `callData`

```solidity
function rotateAndExecute(address next, BaseAccount.Call[] calldata calls) external;   // EntryPoint only; selector of rotateAndExecute(address,(address,uint256,bytes)[])
function retireKeys(address[] calldata signers) external;                                 // the account itself only (inside an authenticated execution)
```

Validation reads **one fixed-position word**: the first argument (`callData[4:36]`). It requires `callData.length ≥ 4 + 64`, the `rotateAndExecute` selector (otherwise `MalformedOperation()`), and the word is decoded with the **standard Solidity ABI decoder** (`abi.decode(callData[4:36], (address))`): a word with non-zero upper 12 bytes makes the decoder **revert** (plain revert, no custom error; changed 2026-12-08 from a manual check that reverted with `MalformedOperation()`). Only that one word is decoded, nothing is allocated, the `calls` tail is not walked.
The `calls` tail is not walked by validation (the standard decoder of `rotateAndExecute` walks it at execution; a malformed tail makes *execution* revert after the rotation has happened, like any application failure).
Execution **ignores** `next`: the rotation is never repeated and never depends on execution succeeding.

Why validation and execution cannot read different replacement signers: `next` is a static head word at a fixed offset, so the standard decoder used by `rotateAndExecute` reads exactly the word validation read, and an unclean word would make that decoder revert as well. There is no dynamic offset, no list and no canonical-layout rule left to get wrong `[auto]` (`test_calldata_*`, `testFuzz_validationDecodingEqualsStandardAbiDecoding`).
The only accepted selector is `rotateAndExecute`; `execute`/`executeBatch`/`retireKeys`/`addSignedHash`/upgrades can be called only by the account itself, so no execution path omits the authenticated parameters `[auto]`.

**Additional retirement** (`retireKeys`): for each address, state `0 → 2`, `1 → 2` or `2 → 2` (no event for `2 → 2`); no list-length limit (execution gas is the bound), no special case for the authenticating signer (already `2`). It is reverted with the execution if the execution reverts, and it does not affect another UserOperation of the same bundle that already passed validation (`THREAT_MODEL.md`).
A `retireKeys` list (or any other self-call) that would leave the account without a usable signing key, including by retiring the just-authorised `next`, is not prevented by the contract (no additional state). It is checked off-chain: the wallet library's mandatory `checkKeyOutcome` (`packages/core/src/keys.ts`, called when an operation is prepared in `packages/wallet/src/prepare.ts`) models the expected key states after the rotation and the execution, and the recovery tool applies the same check (D11).

## 4. Signature: 65 bytes, Safe's `v` convention

`r (32) ‖ s (32) ‖ v (1)`:

| `v` | Meaning | Recovered from |
|---|---|---|
| 27 or 28 | native EIP-712 signature of the standard `userOpHash` (`eth_signTypedData_v4` of the `PackedUserOperation`) | `ecrecover(userOpHash, v, r, s)` |
| 31 or 32 | EIP-191 `personal_sign` of the standard 32-byte `userOpHash` (Safe's `v + 4`) | `ecrecover(keccak256("\x19Ethereum Signed Message:\n32" ‖ userOpHash), v − 4, r, s)` |

Implemented with OpenZeppelin `ECDSA.tryRecover` (rejects high `s`, zero recovery) and `MessageHashUtils.toEthSignedMessageHash`. Everything else is rejected with `SIG_VALIDATION_FAILED` (an authentication failure, no revert): any other `v` (all 252 other byte values tested), a high-`s` twin (both types), lengths other than 65 (0, 64/EIP-2098, 66, 97, 130; Safe contract signatures `v = 0` and approved-hash `v = 1` are unsupported).
Both types authenticate the same UserOperation and the same rotation parameters; a signature of one type relabelled as the other recovers a stranger `[auto]`.

## 5. Validation and rotation (what the account does)

`validateUserOp` (callable only by the EntryPoint), with **no state change unless every check passes**:

1. Structure: `callData` is a `rotateAndExecute` call with a head of at least two words and a clean `next` word (else the ABI decoder's plain revert; wrong selector or short head: `MalformedOperation()`).
2. Recover the signer (§4). 3. Require `keys[signer] == 1`, `next ≠ 0`, `keys[next] == 0` (else `SIG_VALIDATION_FAILED`).
4. Only now write: `keys[signer] = 2`; `keys[next] = 1`. Two storage writes, nothing else.

Distinguishing the two failure kinds is deliberate: *malformed structure* (not something an honest wallet produces) reverts with a custom error; *authentication failure* (wrong key, retired key, ineligible replacement) returns `SIG_VALIDATION_FAILED`, which is what bundlers and gas estimation expect for a dummy signature. Neither writes state.
Rotation happens during validation, so it persists if application execution reverts; a reverted *bundle transaction* rolls everything back (an EVM property).
State `2` is permanently prohibited from authorisation, not necessarily "was once active": a never-used key can be retired (`0 → 2`) by `retireKeys`, which is how an exposed pending replacement is neutralised.

## 6. Hardware evidence and the clear-signing caveat `[device]`

The table shows the signing-primitive diagnostics on **Ledger Nano S** (Ethereum app 1.16.0) and **Trezor Model T (T2T1)** (firmware 2.8.1); the end-to-end wallet evidence, including the Nano S+, follows the table. Nothing else is assumed.

| Format | Nano S | Model T |
|---|---|---|
| `personal_sign` of 32 raw bytes (the `v = 31/32` type) | signs with blind signing **OFF** (binary shown as hex/escaped) | signs |
| hashed EIP-712 | works with blind signing ON; refused with it OFF | `Unexpected message` (fw 2.8.1) |
| full EIP-712 (the `v = 27/28` type, when the device renders the struct) | `0x6d00`, unsupported (app 1.16.0) | signs and verifies via Python trezorlib 0.20.2; not wired into the TypeScript backend |

**`personal_sign` of an opaque digest is not clear signing**, whatever the blind-signing setting: the device displays a hash (the setting only decides whether the device *allows* signing such data). The tested Nano S can therefore sign the account's operations
(type `v = 31/32`) without enabling blind signing, but it shows no field of the operation. Native EIP-712 can be used on devices that render it. Clear display of the operation (account, calls, replacement signer, any `retireKeys` list, fees) has to come from
(a) the independent operation verifier (`docs/VERIFIER.md`) which recomputes `userOpHash` and decodes `callData` outside the wallet software, and (b) future hardware-wallet vendor support: the standard ERC-4337 EIP-712 structure plus recognition of the bunker `rotateAndExecute` calldata lets vendors extend their existing
UserOperation display, and native firmware could independently derive and show the replacement address. **None of that adds on-chain complexity**; the contract only authenticates the canonical digest and enforces the rotation rules.
**Device evidence for the finalized flow `[device]`** (user-performed; see `HARDWARE_COMPATIBILITY.md`, "End-to-end wallet evidence", and `docs/evidence/2026-12-09-physical-ledger-trezor/`, `2026-12-10-physical-cli-8903c29/`, `2026-12-11-interactive-browser/`): a **Ledger Nano S+** and a **Trezor Model T** (fw 2.8.1) signed the 32-byte `userOpHash` as `personal_sign` (the `v = 31/32` type) end to end, through the CLI and, in the browser run, through the production Chromium extension (Ledger Nano S+ over WebHID, Trezor over WebUSB), up to bundler submission and inclusion. On the Nano S+ this ran with blind signing disabled; the on-device rendering of the 32 raw bytes depends on the Ethereum app version (app 1.10.3 showed a mix of ASCII and escaped bytes, app 1.24.0 showed `0x` hexadecimal), so hexadecimal is not promised and an unreadable message must be rejected. The earlier Nano S only ran the signing primitives (diagnostics). The full-EIP-712 type (`v = 27/28`) has **not** been exercised through the wallet on any device. Not covered: other models, firmware and app versions; some browser flows (direct submission, rejection/disconnection) were not run physically, and fixes to the browser device chooser await a physical retest. The device still shows only a hash, never the operation: the limitation above is unchanged by this evidence.

## 7. What each part binds, and what it does not

| Part | Bound by | Notes |
|---|---|---|
| sender, nonce, initCode, callData (hence `next`, every call including any `retireKeys` call), gas fields, paymaster data, chainId, EntryPoint | `userOpHash` | the only commitment, and sufficient |
| signature | excluded from `userOpHash` | nothing security-relevant lives there any more |
| account, chain | `sender` / domain | cross-account and cross-chain reuse fails `[auto]` |

## 8. Limitations (stated, not softened)

1. **Not hardware-enforced clear signing** (§6): a compromised host can show one operation and obtain a signature over another unless the user checks the digest with an independent verifier.
2. **The replacement signer is security-critical and not verifiable on a hash-only screen**; a compromised host can substitute an address it controls. Mitigations are off-chain (verifier, independently obtained expected address, future firmware support).
3. `retireKeys` gives **no guarantee** against an attacker who has already exercised an active key, and being execution-time it neither persists when the execution reverts nor stops an operation of the same bundle that already passed validation. Every active key has equal contract-level authority; "emergency" is a derivation/usage convention.
4. Calldata cost: the replacement signer in `callData` adds ≈ 128 bytes to a `handleOps` bundle of one operation (932 vs 804 bytes for the same `SimpleAccount` call; a recovery retiring four keys is 1,156 bytes): see `GAS_BENCHMARKS.md`.
5. Structurally malformed `callData` (wrong selector, truncated head, dirty address bits) makes validation **revert** (`MalformedOperation()` for selector/length, the ABI decoder's plain revert for dirty address bits; AA23 at the EntryPoint) rather than return `SIG_VALIDATION_FAILED`; both reject the operation, and neither writes state.
6. Validation-gas estimation: the failure path stops before the storage writes, so estimating with a dummy signature takes the cheaper path (`GAS_ESTIMATION.md`). The conservative per-implementation bound, not the estimate, is the default `verificationGasLimit`.

## 9. Cross-implementation verification `[auto]`

| Implementation | Role | Run |
|---|---|---|
| TypeScript (`packages/core`) | builds the vectors; standard `userOpHash`, both signature types, `rotateAndExecute` codec | `npm test -w @bunker/core` |
| Solidity (the real EntryPoint, the real account at the vector's address) | `getUserOpHash` equality, validation outcome for every positive and negative vector | `forge test --match-contract SimpleBunkerModeAccountVectors` |
| Python (`packages/core/scripts/check_signature_vectors.py`) | independent keccak, ABI/EIP-712 encoding and ecrecover; re-derives every expected outcome | `python3 packages/core/scripts/check_signature_vectors.py` |

Vectors: `packages/core/test/vectors/signature-types.json` (8 operations in both types, 22 signature negatives, 13 calldata cases). The Solidity tests additionally use the Foundry cheatcode over the real `EntryPoint.getUserOpHash`, never production signing code.

## 10. Native (EIP-8141)

The native extension reuses §4 (same `v` convention) over its own EIP-712 digest of the complete frame transaction, with a distinct domain; see `docs/native/EIP8141_DESIGN.md`. It is an optional, separately deployed implementation.
