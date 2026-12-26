# R3W status: format-2 wallet configuration migration (`config.v2.json`)

Branch `recovery/r3-wallet`, based on `0126e68`. Scope: wallet library, CLI, wallet/extension tests, docs. Not touched: recovery-core, recovery-app, contracts, serve.mjs. Nothing pushed. Requirement source: `R3_REVIEW.md` section 1 "Format-2 wallet compatibility".

## What was implemented
* **`init` writes `config.v2.json` from the start** (coordinator decision on the former open question 1): an init-only directory has no `config.json` for an older binary's `deploy`. An existing legacy `config.json` is still read through the migration path.
* `packages/wallet/src/config-store.ts` (exported from `@bunker/wallet/node`): atomic durable writes, `resolveConfig` (detect, migrate, recover, refuse), `saveConfigRecord`, `existingWallet`, `foreignAccountRecords`.
* CLI (`packages/cli/src/config.ts`, `main.ts`): `loadConfig`/`saveConfig` go through it; `init` refuses over ANY existing wallet (either config file or a journal with entries); `deploy` refuses when the journal has entries but the configuration names no account (the existing "different account" refusal stays); `ops`/`export` refuse an ambiguous layout; `status`/`ops` WARN prominently (never refuse) about journal records for a foreign account.
* Design, steps, recovery table, residual limits: `JOURNAL_COMPAT.md` section 0 and section 7. User-facing wording: README ("State directory and older binaries"), `docs/WALLET.md`.

## Evidence (all on the final code; software test signer, dev chain geth + Rundler; no hardware, no real chain)
| Suite | Result |
|---|---|
| wallet unit (`npm test -w @bunker/wallet`), incl. 25 config tests: crash injected after each of 10 steps in-process, real process exit at 3, ambiguity, corrupt journal, concurrent journal growth | 154 / 154 |
| `tests/wallet/config-migration-e2e.mjs` (new; real new CLI + real old binary 80dc1ee; incl. old `deploy` on an init-only directory) | 31 / 31 |
| `tests/wallet/recovery-prep-e2e.mjs` | 68 / 68 |
| `tests/wallet/journal-compat-old-cli-e2e.mjs` (old binary with a FORCED downgrade of the config) | 38 / 38 |
| `tests/wallet/cli-e2e.mjs` | 36 / 36 |
| `tests/wallet/concurrency-e2e.mjs` | 35 / 35 |
| `tests/wallet/hardware-ux-e2e.mjs` | 44 / 44 |
| `tests/wallet/e2e.mjs` | 33 / 33 |
| `tests/extension/run.mjs` (real Chromium, test build) | 51 / 51 |
| `tests/extension/recovery-prep.mjs` | 33 / 33 |
Suites ran one at a time on an own chain (geth `bunker-geth-r3w` :9052, Rundler `bunker-rundler-r3w` :9053, Chromium debug port 9355). The extension suites ran on a freshly reset chain (they deploy deterministic accounts). Earlier partial/failed runs (a stale-lock-free race with my own rebuild, a missing production extension build, leftover Chromium containers of mine) were rerun; only the final results are listed. The extension does not use `config.json` (browser storage): those suites show no regression, nothing more.

Update after the `init` change: wallet unit, `config-migration-e2e`, `journal-compat-old-cli-e2e`, `cli-e2e` and `recovery-prep-e2e` were re-run on the final code (counts in the table, on a freshly created own chain); the other wallet suites and the extension suites were not re-run (the init layout change does not alter what they exercise: their wallets deploy, which already produced `config.v2.json`; the extension does not use these files).

## Observed: the real old binary against a migrated wallet
See `JOURNAL_COMPAT.md` section 7. Summary: `status/account/keys list/send/rotate/deposit/submit/reconcile/deploy` all fail with "no configuration ... run `bunker init` first"; no `config.json` appears; `config.v2.json` and the journal stay byte-identical; `ops` (journal-only) works read-only. Residual unsafe: old `init` over the directory is accepted; after it the old `deploy` creates a different account and the old `send` appended records for that account to the original journal (hash chain valid, earlier entries intact). The new CLI refuses the ambiguous directory, and after the user deletes the stray `config.json` it works again and WARNS about the foreign records.

## Deviations / notes
* Test-infrastructure ports made overridable by environment (`BUNKER_TEST_GETH`, `BUNKER_TEST_BUNDLER`, `RPC`, `BUNKER_TEST_CHROME_PORT`) in `tests/bundler/e2e/lib.mjs`, `tests/bundler/env/{fund,install-create2-deployer}.mjs`, `tests/extension/lib.mjs` (approved by the coordinator).
* Existing format-1 wallets (no recipe, no format-2 journal) still keep `config.json`.
* The journal-derived account evidence is `account.bound` or, for CLI wallets (which write none), the first `op.prepared` sender. A wallet with no operation yet has no journal evidence; the chain-based account guard of every chain command still applies (JOURNAL_COMPAT section 4).
* The old-binary suite no longer shows the supported layout; it measures a forced downgrade. The supported layout is `config-migration-e2e.mjs`.
* Foreign-account records are only warned about (coordinator decision), not rejected.

## Open questions
None open. Possible future item (not implemented): a `bunker doctor` command that lists/quarantines foreign-account journal records.
