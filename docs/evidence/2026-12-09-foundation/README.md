# 2026-12-09: browser-foundation corrections (review of `d7be682`): automated results

**What this is.** Output of the automated suites run on the corrected tree. **Not hardware evidence.** The browser tests drive a real Chromium (docker image `bunker-chromium`, Debian trixie + chromium, `--headless=new`) with the extension loaded from the **test build** (`dist-test`: scripted fake Trezor behind WebUSB, crash points, localhost host permissions), against the geth `--dev` chain and Rundler v0.11.0, with a software test signer or a scripted fake Trezor. **No physical Ledger or Trezor was used inside the extension** `[none]`.

| File | What | Result |
|---|---|---|
| `extension-chromium-tests.txt` | real-Chromium extension tests X0–X45 (50 checks): journal loss/truncation/emptying/replacement and restoration, immutable identity and chain binding, stale windows, EOA path, direct-submission interruptions at every point, unsigned/signed export + the independent verifier CLI, state machine, exclusive hardware session, cleanup on failure paths, safety marker; plus the earlier X0–X20 lifecycle tests | 50 PASS, 0 FAIL |
| `concurrency-e2e.txt` | shared core with two IndexedDB contexts on the dev chain: K1–K5b (earlier) + K2d/K2e (retry after an unrelated conflict; a decision-changing conflict is refused) + K6a–K10d (outer transaction persisted before sending; restart/retransmission of identical bytes; unknown vs rejected; nonce blocking; EOA lock) | 23 PASS, 0 FAIL |
| `unit-tests-root-npm-test.txt` | `npm test` at the root: core 49, signer-trezor 25, **wallet 88**, signers-hw 3, verifier 21, cli 1, hardware-diagnostics 38 | all pass |
| `hardware-ux-e2e.txt` | CLI software-signer e2e incl. the new `keys verify` checks (H14b–H14d) and the new wording | 43 PASS, 0 FAIL (see note) |
| `cli-e2e.txt`, `recovery-e2e.txt`, `wallet-e2e.txt`, `sweep-e2e.txt`, `mempool-e2e.txt` | existing suites, unchanged expectations | 36, 12, 33, 28, 12 PASS, 0 FAIL |
| `npm-audit-2026-12-09.json` | `npm audit --json` reviewed in `docs/EXTENSION.md` §14 | 9 low + 9 high, none upgraded |

**Notes, stated plainly.**
* `hardware-ux-e2e` had one earlier run with three failures (H31–H33: the operation to export was prepared for a signer that had meanwhile been retired on chain) and a run with one test-expression error in my new H14b; the final run is 43/43. H31–H33 are a timing dependency of that e2e on Rundler including an earlier submitted operation; it is not exercised by any code changed in this round, but I did not remove it.
* Foundry and the native EIP-8141 tests were **not** re-run (contracts, derivation and signature format are unchanged). The two procedure rehearsals (`DEV_ENVIRONMENT.md`/`SOFTWARE_E2E.md`, `HARDWARE_E2E.md`) were not re-run (their documents did not change).
* Test-harness lessons recorded for whoever extends it: a page that is not in front never fires `requestAnimationFrame` (use timer polling) and ignores synthetic input (use DOM clicks); a harness that dies leaves its docker container (and stale bind mount) on the fixed debugging port.
