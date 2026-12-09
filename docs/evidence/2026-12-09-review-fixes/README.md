# 2026-12-09: review of 96cda9e (recovered signer tracking, refusal wording, recovery release, cleanup reporting, expected-address list)

**Automated evidence only, software signer / fault injection / scripted fake Trezor; no device.** Dev chain geth `--dev` + Rundler v0.11.0, one machine. Foundry and the native EIP-8141 tests were not re-run (no contract file changed).

| File | Result |
|---|---|
| `hardware-ux-e2e.txt` | **40 PASS** (H28/H29: the device signs with another key of the same wallet: tracked as SIGNED LOCALLY, never offered as a replacement; H30–H34: `bunker-recover export-addresses` without the wallet database, verifier match / not-in-list / identity mismatch / ambiguous list, `--expected-next` beside a list, the ordinary wallet has no option to use a list) |
| `recovery-e2e.txt` | **12 PASS** (R2b: the device is released after the persisted signature and before `handleOps sent`) |
| `cli-e2e.txt` | 36 PASS |
| `wallet-e2e.txt` / `sweep-e2e.txt` / `mempool-e2e.txt` | 33 / 28 / 12 PASS |
| `unit-tests-root-npm-test.txt` | core 49, signer-trezor 23 (unexpected release/enumeration/stop failures reported; failed `open()` cleans up; unplug teardown), wallet 54 (recovered signer, namespace case, retirement of the requested key, refusal text for safe / earlier-uncertain / earlier-signature), verifier 21 (list parsing, identity binding, matching, HTML page), cli 1, hardware-diagnostics 38; 0 failed |
| `software-procedure-rehearsal.*` | 76 PASS, 0 FAIL, 2 skipped (fresh chain) |
| `hardware-procedure-rehearsal-software-signer.*` | 22 PASS, 0 FAIL, 1 skipped (fresh chain; no device) |

Not covered: physical devices (`docs/HARDWARE_RETEST.md`); the browser extension (`docs/EXTENSION_PLAN.md` is a plan only).
