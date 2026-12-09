# Guide for external wallet and library developers

Status: experimental research code. Read this before building on any package here. **A library that exposes the correct signature primitive is not, by itself, a safe Bunker wallet.**

## 1. What to integrate with, and how stable it is

| Layer | Where | Stability |
|---|---|---|
| On-chain ABI of the minimal account and factory (`rotateAndExecute`, `retireKeys`, `addKeys`, `keys(address)`, `createAccount`, `getAddress`), signature format, derivation path v2 | `contracts/`, `docs/SIGNATURE_FORMAT.md`, `docs/KEY_DERIVATION.md` | **Frozen for existing deployments.** A change is a new versioned format (new derivation spec version, new signature types), never an in-place edit. Still research-stage: nothing has been audited. |
| `@bunker/core`: `bunkerPath`, `getUserOpHash`, `signUserOpHash`/`recoverSigner`, `encodeRotateAndExecute`, `encodeRetireKeysCall`/`encodeAddKeysCall`, `checkKeyOutcome`, gas bounds | `packages/core` | **The layer to depend on.** Pure functions with test vectors (`packages/core/test/vectors/`, also checked by an independent Python script). Semver-style discipline from `0.1.0`; until then pin an exact commit. |
| `@bunker/wallet`: exposure journal, `signPrepared`, `prepareNextOperation`, submission, reconciliation, vault | `packages/wallet` | **Experimental.** Interfaces and the journal entry format may change; the journal is validated by a schema and has been migrated additively so far, but there is no migration guarantee. |
| Hardware adapters | `packages/signers-hw`, `packages/signer-trezor` | Experimental. |
| CLI, extension, recovery tool | `packages/cli`, `packages/extension`, `packages/recovery` | Tools, not APIs. The extension is an engineering harness. |
| Independent verifier | `packages/verifier` | **A separate trust root by design**: it imports nothing from `@bunker/*`. Keep it independent; do not make a wallet's own display the only check. |
| Optional native (EIP-8141) | `contracts/src/native`, `@bunker/core/native` | Experimental, tied to draft revision `f1bcca1b` and one client. **Not needed** for the minimal account: no integrator of the ERC-4337 account has to install or build it. |

Versioning: packages are `0.0.x` and unpublished. Format identifiers are explicit where a format can change (`DERIVATION_SPEC_VERSION = 2`, `bunker-expected-addresses/1`, `bunker-hw-plan/v2`, the journal `v` fields). Breaking changes will be listed in `docs/CHECKLIST.md` and `docs/DECISIONS_PENDING.md` with the commit that introduced them.

## 2. The signing model in one page

* **Authentication.** The account authenticates the standard ERC-4337 EntryPoint v0.9 `userOpHash` (EIP-712 over the packed operation). Signature = `r(32) ‖ s(32) ‖ v(1)`, low-`s`, `v = 27/28` (ECDSA over the hash) or `v = 31/32` (ECDSA over its EIP-191 `personal_sign` wrapping, the form hardware wallets can produce). Details and rejected variants: `docs/SIGNATURE_FORMAT.md`.
* **Rotation lives in `callData`.** `callData = rotateAndExecute(next, calls)`; the `userOpHash` covers it. During validation the account recovers the signer, requires it to be active, **retires it**, **authorizes `next`**, then runs `calls` in execution. The rotation persists even if execution reverts.
* **Keys.** State `0` never seen, `1` active, `2` permanently retired. Any active key may sign any operation and retire another (equal authority). "Normal"/"emergency" are *wallet conventions* in the derivation path role (`1'`, `0'`), not on-chain privileges.
* **Derivation.** `m/44'/60'/family'/9999'/chain'/index'/role'/key'`, all hardened. The hardware device returns the **address** of each path; the public key is not disclosed until the first signature.
* **What the device shows.** A 32-byte hash. It does not decode the operation. The replacement address is the security-critical parameter and cannot be verified on the device screen.

## 3. Minimal example

[`examples/external-wallet.mjs`](../examples/external-wallet.mjs) uses only `@bunker/core` and `viem`. Subcommand `setup` creates and funds a reproducible example account on a **local** chain (public Hardhat funder key; the script refuses any chain id other than 1337/31337); `run` derives the signing key and its replacement with `bunkerPathString`, encodes `rotateAndExecute`, assembles the `PackedUserOperation`, prints it **unsigned**, hashes it and cross-checks `EntryPoint.getUserOpHash`, signs, recovers the signer, prints the signed operation, and with `--submit` distinguishes bundler **acceptance from rejection**, then watches for inclusion and for the signing key to read as retired, and prints independent `cast`/`curl` commands for the same checks. It uses the **public** Hardhat test mnemonic and fixed demonstration gas values (see `docs/GAS_ESTIMATION.md`). **It is deliberately missing the journal**, which is what makes a wallet safe. Verified against the local dev chain with Rundler.

```bash
node examples/external-wallet.mjs setup --factory $(cat .bunker-dev/factory.txt)
node examples/external-wallet.mjs run   --factory $(cat .bunker-dev/factory.txt) --submit
```

To consume `@bunker/core` from a separate project while it is unpublished, see the README ("Using `@bunker/core` from another project").

## 4. Journal ownership and exposure responsibilities

The chain cannot tell a wallet that a signature has leaked. The wallet owns that knowledge. An integrator must implement, or reuse from `@bunker/wallet`, **all** of the following:

1. **One durable, append-only record per installation**, bound to the wallet identity (chain id and genesis hash, EntryPoint, factory, derivation family/index, signer kind, pinned implementations). An empty or missing journal is *not* evidence that no key ever signed: refuse to sign (recovery-required) rather than start over.
2. **Intent before the device.** Durably record "key K will sign operation H, replacement R" *before* asking the device (compare-and-append against the state the decision was based on, so concurrent contexts cannot both decide).
3. **Signature before disclosure.** Durably record the returned signature *before* it goes anywhere (bundler, mempool, export). If it cannot be stored, do not release it, and treat the key as possibly exposed. Judge durability by the specific write, not by mutable store state.
4. **Exposure state.** Any key that has a signing intent or signature is *possibly exposed*, and *exposed* once disclosed, until the retirement is included **and** confirmed (use the `finalized` block where available; a confirmation depth is a heuristic and must never be called protocol finality).
5. **Replacement reservation.** One replacement key per unresolved operation; never reuse a reserved replacement for another operation; never sign a second variant with an exposed key without an explicit, informed override.
6. **Submission rules.** A signature may be retransmitted unchanged. A fee-only replacement keeps the same nonce, replacement signer and calls, and needs a new signature (it exposes the signer again). Outer (handleOps) transactions from a submission EOA must be journaled byte-for-byte *before* sending, and a nonce is released only by chain consumption, identical retransmission or explicit same-nonce replacement, never by an ambiguous RPC error.
7. **Hardware session hygiene.** Serialize device sessions across windows/tabs; restore a Trezor's safety checks and read them back; treat an interrupted session as a state the user must acknowledge.
8. **Independent verification.** Offer an export the independent verifier can check, and encourage an independently obtained replacement address.

The wallet's rules are specified in `docs/OFFCHAIN_ARCHITECTURE.md` and implemented in `packages/wallet/src/{exposure,signing,submit,eoa-tx,journal*}.ts`.

## 5. Things integrators routinely get wrong

* Treating "the bundler returned a hash" as "the key is retired". It is not: the key stays exposed until inclusion *and* confirmation.
* Treating state `0` of a key as proof it never signed.
* Assuming the hardware screen verifies the operation, or that disabling blind signing protects against a compromised host.
* Reusing the retirement-by-validation assumption for execution: a `retireKeys` inside execution can revert while the validation-time rotation persists.
* Presenting the account's native balance and its EntryPoint deposit as interchangeable (the deposit pays gas but cannot be spent by the account's calls; the native balance can do both, because `BaseAccount` pays any missing prefund from it).
