# Off-chain architecture (approved 2026-12-07; status updated 2026-12-09)

Status: **approved by the maintainer on 2026-12-07 with the modifications recorded in §7 and §8** (U1-U10 and the architecture-review clarifications), and **implemented** in the packages listed in §1.1. It follows `PROJECT_SPEC.md` and the approved decisions (D1-D11) and only reopens a point where a concrete problem was found (marked **PROBLEM**). Sections 2-8 are the design rationale and decision record; where a later implementation differs from a sentence there, §1.1 and the code are authoritative, and the differences known today are listed in §1.3.
Evidence levels: `[auto]` automated tests on one machine (software keys, a scripted fake Trezor, a geth dev chain and Rundler v0.11.0); `[device]` user-performed physical runs reported by the maintainer (CLI on a Trezor Model T and a Ledger Nano S+; the production browser extension with a software signer, a Trezor and a Ledger; see `HARDWARE_COMPATIBILITY.md` and `docs/evidence/`); `[source]` read from the code. Nothing is audited or formally verified.

Principle: *validation handles the security consequences of signing; execution handles account management.* Lock-out prevention, exposure tracking, key discovery, submission-EOA protection and convenience live in the wallet.

## 1. Current architecture

### 1.1 Packages (`packages/*`) `[source]`

| Package | Role | May import |
|---|---|---|
| `@bunker/core` | Pure, platform-free: derivation v2, `userOpHash`, signature format, `rotateAndExecute`/`addKeys`/`retireKeys` codecs, `checkKeyOutcome` (lock-out), gas bounds and schedules. `@bunker/core/native` is the optional EIP-8141 helper | `viem` |
| `@bunker/wallet` | Operation preparation and estimation (`estimate/`), the `Signer` interface, signing with the exposure journal (`journal*.ts`, `exposure.ts`, `signing.ts`), bundler and direct submission (`submit.ts`, `eoa-tx.ts`), monitoring/reconcile, key discovery, address book, wallet identity, implementation policy, vault and submission-EOA storage, sweep. ERC-4337 only; imports no native module. `@bunker/wallet/node` holds Node-only stores (file journal, file EOA) | `core`, `viem`, `@scure/bip39` |
| `@bunker/signers-hw` | Ledger and Trezor adapters to the wallet's `Signer` interface; platform-free (the caller supplies an already-open device object); shared by the CLI and the extension | `core`, `wallet` |
| `@bunker/signer-trezor` | Trezor transport/session on `@trezor/transport-common` + `@trezor/protobuf` (Node USB and browser WebUSB, consent-based temporary Prompt workflow, safety-check restoration); no Trezor Connect or Suite | none of ours |
| `@bunker/cli` (`bunker`) | Command-line shell over the wallet; opens Ledger (Node HID) and Trezor (Node USB) | `core`, `wallet`, `signers-hw`, `signer-trezor` |
| `@bunker/extension` | Chromium Manifest V3 extension: background worker, dedicated signing window, wallet page, IndexedDB journal, encrypted vaults, WebHID/WebUSB signers (`docs/EXTENSION.md`) | `core`, `wallet`, `signers-hw`, `signer-trezor` |
| `@bunker/verifier` (`bunker-verify`) | Independent operation verifier: CLI and single-file offline page; ERC-4337 operations only (`VERIFIER.md`) | **only `viem`** (enforced by `test/independence.test.ts`) |
| `@bunker/recovery` (`bunker-recover`) | Emergency recovery without the wallet's database, direct submission only, plus `export-addresses` (`RECOVERY.md`) | `core`, `wallet`, `cli` (it reuses the wallet's preparation, signing and direct-submission code and the CLI's signer opening and I/O; it does not read the wallet's database) |

Outside `packages/`: `contracts/` (the minimal account, the factory and the optional `src/native/` account), `tests/` (bundler, wallet, native and extension e2e), `scripts/` (including `check-native-removal.sh`).

### 1.2 Dependency rules that are checked mechanically

`packages/wallet/test/import-graph.test.ts`: `estimate/` never imports the signer, signing, journal, exposure, submit, EOA or bip39 modules, and nothing in the ERC-4337 wallet imports `native/`. `packages/verifier/test/independence.test.ts`: the verifier imports no `@bunker/*` package and no relative path into another package. `scripts/check-native-removal.sh`: the ERC-4337-only tree builds and passes without any `native/` directory. Everything else in this section is convention, not enforced.

### 1.3 Where the implementation differs from the original proposal (§2-§8)

* There are no `@bunker/signer-software` or `@bunker/signer-ledger` packages: the software signer lives in the CLI (`cli/src/signers.ts`, dev only) and the extension (`extension/src/common/signers.ts`), and Ledger and Trezor sit in `@bunker/signers-hw` (plus `@bunker/signer-trezor` for the transport).
* There is no `@bunker/submit` package: direct submission is `packages/wallet/src/submit.ts`, used by the CLI, the extension and `bunker-recover`.
* `@bunker/recovery` is not independent of the wallet code: it imports `@bunker/wallet` and `@bunker/cli`. Its independence is from the wallet's **database and state** only. The independent checks are the verifier and the expected-address export.
* The verifier has no native frame-transaction plugin (`VERIFIER.md`).
* The browser extension exists (a working shell, not a static recovery page); An **experimental** independent static browser recovery page now exists (`packages/recovery-app`; status, evidence and limitations: `docs/recovery/RELEASE.md`).
* OS keychain storage for the submission key (U5) is not implemented; counterfactual first-operation deployment is not wired into `prepare()` (`WALLET.md`).
* Cached replacement keys and a reusable hardware session remain proposals (`ADDRESS_RECORDS.md` §6, §8).

## 1.4 Historical proposals (superseded; kept for the decision record)

The first version of this document (2026-12-07) proposed the module map below before the code existed. It is **not** the current repository layout:

```
@bunker/core            pure: derivation v2, userOpHash, codecs, checkKeyOutcome, gas bounds
@bunker/wallet          operation preparation, estimation, signer interface, key discovery, exposure journal, bundler + direct submission, monitoring
@bunker/signer-{software,ledger,trezor}   (proposed as three packages)
@bunker/submit          (proposed) standalone direct-submission utility with no wallet state
@bunker/verifier        independent verifier, imports NOTHING of core/wallet
@bunker/recovery        (proposed) static recovery tool importing core codecs/derivation only, never the wallet
bunker-cli, extension   thin shells over @bunker/wallet
```

## 2. Estimation and preparation (§5.1 of the request)

**How the rule "estimation never touches a real signer or sends a real signature" is enforced, not remembered:**

1. *No parameter.* `estimate()` and `prepare()` take no `Signer`, no signature and no private key. The only signing object in the `estimate/` module is an **ephemeral random dummy key created inside the call** (`generatePrivateKey()`), whose address is registered in a process-local set. A production `Signer` type is not importable from `estimate/` (import-graph test).
2. *Types.* `UnsignedUserOp` has **no `signature` field**. `EstimationUserOp` is constructed only by `estimate/` (dummy signature, branded). `SignedUserOp` is constructed only by `sealSignature(prepared, signer.sign(...))` after the signer's result is verified (recover == expected signer, digest == expected digest).
3. *Allow-list at the transport.* The remote estimation RPC wrapper (`eth_estimateUserOperationGas`, `eth_call` with overrides) accepts only `EstimationUserOp` **and re-checks** that its signature recovers to a registered dummy address; anything else throws before any network call. (Allow-list, not a deny-list of "real" keys, so an unknown or imported signer cannot slip through.)
4. *The signing step cannot be reached with an unprepared op.* `Signer.sign` is only called from `signPrepared(prepared, …)`; `PreparedOperation` is immutable and content-addressed (`userOpHash`), carrying the outcome check, the digests and the review bundle. Gas, fees, nonce, `initCode`, replacement signer and calldata are all in it; changing a field yields a different object.

**What `prepare()` produces:** a complete unsigned operation (sender, nonce incl. lane, factory data, all gas limits, fees, replacement signer `next`, application calls) plus: the standard `userOpHash`, the EIP-191 digest, the decoded review, `checkKeyOutcome(...)` (mandatory: a non-empty `problems` list makes `prepare()` throw; there is no override flag in the library API), and an exportable JSON for the independent verifier and for offline signing.

**Gas, without a bundler** (direct submission and recovery must work when bundlers are down):
`verificationGasLimit` = the conservative per-implementation/schedule/counterfactual bound (`verificationGasBound`, never lowered by an estimate); `preVerificationGas` = local formula (calldata cost + EntryPoint fixed overhead, with margin); `callGasLimit` = local simulation on a node the user controls with the dummy key made active by a **state override** (as the Rundler harness does), with `eth_call` of the inner calls from the account as a fallback, then a margin. A bundler estimate, when available, may only **raise** values (`raiseOnly`). If the RPC provider supports neither state override nor a usable fallback, `prepare()` asks for explicit gas limits rather than guessing (**decision U6**).
**Fees:** `maxFeePerGas` = 2 × current base fee + priority (configurable), because the account only pays `min(maxFee, baseFee + priority)`; the cost of headroom is the larger prefund reservation, which is refunded. This is what makes retransmitting the same signed op robust against rising base fees.

## 3. Signing, exposure and submission state machine (§5.2)

**Two ledgers, because the security objective is about keys, not operations.**

*Operation record* (keyed by `userOpHash`, append-only journal, `fsync` before every external effect):

```
PREPARED ──sign intent persisted──▶ SIGNING ──device returns──▶ SIGNED ──first send──▶ SUBMITTED(channels…)
                                       │ crash/unknown                        │
                                       ▼                                      ├─▶ INCLUDED(block, success?) ─▶ ROTATION_OBSERVED ─▶ FINALIZED
                              SIGNING_UNRESOLVED (treated as SIGNED)          ├─▶ REORGED (back to SUBMITTED)
                                                                              ├─▶ BUNDLE_REVERTED (key still active)
                                                                              └─▶ UNRESOLVED {REJECTED | UNDERPRICED | NONCE_USED_BY_OTHER | NO_INCLUSION_TIMEOUT}
```

*Key exposure ledger* (keyed by signing address): `UNDISCLOSED` → `POSSIBLY_EXPOSED` (a `SIGNING` intent exists) → `EXPOSED_PENDING` (signature exists; disclosed or assumed disclosed) → `RETIRED_OBSERVED` (receipt shows `KeyRetired`) → `RETIRED_FINAL` (read of `keys(address)==2` at a finalized block). A key that has ever signed is in the **signed set**: never authorized again (`checkKeyOutcome.exposed`), whatever its on-chain state says.

**Persistence order.** (1) write `PREPARED` (unsigned op, review bundle, reserved key indices); (2) write `SIGNING` {`userOpHash`, signer key id} **before** the device is asked; this already moves the key to `POSSIBLY_EXPOSED`; (3) after the device returns and the signature verifies locally, write `SIGNED` with the signature **before any network I/O**; (4) every channel attempt is journalled before sending and updated after; (5) the final state is derived from chain reads, never from "a tx hash was returned". Journal entries are hash-chained, which detects truncation of a half-written tail, accidental corruption and reordering. **It does not protect against an attacker who can replace or roll back the whole journal**: that attacker can recompute every hash (the chain is not anchored anywhere). The journal holds no private keys, but pending signatures and signed operations are security-sensitive (§8).

**What "sign once" means here:** per prepared operation the normal flow signs once and submits promptly; but it is not a rule that blocks recovery. The goal is minimum unnecessary exposure and minimum exposure *duration*.
- *Same signed op, any channel, no device:* retransmission to another bundler, to the direct path, or again to the same one never asks the device (idempotent by `userOpHash`; checked against `getNonce`/`UserOperationEvent`/`keys` first).
- *A new signature* is a distinct, visible step ("replacement operation"), taken only when the exact op can no longer be included, and it always uses the **same nonce** (so it is mutually exclusive with the original) and, by default, the **same `next`** (so whichever lands produces the same rotation). A fee-only replacement keeps calls identical and needs one device confirmation; changed calls require a fresh review. The same already-exposed signer signs again, which adds no new key to the signed set.

**Failure policies** (all conservative toward "get the exposed key retired"):

| Situation | Policy |
|---|---|
| Bundler rejects (validation/policy) | record `REJECTED(reason)`; do not re-sign; offer direct submission of the same signed op; show whether the rejection says anything about the op (e.g. AA23 means a bug: stop) |
| Bundler unreachable | same op → next bundler or direct; never needs the device |
| Base fee rises / signed fee too low | headroom (§2) prevents most; otherwise wait or resend same op; if still `UNDERPRICED` after the configured window → replacement operation (same nonce, `next`) |
| Nonce conflict | same lane + other op consumed it → `NONCE_USED_BY_OTHER`: read chain state, decide by `keys()` whether our signer is still active; independent lanes do not conflict |
| Direct submission fails (outer tx reverts / underfunded / dropped) | outer failure ≠ op failure: re-check inclusion and `keys()`; bump the outer tx (same nonce, ≥ 12.5 % fee bump) or resend; the op is unchanged |
| Whole-bundle revert | rotation did **not** happen: key remains active and exposed → resend same op, status `BUNDLE_REVERTED` shown prominently |
| Included, execution failed (`success=false`) | rotation **persisted** (key retired, replacement active); the application effect and any `addKeys`/`retireKeys` did **not** happen; report both truths; for recovery follow `RECOVERY.md` (retry signed by the replacement) |
| Reorg | `INCLUDED` regresses to `SUBMITTED` if the receipt vanishes; only `finalized`-tag state yields `FINALIZED`; re-run the idempotency checks |
| Crash during signing | on restart `SIGNING` without a signature = `SIGNING_UNRESOLVED`: key treated as exposed (a signature may exist outside the wallet); user is told; the next action is a prepared rotation of that key (new `PREPARED`, reuse of `next` only if `next` never signed) |
| Crash during submission | journal shows the attempt; reconcile by querying the chain, then resend (idempotent) |
| Concurrent wallet instances | file lock on the journal for one machine; across machines no coordination is possible: every signing step and every resend re-reads chain state first (`keys`, nonce, `UserOperationEvent`); independent installations can select the same replacement key or reserve the same unused key for different operations; re-reading chain state reduces the race but cannot eliminate it, and this is **not** claimed to be harmless. Conflicts are handled conservatively through the unresolved-operation workflow (§8). No distributed locking, no extra on-chain state |
| Several pending operations (several keys/lanes) | one exposure record per key, one lane per op; replacement-key indices are **reserved** in the journal (`reserveKeyIndex`) so two pending ops never name the same `next`; unresolved ops are listed together, each with its exposed key |
| Loss of local state | nothing is required from the old database: rediscover from chain (§4); because exposure cannot be reconstructed, every active key found is treated as *possibly exposed* and the first action offered is a prompt rotation (and retirement of keys that are not wanted); documented limitation (`PROJECT_SPEC.md` §4.5) |
| Emergency recovery | the dedicated `retireKeys` operation of `RECOVERY.md`, prepared and verified by the recovery tool without any wallet database; success only when `keys()==2` is observed |

**Warning on time-in-exposure:** every `EXPOSED_PENDING` key has a timer; exceeding the configured threshold raises a persistent warning and, if enabled, triggers the automatic fallback (§5).

## 4. Key discovery and multiple active keys

Per (family, index, role): derive a **bounded window** of `key` indices (default 0..N, N small, resumable, hardware-friendly with progress), read `keys(address)` (authoritative), use `KeyAuthorized`/`KeyRetired` events only to narrow the window and to find *additional* addresses (those added by `addKeys` that this wallet may not control, reported but never assumed usable). Skip candidates with nonzero EOA nonce (best-effort, documented as insufficient). The ERC-4337 nonce is only a search hint. The result is a *set* of active keys, split into controlled (derivable here) and foreign. The default configuration (one rotating + one emergency key) is a window of two roles with one active key each; extra keys and lanes are opt-in (`bunker keys add`), never maintained automatically.
`checkKeyOutcome` takes this set as input, so lock-out prevention uses the real, discovered, post-operation state.

## 5. Direct submission and the submission EOA (§5.4, §5.5)

**PROBLEM with the current spec text (§5.1):** it requires a *separate derivation namespace* for the wallet-managed submission EOA. Your decision supersedes it: an independent random key, not derived from any bunker seed. `PROJECT_SPEC.md` §5.1 is updated accordingly (targeted edit).

- **Generation/import:** 32 random bytes from the platform CSPRNG, range-checked; import of an existing key; or an *external* EOA (hardware/injected wallet) which then needs interaction and cannot do unattended fallback. The key is never a bunker key and never an authority of the account (the library refuses `submissionEoa ∈ keys(account) ∪ derived bunker addresses`, and `checkKeyOutcome` flags it if it appears in `addKeys`).
- **Storage (decision U5):** CLI: OS keychain where available, else an encrypted file (argon2id/scrypt → XChaCha20-Poly1305), with an explicit opt-in for an unencrypted 0600 file for unattended use; extension: WebCrypto wrapping key in IndexedDB. Replaceable at any time without touching the account.
- **Funding and balance:** the target reserve is `k ×` the estimated cost of one worst-case `handleOps` (configurable `k`, default 3); warnings below one transaction's cost and above a configurable multiple of the reserve (never a fixed ETH figure); the wallet shows its address only on a "gas funding" screen with the label *ordinary software-managed EOA, operational gas only*.
- **Outer gas estimate without disclosing the real signature:** the outer gas limit is **computed** from the op's own limits (intrinsic + calldata + `preVerificationGas + verificationGasLimit + callGasLimit` + EntryPoint overhead + margin), not obtained by `eth_estimateGas` with the real signature. **No remote simulation with the real signature, ever (decision U4 as modified).** All estimation and preflight (dummy signature, dummy-key state-override simulation, `getNonce`, `keys(signer)`, balance, computed outer gas bound) happens before signing; after signing the op is submitted promptly. A real signature goes to a remote endpoint only as the actual submission (`eth_sendUserOperation` or the outer `handleOps` transaction). A local simulation with the real signature is allowed if nothing leaves the machine.
- **Nonces/fees/replacement:** pending nonce from the node plus the journal's in-flight records; one in-flight bundle per op; replacement keeps the nonce and bumps both fees ≥ 12.5 %.
- **Fallback:** manual by default (`bunker submit --direct`); automatic fallback opt-in after a configurable inclusion timeout, performed by a watcher process (CLI `bunker watch`) or the extension, only while the pre-send checks hold (not included, signer still active, nonce unused, balance sufficient); success is reported as *submitted*, then *included*, then *finalized*, never conflated; no inclusion or censorship-resistance claim.
- **Beneficiary:** the submission EOA by default (so reimbursement keeps it funded; it may not cover the outer cost: overhead and unused outer gas), configurable to the bunker account.
- **Races:** before every (re)send re-check inclusion and `keys()`; an op included by a bundler meanwhile turns the direct attempt into a no-op check, and the rare lost race costs the EOA gas only.
- **Asset protection (wallet only):** never the default receive address, not in the receive screen; warnings for wallet-built transfers of ERC20/721/1155 or of native amounts above the configured multiple; no claim that outside transfers can be prevented. **Sweep** (`bunker eoa sweep`): native, ERC20, ERC721, ERC1155 with manual contract/id entry, discovery that is explicitly non-exhaustive; destination defaults to the bunker account; non-native first, native last minus the gas of the sweep itself; if gas is short, the tool says how much and offers to fund it (an ordinary bunker operation, hardware-signed). **Export** requires warnings and typed confirmation; **delete/replace** checks known balances, offers the sweep and requires explicit confirmation.

## 6. Independent operation verifier and recovery tool (§5.3)

> Correction (R1a): only the **verifier** and the new `packages/recovery-core` are code-independent of the primary wallet (import-boundary tests). The existing `bunker-recover` CLI is operationally usable without the wallet database but imports `@bunker/wallet`, `@bunker/cli` and `@bunker/core`; see `docs/RECOVERY.md`.

`@bunker/verifier` (CLI + single-file static HTML, no network by default, no vendor infrastructure, pinned and hashed dependencies):
- Own implementation of the UserOperation EIP-712 hash from `viem`'s `hashTypedData` **and** a hand-written keccak/ABI path that must agree; cross-checked against the shared vectors (`packages/core/test/vectors`, generated by core but only *consumed* as data).
- Imports unsigned and signed ops (RPC JSON, packed form, or the `handleOps` calldata of a bundle).
- Prints, separately and labelled: **(a)** canonical EIP-712 `userOpHash` (domain separator, struct hash); **(b)** EIP-191 digest `keccak256("\x19Ethereum Signed Message:\n32" ‖ userOpHash)`; **(c)** what a device shows for each signature type (`v=31/32`: the 32 raw bytes, i.e. nothing readable; `v=27/28`: the typed fields only if the device renders them); **(d)** the recovered address for the given signature, per type; and whether it equals the expected signer.
- Verifies the replacement signer against an `--expected-next` obtained independently (e.g. typed from a second device).
- Decodes calls and prominently flags `addKeys`, `retireKeys`, `upgradeToAndCall`, `addSignedHash`, any other self-call, ETH transfers, `approve`/`setApprovalForAll`, and the factory's `createAccount` keys for counterfactual ops.
- Online mode (optional, `--rpc`): `keys(signer)`, nonce, deposit, code, chain id vs the signed domain.
- Native frame transactions: proposed as a separate optional plugin package that the ERC-4337 verifier never depends on. Not implemented (see §1.3).

`@bunker/recovery`: derives from an explicit `(family, index)` (and chain, role, key window), reads chain state, builds the dedicated `retireKeys` operation per `RECOVERY.md` including `checkKeyOutcome`, submits only by direct path, verifies state 2 after inclusion, and says that retirement does not show the attacker has not already used the key. It works without the wallet's journal.

## 7. Decisions of the maintainer (2026-12-07)

| # | Decision | Outcome |
|---|---|---|
| U1 | Role numbering | **Keep**: emergency `0'`, rotating `1'`. The maintainer's earlier examples were reversed by mistake. Derivation path final: `m/44'/60'/family'/9999'/chain'/index'/role'/key'` |
| U2 | Persistence | Approved with qualifications: append-only journal behind a `Store` interface; durable signing intent before the signature request; atomic persistence of the returned signature; recovery from partial writes; concurrency control; unresolved exposure records retained. Hash chain only if simple, and documented as **not** protection against replacement/rollback of the whole journal. No event-sourcing framework. Recovery tool must not need the journal |
| U3 | Fee headroom | Approved: default `maxFeePerGas = 2 × baseFee + maxPriorityFeePerGas`; configurable, chain-specific behaviour allowed (no single hardcoded policy); show maximum potential fee and prefund requirement before signing |
| U4 | Real-signature simulation | **Modified: none remote.** Flow Prepare → Estimate → Review → Sign → Submit. Bundler validation happens inside `eth_sendUserOperation`; direct submission uses the conservative pre-computed limits. A rejected submission is still treated as a potential exposure event. Local simulation with the real signature is acceptable if not disclosed and not delaying submission |
| U5 | Submission-EOA key storage | Approved: OS keychain or encrypted local storage by default; the decrypted key may be held for an authorised session (lifecycle-managed) so unattended fallback works; explicit unencrypted unattended mode allowed with warnings; independent random key by default, optional import/external EOA, no seed dependency, small balance, no authority over the account, warnings, sweep, export, checks before delete/replace |
| U6 | RPC without state overrides | Approved: inner-call fallback with margins or explicit user-supplied gas limits; no bundler or override-capable RPC needed for direct submission/recovery; document that per-inner-call simulation is not equivalent to simulating the full execution when calls depend on earlier state changes; never exploratory estimation with a real signature; keep implementation- and schedule-specific verification gas bounds |
| U7 | Beneficiary | Approved: default the submission EOA, explicit alternative allowed; failed outer transactions and inclusion races may not reimburse |
| U8 | Replacement policy | Approved with qualifications (§8): fee-only replacement keeps nonce, replacement signer and calldata; recheck chain state before re-signing; six distinguished cases, the first four need no new signature; every signed variant stays in the pending-exposure records until the signer is retired at the required finality; same nonce/`next` is not mandatory in emergency recovery when chain state changed |
| U9 | Verifier | Approved: same monorepo, own package, import-graph CI check, static single-file build; established ERC-4337/ABI/crypto libraries allowed; independent of the wallet's operation construction and digest code; offline by default, online checks optional; prominent display of security-sensitive account operations; distinguishes userOpHash, `personal_sign` message, EIP-191 digest and recovered signer; independent verification of the replacement address; native optional |
| U10 | Order | Approved: wallet library → functional CLI (deploy, rotate with real hardware, bundler and direct submission) → verifier → recovery tool → extension. Native stays optional and independently removable; ERC-4337 stack not blocked on EIP-8141 |

## 8. Review clarifications (approved without another round)

* **Concurrent installations.** The journal and key-index reservations coordinate instances sharing a store only. Independent installations on different machines can pick the same replacement key or reserve the same unused key for different operations. Chain-state re-checks before signing and submission reduce but do not eliminate this; no claim that a second instance can at worst produce another signature with the same exposed key. Handled through the unresolved-operation workflow; no distributed locking or on-chain state.
* **State 0 is not "never signed".** A key may have signed a future operation that was never included. The normal workflow never signs with a future, not-yet-authorised key (parallel operations: authorise several active keys with `addKeys`). Without the journal, recovery distinguishes (a) known on-chain authorisation state, (b) historical exposure that can be established (events, past operations, EOA activity), (c) off-chain exposure that cannot be reconstructed. Conservative recovery strategy: choose replacement keys from a **fresh, previously unused index range** (higher `key` index or new `index`) rather than the lowest state-0 index, treat every active key found as possibly exposed, and never claim state 0, zero EOA nonce or absent activity proves a key never signed.
* **Authoritative state inputs.** `checkKeyOutcome` requires an authoritative `keys()` result for every address involved in the rotation, `addKeys` and `retireKeys`; a missing entry is a blocking problem (`missingStates`), never state 0. Unknown signing authorities (not in the map) stay distinguishable from known state-0 addresses.
* **Journal confidentiality.** No private keys; pending signatures and complete signed operations are sensitive (a signature can expose the public key of a still-active authority; a signed op authorises effects that have not happened yet). Restrictive file permissions (0600/0700), protected browser storage, never in telemetry, ordinary logs, crash reports or automatic cloud sync. The hash chain detects corruption and interrupted writes, not malicious replacement or rollback.
* **Recovery confirmation.** Events are for discovery and monitoring only. Emergency retirement is confirmed by authoritative `keys()==2` reads against the expected implementation, and *observed* (included, any depth) is reported separately from *finalized* (finalized block tag). Doable without the wallet.
* **Direct-submission gas bounds.** The outer gas limit is a conservative computed bound fixed before the real signature is obtained: intrinsic and calldata costs (incl. EIP-7623 floor), deployment, EntryPoint overhead, EIP-150 63/64 forwarding for the verification, execution and post-op phases, gas-schedule differences; tested against real EntryPoint v0.9.0 execution. No fallback to `eth_estimateGas` with the real signature.
* **Implementation identity (2026-12-08).** State 2 means "retired" only under the Bunker Mode rules. Every key-state conclusion (monitoring, recovery verification, preparation, signing preflight) reads the ERC-1967 implementation slot **at the same block** as `keys()` and requires the implementation to be in an explicit policy of known bunker implementations (addresses and/or runtime code hashes; both supported implementations can be listed; default: the factory's immutable `ACCOUNT_IMPLEMENTATION`). Under an unrecognized implementation no conclusion is drawn: an intentional migration is reported as such, is neither a failed rotation nor a retirement, and no retirement is claimed. No new on-chain accessor or state. For finality, the implementation is also checked at the finalized (or depth) block.
* **Feasibility before signing (2026-12-08).** `checkDirectReadiness()` (supported outer-gas bound or an explicit limit, a usable submission EOA, fees, a conservative funding check) runs before a bunker signature is requested: `--via direct` makes it mandatory (operation abandoned unsigned if not ready); with a bundler the fallback is reported ready/UNAVAILABLE (`--require-fallback` makes "unavailable" fatal before signing, otherwise it never blocks a bundler-only operation). The outer nonce, fees and balance are re-read right before the real submission. No real-signature estimation.
* **Exposure reconciliation is per key, not per operation (2026-12-08).** Every reconcile reads the key's current authorization state (with the implementation, at one block) and restores `exposed_pending` when an observed (or depth-"final") retirement is no longer in the current state, whichever operation retired it. `observed` is never presented as resolved; status shows four separate situations. An operation whose signer's retirement is confirmed becomes `void_signer_retired`.
* **Scope of enforcement.** The branded operation types, the `estimate/` import restrictions and the dummy-signature transport allow-list guard against accidental disclosure by ordinary implementation errors. They are **not** an isolation boundary against malicious code in the same process.

Not blocking: second bundler, second machine, EIP-8141 revision/second client, formal verification, audit (all remain on `CHECKLIST.md`).
