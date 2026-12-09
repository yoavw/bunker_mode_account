# 2026-12-09: hardware-UX changes after the physical Ledger/Trezor runs (automated evidence only)

**This is NOT hardware evidence.** The signer is the software test signer (disposable test mnemonic, dev chain only) with test-only fault injection (`BUNKER_TEST_FAULT=reject|disconnect|wrongkey|close-fails`), plus the scripted fake Trezor for the session layer. It checks the wallet's logic and counts. What a physical Ledger or Trezor does with the changed behaviour is `[none]` until `docs/HARDWARE_RETEST.md` is run. The physical runs themselves (user-performed, earlier revisions) are recorded separately in `../2026-12-09-physical-ledger-trezor/`.

Dev chain: geth `--dev` + Rundler v0.11.0 (docker), one machine, Node 22.22.1, Foundry not re-run (no contract file changed), viem 2.58.10. Revision: the commit that follows `e41a91c` (see the repository log).

| File | Result |
|---|---|
| `hardware-ux-e2e.txt` | **33 PASS** (new: H0–H24b). Derivation/signature counts, device released before submission, review provenance, hardware-free read-only commands, unassociated keys, `--rederive`, prepared addresses (anchor, identity binding, corruption), wrong seed, recovered-signer mismatch, close failure, rejection → identical-hash retry → disconnect → rotation history |
| `cli-e2e.txt` | **36 PASS** (C22b/C22c new: stale records point to `--rederive`; C10 now `keys add --key next`) |
| `recovery-e2e.txt` | 11 PASS |
| `wallet-e2e.txt` | 33 PASS |
| `sweep-e2e.txt` | 28 PASS |
| `mempool-e2e.txt` | 12 PASS |
| `unit-tests-root-npm-test.txt` | root `npm test` (build, then every package): core 49, signer-trezor 19 (fake Trezor: unplug teardown reproduced and fixed, restoration before later work, externally set Prompt untouched, restore failure keeps the signature), wallet 49 (address book, provenance, attempt history, discovery), verifier 15, cli 1, hardware-diagnostics 38; 0 failed, 0 skipped; **no `DEP0040` punycode warning** |
| `software-procedure-rehearsal.*` | literal execution of `DEV_ENVIRONMENT.md` + `SOFTWARE_E2E.md`: **76 PASS, 0 FAIL, 2 skipped** (fresh chain) |
| `hardware-procedure-rehearsal-software-signer.*` | literal execution of `HARDWARE_E2E.md` with the software signer: **22 PASS, 0 FAIL, 1 skipped** (fresh chain; no device) |
| `interaction-counts-before-e41a91c.txt`, `interaction-counts-after.txt` | `tests/wallet/interaction-counts.mjs` on the same scenario with the `e41a91c` CLI and the new CLI (counts are what the CLI reports as requests to the signer) |

## Interaction counts (software signer, as counted by the CLI)
| Command | before (`e41a91c`) | after |
|---|---|---|
| `deploy` | 2 derivations | 2 derivations (device released before the review/network steps) |
| ordinary operation (`rotate`/`send`), first and steady state | 2 derivations + 1 signature | **1 derivation + 1 signature** |
| `keys add --key next` | 3 derivations + 1 signature | **2 derivations + 1 signature** |
| `keys list` | 3 derivations (2 with `--verbose`), each preceded by relaxation/passphrase on a Trezor | **no device** |
| `status`, `ops`, `reconcile` | no device | no device |
| `keys list --rederive` | n/a | N derivations (known paths + up to `--scan-gap`, default 4, untouched indices per role), no signature |
| `keys prederive --count 3` | n/a | 4 derivations (identity anchor + 3), 0 signatures |
| retry after a definitive rejection | (extra probe) | 1 derivation + 1 signature (H22a) |

## Defects found by this work itself (and fixed)
* Preparing the **same `userOpHash` again** (a retry) reset the derived operation record, dropping earlier signing attempts and, for a signed operation, its signature from the operation view. The append-only journal always kept every entry, but the derived view did not; found by the attempt-history e2e, fixed and unit-tested.
* After a rejection the released replacement was recorded, and the next scan probed one index beyond it (a second derivation); found by the literal hardware-procedure rehearsal, fixed by not probing beyond the last known index once an active key is known (a role with none is still explored in full).
* A later definitive rejection could have cleared the exposure of an earlier uncertain attempt of the same operation; it no longer does (unit-tested).
* Cleanup in `finally` blocks could replace the original error; all device closing now goes through a non-throwing release.

## Not covered
Physical devices; the CLI-level hardware wrappers (`openLedger`, `openTrezor`) beyond what the physical runs exercised; any other Trezor/Ledger model or firmware; a real network; the browser extension; formal verification; audit. Cached replacement keys, a reusable hardware session and a verifier input for an expected-address list are proposals (`docs/ADDRESS_RECORDS.md` §6, §8), not implemented.
