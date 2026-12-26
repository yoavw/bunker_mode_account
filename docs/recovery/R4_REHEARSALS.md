# R4c: end-to-end recovery rehearsals

Branch `recovery/r4c-rehearsals` (base `f4bb941` = R4b). Binding input: `R4_REVIEW.md` section 4 (rehearsals) and sections 5 to 7. No product source was changed: no defect that needed a code fix surfaced (see section 4); the work is the rehearsal harness, its scripts and this document.

## 0. What a "rehearsal" is here, and what it is NOT

Every rehearsal is a complete recovery through the **real standalone `packages/recovery-app/dist/recovery.html`** (sha256 `43c283748f975121735bbe1208a02bc9950eb858c8802c1d25b072c406d24372`, unchanged from R4b) in headless Chromium (docker, `bunker-chromium-r4c`, port 9768), against **an own geth dev chain with the REAL EntryPoint v0.9** (`bunker-geth-r4c`, 9068) and **an own REAL Rundler v0.11** (`bunker-rundler-r4c`, 3068), followed by an **independent chain read by the harness** (viem `keys(address)` on the account; not the page) of the key states.

Evidence labels used in every test title and in the table:

| Label | Meaning |
|---|---|
| `[software]` | real code of this repository (CLI, browser extension, recovery page) with software throw-away test keys / the software test seed. |
| `[mocked-hw]` | a TEST DOUBLE of a device or wallet: the fake Ledger/Trezor of the test build of the page, or an EIP-1193 mock provider whose signer lives in the harness. **Not hardware evidence, not MetaMask evidence.** |
| `[real-svc]` | the chain is a real geth with the real EntryPoint v0.9 and the bundler is a real Rundler. (Single-node dev chain: no reorgs, no public network.) |

**NO physical evidence exists or was produced here.** No Ledger, no Trezor, no real browser wallet, no public network, no real (non-test) seed. The CLI/extension "export the emergency key" features exist only for the software test signer on development chains (the code refuses a hardware signer), so rehearsals 4, 5, 7 describe a dev-chain path, not a path a hardware user can take.

### The primary wallet is unavailable during recovery (how it is proved)

1. The setup phase uses the real `bunker` CLI (`packages/cli`, `--insecure-software-seed`, `init`/`eoa create`/`deploy`/`keys add`/`keys export`/`recovery-key create`/`recovery-descriptor export`) or the real extension in Chromium. Only the artifact a user would really hold leaves the wallet (keystore text, raw key file, descriptor, an address).
2. `tests/recovery-rehearsal/wallet.mjs` `lockAway`: the wallet directory is renamed away, an empty `mode 0` directory is left at the old path, and `chmod 0` is applied to both; `proveUnavailable()` asserts that `readdir` fails on both, and is asserted again at the END of each recovery (`assert.ok(l.proveUnavailable())`). The recovery process only ever receives the account address, the chain id, the RPC URL and the artifact text; the recovery Chromium container mounts only `dist`, `dist-test`, fixtures and a shared upload directory, never a wallet directory. For the extension (rehearsal 5) the whole extension Chromium **and its profile (IndexedDB: config, journal, vault) is destroyed** before the recovery browser starts.
3. Limits of this proof: it shows that this test never reads the directory and that the app path does not need it (the app runs in another container with no access); it is not an OS sandbox against the same user.

## 1. Results

Per-rehearsal run on the final tree; `npm run test:rehearsals` runs all of them (section 5). Times are wall-clock on a loaded shared machine.

| # | Rehearsal (R4_REVIEW section 4) | Setup (primary side) | Recovery path (app only) | Evidence label | Result | Defects |
|---|---|---|---|---|---|---|
| 1 | Bunker-derived hardware emergency authority | CLI on the standard test seed, `deposit` + `rotate` (history), emergency key = derived role 0 key 0 | fake Ledger (test build) reads addresses, signs the userOpHash with `signPersonalMessage` (exactly once); replacement pasted; the compromised rotating key retired | software setup, **mocked-hw** recovery, real-svc | PASS: states emergency 2, old rotating 2, compromised rotating 2, replacement 1; completion `complete` | none |
| 2 | Independently generated external authority | `deploy --emergency-address` (key never known to the wallet; account not recomputable from the seed); `recovery-descriptor export` is the only artifact kept | descriptor read in step 1 (claims verified against the chain), external key imported raw, sign, bundler | software, real-svc | PASS | none |
| 3 | Ordinary address managed by another wallet | `deploy --emergency-address` = the wallet's address | EIP-1193 mock provider: only `eth_requestAccounts`/`eth_accounts`/`personal_sign` (one call), no forbidden method; the authority holds 0 ETH | **mocked-hw** (provider mock), real-svc | PASS | none |
| 4 | CLI software emergency-key export -> independent import | `bunker keys export --role emergency` (encrypted keystore, saved file read back by the CLI) | keystore uploaded in the page, unlocked in the worker, signed, bundler | software, real-svc | PASS | none |
| 5 | Extension software emergency-key export -> independent import | the REAL extension (test build, software test signer) in Chromium: init, deploy, export window (typed confirmation, saved file verified by selecting it back); extension Chromium + profile disposed | keystore import in the page (other Chromium) | software, real-svc. The extension's own export UI was driven (not just a module) | PASS | none |
| 6 | Independently generated encrypted recovery-key backup | `bunker recovery-key create` (backup verified by the CLI) then `deploy --emergency-address <that key>`; the file is also decrypted by the Python checker (`scripts/check_keystore_python.py`) | keystore import, sign, bundler | software, real-svc | PASS | none |
| 7 | Raw key import | `bunker keys export --raw` (typed confirmation, 0600 file) | raw key pasted in step 3 and step 10, field cleared, never displayed | software, real-svc | PASS | none |
| 8 | Offline unsigned export -> app restart -> external signing -> signed import -> submission | external emergency authority (address only) | session 1 exports the UNSIGNED package; **Chromium is stopped and restarted**; session 2 resumes from the file alone (verification panel, exact authorization statement), foundry `cast wallet sign` (another implementation, another process, key in an encrypted keystore, password file) signs the shown 32 bytes, bare signature imported, bundler | software, real-svc | PASS (the same userOpHash was shown in both sessions) | none |
| 9 | Pasted replacement address | CLI wallet, `deposit` + `rotate`, raw key export | pasted addresses that are the signing authority, a retired key, a still-active key are each "Not eligible"; a fresh pasted address passes and becomes the authority; the active rotating key retired | software, real-svc | PASS | none (see UX note 7) |
| 10 | Generated replacement with a verified saved backup | CLI wallet, raw key | generated in the page, signing stays DISABLED until the saved backup file is selected back and decrypts; after recovery the harness decrypts the SAVED file independently and signs a real rotation on the chain with the generated key | software, real-svc | PASS | none |
| 11 | Hardware-derived replacement | CLI wallet, raw key | fake Trezor derives `m/44'/60'/0'/9999'/1337'/0'/1'/10'` on the device (consent for temporary Prompt, Strict restored and read back); nothing signed by the device; derived address becomes active | software + **mocked-hw** (Trezor double), real-svc | PASS | none |
| 12 | Recovery after PRIMARY-SEED compromise | CLI deploy + two independently held authorities added with `keys add --address`; the attacker (harness, holding the seed) rotates the emergency key into attacker keys A and B | independent authority X1 (raw) signs; replacement pasted; retires the known compromised rotating key and A and B; X2 (independent) stays active | software, real-svc | PASS: X1, rotating, A, B retired (2), X2 and replacement active (1). Completion lists X2, "No claim of exclusive control", Limitations | none |
| 13a | Interrupted signing, WITH retained session file | external authority via the EIP-1193 mock; the wallet errors during the request (UNCERTAIN); session file downloaded; page closed | new session imports the session (the earlier plan's replacement is reserved, so another replacement is needed), a second wallet account signs, the possibly exposed first authority is retired | **mocked-hw**, real-svc | PASS | none (UX note 1) |
| 13b | Interrupted signing, WITHOUT any retained file | same | new session has no memory; the page does not claim the authority is exposed (asserted: no invented record); the user retires it anyway | mocked-hw, real-svc | PASS | none (UX note 1) |
| 13c | Interrupted submission, WITH the retained signed file | CLI wallet, raw key | request dropped (UNCERTAIN), page closed; a NEW page checks the account and resumes the signed file; no signing field exists; bundler; verified | software, real-svc | PASS | none |
| 13d | Interrupted submission, WITHOUT any file | CLI wallet, raw key | (i) the bundler got it, executed, nobody watching: a fresh session's discovery shows the rotation; (ii) it never arrived and the signature is lost: authority still active, sign again, complete | software, real-svc | PASS (completion verification of (i) is not possible without the signed file: only the state is visible) | none (UX note 2) |
| 14 | Bundler outage -> direct fallback | CLI wallet, raw key | real Rundler container STOPPED: UNCERTAIN/transport failure; the same signed operation sent directly in step 11 with an imported ordinary funded key (feasibility check first); the authority is not asked again and holds 0 ETH; the signature reaches the node only inside `eth_sendRawTransaction` | software, real-svc | PASS | none (UX note 5) |
| 15 | Native-balance prefunding with zero initial deposit | CLI wallet, raw key; account holds 1 gwei and ZERO EntryPoint deposit | the planner REFUSES with a funding explanation; after a native top-up (deposit still 0) it plans, signs, the real Rundler includes it, the account paid from its native balance | software, real-svc | PASS | none |
| 16 | Application revert after validation, then continuation | external authority + `keys add` (Bk); another party (holding the rotating key) adds X on nonce lane 1 | a lagging node fools the pre-check, the real Rundler includes the op; INCOMPLETE (rotation done, addition reverted, compromised authority still active); continuation planned, signed by the earlier replacement, completes; X reported as still active | software, real-svc | PASS | none |
| 17 | Incomplete discovery, qualified completion | CLI wallet, raw key | `eth_getLogs` fails: discovery INCOMPLETE; the page cannot even list the account's rotating key; recovery completes; the limitations say so; no claim of exclusive control; the harness confirms the rotating key is STILL ACTIVE and the page never named it | software, real-svc | PASS | none (UX note 3) |

Exact counts: **17 rehearsal entries (rehearsal 13 has four sub-entries a to d): 20 tests, 20 pass, 0 fail** (19 in `rehearsals.test.mjs`, 1 in `extension.test.mjs`); the final single command `npm run test:rehearsals` ended with exit 0: `rehearsals.test.mjs` 19 tests, 19 pass; `extension.test.mjs` 1 test, 1 pass. (An earlier full run had 17/19: rehearsals 12 and 16 failed with a harness "nonce too low", see section 4; fixed, then the full run above was repeated from scratch.)

## 2. Observations about what the evidence shows

* One factual finding about the realistic inputs: step 1 needs only the account address, the chain id and a node: no factory, no genesis hash, no descriptor were required in any rehearsal except 2 (where the descriptor is the natural artifact).
* The signature of a recovery never reached anything but the typed destination (the audit of the page's own requests is asserted in most rehearsals through `audit()`; the stricter per-endpoint signature audit of R3b still lives in `r3b.test.mjs` and 14 here).
* Zero storage: every page of the rehearsals runs with all storage APIs trapped (`NO_STORAGE`); `audit()` asserts none was touched, no console error, no CSP violation, and no request outside the typed endpoints.

## 3. UX friction a non-expert would hit

1. **A session file reserves the replacement.** After an interrupted signing, importing the saved session makes the new session refuse the same replacement ("already reserved by another plan", 13a). The page says why and to use a different address or discard that plan, but a user who wants "the same plan again" is stuck until they understand reservations.
2. **Without a signed file, an executed-but-unwatched operation cannot be verified.** After 13d(i) the discovery shows the rotation, but no "completion" report exists; a user may not know whether their own operation caused it.
3. **Incomplete discovery hides the authority a user most wants to retire.** In 17 the account's rotating key could not be listed, so the retirement tick box did not exist; the qualified limitations are correct, but the page offers no visible way to retire a hand-typed address (not investigated whether an advanced entry exists).
4. **Hardware double needs "Authorize Ledger" twice** (step 3 for reading, step 10 for signing); two browser chooser prompts with no explanation of why.
5. **Bundler down -> direct** needs a second funded ordinary key. The rehearsal imports one; a non-expert has none and would need generate, back up, verify and fund inside the page (many steps).
6. **Offline resume**: the "How will you sign" menu must be set to the offline signer and a checkbox ticked before the hash is shown; the order is easy to get wrong.
7. **Pasted replacement and the control statement:** in an exploratory run of rehearsal 9, the replacement check text "Passes the checks" appeared also with the "I hold independent access" box unticked. Whether the plan still builds in that state was not investigated here (not asserted, not claimed); it should be looked at in R5.
8. Several steps (status check, verify) are manual clicks unless the optional polling is switched on.

## 4. Defects found and release blockers

* **Defects in the product found by the rehearsals: none that required a code change.** All failures during development of the rehearsals were test-harness mistakes (a `keys add` rotates the active rotating key, so the old one is retired; an imported session reserves a replacement; a funding refusal appears at planning, not at readiness; an audit allow-list missing the spies) and were fixed in the tests. No product file was modified, so there is no deviation and no new regression test beyond the rehearsals themselves.
* **Release blockers:** none found by these rehearsals. Remaining blockers are outside what could be rehearsed here: physical Ledger/Trezor and real browser-wallet evidence (a separate category, `PHYSICAL_TEST_PROCEDURE.md`), a public-network or multi-node test, reorg behaviour, formal verification/audit, and the open questions of R4B_STATUS section 5.

## 5. Re-running

Prerequisites: `npm ci --include=dev`; Docker with the images `bunker-chromium`, the pinned geth and Rundler; foundry (`forge`, and `cast` for rehearsal 8) on `PATH` (`tests/recovery-rehearsal/env/env.sh` appends `$BUNKER_FOUNDRY_BIN` to `PATH` when that variable is set); `PYTHONPATH` pointing at a directory with the Python keystore-checker dependencies (rehearsal 6, via `scripts/check_keystore_python.py`).

```
npm run test:rehearsals                 # everything: builds, own containers up, all 20 tests, containers down
bash tests/recovery-rehearsal/run.sh '\(8\)'      # one rehearsal (name pattern); 13 sub-entries: '\(13a\)' etc.
```

Manual, for one rehearsal while the containers are up (`bash tests/recovery-rehearsal/env/up.sh`, `... /down.sh`):

```
source tests/recovery-rehearsal/env/env.sh
node --test --test-concurrency=1 --test-name-pattern='\(4\)' tests/recovery-rehearsal/rehearsals.test.mjs
BUNKER_TEST_CHROME_PORT=9768 node --test --test-concurrency=1 tests/recovery-rehearsal/extension.test.mjs      # rehearsal 5 (its own Chromium: never together with another Chromium run)
```

Names (patterns): `(1)` hardware double, `(2)` external+descriptor, `(3)` EIP-1193, `(4)` CLI export, `(5)` extension (file `extension.test.mjs`), `(6)` recovery-key keystore, `(7)` raw, `(8)` offline restart, `(9)` pasted, `(10)` generated, `(11)` hardware-derived, `(12)` seed compromise, `(13a)` to `(13d)`, `(14)` bundler outage, `(15)` prefund, `(16)` revert, `(17)` incomplete discovery.

Own containers only: `bunker-geth-r4c` (9068, authrpc 9069), `bunker-rundler-r4c` (3068, pool 50168, builder 50169, metrics 8168), `bunker-chromium-r4c` (9768); helper ports 9769 to 9773. Never `bunker-geth` / `bunker-rundler`.

## 6. Limitations (do not read more into the results)

* All "devices" and "wallets" are doubles. The Ledger/Trezor doubles check what the page asks of a device, not what a device displays or accepts.
* Rehearsal 2's "independent" key is a harness-derived test key unknown to the wallet; 6's recovery key is created by the wallet's own `recovery-key create` command (independent of the seed, but not of the wallet software; its file is decrypted by a separate Python implementation).
* The "independent chain read" is the harness reading `keys(address)` through viem from the same geth the page used; a second client implementation was not used.
* Single-node dev chain with instant blocks: no reorganization, finality tags and confirmation depth behave as on a dev node (depth 1 was required).
* The extension was the TEST build with the software test signer; a production extension has no seed export at all.
* Rehearsals are sequential, each with its own account; they do not prove behaviour under two simultaneous recoveries of one account.
