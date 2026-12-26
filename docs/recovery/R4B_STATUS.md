# R4b status: recovery application changes (`@bunker/recovery-app`), plus the snapshot priority change

Branch `recovery/r4b-app` (base: R4a core `f2d8688` + R4 docs). Binding input: the maintainer's R4 review (a working note, not part of the repository) sections 1 and 6, `R4A_STATUS.md`, and the coordinator's PRIORITY CHANGE (stale pinned block on a non-archive node). Evidence levels: `[unit]`, `[gate]`, `[browser]` headless Chromium against an own geth with the REAL EntryPoint v0.9 and an own REAL Rundler (loopback, throw-away keys), `[real-geth]` the same geth (non-archive, default gcmode) with more than 128 blocks between stages. No physical device, real wallet or public network was involved anywhere.

## 1. What was done

| # | Item | Where |
|---|---|---|
| 1 | Resume an UNSIGNED operation after reopening: panel in step 10 runs discovery, then core `resumeUnsignedOperation` (with a real lock-out analysis), shows binding/contents/chain checks/authority state/replacement eligibility/exposure/lock-out, requires the exact `authorizationStatement` (and exact risk bindings); `signResumedOperation` is the only signing path. No session, no storage. An offline signer can sign the shown userOpHash and bring the signature back | `src/ui/resume.ts`, `src/signing.ts`, `src/plan-state.ts` |
| 2 | Structured risk: short main warning; full address, evidence and the unchanged binding in an expandable section; confirmation bound to the CURRENT binding (new evidence makes it stale). Used in resume, step 11, step 10 override, step 8 override | `src/ui/risk.ts` |
| 3 | Completion: three separate statements (a) executed + key states verified, (b) depth reached/required, (c) node-reported finality (unavailable when not reported). New status `implementation-unknown-or-changed` (words table entry, UI): history shown on its own, present state NOT asserted. Deprecated `finalized` removed | core `submit/complete.ts`, `src/ui/step12.ts`, `src/words.ts` |
| 4 | Optional read-only status polling in step 11 (toggle, 5/15/30/60 s, off by default): only calls `checkStatus`; stops on a terminal reading, when disabled, when the step is left, after 5 failures in a row, after a bound | `src/polling.ts`, `src/ui/step11.ts` |
| 5 | Step 10 hash wording aligned with `PHYSICAL_TEST_PROCEDURE.md`: userOpHash / 32 raw bytes / EIP-191 digest; the device may render the bytes differently; record what it shows; reject rule; shown BEFORE the signing button | `src/words.ts` (`HASH_COMPARISON_TEXT`), `src/ui/step10.ts` |
| 6 | Pasted replacement + bundler path: one-sentence "next action" line in step 11, a "usual path" guide in step 6, the bundler default and no gas key; no redesign | `src/ui/step11.ts`, `src/ui/step6.ts` |
| 7 | Gates: `sign/resume` added to `CORE_SIGN_NAMES` with a documented reason for EVERY core sign module in `allowlist/signing-code.json` `coreSign` (the lists must agree); `resume` carries no signing identifier, so `bundleCounts` and the submission-method counts are unchanged; no new TCB input | `scripts/gates.mjs`, `allowlist/signing-code.json`, `test/gates.test.mjs` |

### Priority change: no snapshot survives a user-interaction stage
* **Core `snapshot.ts`** (new): `withSnapshot` takes a FRESH block per group of related state reads, discards it and retries (bounded, default 4) on "state not available / historical state / missing trie node" or a reorganized snapshot block, never falls back to unrelated latest reads; the final failure is `historical-state-unavailable` (distinct from "unknown implementation") and carries the raw node text. EIP-1898 block-hash queries were considered and not used (uneven node support; fresh number-based snapshots work everywhere).
* **Discovery**: event enumeration is separate from state verification. Logs are scanned up to the head, then the account logs of the blocks that arrived meanwhile are scanned (incremental) and keys() are read at a fresh block; new option `resume` continues an earlier discovery incrementally (reorg of the earlier pin: full rescan).
* **Planner, eligibility, unsigned resume analysis, completion**: states read at a fresh snapshot; the plan records that block; completion takes a fresh head after the event scan (and scans the blocks that arrived meanwhile). The optional "implementation at the inclusion block" read is reported as a limitation when the node no longer serves it.
* **App**: identification group (tag pins), Ledger/Trezor/key address lookup (step 3), EIP-1193 lookup, claim revalidation, replacement/addition eligibility, discovery pin (a typed block number stays fixed, tags and the default are fresh), auto-refresh of a stale or missing discovery before a plan (incremental; drafts, access records, chosen authority, pasted replacements and retirements are untouched; a selection that became invalid is refused with the reason).
* **UX**: radio inputs no longer stretch (CSS); "Account verified: N active keys found" with the limitations collapsed; node failures shown apart from inherent limits; derivation parameters and the history start block under advanced options ("Start searching the history at block" is explained as event enumeration only); block details moved into technical details.

## 2. Deviations from the brief (core changes, all small and listed)
1. `sign/resume.ts`: optional `analysis` (verified discovery context, controls) computes the real lock-out analysis, facts and discovery facts of the rebuilt plan (new lock-out refusals are failures `lockout-*`); `plan/planner.ts` exports `discoveryFacts` (extracted, unchanged logic).
2. `CompletionStatus` gained `implementation-unknown-or-changed`; the `finalized` alias is removed (the `confirmations`/`requiredConfirmations` aliases stay). All consumers and tests updated (`r3a.submit`, `r4a.complete`, `tests/recovery/e2e/r4a`).
3. Priority-change core changes (`snapshot.ts`, `discovery.ts` `resume` and phase split, `readKeyStatesFresh`, `checkEligibility` `block` now optional, planner/resume/completion): required by the coordinator's items 1 to 6.
4. A generated replacement cannot be signed through the unsigned-resume path (a new session has no verified backup; the page says so): by core design.

## 3. Evidence
See section 4 for the counts. Key scenarios `[browser]`: unsigned resume after a new page (file and loopback node), stale/tampered/foreign/signed files never reach a signer, structured risk with a wallet signing only after confirmation and a stale binding refused, completion wording incl. an implementation upgraded after inclusion, polling audit (only read-only methods; nothing sent while the status changes; stops when disabled, left, terminal), mock retention window of 8 blocks with 12 s between EVERY stage, mid-discovery expiry and a node that never serves state, and `[real-geth]` more than 128 blocks between identification and every later stage.

## 4. Results
| Suite | Result |
|---|---|
| Root `npm run build` + `npm test` (exit 0) | core 49, signer-trezor 25, wallet 154, signers-hw 3, verifier 21, **recovery-core 425** (was 417: +1 resume analysis, +7 snapshot), **recovery-app 77** (unit + gates; was 70), cli 1, recovery 0, tests/hardware 38: all pass |
| recovery-app browser (`npm run test:browser`, one clean run, own geth 9064 / Chromium 9764 / Rundler 3064) | **84/84** (app, r2b, r3b, r4b files; the r3b main flow runs on file://, loopback node and python server; r4b: 11 tests incl. the non-archive group) |
| Dev-chain (`tests/recovery`, own containers, each file separately) | **37/37** (r2a 6, r3a 11, r4a 5, scenarios 15) |
| Gates | `npm run build:recovery` all gates passed, deterministic (two builds identical) |
| Artifact | `packages/recovery-app/dist/recovery.html`, 1 501 295 bytes, sha256 `43c283748f975121735bbe1208a02bc9950eb858c8802c1d25b072c406d24372` |

Physical-test build for the maintainer: a physical-test build directory (not part of the repository) (this artifact; NOTES.md lists the differences from the first milestone build f80427ad). Note: two overlapping browser runs share one Chromium container and give spurious "Target closed" failures; the 84/84 is from a single run with no other process using the ports.

## 5. Not claimed / open questions
Not claimed: physical devices or wallets, public networks, reorganizations on the real chain, exclusive control, finality from a depth. Discovery stays conditional. The status poller covers bundler and direct status reads only (completion verification stays a button). Open: should the unsigned-resume panel also offer the generated-replacement backup verification (needs the key file)? Should the ordinary five-group presentation of `UX_PLAN.md` follow?
