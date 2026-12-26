# Browser extension: implementation plan for the first milestone

Status: **design rationale for milestone 1 (steps 1-6), which is implemented; the as-built description and its deviations are in `docs/EXTENSION.md`.** The decisions of §9 were taken (async append everywhere; dedicated signing window; PBKDF2-SHA-256 >= 600 000 with versioned metadata; export/import only; Chromium first, Firefox deferred). The text below is the plan as it was reviewed before the work; where it differs from `docs/EXTENSION.md` (for example the Ledger wrapper lives in `@bunker/signers-hw`, not in a new `@bunker/signer-ledger`), `docs/EXTENSION.md` describes what exists. Evidence is described in `docs/EXTENSION.md` and `docs/HARDWARE_COMPATIBILITY.md`: automated tests in real Chromium with a software signer and a scripted fake Trezor `[auto]`; maintainer-run physical Trezor Model T and Ledger Nano S+ sessions with the production build through deployment and a rotation-only operation `[device]`. Inputs considered: `PROJECT_SPEC.md` §10 (wallet requirements); `docs/OFFCHAIN_ARCHITECTURE.md`; `@bunker/wallet`, `@bunker/signer-trezor`, `@bunker/verifier`, `@bunker/recovery` and the CLI shell; `tests/hardware` (browser bundles for WebHID/WebUSB exist as diagnostics). Constraints: no second wallet core; contracts, signature format and derivation scheme unchanged; Chromium first, Firefox portability where practical. Not audited; development use on a local dev chain.

## 1. What the code gave us at planning time, and what blocked the browser (all blockers below were removed by steps 1-3)

| Piece | State at planning time | Blocker for the browser |
|---|---|---|
| `@bunker/core` (derivation, hash, codecs, key-outcome check) | pure | none |
| `@bunker/wallet` operation logic (`prepare`, estimate, `signPrepared`, submit, monitor, exposure ledger, discovery, address book) | pure logic over viem `Client` + a `Signer` + a journal | (a) `journal.ts` imports `node:fs`/`node:crypto` in the same module as the hash chain and the ledger inputs; (b) `Store.append` is **synchronous** (an IndexedDB write is not); (c) `eoa.ts` (submission-EOA keystore) imports `node:fs`/`node:crypto` (scrypt); (d) the root export pulls both in |
| `@bunker/signer-trezor` | WebUSB entry exists (`./browser`), real wire protocol, scripted fake device | none for transport; the safety-check lifecycle lives partly in the CLI shell (`openTrezor`) |
| Ledger | CLI shell (`openLedger`) uses `@ledgerhq/hw-transport-node-hid`; `tests/hardware` bundles `hw-transport-webhid`/`webusb` as diagnostics | the Ledger Ethereum-app wrapper is inside the CLI package and prints with `say()` |
| CLI hardware wrappers | `packages/cli/src/signers.ts` mixes device logic and terminal I/O | UI must become callbacks/events, not `say`/`ask` |
| Verifier / recovery | static, independent, already bundled to single-file HTML (verifier) | the independent static **recovery app** is a separate deliverable (below); the recovery tool exists as a CLI (`@bunker/recovery`); an experimental browser page now also exists (`docs/recovery/RELEASE.md`) |

## 2. Principle: one core, thin shells, platform ports

`@bunker/wallet` stays the only implementation of preparation, exposure, signing order, submission and reconciliation. The extension supplies **ports**; it never reimplements logic. Ports (interfaces owned by `@bunker/wallet`, implemented per platform):

1. `JournalBackend` (durable append-only store) — Node: file (`FileStore`, existing semantics); browser: IndexedDB.
2. `KeyVault` (encrypted storage of the submission EOA and, later, software seeds) — Node: scrypt + file (existing); browser: password KDF + AES-GCM in IndexedDB.
3. `SigningLock` (mutual exclusion of signing lifecycles for one account) — Node: the existing lock file; browser: Web Locks.
4. `SignerFactory` / device UX events — Ledger, Trezor, software; UI via events (`prompt`, `confirm`, `progress`), not terminal calls.
5. `Clock/Scheduler` for reconciliation — Node: loops; extension: `chrome.alarms` (+ page timers).

Mechanical guard, like the existing import-graph tests: the browser bundle must contain no `node:*` import (a build-time check beside `bundle-check`), `estimate/` still never imports the signing module, the verifier/recovery stay independent of the wallet store.

## 3. Journal abstraction (the load-bearing change)

* **Split `journal.ts`**: `journal-core` (entry format, canonical JSON, hash chain, `verifyChain`, `MemoryStore`, `ExposureJournal`) with no platform import; `journal-node` (`FileStore`, exported from a `@bunker/wallet/node` entry); `journal-idb` (browser). The wallet's root export becomes platform-free.
* **Async append, synchronous reads.** `Store.append` returns `Promise<JournalEntry>`; reads (`readAll`, `ledger()`) stay synchronous from an in-memory mirror loaded at open. `FileStore` keeps its fsync-before-return semantics behind the promise. All ~30 call sites `await journal.append(...)`; a type-level check (the append promise is not ignorable: lint rule `no-floating-promises` on the wallet package) prevents "fire and forget".
* **Durability contract (written down and tested):** `await append()` resolves **only after** the entry is durable: IndexedDB `readwrite` transaction with `durability: 'strict'`, resolved on the transaction's `complete`, not on the request's `success`. Persistence order is unchanged from today: `sign.intent` durable **before** the device is asked; `op.signed` durable **before** any network I/O or any other await that can fail; `submit.attempt` before sending; `submit.result` after.
* **Hash chain in IndexedDB.** One object store `entries` keyed by `seq`, each record carrying `prev`/`hash` exactly as the file format; open verifies the chain and cuts nothing silently (a damaged tail is reported and preserved in a quarantine store, like `FileStore.recovered`). The chain still does not authenticate against someone who can rewrite the store (stated in the UI and docs).
* **Cross-backend portability.** The same entry format means a journal can be exported/imported (`bunker export-journal` ⇄ extension) and replayed through the same `deriveLedger`; a conformance test runs one scripted sequence against `MemoryStore`, `FileStore` and the IndexedDB backend and compares the derived ledger byte for byte.
* **One operator per account.** Two installations (CLI and extension, or two browsers) with separate journals each believe their own exposure state. This is already a documented limitation; the extension shows a prominent "this account is also operated elsewhere" warning when the on-chain nonce/keys disagree with its journal, and first-run offers journal import instead of a blank journal for an existing account.

## 4. Extension contexts, and who owns the signing lifecycle

Manifest V3 facts that drive the design: the service worker has no DOM, is terminated when idle (≈30 s) or after long single tasks, and may be killed at any await; a popup closes when it loses focus; offscreen documents have no device-access reason; WebUSB/WebHID device **permission** must be obtained from a visible page on a user gesture, after which `getDevices()` works in later contexts of the same origin; Firefox has neither WebUSB nor WebHID.

Decision: **the signing lifecycle is owned by a dedicated extension page opened as its own window ("signing window")**, not by the popup and not by the service worker.

| Context | Owns | Must not |
|---|---|---|
| Service worker | message routing, `chrome.alarms` reconciliation ticks (read-only chain observation and journal appends of observations), dapp-request queueing, badge | hold the device or the signing lock; run a multi-step lifecycle that cannot be resumed |
| Popup / side panel | read-only status, starting an operation (writes only `op.prepared`-level intents through the service worker) | sign; hold a device |
| **Signing window** (extension page, `type: popup` window or tab) | the lifecycle `preflight → sign.intent → device → op.signed → release device`, the hardware session, the review screen, physical-approval guidance | stay required after `op.signed`: submission and monitoring are **resumable** and run in whichever context is alive |
| Recovery/export pages | static, no wallet state | n/a |

Every step after `op.signed` is a function of the journal (`loadSigned`, `submit`, `reconcile`): the service worker or any page can perform it after a restart. That is the crash-recovery story: **only the window between `sign.intent` and `op.signed` needs a live context, and its failure mode is already the conservative one** (`signing_unresolved`, key possibly exposed).

### 4.1 Serialization and competing sessions
* `navigator.locks.request('bunker:sign:<chainId>:<account>', { mode: 'exclusive', ifAvailable: true })` is held by the signing window from preflight until `op.signed` is durable (or the attempt definitively ends). Web Locks are released by the browser when the holding context dies, so a crashed window cannot wedge the account; a second window or the service worker sees "signing in progress" instead of waiting.
* A journal-level **epoch record** (`session.begin` with a random id, `session.end`) is appended inside the lock, so a restart can tell "the previous session never ended" from "no session"; the ledger treats an unmatched `session.begin` after a `sign.intent` exactly as today treats an intent without result.
* One journal writer at a time (the same Web Lock guards appends of lifecycle entries; observation entries from the service worker use a short separate lock and a compare-on-`seq` append that fails if the chain advanced).

## 5. Browser storage of secrets (password-encrypted)

* **Submission EOA** (independent random key, pays outer gas only): generated in the extension; stored encrypted with a user password: PBKDF2-SHA-256 (WebCrypto, ≥ 600 000 iterations) or scrypt/Argon2id through a vetted audited library compiled into the bundle (no remote code); AES-256-GCM via WebCrypto with a random IV and the account address as AAD; ciphertext in IndexedDB (not `localStorage`). The decrypted key lives only in the memory of the context that unlocked it; `chrome.storage.session` (memory-only) may hold a short-lived unlocked copy so the service worker can perform a **direct-submission fallback** without a prompt, bounded by an explicit user-chosen duration and cleared on lock/idle/browser close. **No plaintext mode** (the CLI's `--unattended-plaintext` has no extension equivalent). Keep the balance small (existing guidance).
* **Software signer** (when chosen; dev/low-value only, never a hardware equivalent): same vault, mnemonic generated/restored with the existing BIP-39 code; auto-lock timer; the seed is decrypted only inside the signing window.
* Permissions: `storage`, `alarms`, `unlimitedStorage` (journal), host permissions only for the user-configured RPC/bundler origins (requested at configuration time via optional host permissions), no `<all_urls>` in the first milestone; strict extension CSP (`script-src 'self'`, no eval, no remote code); no analytics.

## 6. Hardware in the browser
* **Trezor:** `@bunker/signer-trezor` + `createWebUsbTransport` (exists). The safety-relaxation consent becomes a review-screen step with the same rules (Strict only, consent first, restore with read-back right after the signature, never PromptAlways, externally set Prompt untouched). The wire protocol path is already tested against the scripted fake over a WebUSB-shaped interface; the browser test reuses it.
* **Ledger:** extract the CLI's `openLedger` logic into a shared package (as built: `@bunker/signers-hw`) taking an injected transport (`hw-transport-node-hid` in the CLI, `hw-transport-webhid` in the extension; WebUSB as fallback). Message rendering depends on the Ethereum app version: the review screen shows the same warning and compares nothing for the user (`docs/ADDRESS_RECORDS.md`).
* **Pairing:** a "Connect device" button in the signing window (user gesture) calls `requestDevice`; afterwards `getDevices()` finds it without a prompt. Disconnection mid-signing maps to the existing outcomes (`DisconnectedDevice` = unknown outcome, key possibly exposed; only an explicit on-device rejection is definitive).
* Firefox: no WebUSB/WebHID → **software signer only** in the first Firefox build (clearly labelled), hardware through the CLI or a later native-messaging bridge; the manifest and code layout stay `webextension-polyfill`-friendly.

## 7. Work breakdown and order (first milestone = steps 1–6, implemented)

1. **Platform-free wallet core.** Split `journal`/`eoa`; add `@bunker/wallet/node`; async append; `KeyVault`/`SigningLock` interfaces; update CLI/recovery to the node entry. Gate: all existing suites unchanged and green; bundle check shows no `node:*` in the browser entry. *(Pure refactor: no behaviour change, no contract/derivation/signature-format change.)*
2. **IndexedDB journal backend** + conformance test against `MemoryStore`/`FileStore` (same scripted sequence → identical derived ledger), strict-durability semantics, chain verification, damaged-tail quarantine. Node tests with `fake-indexeddb`; the same tests re-run in Chromium.
3. **Signing-lifecycle orchestrator** (shared, in `@bunker/wallet`): `runSigningSession({journal, lock, signer, prepared, ui})` implementing §4 with explicit crash points; used by the CLI too so both shells exercise it. Crash-injection hooks exist only in test builds.
4. **Extension skeleton (MV3, Chromium)**: service worker, popup, signing window, options (RPC/bundler/chain), vault (submission EOA), software signer, read-only status/exposure/history views from the journal, `chrome.alarms` reconciliation.
5. **Hardware**: Trezor (WebUSB) then Ledger (WebHID) in the signing window with the fake-device test harness; physical test instructions for the maintainer (`docs/HARDWARE_COMPATIBILITY.md` records what was run).
6. **Browser test suite** (below) green in CI-equivalent local run.
7. *(next milestones, not in scope now)* standalone operation breadth (ERC-20, arbitrary calls, ERC-1271 registration, recovery/upgrade), then dapp integration (EIP-1193 provider, content script treated as untrusted); the **independent static recovery application** *(delivered since as an experimental release: `docs/recovery/RELEASE.md`)* (single-file, built on `@bunker/recovery` logic with the browser Trezor/Ledger transports, expected-address list import already supported by the verifier) as its own deliverable in parallel.

## 8. Automated browser tests (Chromium, extension loaded; Firefox where the harness allows)

Harness: Chromium (docker image as for the verifier tests) driven by Playwright/Puppeteer with `--load-extension`; the dev chain + Rundler from `tests/bundler`; the scripted fake Trezor injected as `navigator.usb` in the signing window (real framing/protobuf, fake firmware) and a software signer; **crash points** exposed by a test-only build flag in the orchestrator. Evidence from these is software/fake-device evidence, never physical evidence.

| Test | What it kills / checks |
|---|---|
| T1 intent durability | kill the signing window right after `sign.intent` (before the device answers): restart shows `signing_unresolved`, key possibly exposed, reservation held, no signature |
| T2 signature durability | kill right after the device returns and **before** `op.signed`: unresolved (signature lost, conservative); kill **immediately after** `op.signed` resolves: restart finds the signature, `submit` retransmits it, no device needed |
| T3 service-worker termination | `ServiceWorker.stopAllWorkers` (CDP) during submission, during reconciliation and during a dapp-style request: state resumes from the journal, no duplicate signing, retransmission is idempotent |
| T4 context competition | two signing windows and the service worker at once: exactly one holds the lock, the others report "in progress"; kill the holder: the lock is released and the next attempt proceeds |
| T5 interrupted device | fake-Trezor unplug during signing, rejection on the device, identical-hash retry (the attempt-history sequence of `docs/ADDRESS_RECORDS.md`), mismatching signer; Strict restored (read back) before submission on the fake |
| T6 restart and reconcile | browser restart with an included operation, a reorg-simulated one and a never-included one; exposure and retirement levels shown as observed / heuristic / finalized |
| T7 vault | wrong password, lock timeout clears memory copies, no plaintext in storage dumps, fallback submission with the unlocked EOA and with it locked (refuses cleanly) |
| T8 backend conformance | IndexedDB vs file journal give identical ledgers; damaged-tail quarantine; strict durability asserted by reading the store from a fresh context |
| T9 bundle/permissions | no `node:*`, no remote script, manifest permissions equal the documented list, CSP forbids eval |

## 9. Decisions taken by the maintainer before step 1 (recommended option adopted in each case)
1. Async `Store.append` (a sweeping but mechanical change) vs. keeping the synchronous interface and adding a parallel async one: **recommended: async everywhere**, one code path.
2. Signing window as a full tab/popup window (recommended) vs. side panel; both are extension pages, the lifecycle owner is the same.
3. KDF: PBKDF2 (WebCrypto only, no extra dependency) vs. scrypt/Argon2id (a vetted library in the bundle). Recommended: PBKDF2 ≥ 600 000 iterations now, Argon2id later.
4. Journal sharing between CLI and extension: export/import only (recommended) vs. a native-messaging bridge to the CLI journal (deferred; new surface).
5. Firefox in milestone 1: build and test the software-signer-only path, or defer Firefox entirely.

## 10. Risks
* WebUSB/WebHID inside MV3 contexts changes between Chromium versions: mitigated by owning the lifecycle in a visible extension page and keeping the transport behind the `Signer` interface.
* IndexedDB durability is "strict" only where the browser honours the hint; the conformance and restart tests read the store from a fresh context, and the UI never claims more than the journal shows.
* Browser storage is reachable by other software running as the user and by anyone who can read the profile: the vault is password-protected, but the journal and addresses are plain; the extension says so.
* Scope creep: the first milestone is the foundation (journal, lifecycle, vault, hardware, tests), not feature breadth.
