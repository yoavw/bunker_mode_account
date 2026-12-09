# 2026-12-09: physical end-to-end runs on Ledger Nano S+ and Trezor Model T (user-performed)


> **Redaction.** For the public snapshot, addresses derived from the maintainer's physical devices (dev-chain accounts and their keys) are replaced by symbolic identifiers such as `<ACCOUNT-TREZOR-BROWSER>`; the full original record is kept privately. All other facts (model, firmware, transport, path shapes, results, block numbers, errors, key-state outcomes) are unchanged. Revision hashes mentioned here (for example `8903c29`, `e41a91c`) refer to private development snapshots, not publicly accessible Git commits.

**Provenance.** This is a record of what the maintainer reported after running the end-to-end procedure (`docs/HARDWARE_E2E.md`) on physical devices against the local development chain. It was **not** produced by automated tests, and the assistant did not run, watch or reproduce any of it. Only the facts the maintainer supplied are listed; screen counts, message-display observations and other details that were not supplied are deliberately absent. No raw terminal transcripts are attached.

The earlier software-signer evidence (`2026-12-09-software-findings/`, `2026-12-09-sweep-hardening/`) is separate and is not hardware evidence.

## Ledger Nano S+
* The original **Ledger Nano S** passed the earlier physical derivation/signing feasibility tests (`2026-12-07-path8/`). For end-to-end testing the maintainer switched to a **Nano S+** because the old Nano S screen had become difficult to read.
* Initially firmware **1.1.0**, Ethereum app **1.10.3**; afterwards firmware reported as **1.70**, Ethereum app **1.24.0**.
* Blind signing was **disabled** for the initial successful signing tests. Address derivation did not require physical confirmation.
* **Message rendering** (maintainer's observation): signing the raw 32-byte UserOperation hash with Ethereum app **1.10.3** displayed a mixture of literal ASCII characters and escaped non-printable bytes such as `\xf7`, which made comparison with the canonical hexadecimal hash impractical. After updating to Ethereum app **1.24.0** the same flow displayed a proper `0x`-prefixed hexadecimal message. Consequence in the documents and the CLI: rendering depends on the device and app version, hexadecimal is not promised, an unreadable message must be rejected and the app updated; the signed bytes did not change.
* **Revision caveat:** the Ledger CLI output contained some older terminology that was fixed later in `e41a91c`. The Ledger run is therefore **not** claimed to have been performed against that exact revision.

Passed on the physical device (maintainer's report): deployment with two initial signing authorities; ordinary UserOperations through Rundler; mandatory signing-key rotation; direct `handleOps` submission with Rundler stopped; addition of another normal signing authority; definitive rejection on the device; safe reuse of the replacement reservation after definitive rejection; physical USB disconnection during signing (`DisconnectedDevice`, `signing_unresolved`); explicit rotation of the possibly exposed signer, skipping the previously reserved replacement; independent emergency recovery without the original wallet database and with Rundler stopped; targeted discovery and scan-cache reuse; ordinary wallet reconciliation and a successful operation after independent recovery.

Account `<ACCOUNT-LEDGER-CLI>`. Blocks on the maintainer's existing local development chain: direct operation 82026; addition of signing authority 82099; exposure resolution 82543; independent emergency recovery 83029; post-recovery ordinary operation 83084. Final state: active normal key index 10, emergency key index 2, no unresolved exposures.
Targeted recovery examined three paths using three live address derivations; it reused all three cached discovery addresses and required two live derivations and one signature request.

## Trezor Model T
* Physical **Trezor Model T** (internal model `T2T1`), firmware **2.8.1**. Wallet source revision **`e41a91c`**.
* All the equivalent functional tests passed, including physical signing rejection, physical USB disconnection, exposure resolution, targeted independent recovery and resumption of ordinary operation.
* Safety checks (maintainer's report): starting in Strict, temporary relaxation worked; restoration of Strict after a successful signing worked and was read back from the device; restoration after a definitive signing rejection worked; physical disconnection prevented explicit restoration and the wallet warned about it; reconnecting after the disconnection restored Strict, independently verified with `trezorctl get-features`; manually enabling PromptTemporarily with `trezorctl` before running the wallet worked: the wallet recognised it as `already_relaxed` and left it unchanged, verified independently with `trezorctl`; Strict was restored manually and verified after the tests.

Account `<ACCOUNT-TREZOR-CLI>`. Blocks: first UserOperation 83728; direct operation 84183; addition of signing authority 84258; exposure resolution 84923; independent emergency recovery 85164; post-recovery ordinary operation 85223. Final state: active normal key index 7, emergency key index 2, no unresolved exposures.
Targeted discovery required three live derivations and no signatures. Recovery reused three cached discovery addresses and required two live derivations and one signature request.

## Defects found by these runs and where they are addressed
| Observation (maintainer) | Handling |
|---|---|
| `keys list` required relaxation, passphrase, derivations and restoration on every call | read-only commands need no hardware; `--rederive` is explicit (`docs/ADDRESS_RECORDS.md` §2) |
| an ordinary operation did 2 derivations + 1 signature request | 1 derivation + 1 signature request; signer verified by recovery |
| `keys add --key next` review showed `[EXTERNALLY SUPPLIED …]` and "not controlled by the wallet" for a key derived in the same command | the key now flows into the review's provenance and the controlled set; four provenance classes tested |
| `Session background error TypeError: Cannot set properties of undefined (setting 'session')` after unplugging a Trezor | teardown no longer releases a vanished device (reproduced and fixed in the fake-device test) |
| `DEP0040` punycode warning | lockfile override of `node-fetch`'s `whatwg-url` (the dependency chain was `@trezor/transport-common → cross-fetch → node-fetch@2 → whatwg-url@5 → tr46@0.0.3`) |
| after a rejection and an identical-hash retry the operation view showed only the latest status | the journal already held both attempts; the ledger now exposes every attempt and `ops --verbose` lists them, also after `void_signer_retired` |

The automated results for the revision that addresses these are in `docs/evidence/2026-12-09-hardware-ux/` (software signer, fault injection, scripted fake Trezor; **not** physical evidence). The incremental physical retest is `docs/HARDWARE_RETEST.md`.
