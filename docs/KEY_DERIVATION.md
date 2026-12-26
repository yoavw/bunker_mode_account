# Key derivation specification (version 2)

Status: **current specification, `DERIVATION_SPEC_VERSION = 2`** (`packages/core/src/derivation.ts`). Experimental research code; nothing here is formally verified or audited.
Evidence labels as in `HARDWARE_COMPATIBILITY.md`: `[device]` = user-performed on a physical device; `[auto]` = automated tests with software keys or fakes (not hardware evidence).

* The eight-component path was derived and used for `personal_sign` on a **Ledger Nano S** (Ethereum app 1.16.0) and a **Trezor Model T** (firmware 2.8.1), on the test slot `m/44'/60'/0'/8888'/1'/0'/0'/0'`, with the signature verified locally `[device]` (`docs/evidence/2026-12-07-path8/`).
* The production path (slot `9999'`) was then used end to end through the CLI and the production browser extension on a Trezor Model T and a Ledger Nano S+ `[device]` (`HARDWARE_COMPATIBILITY.md`, "End-to-end wallet evidence"). Other models, firmware and Ethereum app versions are untested.
* Test vectors come from an independent implementation (Foundry `cast`): `packages/core/test/vectors/derivation.json` (12 vectors, families 0, 1, 7 and 2^31−1) `[auto]`.

## Path

```
m / 44' / 60' / family' / 9999' / chainId' / index' / role' / key'
```

Example (Ethereum mainnet, family 0, bunker account index 0): first rotating-sequence key `m/44'/60'/0'/9999'/1'/0'/1'/0'`, next `…/1'/1'`; first emergency-sequence key `m/44'/60'/0'/9999'/1'/0'/0'/0'`. Conventional EOAs stay at their usual paths (e.g. `m/44'/60'/0'/0/0`); the hardened bunker namespace is distinct from every conventional branch.

* Every component is hardened. There is **no** weaker, Strict-Trezor-compatible profile (decision D1).
* `family'`: the *key family*, `0 ≤ family < 2^31`, **default 0**, selectable explicitly. It groups related credentials (other account schemes, other protocols) derived from one seed under one logical user account, following the emerging Seed Phrase Key Families convention. It is an **off-chain grouping parameter, not on-chain state**, and does not imply that all signing authorities of one bunker account derive from the same seed or family.
* `9999'` is the bunker-mode **scheme identifier** inside a family. It is *proposed*, **not registered** with any ecosystem registry; claim nothing until it is. The hardware-diagnostics test namespace uses `8888'` so test keys can never be authorities.
* `chainId'`: the chain id as one hardened index, `1 ≤ chainId < 2^31`. **Chain ids ≥ 2^31 are rejected with an explicit error**; they are never split, truncated or hashed. A version that needs them must define a new unambiguous encoding and bump the specification version.
* `index'`: the bunker account index within (family, chain), `0 ≤ index < 2^31`, starting at `0'`.
* `role'`: **`0'` = emergency sequence, `1'` = rotating sequence** (decided, D12; the library accepts only these two values). Roles are a wallet and recovery-tool convention that only separates derivation sequences; **the contract does not know roles** (D3) and every active key has equal on-chain authority.
* `key'`: `0 ≤ key < 2^31`, the rotation counter within a (family, chainId, index, role) sequence.

Wallet convention (not part of the path, nothing on-chain depends on it): the factory salt of the default account of a (family, index) is `keccak256("bunker-mode/account/v1/family=<family>/index=<index>")` (`accountSaltPreimage`). With the initial key order `[rotating key 0, emergency key 0]` the account address can be recomputed from the seed, the factory and the implementation. (The `v1` in that string is its own label, unrelated to the derivation specification version.)

## Rules

* **Hardware signers.** The library never asks a hardware wallet for a seed, a private key or an extended public key. Hardware signers return addresses or signatures only.
* **Software test signer.** `SoftwareSeedSigner` (`packages/wallet/src/signer.ts`, also used by the CLI behind an explicit flag) is intentionally different: it takes a BIP-39 mnemonic and derives private keys in process memory. It gives none of the protection of a hardware wallet and is for tests and development chains only. The prohibition above concerns devices, not this signer.
* The same namespace is used for normal and emergency keys (no shallower emergency path). The CLI, the recovery tool and any wallet that accepts a custom path can reproduce it.
* **Trezor:** devices in Strict mode refuse the path (`Forbidden key path`); wallets request *temporary* Prompt mode through the D6 consent workflow (never PromptAlways, never overwriting a stored preference), and each use of the path shows an "unknown derivation path" confirmation on the device `[device]`. **Ledger:** the path is accepted silently; derivation depths 3 to 10 were accepted and depth 11 was refused on a Nano S `[device]`.

## Versioning

The specification is versioned by `DERIVATION_SPEC_VERSION`. The path shape is fixed within a version and does not encode the version. Any change to the shape, the role meanings, the index limits or the chain-id handling is a new version, recorded here with its reason and new vectors.

## Discovery and recovery

Re-deriving keys later works only under these conditions; this document promises no recovery outcome:

* the seed (and the BIP-39 passphrase, if one was used) is still available and was never disclosed;
* derivation is hardened throughout, so no parent or sibling key can be computed from a revealed child key or from public data;
* the same passphrase and, for hardware wallets, the same device seed are used (a different passphrase yields a different, unrelated key tree);
* the exact path parameters are known: **exported configuration and recovery instructions must include `family`**, together with `chainId`, `index`, role and the key counters. The recovery tool accepts explicit `--family` and `--index`.

Discovery behaviour of the library:

* Never infer that a family is unused from the absence of transaction history on its conventional EOA: it may hold bunker accounts, or credentials of other schemes and chains.
* Discovery is **bounded** and explicit: the caller names a family (default 0) and an index; the key scan per role is a sliding scan over `key` indices that stops after a gap of consecutive unused (state 0) indices (default 2) with a hard cap (default 64) (`packages/wallet/src/discovery.ts`). It never scans unboundedly.
* One (family, index, role) can have **several simultaneously active keys** (additional authorities added with `addKeys`, or pending replacements). The authoritative state is `keys(address)` on-chain; `KeyAuthorized`/`KeyRetired` events only help find addresses the scan would miss. An active key that is not derivable in the scan is reported as foreign, never assumed usable. A state-0 key is not automatically safe (its public key may have been exposed by an unresolved operation).
* The recovery workflow is in `RECOVERY.md`. The CLI recovery tool exists and was run physically on both devices (CLI, user-performed); an experimental independent static browser recovery page now exists (`packages/recovery-app`; status, evidence and limitations: `docs/recovery/RELEASE.md`).

## Known limitations

* Chain ids ≥ 2^31 are unsupported (explicit error).
* Third-party wallets rarely allow entering an eight-component hardened custom path; the path is reproducible with this project's recovery tool and CLI and with any wallet that accepts the exact path, but this is not a guarantee for any particular third-party wallet.
* Trezor users must accept the temporary Prompt-mode workflow; the device then also relaxes other safety checks until restored or restarted.
* The `9999'` slot is not registered with any registry; a collision with another scheme that later claims it cannot be excluded.

## History

| Version | Path | Status |
|---|---|---|
| 1 | `m/44'/60'/9999'/chain'/account'/role'/key'` (seven components) | approved 2026-12-06 (D1) on Ledger Nano S and Trezor Model T seven-component signing evidence; **never used by a deployed account; not supported by the library** since version 2. Early hardware reports and vectors that use it remain accurate as history (`PHASE0_FINDINGS.md`, `HARDWARE_COMPATIBILITY.md`, `docs/evidence`). Role values were the same as in version 2. |
| 2 | `m/44'/60'/family'/9999'/chain'/index'/role'/key'` (eight components) | current. 2026-12-07 (maintainer): key families; `account'` renamed `index'`. No dual-path compatibility logic. Vectors regenerated with an independent implementation. |
