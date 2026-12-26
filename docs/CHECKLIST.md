# Implementation checklist

> **Reading this file.** It is a chronological log, not a status page: older lines record what was true when they were written. **Current status is in `README.md` and `docs/ROADMAP.md`;** where an old line below says "not started" or "not yet run" and a later section says otherwise, the later section wins. The extension is an engineering harness, not a finished wallet.

Section references such as "`PROJECT_SPEC.md` §3.3" in this log point to the *original* specification, which is retained only in the private development history; the current normative specification is `PROJECT_SPEC.md`.

Legend: `[x]` done and verified as stated · `[~]` partly done / waiting on input · `[ ]` not started · **(blocked: D#)** waiting on a decision in `DECISIONS_PENDING.md`.
Evidence levels are kept separate: *implemented*, *auto-tested*, *physically hardware-tested*, *formally verified*, *audited*. Hardware: only the diagnostics and signing primitives were exercised on a Ledger Nano S and a Trezor Model T. Nothing is formally verified or audited.

## Phase 0: specification and hardware feasibility
- [x] Read `PROJECT_SPEC.md` in full
- [x] Review standards and reference implementations → `PHASE0_FINDINGS.md`
- [x] Identify exact EntryPoint release (v0.9.0, `0x433709009B8330FDa32311DF1C2AFA402eD8D009`, commit `b36a1ed`)
- [x] Pin the EIP-8141 revision reviewed (ethereum/EIPs `7188434`, 2026-12-05); draft is moving, re-review needed
- [x] Review Ledger and Trezor path/signing restrictions from firmware/app source (source-level only, **not device-verified**)
- [x] Standalone hardware diagnostics `tests/hardware/` (Node + browser) + Python backend (mock/fake/stub tests). v0.2.0: host preflight before any device contact, outcome classes, `focus`/`transition` suites, `--only/--skip/--resume`, announce-then-observe prompts
- [x] Run diagnostics on a physical **Ledger Nano S** (Node HID, WebHID, WebUSB) and analyse → `PHASE0_FINDINGS.md` §9. **Device-tested: Nano S, Ethereum app 1.16.0, blind signing on only**
- [x] Fix runner: unsupported instruction (0x6d00) no longer aborts; independent signing formats; depth-7 hardened test path; rotation steps independent (regression-tested)
- [x] Ledger hardened-path signing and hashed EIP-712 (blind signing ON): verified on Nano S
- [x] Ledger focus run with blind signing OFF: readable `personal_sign` OK, hashed EIP-712 refused (documented)
- [ ] Any other Ledger model (untested; no longer a prerequisite)
- [x] Trezor Model T fw 2.8.1: JS direct (node-usb, browser WebUSB) derive + personal_sign on the hardened path verified; hashed EIP-712 `Unexpected message`; Python derive only
- [x] Trezor focus runs (canonical messages, Python full EIP-712) and the Strict → Prompt → Strict workflow demonstrated on a Model T (Node + Python)
- [x] Trezor `trezorctl` observations: Strict rejects; Prompt accepts hardened paths with a warning (derive only) → §10
- [x] Trezor stack without Connect: licences/deps/transport API verified; `packages/signer-trezor` (v1 protocol, node-usb + WebUSB, safety workflow) + fake-device tests + browser bundle check → §11
- [x] Temporary Prompt-mode workflow (consent, device confirm, verify, restore, failure handling; never PromptAlways, never over persisted PromptAlways), auto-tested against fake device; diagnostics option added
- [ ] Trezor: full structured EIP-712 in TS; Safe 7 (THP) decision; Model One PIN-matrix: see D4
- [ ] Verify Prompt-mode restore/reboot semantics on a physical Trezor
- [~] Initial threat model → `THREAT_MODEL.md` (draft)
- [~] Unresolved security decisions identified → `DECISIONS_PENDING.md`
- [x] D1 **approved** (versioned: `docs/KEY_DERIVATION.md`), D3 decided, D4 direction confirmed on hardware
- [x] **D2 signature format approved** (ERC-4337 only): `docs/SIGNATURE_FORMAT.md`; D3 state semantics approved (its validation-time retire list was superseded by the self-only `retireKeys`, D10); D6 approved
- [x] D1 confirmed with hardened-path signing on both device families
- [x] D2 finalized
- [x] Hardware compatibility matrix: `HARDWARE_COMPATIBILITY.md` (Nano S and Nano S+; Model T; everything else untested; CLI and browser end-to-end runs recorded)

## Phase 1: ERC-4337 contracts (implemented and auto-tested; not audited, not formally verified, not hardware end-to-end tested)
- [x] Foundry 1.10.1 (submodules pinned: account-abstraction v0.9.0 `b36a1ed`, OpenZeppelin v5.4.0, forge-std v1.17.0)
- [x] `BunkerAccountFactory` (UUPS proxy, CREATE2) and the account's initialisation, ERC-7201 `keys`, ERC-1271 `signed`/`addSignedHash`, upgrades via standard `upgradeToAndCall` (self only); the earlier abstract `BunkerAccountBase` was merged into the account (D2 revision)
- [x] **`SimpleBunkerModeAccount`** (revised D2, 2026-12-07): standard `userOpHash` authentication, the replacement signer in `callData` (`rotateAndExecute(next, calls)`), Safe `v` convention (27/28 typed, 31/32 `personal_sign`), OpenZeppelin ECDSA, atomic validation-time rotation (two writes) with the replacement signer as the only rotation parameter, execution-time self-only `retireKeys` (0/1/2->2, idempotent), execution only through the account itself; `docs/SIMPLEACCOUNT_DIFF.md`
- [x] Tests (real EntryPoint v0.9.0, both implementations): unit/integration (rotation chains, replay, revert/OOG/failed-batch persistence, whole-bundle revert, initCode deployment, prefund, both signature types, every unsupported `v`/length/high-s, malformed and non-canonical `callData`, bypass attempts through `execute`/`executeBatch`, ERC-1271, pending-key exposure scenario, minimal<->combined upgrades), fuzz (arbitrary bytes, single-byte tamper of signature and calldata, decoder agreement with the standard ABI decoder), stateful invariant against an independent model; the entire ERC-4337 suite re-run against the combined implementation (157 Foundry tests)
- [x] ERC-7562 evidence: opcode-level trace of the validation phase (banned opcodes, GAS rule, storage context, call targets) + negative control + state-diff storage check. **Not run through a real bundler** (open)
- [x] Full-account gas benchmarks (isolate mode) → `GAS_BENCHMARKS.md`; library-level numbers kept separate
- [x] `FORMAL_VERIFICATION_PLAN.md` (plan only; nothing proven)
- [x] **Real bundler validation** (`docs/BUNDLER_VALIDATION.md`): Rundler v0.11.0, normal (safe) mempool mode, geth 1.17.11 dev chain (Prague) with the canonical EntryPoint v0.9.0 bytes: counterfactual deployment, ordinary and consecutive rotations, execution revert with persistent rotation, recovery with execution-time `retireKeys` (0->2, 1->2, idempotent 2->2), invalid/retired/non-canonical signatures refused; negative control (banned opcode) refused. RPC acceptance, inclusion and on-chain state reported separately. **One bundler only; further bundlers (Alto, reference bundler) untested**
- [x] Gas estimation: **conservative implementation-specific `verificationGasLimit` bounds are the default** (`@bunker/core` `gas.ts`, tested; bundler estimates may raise, never lower; dummy-key simulation optional), procedure never exposes a real signing key (`docs/GAS_ESTIMATION.md`); finding: the bundler's own `verificationGasLimit` estimate undercounts retire-list operations (16k to 82k); local simulation with a dummy key + state override matches the true minimum
- [ ] Re-measure and re-validate the gas bounds for every new account implementation, chain and gas schedule (document, test, re-evaluate after gas repricing)
- [ ] Additional bundler implementations (Alto, reference bundler) and second-machine reproducibility: kept on the list, **not blocking** Phase 1.1 or the shared library (maintainer)
- [ ] **Library/CLI/extension/recovery tool must enforce the estimation rule** (no signer or real signature reachable from estimation APIs; sign exactly once after the final operation is built; test with a network mock) — requirement O1/O2 in `FORMAL_VERIFICATION_PLAN.md`, `THREAT_MODEL.md`
- [x] Deployment scripts: `contracts/script/Deploy.s.sol` (minimal) and `contracts/script/native/DeployNative.s.sol` (combined; same factory contract), canonical EntryPoint + code-hash check, CREATE2 deterministic addresses (`docs/DEPLOYMENT.md`)
- [ ] Reproducibility on a second machine / pinned toolchain download; verification of a deployed bytecode on a public chain
- [ ] External review/audit; formal verification per plan
## Phase 1.1: EIP-8141 (design approved in principle; feasibility shown on a real client; **account logic implemented and tested on one client/revision (N1–N12); no claim beyond that: not formally verified, no second client, final spec may differ**)
- [x] Reviewed EIP-8141 `7188434` and the devnet-2 spec `f1bcca1b`; common opcode subset identified; maintainer decisions recorded (`docs/native/EIP8141_DESIGN.md` §0)
- [x] **Native client pinned and run:** `ethpandaops/reth:bogota-devnet-2` (reth 2.11.0-dev, `9886f25`), EIP-8141 `f1bcca1b` semantics confirmed (`TXPARAM 0x0B` = signature count)
- [x] Feasibility on the real client (`docs/native/NATIVE_FEASIBILITY.md`, `tests/native`): Yul helper executes the introspection opcodes; **`APPROVE` through VERIFY → proxy → implementation → delegatecall → helper works and is admitted by the public mempool policy**; APPROVE exits only the delegatecall sub-frame (code after it still runs and can invalidate the tx); APPROVE via CALL does not approve; SENDER revert / out-of-gas after approval leaves a valid, paid transaction; ordering and no-APPROVE rejections; native opcodes fail closed before activation and in non-frame transactions after activation; **state gas of a new storage slot = 97,920, a one-gas shortfall makes the frame fail**
- [x] Digest `D`: canonical encoding spec, independent TypeScript / Solidity / Python implementations, cross-language vectors, tamper tests for every committed field (`docs/native/EIP8141_DESIGN.md` §4)
- [x] Derive and document `MAX_APP_FRAMES` (4) / `MAX_APP_DATA_BYTES` (4096) from the analytical VERIFY model and native measurements, re-derived for the EIP-712 construction (one client; re-derive elsewhere)
- [x] Solidity native entry points (`verifyNativeV1`, `rotateNativeV1`) using the helper; mocked-frame Solidity tests (not evidence of native compatibility)
- [x] Native-client tests of the real account, N1–N12 on one client (full list in `docs/native/EIP8141_DESIGN.md` §9): rotation then application success/revert/OOG, atomic-batch failure, malformed / mispositioned / underfunded rotation frames, dedicated retirement frames (n = 1/4/16) and state gas, retirement rolled back by a failing atomic batch (N12), tamper tests, unsupported layouts, unauthorized invocations, dormant native code on an ordinary EVM, ERC-4337 on the EIP-8141 client, **alternating ERC-4337 and native operations on one account**
- [~] Analytic `ROTATE_EXEC_BOUND` (100,000) / `ROTATE_STATE_BOUND` (97,920) re-derived for the list-free rotation frame and confirmed by measurement (35,022 gas, exactly 97,920 state gas) on one client; independent review of the derivation still open
- [ ] Compare with revision `7188434` (code comparison only; no executable claim); retest at later revisions, before production
- [ ] Second client (nethermind/ethrex devnet-2 images) run
- [ ] **Blocker policy:** if native-client availability or semantics block progress, document and continue with the shared library, direct bundle submission and CLI
- [ ] (deferred by the maintainer) native counterfactual deployment, sponsored layouts, PROOF/expiry frames

## D2 revision (2026-12-07): standard authentication, two implementations (checkpoint `3ce55b0` preserves the earlier work)
- [x] Revised D2 recorded (`DECISIONS_PENDING.md`, `SIGNATURE_FORMAT.md`, `PROJECT_SPEC.md` §3.3–3.5, 3.8, 11.2); readable-message grammar and `ReadableMessage.sol` removed; no legacy format retained
- [x] Minimal ERC-4337-only implementation and optional combined implementation (one-way dependency, no extra storage, native code only under `native/` directories); `scripts/check-native-removal.sh`: the ERC-4337-only project builds, tests and passes with every native directory removed
- [x] Upgrade minimal -> combined -> minimal: EVM tests and a real native client (state, retired keys, ERC-1271 hashes preserved)
- [x] Off-chain hash equals the real `EntryPoint.getUserOpHash`; cross-language vectors (TypeScript, Solidity, independent Python) for signature types and `rotateAndExecute` calldata; native EIP-712 FrameTransaction vectors
- [x] Gas benchmarks, conservative bounds per implementation and schedule (`GAS_BENCHMARKS.md`, `GAS_ESTIMATION.md`); Rundler v0.11.0 re-run for both implementations (`BUNDLER_VALIDATION.md`); native-client re-test and limit re-derivation (`docs/native/NATIVE_FEASIBILITY.md`)
- [x] `SIMPLEACCOUNT_DIFF.md`, `SIMPLIFICATION_REPORT.md` (before/after for both implementations)
- [ ] Independent operation verifier (specified in `PROJECT_SPEC.md` §11.2; off-chain phase)
- [ ] Hardware test of the finalized signing flow when the end-to-end wallet exists (no further feasibility tests needed)
- [ ] Future: approach hardware-wallet vendors for clear-signing support of the standard ERC-4337 structure and the bunker calldata

## Phase 2: shared TS library, direct submission
- [x] `@bunker/core`: D1 derivation namespace (build/parse/validate; chain ids ≥ 2^31 rejected) with vectors from an independent implementation (foundry cast); v0.9 `PackedUserOperation` packing + `getUserOpHash` (paymaster-signature exclusion, EIP-7702 initCode) with 11 vectors **confirmed by the real EntryPoint v0.9.0** (`UserOpHashVectors.t.sol`). Auto-tested (11 TS tests + 1 forge test).
- [ ] Software signer (hardened derivation in-process, never exporting keys), signer interface
- [ ] Software signer, signer interface, UserOp pack/hash for v0.9, RPC/bundler clients
- [ ] Direct `handleOps` submission + gas estimation without bundler RPC, UserOp export/import
- [ ] Pending-exposure state machine, finality tracking
- [ ] Standalone submit-userop CLI
## Phase 3 CLI · Phase 4 extension · Phase 5 recovery tool · Phase 6 review
- [x] CLI, extension harness and the CLI recovery tool were implemented later (see the sections from 2026-12-08 on). [x] An **experimental** independent static browser recovery app exists (`docs/recovery/RELEASE.md`; not audited). [ ] Phase 6 review: no independent audit has been done.

## Cross-cutting
- [x] Pin dependency versions, single root lockfile (npm workspaces)
- [x] MIT licence
- [ ] DESIGN, THREAT_MODEL (drafts), KEY_DERIVATION (v1 written), SIGNATURE_FORMAT (proposal written), HARDWARE_COMPATIBILITY (written), RECOVERY, FORMAL_VERIFICATION_PLAN, GAS_BENCHMARKS, SECURITY docs

## Validation/execution split (2026-12-07, D10): `retireKeys`, namespaced storage kept, deployment executed
- [x] P1 applied (`MalformedOperation` for malformed structure; `SIG_VALIDATION_FAILED` for authentication failures); P2–P5 kept; P6: retire-related native checks removed with the list (`SIMPLIFICATION_REPORT.md` §4)
- [x] Validation reduced to: authenticate `userOpHash`, signer active, replacement read from authenticated `callData`, replacement eligible, retire signer, authorise replacement (two writes); no dynamic ABI parsing, no list
- [x] Self-only `retireKeys(address[])` (0/1/2 -> 2, idempotent, events on change, no list bound); shared by both implementations; native retirement = ordinary application frame
- [x] Native rotation frame fixed at 68 bytes (`rotateNativeV1(address,address)`); bounds and VERIFY limits re-derived; shipped limits unchanged (4 frames / 4,096 B) by decision
- [x] ERC-4337 `verificationGasLimit` bound independent of the retire count; recovery `callGasLimit` measured for k = 1..16
- [x] Tests: retireKeys 0->2/1->2/2->2, unauthorised direct calls, revert-with-execution while rotation persists, retry with the replacement signer, binding through `userOpHash`, accepted same-bundle behaviour, upgrades both ways with state/hash preservation, fuzz/invariant model with `retire` action, vectors in three implementations; Rundler (minimal and combined, 14 scenarios each) and native client (N1–N12, N3b, S1, D1, M1, U1, R1, L1; one client, one revision) re-run; `scripts/check-native-removal.sh` re-run
- [x] Deterministic deployment scripts **executed** through the canonical CREATE2 deployer on the dev chain, twice (idempotent), bytecode and predicted addresses verified for both implementations (`contracts/script/verify-deployment.sh`, `docs/DEPLOYMENT.md`); dev chain only
- [x] `docs/STORAGE_LAYOUT.md`, `docs/RECOVERY.md`; threat model, signature format, gas estimation, FV plan (mandatory rotation vs execution-time retirement vs terminal state 2 vs authorisation vs unconditional native rotation frame) updated
- [ ] Wallet/recovery tool: construct retirement as a dedicated `retireKeys` operation, allocate call gas, verify state 2 after inclusion, retry with the replacement signer, never report success from inclusion alone (`docs/RECOVERY.md`; library part in the next phase)
- [x] Maintainer confirmation (2026-12-07, D11): library-level protection is sufficient; no on-chain counter/set. Mandatory wallet/recovery check `checkKeyOutcome` implemented and unit-tested in `@bunker/core`; end-to-end enforcement in the wallet is open below
## D11 (2026-12-07): `addKeys`, key families, off-chain architecture
- [x] `addKeys(address[]) onlySelf` (0 -> 1; zero/active/retired revert; shared `_authorizeKeys` and `InvalidKey` with `initialize`; no state, no limit; shared by both implementations)
- [x] Tests: authorisation of unused keys with events, zero/active/retired/duplicate rejection, direct calls rejected, rollback with a reverting execution while the mandatory rotation persists, independent keys on independent nonce lanes, upgrade preservation minimal<->combined, invariant model (`add` action, authority grows only through `addKeys`); Rundler S9a-S9c
- [x] Derivation spec v2 `m/44'/60'/family'/9999'/chain'/index'/role'/key'` in `@bunker/core`, vectors regenerated with `cast` (12), docs; no v1 compatibility logic
- [x] `checkKeyOutcome` (replaces `checkRetirement`): post-rotation/post-execution key-state simulation, controlled vs foreign keys, exposed keys, accidental replacement retirement
- [x] Focused hardware suite `path8` (one derive + one `personal_sign` per device on `m/44'/60'/0'/8888'/1'/0'/0'/0'`), mock-tested only
- [x] Physical `path8` runs: Ledger Nano S (blind signing ON and OFF) and Trezor Model T (temporary Prompt workflow) passed `[device]`, `docs/evidence/2026-12-07-path8/`; no further derivation feasibility tests
- [x] Role numbering confirmed (U1): emergency `0'`, rotating `1'`; derivation path final
- [x] Off-chain architecture approved with modifications (D12, `docs/OFFCHAIN_ARCHITECTURE.md` §7–§8)
- [x] `checkKeyOutcome` requires authoritative state for every involved address (missing = blocking)
- [x] Wallet library `@bunker/wallet` (prepare/estimate/sign/journal/discovery/bundler+direct submission/monitoring/submission EOA): unit tests, `tests/wallet/e2e.mjs` on geth + Rundler, software keys (`docs/WALLET.md`)
- [x] Functional CLI `@bunker/cli` (init, eoa, deploy, deposit, status, send, rotate, keys, submit, ops, reconcile) tested end to end with the software seed
- [x] End-to-end physical hardware test of the CLI flow on a Ledger Nano S+ and a Trezor Model T `[device, user-performed]`: `docs/evidence/2026-12-09-physical-ledger-trezor/` and `2026-12-09-physical-cli-8903c29/` (procedure: `docs/HARDWARE_E2E.md`)
- [x] Independent verifier `@bunker/verifier` (CLI + single-file offline page; `docs/VERIFIER.md`), imports nothing from core/wallet
- [x] Standalone recovery tool `@bunker/recovery` without the wallet database (`docs/RECOVERY.md`, `tests/wallet/recovery-e2e.mjs`, software seed)
- [ ] OS-keychain storage for the submission key; counterfactual first-operation deployment; outer-gas validation on an EIP-8037 chain
- [ ] Browser extension (last in the approved order)
- [ ] Wallet enforcement of `checkKeyOutcome` in preparation (mandatory, no override); exposure/signed-set ledger; key discovery of multiple active keys
- [ ] Submission-EOA asset protection and sweep (wallet only)
- [ ] Hardware test of the finalized end-to-end signing and submission flow (when the wallet exists); no further feasibility diagnostics
- [ ] Reproducibility on a second machine still open; `forge build` lint noise on the Yul file (cosmetic) documented in `DEPLOYMENT.md`

## Open items kept explicit (2026-12-08; temporary limitations, not changes to the requirements)
- [ ] Counterfactual deployment through the first UserOperation (the initial physical tests deploy through the factory with the submission EOA)
- [ ] OS-keychain storage for the submission EOA (encrypted-file storage is accepted for the CLI at this stage)
- [ ] Browser extension
- [ ] Outer-transaction gas bounds on additional gas schedules, including EIP-8037 (the bound refuses other schedules and requires an explicit limit)
- [ ] Second-machine reproducibility
- [ ] Additional bundler testing
- [ ] Additional native-client testing
- [ ] EIP-8141 revision comparison
- [ ] Formal verification
- [ ] Independent security audit
- [ ] Physical end-to-end CLI tests: Ledger Nano S, then Trezor Model T (`docs/HARDWARE_E2E.md`; procedure rehearsed with the software signer only)
- [x] Implementation identity checked with every retirement conclusion; migration reported distinctly (tests W10, reconcile-key tests)
- [x] Direct-submission feasibility established before signing; fallback readiness reported (C19–C22)
- [x] Exposure ledger reconciled per key; observed vs confirmed kept apart in the UI; retirement by another operation + reorg regression test
- [x] Hardware adapter failure classification and Trezor cleanup paths reviewed; definitive rejection vs unknown outcome tested (C25/C26 with fault injection on the software signer only)
- [x] Verifier page tested in a real Chromium (headless, docker) offline with CLI-exported operations

## Added 2026-12-08 (software-first testing; `_replacementOf` simplification)
- [x] `_replacementOf` uses the standard `abi.decode` (maintainer request): runtime 8,332 B / 17,221 B, `validateUserOp` +3 gas, no new memory allocation (IR checked), dirty address word = plain ABI-decoder revert; tests, vectors comments, docs, deployment addresses and hashes refreshed (`DEPLOYMENT.md`)
- [x] `docs/SOFTWARE_E2E.md` (interactive software-signer procedure, disposable mnemonic, `tests/wallet/sw-env.sh`), `docs/DEV_ENVIRONMENT.md` (build, chain start/stop/reset, deploy), literal rehearsal of both with `tests/wallet/rehearse-doc.mjs`
- [x] Stale wallet state against a reset dev chain is refused (early-block fingerprint recorded at `init`)
- [x] Software signer refused on any chain id except local dev chains
- [ ] **Solidity lint**: `forge build` no longer lints (`lint_on_build = false`) because forge 1.10's post-build lint step crashes on `src/native/yul/FrameHelper.yul`; `bash contracts/script/lint.sh` runs `forge lint` separately (works). Keep: re-enable lint on build when the forge crash is fixed; review the remaining findings (none in the minimal production path beyond one unsafe-typecast note and the loops)
- [ ] Submission EOA: automatic discovery of unintended non-native assets; warnings for assets arriving from outside the wallet (not preventable); non-native balance checks before key deletion/replacement; OS-keychain storage
- [ ] Counterfactual first-operation deployment; outer-gas bounds beyond the Prague schedule (incl. EIP-8037); second-machine reproducibility; additional bundlers; additional EIP-8141 clients; EIP-8141 revision comparison; formal verification; independent audit; browser extension
- [ ] Physical hardware tests (after the software test is satisfactory): `docs/HARDWARE_E2E.md`

## Added 2026-12-09 (maintainer's first interactive software test on a second machine)
- [x] Second-machine evidence (maintainer, Ubuntu laptop, different Foundry version): the deterministic implementation/factory addresses and runtime code hashes matched exactly; the software E2E procedure passed except the items below (this is the first second-machine data point; the Rundler/geth versions were the pinned images)
- [x] **Native ETH sweep failure fixed** (21,000-gas assumption; receipt status 0 reported as success): live gas estimate against the real destination, max-cost-aware amount, balance re-read after token transfers, every receipt checked, effects verified, reserve vs `--drain`, explicit partial success, retry-safe; regression tests against the real proxy (`tests/wallet/sweep-e2e.mjs`, 16 checks)
- [x] Root build/typecheck/test in dependency order (verified from a clean clone)
- [x] Review wording and content (chain, EntryPoint, sender, lane/sequence, submission, three distinct hashes, estimated vs maximum fee, validation vs execution, prominent simulated-revert banner, derivation paths/roles for addKeys/retireKeys, signer-neutral wording, two funding destinations); direct submission contacts no bundler
- [x] Operation history: application execution outcome, enclosing transaction, actual gas/cost persisted; confirmation shown as observed / depth heuristic / RPC-finalized (never "finalized" for a heuristic); decoded lanes; concise default `bunker ops`, `--verbose`
- [x] Exposure/reservation reporting: `signing_rejected` + safe reservation release, local-only signature vs attempted submission, rejection vs transport failure, reserved keys in `keys list`, `bunker submit` suggested only with a usable signature
- [x] Fee replacement: preVerificationGas change displayed, relationship recorded, same write-ahead path and `signed:` message
- [x] Verifier: signer-identity and replacement-identity are reported as NOT VERIFIED without an independent expectation; chain id and EntryPoint prominent; rotation-despite-revert explained; regression tests
- [x] Recovery: authenticating/replacement/target outcome verification at one block per observation, fee policy (1 gwei tip floor, explicit flags), fewer derivations (`--account`, hints, untrusted scan cache)
- [ ] Recovery on a physical Trezor with the new hints/cache (derivation count reduction is measured only with the software signer)
- [ ] **Not yet done / pending**: journal-format migration was not needed (all new fields are derived or optional); Foundry contract tests were not re-run in this change (contracts are unchanged); hardware runs; the items above marked `[ ]` in earlier sections

## Added 2026-12-09 (second review of a1fc935: sweep robustness, recovery)
- [x] Sweep: structured native outcomes (estimation failure is incomplete + non-zero exit), planning-time asset failures block a drain and are classified (revert vs RPC failure), ERC-20/1155 destination before/after (exact/partial/unverified), uncertain send/receipt stops the sweep and requires reconciliation, post-transfer read failures give `unverified` with a summary, refuses to start with pending EOA transactions (`sweep-e2e` S7–S12)
- [x] `eoa delete` advice recommends `--drain --execute`; `--retire-active-others` after a hinted scan is refused unless `--accept-targeted-others`
- [ ] The sweep keeps no journal: after an UNKNOWN outcome the operator must inspect the EOA's transactions (accepted limitation, kept simple on purpose)
- [x] (third review) `executeSweep` fails closed when the pending-transaction check cannot be performed (`sweep-e2e` S13); `keys list` uses the user-facing confirmation terminology and shows only outstanding reservations (all with `--verbose`; `cli-e2e` C32); `sw-env.sh` clears `ACCOUNT`/`EOA` and the docs pass the profile explicitly (the rehearsal maps it to its own profile)

## Added 2026-12-09 (maintainer's physical Ledger Nano S+ / Trezor Model T end-to-end runs)
- [x] **[device, user-performed]** Ledger Nano S+ (fw 1.1.0→1.70, Ethereum app 1.10.3→1.24.0) and Trezor Model T (T2T1, fw 2.8.1, revision `e41a91c`): deploy, bundler and direct operations, mandatory rotation, add authority, definitive rejection and reservation reuse, physical disconnection, exposure resolution, independent emergency recovery with targeted discovery/scan cache, post-recovery operation; Trezor safety-check lifecycle incl. externally set Prompt (`already_relaxed`). Record: `docs/evidence/2026-12-09-physical-ledger-trezor/` (not automated, not reproduced by the assistant; the Ledger run used some older terminology and is not claimed for `e41a91c`)
- [x] Read-only commands need no hardware; `keys list --rederive` explicit; associations labelled by provenance (`docs/ADDRESS_RECORDS.md`)
- [x] One address derivation + one signature request per ordinary operation; recovered-signer mismatch fails closed and is journaled (`sign.unusable`); replacement/added/recovery keys always live, disagreement with any record aborts
- [x] Review provenance fixed (added key derived in the same command no longer "EXTERNALLY SUPPLIED"); four provenance classes tested
- [x] `keys prederive` (public addresses, anchor-checked, identity-bound, never reserved/authorised/used as replacement)
- [x] Device released right after the signature (Strict restored before submission); close/restore failures cannot lose the signature; disconnected Trezor session no longer released (`Session background error` reproduced and fixed in the fake-device test); punycode `DEP0040` removed by a lockfile override
- [x] Every signing attempt kept and listed (`ops --verbose`), including after `void_signer_retired`; an uncertain attempt is never cleared by a later rejection
- [x] Ledger message rendering documented as app-version dependent (no promise of hex)
- [x] **Physical retest of the changes above** `[device, user-performed]` against the CLI revision recorded in `docs/evidence/2026-12-09-physical-cli-8903c29` (see `docs/HARDWARE_RETEST.md` for the steps that were not in that record)
- [ ] **Decision needed:** cached replacement keys (needs an independently produced expected-address list; `docs/ADDRESS_RECORDS.md` §6) and a reusable interactive hardware session (§8) are proposals only
- [ ] Verifier input for a separately generated expected-address list that distinguishes independent from wallet-supplied origin (proposal, §6)
- [ ] Wallet `controlled` set is derived from unauthenticated records (advisory lock-out warning can be suppressed by a tampered record)

## Added 2026-12-09 (review of 96cda9e)
- [x] `sign.unusable` tracks the address that ACTUALLY signed (signed set, never offered as fresh, not resolved by retiring the requested key, not assumed to belong to the wallet; no disclosure); tests incl. a recovered address inside the wallet's own namespace
- [x] Refusal wording read back from the journal (safe / earlier uncertain / earlier signature) in send, rotate, replace and recovery; a refusal never clears an earlier uncertain or signed attempt
- [x] Independent recovery releases the device right after its persisted signature
- [x] `TrezorSession.close()` reports unexpected cleanup failures (non-throwing); a part-way failed `open()` cleans up
- [x] Independent expected-address list: `bunker-recover export-addresses` + `bunker-verify --expected-list` + offline page box; strict, identity-bound, origin informational (`docs/VERIFIER.md`); the ordinary wallet cannot use it
- [x] Decisions recorded: cached replacement keys deferred (live derivation mandatory); reusable CLI hardware session deferred (no daemon/IPC; revisit in the extension architecture)
- [x] Browser-extension implementation plan for the first milestone: `docs/EXTENSION_PLAN.md` (plan only; nothing implemented)
- [ ] Browser extension milestone 1 (platform-free core + async journal ports, IndexedDB backend, signing-lifecycle orchestrator, vault, Chromium hardware, browser tests); static browser recovery application (delivered as an experimental release: `docs/recovery/RELEASE.md`)
- [~] Physical retest incl. the new items (`docs/HARDWARE_RETEST.md`): done for the CLI at that revision; the browser extension was exercised physically afterwards (`docs/evidence/2026-12-09-interactive-browser`), the chooser/authorization workflow was then verified physically (`docs/evidence/2026-12-09-chooser-regression`); the locked-Ledger retry is untested on hardware


## Added 2026-12-09 (browser extension milestone 1 and shared-core refactor)
- [x] Platform-free `@bunker/wallet` root export; Node file journal/EOA under `@bunker/wallet/node`; **async `Store.append` everywhere**; IndexedDB journal backend (strict-durability contract, compare-and-append, serialised by the database); Web Locks port; PBKDF2 vault (versioned); shared `prepareNextOperation`; Ledger/Trezor adapters shared in `@bunker/signers-hw`; existing CLI journals verify unchanged
- [x] Concurrency rules on the shared core: fresh view before every security decision, conditional writes, reservation re-check at signing time, one outer transaction per operation, serialised direct submission, durability requirement, persistence-failure handling, import that cannot overwrite newer history (`concurrency-e2e` K1–K5b, unit tests)
- [x] Chromium MV3 extension: service worker (observation only), wallet page, **dedicated signing window**, vault, software/Trezor/Ledger paths; real-Chromium tests X0–X20 (kill at intent / device-returned / signature-saved, browser restart, retransmission, worker termination, lock competition, storage failure, fake Trezor over WebUSB, vault, import/export, bundle/manifest)
- [x] Verifier: a list match no longer reads "REPLACEMENT NOT VERIFIED" (precise two-mechanism wording); `TrezorSession.open()` failure keeps the original error and reports cleanup problems; unsuccessful `transport.release()` results are checked
- [ ] **Physical hardware inside the extension** (Trezor WebUSB, Ledger WebHID): `[none]`; procedure `docs/EXTENSION.md` §6 steps 7–8
- [ ] Extension: dapp integration (EIP-1193), ERC-20/arbitrary calls UI, ERC-1271 registration, recovery/upgrade UI, background direct submission (own threat model), Firefox build, memory-hard KDF upgrade, journal sharing with the CLI beyond explicit export/import
- [ ] Independent static browser **recovery application** (required deliverable; must not depend on the extension)

## Added 2026-12-09 (physical CLI regression record; CLI feedback; browser-foundation round)
- [x] **Physical CLI regression against `8903c29` recorded** (user-performed, Trezor Model T fw 2.8.1 and Ledger Nano S+): all planned tests passed; no further dedicated CLI hardware cycle required for that revision; **not** evidence for the async-journal refactor or the extension (`docs/evidence/2026-12-09-physical-cli-8903c29/`)
- [x] CLI wording: prepared-address listing and `keys prederive` no longer claim a prepared key is currently unreserved/unauthorised/unused (preparation itself neither reserves nor authorises); `keys prederive --clear` says only the records were removed
- [x] `bunker keys verify --role normal|emergency --key N`: one live derivation, zero signatures; compares with the records and the on-chain state; records a live association only if the account authorises the key `[auto]` (physical run `[none]`)
- [x] Dependency review (no upgrade made): 9 low = `elliptic 6.6.1` via `@ethersproject/*` pulled by `@ledgerhq/hw-app-eth`/`evm-tools` (no fixed release; npm's suggested "fix" is a downgrade); our code calls only `getAddress`/`signPersonalMessage` of that library, signing is on the device. 9 high = `puppeteer-core 24.1.0` (test harness only, never shipped; `extract-zip`, `proxy-agent`, `basic-ftp`, `zod` reached only by browser download/proxy features we do not use). Deprecation: `@ledgerhq/hw-transport-node-hid` / `-webhid` are "no longer maintained" in favour of the Device Management Kit transports (`@ledgerhq/device-transport-kit-*`, `device-management-kit` 1.14, `device-signer-kit-ethereum` 1.19). **Decision proposed, not taken:** no migration merely to silence warnings; evaluate the DMK in its own change with a physical Ledger test; bump `puppeteer-core` separately with the browser suite as the check. See `docs/EXTENSION.md` §14.
- [x] Browser foundation: journal identity + head witness + recovery-required state (`mode:'open'` never creates; truncation/empty/replacement detected; explicit restoration) `[auto][browser]`
- [x] Exclusive hardware session (`bunker:hw`) + lock ordering + persistent safety-ownership marker with restart guidance `[browser, fake Trezor]`
- [x] Signing-window state machine: serialised actions, frozen reviewed plan, cleanup on every terminal path, honest abandon, background inclusion polling `[browser]`
- [x] Direct submission restartable from the exact serialized outer transaction; classified outcomes; any earlier attempt blocks a different outer transaction; validated identical-bytes retransmission without unlock; one nonce policy and lock for every EOA transaction (deploy, deposit, direct, replace); interrupted deployment resumes `[auto dev chain][browser]`
- [x] One immutable wallet identity (chain id + genesis hash, EntryPoint, factory, derivation, signer, pinned implementations, journal id); operational changes verified against the bound chain; stale windows cannot overwrite; foreign requests and wrong-chain RPCs change nothing; no implementation trust from a factory `[browser][auto]`
- [x] Independent pre-signing export in the CLI/verifier format (unsigned, copy hash; signed export gated) `[browser]`; remaining durability/concurrency review items (per-write durability, serialised refresh, committed-unverified, retry integrity, compare-and-append release/abandon, stale observations, import content validation) `[auto]`
- [ ] **Physical Ledger/Trezor inside the extension** `[none]` (procedure `docs/EXTENSION.md` §13 steps 9–10); then import/attach of existing CLI accounts with explicit journal migration and no competing installation
- [ ] Next toward a standalone browser wallet (after the foundation is accepted): existing-account attachment/restoration, balances, native/ERC-20 transfers, arbitrary calls, key management UI, direct retransmission and fee replacement polish. Still not started: dapp integration, Firefox build, background unlocked EOA signing, cached replacement authorisation. Independent static browser recovery application remains required and separate.

## Added 2026-12-09 (follow-up round after review of `0411402`)
- [x] Conservative submission outcomes: narrow `rejected`, word-bounded `known`, internal errors unknown; **no RPC answer releases a nonce**; monotonic per-attempt history with endpoint origin `[auto]`
- [x] Replacement decided under the EOA lock from the journal (ownership, sender, foreign holder, consumption, bump from the highest recorded fees); retransmit re-checks sender after refresh `[auto dev chain]`
- [x] `appendDurable`: the durability of the write itself is required before a signature, an outer transaction, an auxiliary EOA transaction or a resend can leave the wallet; weaker write = committed-not-trusted `[auto]`
- [x] Retransmission of interrupted deployment/deposit from stored bytes, validated against wallet expectations, no unlock `[auto][browser]`
- [x] Head witness: verified before advance, degraded state reported/repaired, healthy witness required before further signing in the extension; claims about refresh vs open verification corrected `[auto]`
- [x] hardware-ux H31–H33 timing dependency fixed (explicit settlement) + separate deliberate race test (K15)
- [ ] Interactive software-signer test by the maintainer (fresh profile, new index) · then physical Trezor/Ledger in the browser

