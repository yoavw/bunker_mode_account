# Bunker Mode ERC-4337 account: specification (normative, current)

Status: **experimental research specification. Not audited. Not formally verified.** This document defines the *current* minimal ERC-4337 design (`SimpleBunkerModeAccount` + `BunkerAccountFactory`, EntryPoint v0.9.0) and the wallet-side requirements that make it meaningful. It is self-contained: nothing in the project's chronological notes is needed to determine the protocol. Where this document and the Solidity source differ, **the source is authoritative for on-chain behaviour and this document is a defect to be fixed**. The optional EIP-8141 implementation is specified separately in [`docs/native/`](docs/native/EIP8141_DESIGN.md) and is not part of this specification.

Normative words (MUST, SHOULD, MAY) are used in their RFC 2119 sense. "Wallet" means any software that builds, signs or submits operations for a Bunker account.

## 1. Purpose and security claim

Bunker Mode limits **retrospective** quantum risk for accounts authenticated by ECDSA: the signing key of every operation is replaced as part of that operation, so a key's public key is disclosed only at the moment it signs, and the operation that carries its signature retires it **if that operation commits** (see the next paragraph).

**The precise on-chain property.** An operation that is authenticated by an active key and **whose bundle transaction commits** (is included in a block) retires the authenticating key (`2`) and authorizes the committed replacement (`1`) during validation, *regardless of whether the application execution succeeds*. Nothing else is guaranteed:

* **Signing does not retire a key.** A signed operation that is dropped, censored, never included, or whose bundle reverts leaves the key **active** and its public key recoverable from the signature wherever the signature was disclosed. A fee-only replacement of an operation may require another signature by the same key.
* **Exposure window.** From the moment a signature leaves the wallet until the retirement is included and confirmed, the signing key's public key is recoverable from the signature, and the signed operation may be observed, delayed or front-run. A quantum attacker able to break that key *inside* the window is out of scope (§12).
* **Continued ECDSA use.** Every operation is still authenticated by ECDSA. This is an intermediate operating mode, **not** a post-quantum scheme, and it gives no protection to assets held by other contracts on the strength of the account's old keys or approvals, nor after an upgrade to a different implementation.
* **Assumptions of the "undisclosed public key" protection** (all must hold): (a) the seed (and passphrase, if any) is secret and its entropy is not weakened; (b) derivation uses fully hardened paths so that no disclosed public key or address relates to another key (§7); (c) the hash function behind Ethereum addresses (keccak-256) resists preimage attacks, since an address is all that is public until the first signature; (d) the wallet never discloses a public key, an `xpub` or a signature other than as part of the operation intended to retire the key; (e) the wallet tracks every signing attempt as potential exposure (§10). A key whose public key has not been disclosed is *not* thereby protected against everything: it is protected only while these assumptions hold. This is a design argument, not a security proof (see §12).

## 2. Contracts

### 2.1 `SimpleBunkerModeAccount`

An ERC-4337 account for **EntryPoint v0.9.0** (`0x433709009B8330FDa32311DF1C2AFA402eD8D009`), inheriting eth-infinitism `BaseAccount` and `TokenCallbackHandler`, OpenZeppelin `UUPSUpgradeable` and `Initializable`, implementing `IERC1271`. Solidity 0.8.28, EVM `cancun`. Used behind an ERC-1967 proxy. The implementation's constructor takes the EntryPoint (immutable) and disables initializers.

**State (§6):** `keys: address → uint8` (three states) and `signed: bytes32 → bool`, in ERC-7201 namespaced storage.

**Key states.** `0` never authorized · `1` active · `2` permanently retired. Retired is terminal: no function writes anything but `2` over a `2`, so a retired address can never be authorized again while a Bunker implementation is installed. Retiring a key removes its future authority only; it does not undo anything the key already did.

**Equal authority.** Every active key (`1`) has identical authority: any active key may authenticate any operation, including operations that retire or add other keys. The contract has no roles, no owner, no guardian, no epoch and no timelock. "Normal" and "emergency" keys are **wallet conventions** (§7), not on-chain privileges. An attacker who obtains the private key of *any* active key before it is retired has the authority of that key.

#### Functions

| Function | Caller | Effect |
|---|---|---|
| `initialize(address[] initialKeys)` | once per proxy (`initializer`) | reverts `NoInitialKeys` if empty; each key must be non-zero and in state `0` (`InvalidKey` otherwise), set to `1`; emits `KeyAuthorized` |
| `rotateAndExecute(address next, Call[] calls)` | EntryPoint only | executes `calls` as a batch through `this.executeBatch`. `next` is **ignored here** (consumed by validation). Selector: `rotateAndExecute(address,(address,uint256,bytes)[])` |
| `addKeys(address[] signers)` | account itself only | each key non-zero and state `0` (`InvalidKey` otherwise) → `1` |
| `retireKeys(address[] signers)` | account itself only | each key `0→2`, `1→2` or `2→2` (idempotent); emits `KeyRetired` for each change |
| `addSignedHash(bytes32 hash)` | account itself only | registers `hash` for ERC-1271; emits `HashSigned` |
| `isValidSignature(bytes32 hash, bytes)` | anyone (view) | returns `0x1626ba7e` if `signed[hash]`, else `0xffffffff`. The signature argument is ignored (§8) |
| `execute`, `executeBatch` (inherited) | account itself only (`_requireForExecute`) | no key and not the EntryPoint can call them directly |
| `upgradeToAndCall` (UUPS) | account itself only (`_authorizeUpgrade`) | §9 |
| `keys(address) → uint8`, `signed(bytes32) → bool`, `getDeposit()`, `addDeposit()`, `entryPoint()` | views / payable | `addDeposit` forwards `msg.value` to the EntryPoint deposit of the account; `receive()` accepts ETH |
| `validateUserOp` (inherited `BaseAccount`) | EntryPoint only | §3 |

`Call` is `{address target; uint256 value; bytes data}` (eth-infinitism `BaseAccount.Call`).

**Events:** `KeyAuthorized(address indexed key)`, `KeyRetired(address indexed key)`, `HashSigned(bytes32 indexed hash)`. **Errors:** `NotSelf(address)`, `MalformedOperation()`, `NoInitialKeys()`, `InvalidKey(address)`.

### 2.2 `BunkerAccountFactory`

Immutable `ACCOUNT_IMPLEMENTATION` (must have code, else `ImplementationHasNoCode`). No admin, no upgrade authority.

* `createAccount(address[] initialKeys, bytes32 salt) → address`: returns the account if it already exists (idempotent, as ERC-4337 requires); otherwise deploys `ERC1967Proxy{salt}(implementation, initialize(initialKeys))` with CREATE2 and emits `AccountCreated(account, implementation)`.
* `getAddress(address[] initialKeys, bytes32 salt) → address`: the CREATE2 address. It commits to the implementation, the **ordered** initial key list and the salt: a third party may deploy the account early but only with the same keys.
* Factory and implementation SHOULD be deployed through the canonical deterministic deployer (`0x4e59b44847b379578588920cA78FbF26c0B4956C`) so that an identical build (same compiler and settings, same EntryPoint constructor argument, same pinned dependencies, and for the factory the same implementation address) gives identical addresses on every chain that has the deployer ([`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)).

## 3. Authentication: `validateUserOp`

Inherited `BaseAccount.validateUserOp(userOp, userOpHash, missingAccountFunds)` runs, in order: `_requireFromEntryPoint()`; `_validateSignature`; `_validateNonce(userOp.nonce)` (inherited, no account-level nonce); `_payPrefund(missingAccountFunds)` (inherited).

`_validateSignature(userOp, userOpHash)`:

1. `next = _replacementOf(userOp.callData)`: reverts `MalformedOperation` unless `callData.length >= 4 + 0x40` and the selector is that of `rotateAndExecute`; reads the first argument as an address using the standard ABI decoder (a word with non-zero upper 96 bits is a plain revert). The `calls` tail is **not** parsed during validation; a malformed tail makes the *execution* revert after the rotation.
2. `signer = _recover(userOpHash, userOp.signature)` (§4); `address(0)` for any invalid signature.
3. Valid only if `keys[signer] == 1`, `next != address(0)` and `keys[next] == 0`. Otherwise return `SIG_VALIDATION_FAILED` and change nothing.
4. Only now: `keys[signer] = 2` (emit `KeyRetired`), `keys[next] = 1` (emit `KeyAuthorized`); return `SIG_VALIDATION_SUCCESS`.

**Mandatory validation-time rotation.** Every authenticated UserOperation that **commits** therefore rotates: the authenticating key is retired and exactly one replacement is authorized, **before** execution starts. Execution never repeats the rotation, so an execution revert, out-of-gas or failed application call cannot undo it. A UserOperation whose `callData` is not `rotateAndExecute` cannot be authenticated.

**Prefunding.** The account pays any `missingAccountFunds` from its native ETH balance to the EntryPoint through the inherited `_payPrefund` (not overridden). An account therefore needs either an EntryPoint deposit or native ETH; native ETH alone is sufficient, including for a counterfactual account (§5). Native balance and EntryPoint deposit are **different**: the deposit pays gas only; the native balance can be spent by the account's calls and also covers a missing prefund. Wallets MUST NOT present them as interchangeable.

**ERC-7562.** Validation reads and writes only the sender's own storage (the `keys` mapping of the account itself) and uses `ecrecover`; it accesses no banned opcode. Verified on Rundler v0.11.0 in its normal mempool mode ([`docs/BUNDLER_VALIDATION.md`](docs/BUNDLER_VALIDATION.md)).

### 3.1 Edge cases (consequences of the rules above)

* **Replacement checks.** `next == 0`, a `next` that is active or retired, and `next == signer` (impossible: the signer is active, `next` must be state `0`) all give `SIG_VALIDATION_FAILED` and change nothing. The contract cannot know that a state-`0` `next` has already been exposed or is not the user's: that is a wallet check (§10, items 5-7).
* **Malformed `callData`** (shorter than 68 bytes or another selector) **reverts** validation with `MalformedOperation`: a bundler sees a simulation failure, not an authentication failure. A 68-byte head followed by a garbage tail authenticates and rotates, and the *execution* then reverts.
* **No expiry.** Validation returns plain success with no `validUntil`/`validAfter`: a signed, unsubmitted operation stays valid until its nonce is consumed or its signer is retired, and whoever holds it can submit it later. The wallet's journal, and its treatment of every signature as exposure, cover this.
* **Nonce lanes and bundles.** `_validateNonce` is empty, so every EntryPoint nonce key is accepted; but each operation retires its signer, so two operations signed by the same key cannot both validate, but several operations of the same account may validate in one bundle when they are authenticated by **distinct already-active keys** (subject to EntryPoint nonce rules and to bundler mempool rules, which typically allow one pending operation per unstaked sender: contract-level possibility is not mempool compatibility). Chained authority (the second operation signed by the first one's replacement) is possible at the contract level but is **not required** for multiple operations; the reference wallet nevertheless refuses to sign with a not-yet-active replacement key. All validations in a bundle run before any execution: a later validation sees an earlier rotation but not an earlier `retireKeys`.
* **Replay.** `userOpHash` binds chain id, EntryPoint, sender, nonce and all gas fields: no cross-chain or cross-EntryPoint replay of an operation.
* **Gas and funds.** Prefund paid from the native balance becomes an EntryPoint deposit; unused gas is refunded to the deposit, not to the native balance (recover it with an authenticated `entryPoint.withdrawTo` call). A bundler estimate made with a dummy signature takes the failure path and is cheaper than the success path: a wallet MUST use the conservative `verificationGasLimit` bound of [`docs/GAS_ESTIMATION.md`](docs/GAS_ESTIMATION.md) and never lower it from an estimate. Execution forwards all remaining gas; an out-of-gas or reverting call reverts only the execution (the rotation persists). A batch of one call re-raises its revert data; a longer batch wraps a failure in `ExecuteError(index, data)`.
* **Execution is CALL only** (no delegatecall path). An upgrade is the one way arbitrary code can run in the account's context (§9).
* **Factory.** `createAccount` is permissionless; `initialize` runs inside the proxy constructor (no initialization front-running); duplicate or zero keys revert, and so does the whole deployment. Factory events are not evidence of user intent.
* **Token callbacks.** The account inherits eth-infinitism `TokenCallbackHandler` (ERC-721 and ERC-1155 receivers, ERC-165 `supportsInterface`); other receiver standards (for example ERC-777 `tokensReceived`) are not covered.

## 4. Signature and hash

* **Hash.** The standard EntryPoint v0.9 `userOpHash` (EIP-712: domain `{name: "ERC4337", version: "1", chainId, verifyingContract: entryPoint}`, struct `PackedUserOperation` including `initCode`, `callData`, `accountGasLimits`, `preVerificationGas`, `gasFees`, `paymasterAndData`, without the signature field; as defined by EntryPoint v0.9, a trailing paymaster signature is excluded while its magic marker is kept, and an EIP-7702 `initCode` marker is hashed through the delegate in the sender's code). `userOpHash` commits to `callData`, hence to `next` and `calls`; **no other digest exists**. A reference implementation is `getUserOpHash` in `@bunker/core` with test vectors re-derived by an independent Python script (`packages/core/scripts/check_signature_vectors.py`).
* **Signature field.** Exactly 65 bytes, `r (32) ‖ s (32) ‖ v (1)`; `s` MUST be in the lower half of the curve order; any other length, high `s`, zero component or unsupported `v` yields `address(0)` (authentication failure).
* **Types (Safe convention).** `v = 27/28`: ECDSA over `userOpHash` itself (EIP-712 typed data). `v = 31/32`: ECDSA over the EIP-191 `personal_sign` wrapping of the 32 raw bytes of `userOpHash` (`keccak256("\x19Ethereum Signed Message:\n32" ‖ userOpHash)`), recovered with `v − 4`. Hardware wallets currently produce the `31/32` form.
* **What a device shows.** A device signing the `31/32` form displays a 32-byte hash (rendering is device and app dependent); it does not decode the operation. See §10 and [`docs/SIGNATURE_FORMAT.md`](docs/SIGNATURE_FORMAT.md).
* **Paymasters.** The account does not restrict `paymasterAndData` (with a paymaster, `missingAccountFunds` is 0); a paymaster signature is not committed by `userOpHash`; paymaster paths were not exercised and the reference wallet never builds paymaster operations.

## 5. Counterfactual deployment

A UserOperation MAY carry `initCode = factory ‖ createAccount(initialKeys, salt)`. The EntryPoint deploys the account before validation, then validates the operation as above, so **the first operation can deploy the account, execute application logic, pay gas from the account's own native balance (EntryPoint deposit zero) and rotate**, all atomically with respect to validation. This is tested through the real EntryPoint (`test_counterfactualDeploymentWithNativeBalancePrefundOnly` in `contracts/test/SimpleBunkerModeAccount.t.sol`) and Rundler (scenario S1b in `tests/bundler/e2e/run.mjs`). Fund the *predicted* address with ETH first; `verificationGasLimit` must cover the deployment (conservative bounds in [`docs/GAS_ESTIMATION.md`](docs/GAS_ESTIMATION.md)). Explicit deployment through `createAccount` by any transaction sender, and explicit EntryPoint deposits, remain available.

## 6. Storage layout

ERC-7201 namespace `bunker.storage.Account`, base slot `0x0f2bcd2587afdbd855ad533b9b25471ecbec1fcf7a330f019d0cc94645445f00` = `keccak256(abi.encode(uint256(keccak256("bunker.storage.Account")) - 1)) & ~bytes32(uint256(0xff))`. Struct: `mapping(address => uint8) keys` at `base + 0`, `mapping(bytes32 => bool) signed` at `base + 1`. Nothing is stored in low slots. The ERC-1967 implementation slot and the OpenZeppelin `Initializable` namespaced slot are the only other storage. Upgrading between the minimal and the optional native implementation preserves this layout ([`docs/STORAGE_LAYOUT.md`](docs/STORAGE_LAYOUT.md)).

## 7. Key derivation specification, version 2 (`DERIVATION_SPEC_VERSION = 2`)

Keys are derived from the user's BIP-39 seed (and optional passphrase) on the BIP-32 path

```
m / 44' / 60' / family' / 9999' / chainId' / index' / role' / key'
```

**Every component is hardened.** `family` ≥ 0 is an off-chain grouping (default 0), never on-chain state; `9999'` is the Bunker slot; `chainId` ≥ 1 and `< 2^31` (larger chain ids are rejected in this version); `index` is the Bunker account index within `(family, chainId)`; `role' ∈ {0', 1'}`; `key` is a counter ≥ 0 that increases with every rotation. **Role `0'` = emergency, `1'` = rotating** (normal). These roles are **wallet conventions**: the contract treats all keys alike. All components are `< 2^31`.

* The device or software signer returns the **address** of a path; the wallet MUST NOT request seeds, private keys or `xpub`s from a hardware wallet, and a wallet MUST NOT disclose a public key before the key signs. (The reference software test signer, `SoftwareSeedSigner`, derives private keys from a mnemonic **for development chains only**; this is intentional and unrelated to the hardware prohibition.)
* Initial keys of an account conventionally are `[rotating(0), emergency(0)]`; the replacement of a rotation by `rotating(k)` is `rotating(k+1)`; the emergency key is rotated through the same mechanism when used.
* Factory salt convention (a wallet convention, nothing on-chain depends on it): `keccak256("bunker-mode/account/v1/family=<family>/index=<index>")`, which with the ordered initial keys makes the account address recomputable from seed, factory and implementation alone (used by the recovery tool).
* A wallet MUST NOT use ordinary wallet paths (for example `m/44'/60'/0'/0/n`) for Bunker keys.
* Hardware behaviour of this path (Trezor Strict-mode refusal and the temporary Prompt workflow; Ledger silent acceptance) is recorded in [`docs/KEY_DERIVATION.md`](docs/KEY_DERIVATION.md) and [`docs/HARDWARE_COMPATIBILITY.md`](docs/HARDWARE_COMPATIBILITY.md).

## 8. ERC-1271

`isValidSignature(hash, signature)` returns the magic value `0x1626ba7e` only if `hash` was previously registered through `addSignedHash(hash)`, which is callable only from an authenticated execution (so registering a hash is itself a signed, rotating operation). The `signature` argument is ignored. The contract **never recovers a key** for ERC-1271: a rotating key does not sign off-chain messages. There is **no function to unregister** a hash: a registered hash stays valid, for any caller, and carries no domain separation. Consequences: an application that demands an ERC-1271 signature over an off-chain message needs a prior on-chain registration of that exact hash; replay across chains or accounts is the verifier's concern (the registered value is a bare hash). Compatibility of such flows with applications is not established.

## 9. Upgrades

UUPS. `upgradeToAndCall` is callable only by the account itself (from an authenticated execution), via `_authorizeUpgrade`. A new implementation replaces all of this specification: **an upgrade to any other code defeats every guarantee here**, so a wallet MUST pin the set of implementations it trusts (by address and runtime code hash, read from the ERC-1967 implementation slot `0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc`, never from a function the proxy exposes) and MUST refuse to sign operations that change the implementation to an unrecognized one. The storage layout (§6) MUST be preserved by any compatible implementation.

## 10. Wallet requirements (a signature primitive alone is not a safe wallet)

The chain cannot know that a signature was disclosed. A conforming wallet MUST:

1. **Journal.** Keep a durable, append-only, hash-chained record of signing intents, replacement reservations, signatures, submissions and observations, bound to the wallet identity (chain id and genesis hash, EntryPoint, factory, derivation family/index, signer kind, trusted implementations). A missing, empty, truncated or replaced journal is **not** evidence that no key ever signed: the wallet MUST refuse to sign (recovery-required), not start afresh.
2. **Intent before the device.** Durably record the intent (key, replacement, `userOpHash`) before asking any signer, via compare-and-append against the state the decision was based on. A weaker write than the required durability MUST NOT be treated as durable (durability is judged per write).
3. **Signature before disclosure.** Durably record the returned signature before it is sent anywhere (bundler, mempool, export). If it cannot be stored it MUST NOT be released and the key is treated as possibly exposed.
4. **Exposure states.** A key with a signing intent or signature is *possibly exposed*; *exposed* once disclosed; it stays exposed until its retirement is included **and** confirmed (the `finalized` block where available; a confirmation depth is only a heuristic and MUST NOT be called protocol finality). Every signing attempt, including failed, rejected, disconnected and unresolved ones, is tracked conservatively; uncertainty is treated as exposure.
5. **One replacement per operation.** A replacement key is reserved for one unresolved operation and MUST NOT be reused by another; a second signature by an exposed key requires an explicit override.
6. **Lock-out protection.** Before signing, simulate the key states after the mandatory rotation and the execution's `addKeys`/`retireKeys` calls (`checkKeyOutcome` in `@bunker/core`) over the *discovered* on-chain set, and refuse any operation that would leave the account with no active key it can sign with, retire the intended replacement, or otherwise lock the user out. The contract does not enforce this (a retirement of every active key is permitted).
7. **Replacement address.** Because a device cannot display it, the wallet MUST show the replacement address and SHOULD offer an independent export for verification by a separate tool (`packages/verifier`), ideally with the replacement obtained from a second source.
8. **Submission.** A signed operation MAY be retransmitted unchanged. A fee-only replacement keeps the nonce, replacement and calls and needs a new signature. Outer (`handleOps`) transactions from a submission EOA MUST be journaled byte-for-byte before sending; a transaction nonce is released only by chain consumption, identical retransmission or explicit same-nonce replacement, never by an ambiguous RPC error; replacement ownership is established from the stored signed bytes.
9. **Hardware session hygiene.** Serialize device sessions; restore any relaxed device safety setting and read it back; treat an interrupted session as a state the user must acknowledge.
10. **Recovery without the wallet database.** Provide a tool that can derive keys from the seed and the factory/implementation, discover key states on chain, and build a recovery operation (`retireKeys` for compromised or exposed keys) signed by the emergency key. Retiring a key does not establish that an attacker has not already used its authority.

Reference implementation: `packages/wallet`; rules in [`docs/OFFCHAIN_ARCHITECTURE.md`](docs/OFFCHAIN_ARCHITECTURE.md) and [`docs/INTEGRATORS.md`](docs/INTEGRATORS.md).

## 11. Validation versus execution

*Validation handles the security consequences of signing; execution handles account management.* Validation does exactly one thing: the mandatory rotation. Additional retirement (`retireKeys`), additional authorization (`addKeys`), ERC-1271 registration and upgrades are ordinary calls inside `calls`, undone if the execution reverts. Same-bundle behaviour: a `retireKeys` in one operation does not affect another operation of the same bundle that already passed validation. A rotation persists even when the application call fails, therefore "included" does not mean "the requested retirement happened"; wallets MUST read `keys(address)` after inclusion.

## 12. Threat model and limitations (summary; full: [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md))

Adversaries: a retrospective quantum attacker (recovers private keys of any public key ever disclosed); malicious or unavailable RPC/bundler/builder (censor, delay, drop, observe signatures); a malicious dapp or page; chain-level events (reorgs, reverted bundles, dropped operations); local malware on the signing host (limited to hardware-signer damage control; out of scope for software signers). **Out of scope:** a real-time quantum attacker (breaking a key inside its exposure window), post-quantum authentication, protection of assets that depend on the account's retired keys elsewhere, protection after an upgrade to different code, compromise of the seed.

Known limits: the device signs a hash and cannot show the replacement (a compromised host can substitute its own replacement; mitigated only by independent verification the user actually performs); equal authority of all active keys; the journal is local and cannot know of copies of a signature disclosed elsewhere; confirmation depth is not finality; recovery after an attacker has already exercised an active key is not guaranteed.

## 13. Evidence and status

Implementation: contracts and reference wallet exist. Automated tests: Foundry (unit, fuzz, invariants, ERC-7562 traces), Rundler v0.11.0 end-to-end on a local chain, wallet/CLI/extension suites. Physical hardware: the CLI and the production browser extension were run by the maintainer on a Trezor Model T and a Ledger Nano S+, with some flows not exercised (browser direct submission, rejection/disconnection, the locked-Ledger retry) ([`docs/HARDWARE_COMPATIBILITY.md`](docs/HARDWARE_COMPATIBILITY.md)). **Formal verification: none** ([`docs/FORMAL_VERIFICATION_PLAN.md`](docs/FORMAL_VERIFICATION_PLAN.md) is a plan). **Independent audit: none.** Nothing has been deployed to a public network.

## 14. Optional EIP-8141 implementation

`NativeBunkerModeAccount` additionally accepts EIP-8141 frame transactions. It is experimental, tied to one draft revision and one client, and independent of everything above: removing every `native/` directory leaves a complete ERC-4337 project (`scripts/check-native-removal.sh` builds an isolated copy of the tracked files without any native directory, adjusts the workspace and package-export declarations, reduces the lockfile to the original minus the native workspace, installs cleanly, builds and tests it, and runs the independent Python vector check). See [`docs/native/`](docs/native/EIP8141_DESIGN.md).
