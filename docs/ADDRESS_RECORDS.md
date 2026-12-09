# Address records, read-only commands and hardware interactions

Status: implemented in the CLI (`packages/cli/src/main.ts`, `packages/wallet/src/addressbook.ts`). `[auto]`: tested with the software signer and fault injection (`tests/wallet/hardware-ux-e2e.mjs`) and, for the Trezor session teardown, with the scripted fake device (`packages/signer-trezor/test/fake-session.test.ts`). `[device]`: the behaviour described here (read-only commands with the hardware disconnected, one derivation and one signature request per ordinary rotation, two derivations for a newly added key, `keys prederive` with zero signatures, release of the device and Strict restoration before submission, definitive rejection, physical disconnection with conservative exposure tracking, independent expected-address export and verification, independent recovery) was exercised by the maintainer in a physical CLI regression (the full list on a Trezor Model T, firmware 2.8.1; on a Ledger Nano S+ the read-only commands, compatibility with the existing database, the two distinct historical signing attempts, and an ordinary rotation with one derivation and one signature request; user-performed, as reported, `docs/evidence/2026-12-09-physical-cli-8903c29/`; it was not reproduced by the assistant, and exact touchscreen counts are not claimed). Revisions after that regression are `[auto]` only, and that regression does not cover the browser extension (see `docs/EXTENSION.md`). The interaction counts in §2 are measured with the software signer and the fake Trezor; the physical counts are those stated in the evidence README. The contracts, the derivation scheme and the signature format are unchanged. §6 and §8 remain proposals, not implemented.

## 1. Where an address comes from (four categories, never mixed)

| Category | Meaning | Allowed uses |
|---|---|---|
| **live** | derived on the connected device **in this process** | everything, including **authorising a new key** (replacement key, `keys add`, recovery replacement) |
| **recorded** | derived live by this wallet at some earlier time and stored in `config.json` (`addresses`) | read-only listing; choosing the signing key; probing the key state of an index. **Never** to authorise a new key |
| **journal** | the same association taken from the operation records (each prepared operation names its signer and replacement with their key ids) | same as *recorded* |
| **prederived** | derived in advance by `bunker keys prederive` for indices not yet in use (`config.json`, `prederived`) | read-only recognition of a key only. Not reserved, not authorised, not evidence that the key never signed |

Every listing and every operation review says which category an association belongs to: `re-derived on the device just now`, `locally recorded, NOT re-verified now`, `taken from the journal, NOT re-verified now`, `prepared in advance, NOT re-verified now`, or `NO derivation path known locally`. `[EXTERNALLY SUPPLIED …]` is kept for an address that no category associates with a path.

A derivation that **disagrees with any earlier association for the same path fails closed** (`AddressMismatch`: "different seed, passphrase or device, or a damaged or altered record"). Nothing is recorded, nothing is signed.

## 2. What each command contacts

| Command | Hardware before | Hardware now |
|---|---|---|
| `keys list`, `keys list --verbose`, `keys list --active …`, `status`, `ops`, `reconcile`, `export`, `submit` | `keys list` derived every known key (relaxation, passphrase, one derivation each, restore) | **none**; key states are authoritative `keys()` reads, associations are local records and labelled so |
| `keys list --rederive` | (was the default) | explicit: derives every known path plus up to `--scan-gap` (default 4) consecutive untouched indices per role on the device, compares with every local record, reports each `MISMATCH` (exit status 1), records the associations. This is also the **explicit discovery** for an active key that no record associates with a path |
| ordinary operation (`send`, `rotate`) | 2 derivations + 1 signature request | **1 derivation + 1 signature request** (the replacement). The signing key is taken from the record, must be ACTIVE on-chain, and the returned signature must recover **to it** |
| `keys add --key next` | 3 derivations + 1 signature | **2 derivations + 1 signature** (replacement, added key) |
| `deploy` | 2 derivations | 2 derivations; the device is released before the review and the network steps |
| `keys prederive --count N` | n/a | 1 anchor derivation + N derivations per role, **0 signatures**, one session |
| `replace` | derivations + 1 signature | the replacement address once (compared with the journal record) + 1 signature |

The earlier second derivation was the **probe** of the next untouched index (the scan that finds the end of the used indices) followed by the **replacement** derivation of the same path. They are now one derivation: a path is derived on the device at most once per command, and the probe result is the live replacement address. A probe of an index that has a local record needs no device at all. After the last index the wallet already knows, an ordinary operation stops probing as soon as an ACTIVE key of the role is among the known ones (it needs that key and the next replacement index, not an exploration); a role with no known active key (for example records that are stale because another installation advanced the account) is still explored, and `keys list --rederive` always explores (`--scan-gap`, default 4). Consequence: a key authorised from elsewhere beyond the known indices is found by `--rederive`, not by every ordinary operation; the pre-sign check still refuses a replacement that is not in state 0.

## 3. Signing-key check (no weakening)

1. `chosen` must be state 1 (active) according to a fresh `keys()` read, and the pre-sign check re-reads it again.
2. `sign.intent` is journaled before the device is asked (the key is possibly exposed from here on).
3. The signature is recovered from the **exact intended digest** and must equal the selected signer. If not, nothing is submitted, no other path or signer is tried, the unusable answer is **not stored**, and the journal records `sign.unusable` (attempt outcome `unusable`; the key stays *possibly exposed*, the operation `signing_unresolved`). A signing took place; it is never reported as "nothing happened".
4. Only then `op.signed` is persisted; the device is closed after that; submission comes last.

A wrong seed/passphrase/device, or a wrong address record, therefore costs one wasted signature request and a conservative exposure note. It can never submit.

## 4. Cache integrity and trust model

The records are plain public data in a 0600 file. **Nothing authenticates their contents against someone who can rewrite the file**: a checksum or the journal's hash chain can be recomputed by that someone, and a MAC would need a secret that is not on the host (a device-derived secret would need a device interaction, which is exactly what the cache avoids). So the design does not try to authenticate the cache; it limits what a wrong record can do:

| Use of a record | Effect of a wrong record | Protection |
|---|---|---|
| choose the signing key | the device is asked to sign with a key that is not the active one | the signature must recover to the selected active key (§3); failure is fail-closed |
| read-only listing | a wrong label | labelled "NOT re-verified"; `--rederive` compares with the device |
| probe an unused index | a wrong state read | the replacement is derived **live**; the pre-sign check demands the replacement to be state 0 |
| **authorise a new key** | an attacker's key would be authorised | **never taken from a record**: always derived live; a disagreement with a record aborts |
| lock-out / "controlled by this wallet" check | a tampered record can add an address to the "controlled" set and hide a warning | **residual limitation**: that check is advisory and uses records plus live derivations. The independent verifier, fed addresses obtained independently of this wallet, is the real check |

**Wallet identity.** A path already encodes family, chain id, account index, role and key index. Prepared addresses are additionally bound to the account address, chain id, family, account index and the derivation scheme; if any differs the whole set is ignored and reported, and a malformed entry or one outside this wallet's namespace is dropped individually. A different seed or passphrase on the same device is detected at the first derivation of any path that already has a record (including the **identity anchor**, the first normal key, which `deploy` records and which the account address commits to via the factory salt), and at the latest by the signature recovery check.

## 5. Prepared (pre-derived) addresses

`bunker keys prederive [--count N] [--role normal|emergency|both]` derives **public addresses only**, in one device session (one passphrase entry, one safety relaxation), for the indices above everything known to be used or reserved. It first re-derives the identity anchor and aborts before writing anything if it differs. It never signs (so nothing is "authenticated" by a signature of a future key), never exports an xpub, chain code, mnemonic or private key, and keeps every path fully hardened.

They are **not** reserved (no `key.reserved` entry), **not** authorised, **not** in the recorded set (so they do not extend the scan and cannot be taken for keys the wallet used), and **not** evidence of anything: a future key may have signed an operation that never reached the chain, and state 0 never proves otherwise (existing rule). A prepared address is never used as a replacement.

*Privacy.* The list links your future public addresses to this account for anyone who can read the state directory. They are public values, but keep the directory private; `bunker keys prederive --clear` removes them. Nothing is sent anywhere.

*What it buys today.* One passphrase/safety session for N derivations; recognising a key that was authorised from elsewhere; no hardware for the probe. It does **not** yet amortise the live replacement derivation of ordinary operations (that stays live on purpose).

## 5a. A signature that recovers to a different address (review of 96cda9e)
When a device answers with a signature that does not recover to the requested key, **two different addresses** are involved: the requested key (a signing was attempted; conservatively *possibly exposed*) and the address that actually produced the signature. The second one has signed this digest locally, so it joins the signed set (`signedSet()`) as `exposed_pending`, marked `recovered_from_unusable_signature`, with the account attached for reconciliation. Consequences, all tested: it is never offered as a fresh replacement or added key afterwards (replacement selection and the pre-sign check use the signed set, so this holds even when the address is another key of this wallet's namespace and the chain says state 0); retiring the requested key does **not** resolve it (only its own retirement can); it is **not** assumed to belong to this wallet or to be an authority of the account; the unusable signature is not stored, not submitted, not retried, so there is no network disclosure (it was produced and discarded locally). Listings show it in its own section.

## 5b. Refusal wording follows the journal
A definitive refusal of the latest attempt is described from the journal **after** it is recorded: `safe` (nothing else outstanding), `earlier uncertain` ("does NOT resolve an EARLIER attempt…; exposure and reservation remain") or `earlier signature` ("a verified signature from an earlier attempt stays usable… resend with `bunker submit`"). The ordinary send/rotate/replace handlers and the recovery tool use it; a refusal never withdraws the exposure of an earlier uncertain or signed attempt (reducer tested).

## 5c. Independent expected-address list (implemented) and what stays deferred
Implemented: the recovery tool exports and the verifier (CLI and offline HTML page) imports a strict, identity-bound list of public path/address associations (`docs/VERIFIER.md`, `docs/RECOVERY.md`). It is a way to compare a replacement address against something that did not come from the wallet that built the operation; a match does not prove the list authentic. **Deferred by decision:** cached replacement keys (live replacement derivation stays mandatory; the ordinary wallet cannot use such a list) and a reusable interactive CLI hardware session (no daemon, no IPC; reusable foreground sessions will be considered in the browser-extension architecture, `docs/EXTENSION_PLAN.md`).

## 6. Not implemented: cached replacement keys (design proposal, needs a decision)

A cached replacement would remove the last per-operation derivation. A corrupted replacement cache authorises an attacker's key, so it needs a trust model the wallet cannot provide alone. Proposed minimum, to be decided before any code:

1. Off by default; an explicit flag per operation (`--replacement-from-prepared`), never configuration.
2. A **separately produced** list of expected replacement addresses must be supplied (for example produced by the recovery tool or a second machine from the same device in a different session) and **compared** with the prepared address; absent or different means refuse. A list produced by the ordinary wallet is not independent and must not satisfy this.
3. The review shows the address, its path and its provenance, and a typed confirmation names the last bytes of the address.
4. The independent verifier's list input now exists (`--expected-list FILE`, `docs/VERIFIER.md`); its `origin` block is informational, so "independent" remains the user's responsibility, not something the verifier can establish.

Until then: live replacement derivation is the only mode.

## 7. Safety-setting lifecycle (Trezor)

* The wallet relaxes Strict to a temporary Prompt only after you type `relax` and confirm on the device, never to PromptAlways, and only when the level is Strict. A level that is already Prompt (for example set by you with `trezorctl set safety-checks prompt`) is left exactly as it is and nothing is restored (`already_relaxed`).
* The device is **closed, and Strict restored with a read-back, right after the last hardware interaction** (the signature, which is persisted first), not after submission, inclusion and confirmation. It stays relaxed only while you review and approve on the device.
* Closing never throws and never loses a signature: a failed restoration or teardown is reported prominently with the restart advice, and the signature, the journal and the operation status are unaffected. "Restored" is printed only after the device reports Strict.
* After a physical disconnection nothing can be sent to the device: the wallet says explicitly that Strict could not be restored by it, and that replugging (the temporary level lives in RAM) restores Strict. The wallet no longer asks the transport library to release a session of a device that is gone (which produced `Session background error TypeError: Cannot set properties of undefined (setting 'session')`).
* A reusable interactive session across several commands is **not implemented and deferred** (decision 2026-12-09); see §8.
* **Cleanup reporting.** `TrezorSession.close()` never throws but returns a report: a vanished device is not an issue; an unexpected release, enumeration or transport-stop failure while the device may still be connected is returned and printed as a warning (`The signature and the journal are unaffected`). A session whose `open()` fails part-way (init, enumeration, acquire, Initialize) is cleaned up and the original error is what the caller sees. The independent recovery tool releases the device right after its persisted signature, like the CLI.

Optional manual workflow (not required, not recommended to leave on):

```
trezorctl set safety-checks prompt        # temporary: cleared by a restart
# ... run a series of Bunker Mode operations ...
trezorctl set safety-checks strict
trezorctl get-features | grep -i safety_checks
```

Do not use `--always` and do not leave Prompt mode on.

## 8. Not implemented: a reusable interactive hardware session (proposal)

Several commands could share one passphrase entry and one relaxation through a foreground session process (`bunker session`) holding the open device and offering a local control channel. It would need an authenticated local IPC channel, a lifetime bound, and a guarantee that a request carries no authority beyond "derive this path" / "sign this reviewed hash": every signature would still be requested with its own review and its own physical approval, and the session would never sign unattended. That is a new trusted component, a new attack surface (any local process that can reach the channel), and it keeps the device relaxed for longer. It is deliberately **not** built now; the simpler measures above (one derivation and one signature per ordinary operation, hardware-free read-only commands, early restoration, `keys prederive` for the derivation batch) come first.
