# R3 status: the recovery application submits, verifies and resumes (R3b: app UI, gates, browser evidence)

Branch `recovery/r3b-app` = R3a core (`d11ab01`) + R3 server (`b7ace79`) + this work. Binding input: the maintainer's R3 review (a working note, not part of the repository) (sections 1 to 6), `R3A_STATUS.md` (library), `R3S_STATUS.md` (servers). Scope here: `packages/recovery-app` (UI, gates, browser tests, docs). One small, reported change in `packages/recovery-core` (see Deviations). Not touched: wallet, CLI, contracts, the servers.

Evidence levels, used throughout: **[unit]** node unit tests; **[gate]** build/gate tests; **[chain]** headless Chromium (docker) driving the real page against an OWN geth dev chain with the REAL EntryPoint v0.9 and an OWN REAL Rundler v0.11, with the harness acting as "another party" where a scenario needs one; **[mock]** an EIP-1193 wallet mock or a recording/fault-injecting proxy in front of the real service; **[none]** not tested. **Nothing here is physical-device evidence (no Ledger, no Trezor, no real MetaMask) and nothing ran on a public network.** The manual procedure for those is `PHYSICAL_TEST_PROCEDURE.md`.

## 1. What the page does now (13 steps)

Steps 1 to 9 as before (the cross-check wording changed, section 2.6). New or changed:

| Step | Content |
|---|---|
| 10 Sign | Before signing the user states how the operation will be submitted. **Direct** selected: the submission key (generate with a verified saved backup, or import) and the outer-transaction feasibility check come FIRST; signing, and the offline export, stay disabled while it is not feasible, and the check is re-run at the moment of signing, so the emergency authority is not exposed before direct is known to be infeasible. Right after signing: a prominent save prompt (never automatic). A refusal because exposure evidence appeared after the plan was prepared offers a NEW explicit informed override for that one signing action. |
| 11 Submit | The signed operation of this page, or one RESUMED from a file. `prepareSubmission` result shown as valid / needs-confirmation / stale-but-valid (with the reason in plain words) / invalid. Bundler: a typed endpoint, separate from the chain node (with the loopback servers `/bundler`); `rpc-submit` for the outer transaction. States kept apart: accepted, rejected, uncertain, pending, included; hash mismatch and refused-before-send as their own states. Identical retransmission, another bundler, switching to direct: the same `ReadyOperation`, no signer. Direct: broadcast, identical retransmission, fee replacement (explicit fees or the minimum bump), the outer bytes held in memory and offered as a file before and after broadcast, import of a saved outer file. The riskStatement confirmation flow for exposed replacements. |
| 12 Verify the result | `verifyCompletion` in plain words: inclusion, outer receipt, execution outcome, authenticator retired, replacement active, intended changes, known authorities still active, discovery limitations, confirmation depth (default 12, editable; `finalized` shown where the node reports it, never awaited). INCOMPLETE with a continuation plan (input only, nothing signed). Never a claim of exclusive control. |
| 13 Save and resume | The former "save" step: downloads, "what you lose if everything in memory and every file is lost", interruption advice. |

Other: importer evidence classes in the wording (verified authentication signature / recoverable key of unknown provenance / alternative-digest interpretation / unparseable material); second-endpoint UNAVAILABLE versus DISAGREEMENT with the explicit "continue with the primary node alone" acknowledgement (step 8, kind `primary-alone`); `errors.ts` help text now names `tools/serve.mjs --rpc` and `tools/serve.py --rpc` (and `--bundler`, `--allow-submit`).

## 2. Requirement-by-requirement

| # | Requirement | Implementation | Evidence |
|---|---|---|---|
| 1 | Bundler submission, configurable endpoint separate from the chain RPC, distinct states, local hash check, identical retransmission without the authority | `src/submission.ts` + step 11 on `submitToBundler` / `bundlerStatus` / `findInclusion` | [chain] scenario 1 (three deployment modes), 3a/3b (uncertain, identical retransmission; the wallet mock signs exactly once), [mock] hash/answers in R3a [unit] |
| 2 | Direct handleOps with a separate submission EOA | `createDirectPanel` (shared by steps 10 and 11), `LocalOuterSigner`, ledger bytes held before broadcast and offered, `retransmitDirect`, `replaceOuterFees` | [chain] scenarios 2 (bundler STOPPED), 4 (real-mempool replacement), 13 (imported key, uncertain broadcast, reload, imported outer file, identical bytes re-broadcast) |
| 2a | Feasibility BEFORE signing | step 10 gate (disabled controls, re-check at click) | [chain] scenario 2: unfunded key, signing disabled, the session records no exposure of the authority |
| 2b | Switch bundler to direct reusing the signed op | step 11 radio | [chain] scenario 3a (same hash, no new signature) and 2 |
| 3 | riskStatement confirmation flow | `renderReadiness`/`renderRisk` (deterministic statement, tick, fresh `prepareSubmission(confirmations)`) | [chain] scenario 7b including stale confirmation after new evidence |
| 4 | Completion view | step 12 | [chain] scenarios 1, 2, 4, 5, 9, 10, 13 |
| 4a | Execution revert after validation: INCOMPLETE, continuation, not auto-signed, then a successful continuation | step 12 + step 8 continuation draft | [chain] scenario 9 (the pre-check is fooled by a lagging node; the real Rundler includes the operation) |
| 5 | Resume from a saved signed operation | step 11 resume panel | [chain] scenarios 5 (reload; valid; stale; tampered; foreign chain; foreign EntryPoint), 7b, 13 |
| 6 | Second endpoint unavailable vs disagreement | steps 2, 4, 8 | [chain] scenario 11 |
| 7 | Prominent, never automatic save prompts | `ui/save.ts` (after signing, urgent on uncertain submission, step 12/13) | [chain] scenarios 1 and 3 assert that nothing is downloaded automatically |
| 8 | errors.ts wording | `src/errors.ts` + test | [unit] and [chain] (the CORS scenario) |
| 9 | Evidence classes | `EVIDENCE_WORDS`, import result view | [chain] scenario 12 [unit] words |
| 10 | Gates | section 4 | [gate] |
| 11 | Audit: real signatures reach only explicit destinations; no storage API | recording proxies; every page runs with throwing storage getters | [chain] scenarios 1, 2, 3, 4, 13 (and `clean()` in every scenario) |
| 12 | Wrong chain / EntryPoint / genesis / implementation / stale nonce | step 11 "Check the operation" | [chain] scenario 6 (the node is made to lie after the fact; another party upgrades the account; another operation consumes the nonce) |
| 13 | Exposure imported after preparation; competing plans | step 10 override form; step 11 | [chain] scenarios 7a, 8 |
| 14 | Incomplete discovery with qualified completion | step 12 | [chain] scenario 10 (log reads fail) |
| 15 | Zero initial deposit native prefund | the account pays its prefund from its native balance | [chain] scenario 1 asserts a zero EntryPoint deposit before |

## 3. Test results (this machine; Node 22; own containers `bunker-geth-r3b` 127.0.0.1:9056, `bunker-rundler-r3b` 127.0.0.1:3056, `bunker-chromium-r3b` CDP 9756)

| Suite | Result | Evidence level |
|---|---|---|
| Root `npm run build` + `npm test` (build of every package, then all package tests, exit 0) | core 49/49, signer-trezor 25/25, wallet 129/129, signers-hw 3/3, verifier 21/21, **recovery-core 404/404**, **recovery-app 70/70**, cli 1/1, recovery 0 tests, tests/hardware 38/38 | [unit] |
| recovery-core (`npm test -w @bunker/recovery-core`, run after the `directSigner.ts` change) | 404/404 (a first run of the whole suite failed one scrypt-timing assertion in `replacement.test` while the machine was loaded; that file passes alone and the suite passed on every rerun) | [unit] |
| recovery-app unit and gates (`npm run test:self`: tsc, source gates, `node --test`) | 70/70: `logic.test` 16, `gates.test` 13 (2 new R3b gate tests), `serve.test` 11, `serve.conformance.test` 30 (Node and Python servers, unchanged) | [unit] [gate] |
| Build gates on the artifact (`scripts/build.mjs`, runs inside the build) | pass: CSP/hashes, single script/style, no external reference, URL allowlist, TCB allowlist, signing and submission code only in the allowlisted modules, deterministic (two builds identical) | [gate] |
| Dev-chain suite (`tests/recovery`, own geth + own real Rundler, the R3a library incl. the changed outer signer) | 32/32: r2a 6, r3a 11, scenarios 15 | [chain] (library, no browser) |
| Browser suite, all files, one run on the final artifact (headless Chromium in docker, own geth + own Rundler) | **73/73**: `app.test.mjs` 31 (R1c/R2b pages, CORS, storage, hardware test doubles; renumbered/reworded), `r2b.test.mjs` 23, **`r3b.test.mjs` 19** | [chain] [mock] |

`r3b.test.mjs` per scenario (all pass): (1) bundler recovery, pasted external replacement, ZERO initial deposit, audit: **file://, loopback Node server, loopback Python server** (3 runs of the main flow); (2) direct while the bundler is STOPPED: **file://** and **Node server** (`/rpc-submit`); (3) identical retransmission (request never arrives; answer lost) incl. bundler-to-direct switch; (4) real-mempool fee replacement; (5) reload, resume, stale-but-valid, tampered, foreign chain, foreign EntryPoint; (6) wrong chain / EntryPoint / genesis / implementation, stale nonce; (7) exposure after preparation, fresh confirmation (2 tests); (8) competing plans; (9) revert after validation and the successful continuation; (10) incomplete discovery; (11) second endpoint unavailable vs disagreement; (12) evidence classes; (13) direct with an imported key, uncertain broadcast, reload, imported outer file, identical bytes.

**Artifact.** `packages/recovery-app/dist/recovery.html`: 1 450 963 bytes (1 417 KiB), SHA-256 `e6db50a46292a7bd8c71ae7f0f02b7ce8a14cd9e6a0d1971bb9e713bc6e3d2af`, one file, the same bytes for file://, the Node server and the Python server (each run above used this file; the servers' `--sha256` flag verifies it). The R3S artifact was `0185545...3489`; the difference is the R3b UI. Build: `npm run build:recovery` at the repository root (builds the workspace dependencies first).


How the real-service runs work: `packages/recovery-app/test/env/up.sh` (geth, with `--miner.gasprice 100000000` by default and the `debug` API Rundler needs), `up-bundler.sh` (Rundler with its own `--rpc.corsdomain '*'`), then `npm run build:test -w @bunker/recovery-app && node --test --test-concurrency=1 test/browser/*.test.mjs` with `BUNKER_TEST_*` ports (defaults in `test/browser/lib.mjs` and `r3lib.mjs`). The root script `npm run test:recovery-app-browser` does it with the default names. The maintainer's `bunker-geth` / `bunker-rundler` and the other agents' containers were never touched.

**file:// and CORS.** The page opened from `file:///app/dist/recovery.html` talks DIRECTLY to HTTP endpoints. Both real services allow it themselves (geth `--http.corsdomain '*'`; Rundler `--rpc.corsdomain '*'`, preflight verified with `curl` and `Origin: null`); in the tests the page's traffic passes through the recording proxies, which add `access-control-allow-origin: *` in front of the same real services. So the file:// runs use real geth and real Rundler behind a CORS-adding recorder, not a CORS-less setup. The CORS-failure behaviour (CORS-less node, plain explanation) is covered by the older `app.test.mjs` and now mentions the local servers.

**Real mempool replacement.** R3a could not exercise it (geth dev auto-mines every second). Here geth is started with a minimum miner tip (`--miner.gasprice 0.1 gwei`) and the first outer transaction is sent with a 1 wei tip (UI field "Tip of the first broadcast"): it is accepted by the pool but never mined. The replacement (UI fields: max fee and tip) is a same-nonce transaction with the identical calldata; geth replaced the pool entry (the first hash is unknown to the node afterwards) and mined the replacement. The wallet mock was asked to sign exactly once.

## 4. Gates

`scripts/gates.mjs`, `allowlist/signing-code.json`, `allowlist/urls.txt`, `test/gates.test.mjs`; the reasoning is in `DEPENDENCIES.md` section 3b.
* `@bunker/recovery-core/submit` is imported (at runtime) only by `src/submission.ts`; type-only imports elsewhere.
* The compiled submit modules are owners `core-submit:<name>`: `bundler` may carry exactly `eth_sendUserOperation`, `direct` exactly `eth_sendRawTransaction`, every other submit module (including `directSigner`) none; each `coreSubmit` entry has a reason and a stale entry fails.
* Bundle text: `eth_sendTransaction`, bare `sendTransaction`/`sendRawTransaction`, `eth_signTransaction`, `eth_signTypedData`, `signTypedData` occur zero times; `eth_sendUserOperation` and `eth_sendRawTransaction` exactly once each, equal to the documented count AND bounded by the literal occurrences in their own reviewed module (recounted from its compiled code), so another input cannot hide behind the count.
* The app's own text (comments included) names none of those methods; no storage API, no `fetch`, no dynamic code in the app sources (unchanged gates).
* The TCB allowlist is unchanged (no new package). One documentation URL (`https://4byte.sourcify.dev/?q=`, viem error text) was added to `urls.txt`.

## 5. Deviations from the brief (and why)

1. **One change in `packages/recovery-core` (reported as required).** `src/submit/directSigner.ts` signed the outer transaction with viem's `privateKeyToAccount(...).signTransaction`. Bundling that function brought viem's message, typed-data and authorization signing methods (`signMessage`, `signTypedData`, `signAuthorization`) and `signTransaction` into the artifact, which the old gate forbade at zero for `signTypedData`. Rather than loosen that, `signOuter` now serializes the EIP-1559 transaction, signs its keccak hash with `sign` from `viem/accounts` and serializes the signed form (what the account object does). Behaviour is identical: the R3a unit tests (404/404) and all dev-chain scenarios that use the outer signer (direct recovery, fee replacement, revert-then-continuation) pass unchanged. `scripts/check-boundary.mjs` `OUTER_SIGN_RE` now also covers `serializeTransaction` (still only `directSigner.ts`).
2. **Step numbering.** Two steps were inserted (Submit 11, Verify 12) and the former "Save" step is now 13, so the flow reads review, sign, submit, verify. The existing browser tests were updated for the numbers and the changed wording (no assertion was weakened: the "sends nothing" assertions were replaced by their R3b equivalents).
3. **Optional outer-fee fields** (tip of the first broadcast, replacement max fee and tip) are an addition for real mempool replacement and for users who want to choose fees; empty means automatic / the minimum 12.5% bump.
4. **Step 8's bundler field** (gas estimation with a dummy signature) stays separate from the submission bundler; the loopback `/bundler` forwards no estimation method (R3S decision), so with the local server it should stay empty.
5. **Resume needs a checked account** (steps 1 and 2), because the binding comes only from the context the user verified. Discovery is optional for resume; without it the completion report says it had no discovery result.

## 6. Limitations (not claims)

* The outer transaction of direct submission is signed with a **local key only** (generated or imported); no hardware or wallet outer signer (R3 review: not required). Documented in the page, the guide and this file.
* The outer gas bound is validated for the Prague schedule only; another schedule needs an explicit outer gas limit (UI field).
* The submission key is held in memory only; after a reload the user imports it again (the held outer bytes can be re-imported from the saved file, verified by recovering the sender from the bytes).
* No polling: the user presses "Check the status" / "Verify the result". Finality is shown where the node reports a finalized block (the dev chain does) and never awaited.
* A node that lies consistently is not detected (as before: chain id, genesis, code checks and an optional second endpoint only).
* EIP-7702 delegated callers: refused conservatively from the code prefix (tested with fake code in R3a); whether EntryPoint v0.9 rejects a delegated `handleOps` caller on chain was not tested.
* JavaScript offers no zeroization; a compromised computer or extension defeats everything here. The Web Locks coordination is unchanged and still optional.
* Headless Chromium in docker only; no stable-Chrome, Firefox or Safari run, no physical device, no real wallet, no public network. The EIP-1193 provider is a mock.
* RpcClient timeouts on submission clients are the default 15 s; a slow bundler would show UNCERTAIN (the identical operation can then be sent again).
* The older flaky-under-load risk: `recovery-core/test/replacement.test` failed once in a run that overlapped other heavy processes and passed on every rerun (a scrypt timing assertion); not related to this change.

## 7. Open questions

1. Should `complete` wait for the node's `finalized` tag instead of a confirmation count (currently both are shown; the count decides)?
2. Should the resume panel also accept the unsigned artifact and offer the offline-signing round trip from there?
3. Is a hardware or EIP-1193 outer signer wanted for direct mode (R3a open question 4)?
4. `riskStatement` is long and deterministic by design; the page shows it verbatim plus a plain-language list. Is that readable enough for non-experts?
5. Should the page offer a periodic status refresh (opt-in), or is the explicit button right for a tool that never acts on its own?
