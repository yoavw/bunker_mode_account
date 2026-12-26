# R4a status: core corrections (`@bunker/recovery-core`, tests, docs)

Branch `recovery/r4a-core` (base `3e2172b`). Scope: `packages/recovery-core` (src, tests), `tests/recovery` dev-chain tests, `docs/recovery`. NOT touched: `packages/recovery-app/src` (UI), wallet, CLI, extension, contracts. Binding input: the maintainer's R4 review (a working note, not part of the repository) sections 1, 2, 5 plus the brief items 1 to 6. The UI work (R4b) follows and needs the API below.

Evidence levels: `[unit]` automated unit test with a fake chain; `[real]` automated test against a REAL EntryPoint v0.9 on an own geth 1.17.11 dev chain with Prague enabled (`bunker-geth-r4a`, 127.0.0.1:9060) and, where stated, a REAL Rundler (`bunker-rundler-r4a`, 127.0.0.1:3060); local throw-away test keys, loopback only; `[gate]` boundary/policy gates. Nothing here is physical-device evidence, nothing ran on a public network, no browser was involved.

## 1. API changes the app (R4b) needs

### 1.1 `verifyCompletion` result (`@bunker/recovery-core/submit`)
Added (all new fields are additive; the old `status` values are unchanged so the current app still builds):

| Field | Meaning |
|---|---|
| `executionObservedAndKeyStatesVerified: boolean` | (a) The operation was included, its outer receipt succeeded, the calldata carries EXACTLY this signed operation (all packed fields), the receipt/event are consistent, the execution succeeded, the intended key states hold at the pinned head under a RECOGNIZED current implementation, and everything is one consistent canonical snapshot. It is not finality and not exclusive control. |
| `confirmationDepth: { required, reached, satisfied }` | (b) A block-count threshold above the inclusion block. Nothing more: never call it finality. |
| `protocolFinality: { finalized, safe, note }` | (c) What the node reports through the `finalized` / `safe` tags: each `{ available, blockNumber?, inclusionAtOrBelow? }`. `inclusionAtOrBelow` is set only when the inclusion block is still canonical at the end. `available: false` = the node does not report it ("unavailable", not "not finalized"). |
| `presentState: { asserted, implementation{classification,address,block}, implementationAtInclusion?, changedSinceInclusion?, reason }` | The PRESENT authorization state is asserted only when the account runs a recognized implementation at the pinned head. When not asserted, `authenticatorRetired`, `replacementActive` and `intendedChangesDone` are `false` (never read from the key states), the raw readings stay in `classification`, and the status is `unresolved` with a statement naming the historical inclusion separately. |
| `snapshotProblems: string[]` | Reasons the observations are not one consistent canonical snapshot (identity mismatch, reorganization, event/receipt disagreement, inclusion above the head). Non-empty never yields `complete`. |
| `inclusion.eventConsistent`, `inclusion.blockStillCanonical` | `blockStillCanonical` is now computed at the END, after every state read (head hash re-read, inclusion block hash re-read, receipt re-read). |
| deprecated: `confirmations`, `requiredConfirmations`, `finalized` | Kept for the current app. Do not show `finalized` as "finalized" from a depth. |

`status` semantics: `complete` = (a) AND depth satisfied; `complete-awaiting-confirmations` = (a) but depth not reached; `incomplete` (revert after validation; continuation input as before); `unresolved` also covers "implementation unknown or changed: historical inclusion reported, present state not asserted"; `inconsistent` also covers wrong chain id / genesis / EntryPoint runtime (returned before any inclusion search, `inclusion` undefined), event/receipt disagreement, reorganization; `not-included`. The R4b UI should render (a), (b), (c) as three separate rows and never use the word finality for (b). `exclusiveControlClaimed` is still always `false`.

New exported helper `packedEquals` (all nine packed fields). `verifyCompletion` throws `RecoveryError('head-unreadable')` only when the latest block cannot be read at all.

### 1.2 `submitDirect` / `replaceOuterFees` (`.../submit`)
* The relevant guard (`guardBeforeSend`) runs AGAIN after the outer transaction is signed, independently verified and held in the ledger, immediately before the broadcast. On failure: result `{ state: 'refused', detail: 'the final guard after signing failed: ...', failures, txHash, raw, nonce, maxFeePerGas, maxPriorityFeePerGas, gas }`; the signed bytes stay in the ledger (`ledger.newestOuter()`, exportable) with a broadcast record `outcome: 'not-sent'`; nothing is broadcast. The UI should offer export/inspection of `raw`; the identical bytes can later be retransmitted with `retransmitDirect` (which runs the guards again).
* Every outer field of the decoded bytes is compared with what was intended (`outerFieldDifferences`, exported): sender, chain, destination, nonce, gas, maxFeePerGas, maxPriorityFeePerGas, value, calldata. A difference is refused with the field names, nothing broadcast.
* Race note: the guard narrows but does not remove the pre-inclusion chain race.

### 1.3 Unsigned-operation resume (`@bunker/recovery-core/sign`, new module `sign/resume.ts`)
```
resumeUnsignedOperation(input /*text|bytes|artifact*/, { reader, context /*verified ChainBinding*/, session /*SessionRef*/, source? })
  -> { state: 'resumed', resumed: ResumedOperation, review } | { state: 'refused', review }
review: { verdict: 'reviewable' | 'needs-risk-confirmation' | 'stale' | 'invalid' | 'already-signed',
          binding, contents{shapeOk,hashMatches,planHashMatches,reasons,userOpHash,planHash},
          chain (fresh checks: chain id, genesis, EntryPoint runtime, authenticator, nonce, implementation, funding, replacement freshness),
          operation{authenticator,replacement,additions,retirements,nonce,maxFee}, authenticatorExposure[], risks[] (with .presentation), failures[],
          authorizationStatement?, note }
authorizationStatement(plan)   // deterministic text for ONE reviewed operation
signResumedOperation(resumed, { authority: userSelected(addr), statement, riskConfirmations? }, signer, session, signPlanOptions)
  -> SignPlanResult | { status:'refused', stage:'authorization', code:'resume-not-authorized'|'resume-risk-unconfirmed'|'not-resumed', detail }
```
Rules: nothing is signed or requested by `resumeUnsignedOperation`; the artifact is imported into the session first (the authenticator is recorded as possibly exposed: the package was exported); the verification reuses `verifyPlan` (the same code as the planner and the submission); `signResumedOperation` checks the exact `authorizationStatement` and, for each replacement/addition with recorded exposure, the exact current risk binding BEFORE any signer is touched (no preflight, no request), then delegates to the common `signPlan` (all its gates apply: fresh verification again, session exposure/reservations, backup gate for a `generated` replacement: a fresh session has no verified backup, so such an operation is refused until the backup is verified, coordination, intent before the signer). A signed result goes through `prepareSubmission` (also in a third session). Facts the artifact does not carry are marked unknown in the rebuilt plan (discovery incomplete, lock-out analysis `claimed`, controls `user-statement`): the UI must tell the user that the lock-out analysis was not repeated and offer discovery before signing. Tests: unit `r4a.resume.test.ts` (4) and `[real]` scenario 5 below.

### 1.4 Structured risk (`plan/risk.ts`, re-exported from `.../submit` and `.../plan`)
`structuredRisk(address, evidence) -> { summary, replacementAddress, evidence[{kind,plain,account,chainId,planHash,source}], binding }`; `Risk.presentation` carries it; `Risk.statement` and `riskStatement()` are unchanged (equal to `binding`). `summary` is short plain language (does not contain the address); the full address and the evidence list are for an expandable section. The summary is NOT a confirmation: only `binding` is accepted (tested). `riskStatement`, `structuredRisk`, `risksOf` moved to `src/plan/risk.ts` (pure; neutral so both `submit/` and `sign/` can use it); `@bunker/recovery-core/submit` still re-exports them.

### 1.5 Other
* `directSigner`/`direct` text: the no-code rule applies to the SUBMISSION EOA only; an ECDSA recovery authenticator may hold code (`[real]` tested).
* Gate: `src/sign/resume.ts` added to `SIGNING_ALLOWLIST` (scripts/check-boundary.mjs) and `SIGNING_FILES` (test/policy.test.ts). Reason: `src/sign/` may hold only allowlisted files and resume is the module that gates explicit authorization before delegating to `signPlan`; it contains NO signing primitive (`.sign(`, `personal_sign` ... do not occur in it). No other allowlist entry changed. The recovery-app gates (`allowlist/signing-code.json`, owners per compiled module) will need an entry for `sign/resume` when R4b imports it; the app source was not touched.

## 2. Findings and evidence

| Item | Result | Evidence |
|---|---|---|
| Completion: chain id, genesis, EntryPoint runtime re-verified (shared `verifyChainIdentity`) | wrong chain id / genesis / EntryPoint runtime: `inconsistent`, no inclusion read | `[unit]` `r4a.complete` ; `[real]` proxy lying about chain id and genesis |
| Implementation upgraded after inclusion | `unresolved`, `presentState.asserted = false`, `changedSinceInclusion = true`, history still shown | `[unit]`; `[real]` replacement upgrades the account to a UUPS build with another EntryPoint immutable |
| All packed fields incl. initCode, paymasterAndData; receipt/event consistency | carried-by-calldata is false if ANY of nine fields differs; event sender/nonce/hash/paymaster, log in receipt, block/transaction agreement, inclusion not above the head | `[unit]` |
| Canonicality after all state reads | head and inclusion block re-read last; reorganization in between = `inconsistent`; unreadable re-check = `unresolved` | `[unit]` (a reorganization cannot be produced on the real dev chain) |
| Depth vs finality | three separate fields; geth `--dev` reports a `finalized` tag that LAGS the head (observed: finalized 416, safe 437 at the same time): the inclusion was `inclusionAtOrBelow: false` for `finalized` and `true` for `safe`, while the depth requirement was already satisfied | `[real]` |
| Final guard + all outer fields | see 1.2 | `[unit]` (3 tests) |
| REAL EIP-7702 | **A delegated EOA cannot submit `handleOps` to EntryPoint v0.9.** Observed on the real chain: after a type-4 transaction set the code to `0xef0100 || delegate`, a `handleOps` from that EOA was mined with status `reverted` (33 580 gas, no logs), the `eth_call` revert data carries the `Reentrancy()` selector (EntryPoint's `nonReentrant` requires `tx.origin == msg.sender && msg.sender.code.length == 0`), nothing executed (authenticator still active). After clearing the delegation (type-4 with the zero address) the SAME operation succeeded from the SAME EOA. The library's refusal (feasibility `eoa-code`) is therefore consistent with the chain; it is documented as observed, no longer as an assumption | `[real]` |
| Authenticator vs submission EOA | A delegated EOA as recovery AUTHENTICATOR works (planned, signed, submitted by a separate plain EOA, executed, states verified); the same address as submission EOA is refused | `[real]` |
| Risk statement | structured form; binding unchanged; summary alone does not confirm | `[unit]` |
| Resume | see 1.3; fresh session from the file only; stale/invalid/foreign/altered/signed/garbage refused without reaching a signer; risk confirmations bound to current evidence; generated replacement needs verified backup | `[unit]`; `[real]` (restart, new client and sessions, authorization refused, signed, submitted through real Rundler, completion verified, late resume = stale) |

## 3. Scrypt timing-test flakiness (R4 review section 5)

* **Root cause.** The only wall-clock assertion in the recovery-core suite is `assert.ok(Date.now() - t0 < 2000, 'refusals must be instantaneous')` in `test/keystore.test.ts` ("structural bounds are validated BEFORE any expensive computation"). It measures scheduler/CPU contention, not the property under test. (R3 reported it as being in `replacement.test`; `replacement.test.ts` contains no timing assertion at all; the message in the failing run was the one above. I could not make it fail naturally, see below, so this attribution rests on the code: it is the only timing-dependent assertion that involves the KDF paths.)
* **Why it is a test-synchronization issue, not a cryptographic one.** The property is "no KDF is started for a structurally invalid file". That is proved deterministically by the throwing worker factory (`started === 0`; a dispatched KDF would call the factory and the rejection would not be a `KeystoreError`). The wall-clock bound added nothing to it and failed whenever the process was descheduled for 2 s.
* **Fix.** The wall-clock assertion was removed; the last inline `importKeystore` call now also passes the throwing factory so that ALL refusals are covered by the deterministic check. No cryptographic, KDF-parameter, MAC or backup assertion was touched or weakened (the scrypt/N=2^17 tests in `replacement.test` and `keystore.test` are unchanged).
* **Demonstration.** (1) With a preload that simulates a 2.5 s stall between the two clock reads (no KDF running at all) the OLD test fails with `refusals must be instantaneous` and the NEW test passes. (2) The recovery-core suite was run under artificial CPU load (see section 4); it passed in every run, as the old one also did in my attempts: I could not reproduce a natural failure on this 16-core machine (80 busy loops pinned to one core with the test pinned to the same core: 6 of 6 runs of the old file passed), so the stall simulation is the deterministic evidence.

## 4. Results (this machine, Node 22; own containers `bunker-geth-r4a` 127.0.0.1:9060 and `bunker-rundler-r4a` 127.0.0.1:3060, removed at the end)

| Suite | Result | Level |
|---|---|---|
| Root `npm run build` (exit 0) + `npm test` (exit 0) | core 49/49, signer-trezor 25/25, wallet 154/154, signers-hw 3/3, verifier 21/21, **recovery-core 417/417** (was 404: +3 submit, +6 completion, +4 resume), recovery-app 70/70, cli 1/1, recovery 0, tests/hardware 38/38 | `[unit]` `[gate]` |
| recovery-core alone | 417/417 | `[unit]` |
| recovery-core under artificial load (64 busy loops on 16 cores), 4 consecutive full runs | 417/417 each (wall 92 s, 101 s, 104 s, 105 s) | `[unit]` |
| Dev-chain suite (`tests/recovery`, real EntryPoint v0.9, real Rundler; each file run separately) | **37/37**: r2a 6, r3a 11 (unchanged, still green with the reworked completion), scenarios 15, **r4a 5 (new)** | `[real]` |
| Portability cross-test (`tests/recovery-portability/cross.test.mjs`) | 7/7 | `[unit]` |
| Python vector check (`check_recovery_vectors.py`) | OK (unchanged output) | independent re-derivation |
| Boundary gate (`npm run check:boundary`), `gen-implementation-hashes.mjs --check`, recovery-app build (`npm run build:recovery`, all build gates) | OK / OK / OK | `[gate]` |

Commands: `tests/recovery/env/up.sh` and `up-bundler.sh` with `BUNKER_GETH_NAME=bunker-geth-r4a BUNKER_GETH_PORT=9060 BUNKER_GETH_AUTH_PORT=9061 BUNKER_GETH_P2P_PORT=30660 BUNKER_RUNDLER_NAME=bunker-rundler-r4a BUNKER_RUNDLER_PORT=3060 BUNKER_RUNDLER_POOL_PORT=50160 BUNKER_RUNDLER_BUILDER_PORT=50161 BUNKER_RUNDLER_METRICS_PORT=8160`, then `cd tests/recovery && BUNKER_REC_RPC=http://127.0.0.1:9060 BUNKER_REC_BUNDLER=http://127.0.0.1:3060 BUNKER_REC_RUNDLER_NAME=bunker-rundler-r4a node --test --test-concurrency=1 e2e/<file>.test.mjs` (the four files take roughly 10 minutes together; run them one by one, a single process with a shell timeout may be cut). The new `lib.mjs` helpers: `signedRotateOp`, `handleOpsData`, `sendAuthorized` (type-4 sponsor transaction).

## 5. Deviations and decisions

1. `status` values were NOT extended (the current app indexes a table by status and must keep compiling); "implementation unknown/changed" maps to `unresolved` with `presentState`. R4b may display it distinctly from the new fields.
2. When the chain identity fails, `verifyCompletion` returns early with `status: 'inconsistent'` and does not search for inclusion; `classification` is then an empty `unreadable` placeholder.
3. The scrypt flakiness attribution differs from the R3 note (see section 3).
4. Resume rebuilds a `Plan` object from the artifact so that `signPlan` and all its gates are reused; the price is that facts the artifact lacks are marked unknown rather than recomputed (no discovery is run by core resume).
5. A refused final guard keeps the signed bytes in the ledger and therefore blocks creating a different outer transaction with the same nonce until they are retransmitted or replaced (the existing "never forget an unconsumed outer transaction" rule).

## 6. Not claimed / open questions

Not claimed: physical devices, real wallets, browsers, public networks; a reorganization was not produced on the real chain; the `finalized`-tag observation is for geth `--dev` only; JavaScript offers no zeroization; discovery stays conditional; nothing claims exclusive control.

Open questions: (1) Should R4b offer discovery inside the resume panel before signing (the rebuilt plan has no lock-out analysis)? (2) The deprecated `finalized` alias: remove in R4b? (3) Should `unresolved` for an unrecognized implementation get its own status value in R4b together with a UI table entry?
