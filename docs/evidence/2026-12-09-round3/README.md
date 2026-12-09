# 2026-12-09 (round 3): follow-up corrections after the review of `0411402`: automated results

Not hardware evidence. Browser tests: real Chromium, extension test build, software signer / scripted fake Trezor. No physical Ledger/Trezor inside the extension `[none]`.

| File | Result |
|---|---|
| `extension-chromium-tests.txt` | 51 PASS, 0 FAIL (adds X46: deployment persisted but never broadcast, retransmitted from stored bytes, account bound) |
| `concurrency-e2e.txt` | 34 PASS, 0 FAIL (adds K11a–e replacement under the lock, K12a/b durability before disclosure, K13a/b witness health, K14 deposit retransmission, K15 deliberate signer-retirement race) |
| `unit-tests-root-npm-test.txt` | core 49, signer-trezor 25, **wallet 91**, signers-hw 3, verifier 21, cli 1, diagnostics 38: all pass |
| `hardware-ux-e2e.txt` | 44 PASS, 0 FAIL (H29b = explicit settlement; the H31–H33 timing dependency is removed) |
| `cli-e2e` 36, `recovery-e2e` 12, `wallet-e2e` 33, `sweep-e2e` 28, `mempool-e2e` 12 | all PASS |

Foundry, native EIP-8141 tests and the procedure rehearsals were not re-run (no contract/derivation/signature change; their documents did not change).
