# Interactive browser tests of the PRODUCTION extension at `7345d1d` (user-performed)


> **Redaction.** For the public snapshot, addresses derived from the maintainer's physical devices (dev-chain accounts and their keys) are replaced by symbolic identifiers such as `<ACCOUNT-TREZOR-BROWSER>`; the full original record is kept privately. All other facts (model, firmware, transport, path shapes, results, block numbers, errors, key-state outcomes) are unchanged. Revision hashes mentioned here (for example `8903c29`, `e41a91c`) refer to private development snapshots, not publicly accessible Git commits.

**Provenance.** This records what the maintainer reported after interactively testing the **production** extension build (not the test manifest) at revision `7345d1d` in Google Chrome on Ubuntu, against the maintainer's local development chain (chain id 1337, family 0). It was **not** produced by automated tests and was not observed or reproduced by the assistant. No raw transcripts are attached; only the facts supplied are listed. Account and key addresses below are dev-chain addresses derived for these tests.

## Software signer (fresh profile, account index 41)
Account `<ACCOUNT-SOFTWARE-BROWSER>`. Worked: wallet identity and journal initialization; encrypted submission-EOA and software-signer vaults; account deployment and EntryPoint funding; unsigned operation preparation and independent verification with `bunker-verify`; signed operation verification (canonical hash, digest and recovered signer matched independently); signature persistence across a complete browser exit and restart; submission of the persisted operation **without unlocking the signer again**; on-chain execution and mandatory rotation; **direct submission with Rundler stopped** (second operation, conservative local gas estimation, block 151121); independent verification of balances, account nonce, submission-EOA nonce and retired/active key states. Final: account balance 0.0098 ETH, UserOperation nonce 2, submission EOA nonce 3.

**Not** exercised interactively (deferred): concurrency scenarios, missing-journal handling, outer-transaction retransmission. Automated coverage exists and is separate evidence.

## Physical Trezor Model T (firmware 2.8.1, fresh profile, account index 42)
Account `<ACCOUNT-TREZOR-BROWSER>`; initial normal key `<KEY-TREZOR-BROWSER-NORMAL-0>`; emergency key `<KEY-TREZOR-BROWSER-EMERGENCY-0>`. Worked: native browser WebUSB; temporary Prompt safety mode; passphrase interaction; fully hardened eight-component address derivation; initial key derivation and account deployment; strict restoration with readback; EntryPoint deposit; physical signing of a rotation-only operation; bundler submission, inclusion in block 152802; independent contract reads confirmed the initial normal key permanently retired and the emergency key active; `trezorctl get-features` independently confirmed safety checks Strict afterwards.

Defect found: WebUSB permission acquisition from the signing window failed (`requestDevice: No device selected`; no chooser appeared; Linux permissions were fine; other profiles worked). Workaround used by the maintainer: calling `navigator.usb.requestDevice` from the wallet page's DevTools console. **Addressed after this record** by an explicit authorization action on the wallet page (see `docs/EXTENSION.md` §16); the fix was later **verified physically** (`docs/evidence/2026-12-09-chooser-regression/`).

## Physical Ledger Nano S+ (fresh profile, account index 43)
Account `<ACCOUNT-LEDGER-BROWSER>`; initial normal key `<KEY-LEDGER-BROWSER-NORMAL-0>`; emergency key `<KEY-LEDGER-BROWSER-EMERGENCY-0>`. Worked (after the workarounds below): derivation of both initial hardened keys, deployment, signing and submission of a rotation-only operation: `INCLUDED in block 153967; execution SUCCEEDED; signing key RETIRED; confirmed (depth heuristic, NOT protocol finality)`.

Defects found: (1) `Access denied to use Ledger device` from the signing window (WebHID chooser not shown); workaround `navigator.hid.requestDevice({filters:[{vendorId:0x2c97}]})` from the wallet page console. (2) Device locked at the initial derivation (`Locked device (0x5515)`) and unlocking did not allow recovery in the existing signing window (`deploy failed: no deployment is planned: connect first.`); a new request with the device unlocked succeeded. Both **addressed after this record** (authorization action; failed derivation returns to a retryable state); the chooser fix was later verified physically; the **locked-device retry has not been independently retested**.

Another defect: clicking "Show factory" before "Save the form" failed with `eth_chainId: Failed to fetch` in the production build (host permission requested only on save). Fixed after this record; automated production-manifest test added.

## What this does NOT show
Physical browser direct submission, physical browser rejection/disconnection handling, any other hardware model or firmware, and the earlier CLI results (documented separately in `2026-12-09-physical-cli-8903c29/`).
