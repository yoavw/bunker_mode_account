# 2026-12-09: browser extension milestone 1 and the shared-core refactor (automated evidence only)

**Not hardware evidence.** Software test signer, fault injection, a scripted fake Trezor behind WebUSB, a dev chain (geth `--dev` + Rundler v0.11.0) and a real Chromium (Debian `chromium` 156 in docker, `--headless=new`, extension loaded). Nothing was tried with a physical Ledger or Trezor inside the extension.

| File | Result |
|---|---|
| `extension-chromium-tests.txt` | **22 PASS** (X0–X20): lifecycle through the bundler; kill at intent-committed / device-returned / signature-committed; restart; retransmission without device or password; browser restart; two windows and the Web Lock; storage failures (intent, signature); fake Trezor consent / Strict restored before submission / declined / unplugged; vault and storage contents; direct submission; service-worker termination; journal export/import; production bundle and manifest |
| `concurrency-e2e.txt` | 9 PASS (two journal contexts on one IndexedDB: reservation race, compare-and-append, durability requirement, persistence failure, one outer transaction per operation) |
| `unit-tests-root-npm-test.txt` | core 49, signer-trezor 25, wallet 68 (IndexedDB backend, import rules, vault, locks), signers-hw 3, verifier 21, cli 1, hardware-diagnostics 38 |
| `hardware-ux-e2e.txt`, `cli-e2e.txt`, `recovery-e2e.txt`, `wallet-e2e.txt`, `sweep-e2e.txt`, `mempool-e2e.txt` | 40 / 36 / 12 / 33 / 28 / 12 PASS on the refactored shared core (existing CLI wallets and journals unchanged: an old journal verifies with the new hashing) |

Foundry and the native EIP-8141 tests were not re-run (no contract file changed). The software and hardware procedure rehearsals were not re-run for this change (their documents did not change).
