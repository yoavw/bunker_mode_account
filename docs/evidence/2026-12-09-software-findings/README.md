# 2026-12-09: fixes after the maintainer's first interactive software test

Produced on the development machine (geth 1.17.11 `--dev` + Rundler v0.11.0 in docker, Foundry 1.10.1, Node 22.22.1), **software test keys only**; the dev chain was reset before this run. Nothing here is hardware evidence.

| file | what | result |
|---|---|---|
| `sweep-e2e-…json` | submission-EOA sweep against the REAL deployed bunker proxy (S0–S8: gas premise 26,192, reserve/drain, reverted receipt, partial success + retry, not-effective receipt, rejecting recipient, send failure) | 16 PASS |
| `wallet-e2e-…json` | wallet library end to end | 33 PASS |
| `cli-e2e-…json` | CLI end to end (31 = the earlier 27 + C25b, C26b, C28, C29) | 31 PASS |
| `recovery-e2e-…json` | recovery tool without the wallet database (R1–R5 + R6a/b/c hints and untrusted cache, R7 wrong cache, R8 retirement call fails while the emergency key still rotates) | 10 PASS |
| `mempool-e2e-…json` | Rundler mempool: replacement accepted after the original, under-priced replacement refused by bundler policy but accepted by the account when sent directly, two operations of one account (distinct keys and lanes) accepted together; `bundlerObservations` records what the bundler did | 12 PASS |
| `software-procedure-rehearsal-final.*` | literal execution of `docs/DEV_ENVIRONMENT.md` + `docs/SOFTWARE_E2E.md` | 76 PASS, 0 FAIL, 2 skipped |
| `hardware-procedure-rehearsal-software-signer.*` | literal execution of `docs/HARDWARE_E2E.md` with the **software** signer substituted for the device | 22 PASS, 0 FAIL, 1 skipped |
| `verifier-browser-signed-op.txt` | the standalone verifier page in headless Chromium (docker), a signed operation | 11 PASS |
| `forge-test-summary.txt` | `forge test` (contracts unchanged) | 175 passed |

Unit tests (not stored here, re-run by `npm test`): core 49, signer-trezor 15, wallet 37, verifier 15, cli 1, hardware 38.

Honest notes: the mempool test did **not** show a replacement winning the race (the original was the included variant in the recorded run); it shows acceptance of the replacement submission and the policy/account distinction. The 33/10/12 suites were last run before two small final edits (an exact balance in the sweep preview and a clearer `bunker submit` error for an unsigned operation); `sweep-e2e`, `cli-e2e` and the software rehearsal were re-run after them.
