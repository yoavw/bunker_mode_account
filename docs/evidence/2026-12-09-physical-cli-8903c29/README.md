# 2026-12-09: physical CLI regression on Trezor Model T and Ledger Nano S+ against `8903c29` (user-performed)


> **Redaction.** For the public snapshot, addresses derived from the maintainer's physical devices (dev-chain accounts and their keys) are replaced by symbolic identifiers such as `<ACCOUNT-TREZOR-BROWSER>`; the full original record is kept privately. All other facts (model, firmware, transport, path shapes, results, block numbers, errors, key-state outcomes) are unchanged. Revision hashes mentioned here (for example `8903c29`, `e41a91c`) refer to private development snapshots, not publicly accessible Git commits.

**Provenance.** This is the maintainer's report of the incremental physical CLI regression tests of revision **`8903c29`** (the review fixes after the first physical runs), recorded as supplied. It was **not** produced by automated tests, and the assistant did not run, watch or reproduce any of it. It is evidence about the **CLI at `8903c29`**. It is **not** evidence about the later asynchronous-journal refactor (`00d676e`), the browser extension (`d7be682` and later), or anything run inside a browser. No exact touchscreen counts and no independent device-screen hash comparison are claimed beyond what is stated below.

Result: **all planned physical CLI regression tests passed against `8903c29`.** No further dedicated CLI hardware regression cycle is required for that revision. After the refactor a *small targeted* CLI regression can be run if the changes warrant it (`docs/HARDWARE_RETEST.md` is the place to extend).

## Trezor Model T, firmware 2.8.1 (account `<ACCOUNT-TREZOR-CLI>`)
Verified on the physical device:
* read-only `keys list`, `keys list --verbose`, `status`, `ops` and `reconcile` with the hardware **disconnected**;
* compatibility with the existing wallet database and journal, **without** reinitialization or explicit rederivation;
* ordinary rotation: **one** address derivation and **one** signature request; locally recorded signing address and live-derived replacement;
* signature persistence followed by Strict restoration and device release **before** network submission;
* correct provenance for a newly added signing key: two address derivations and one signature request;
* prederivation of two public addresses: three derivations including the identity anchor, zero signatures; prepared replacement addresses are still derived live when used in an operation;
* definitive physical rejection with safe reuse of the replacement reservation;
* physical USB disconnection during signing with conservative uncertainty tracking; the earlier `Session background error` `TypeError` no longer occurs; Strict restored by power-cycling after the disconnection and independently verified with `trezorctl`;
* resolution of the uncertain exposure by rotation, skipping the reserved replacement; both signing attempts preserved under the identical UserOperation hash, including historical attempts from before the upgrade;
* clearing prepared-address records without hardware;
* independent expected-address export without the wallet database: four derivations (two identity keys and two requested addresses), zero signatures; independent replacement-list verification of an unsigned operation matched; an incorrect account identity was rejected by the verifier with exit status 2;
* independent emergency recovery with Rundler stopped: five address derivations, one signature request; signature persistence and Strict restoration happened **before** `handleOps` submission; authoritative post-recovery state verification and hardware-free reconciliation.

Blocks on the maintainer's development chain: ordinary rotation 7 → 8 in **96777**; addition of signing authority, rotation 8 → 9 and authorization of 10 in **96914**; exposure resolution, rotation 9 → 12 skipping reserved index 11, in **97228**; independent recovery, emergency 2 → 4 and retirement of normal 10, in **97622**.
Final state: normal key 12 active; emergency key 4 active; nonce 10; no unresolved exposures; Strict verified with `trezorctl`.
The expected-address list was independently generated for normal indices 13 and 14; the unsigned proposed rotation to index 13 matched; the operation was **deliberately not signed**.

## Ledger Nano S+ (account `<ACCOUNT-LEDGER-CLI>`)
Verified on the physical device:
* ordinary read-only commands with the device disconnected; compatibility with the original wallet database and journal;
* the historical physical rejection and the disconnection appear as **two distinct signing attempts** under the same operation hash;
* ordinary rotation using a locally recorded signing address and a live-derived replacement: exactly **one** derivation and **one** signature request; signature persistence and device release before network submission;
* rotation from normal index 10 to 11 in block **97828**.
Final state: normal key 11 active; emergency key 2 active; nonce 10; no unresolved exposures.

## What this evidence does and does not cover
| Covered (CLI at `8903c29`, physical) | Not covered |
|---|---|
| derivation counts, signature counts, early Strict restoration and device release before submission, disconnect handling, attempt history, prepared addresses, expected-address list and verifier, independent recovery | any code after `8903c29`; any use of the asynchronous journal, IndexedDB, Web Locks, WebUSB/WebHID or the extension; independent comparison of the device screen with the hash (not claimed here) |

Revision caveat: the physical runs and the automated suites are different executions. The automated results for the later revisions are in `2026-12-09-extension/` and `2026-12-09-foundation/`.
