> **Historical record (2026-12-06/07).** Phase 0 hardware-feasibility findings. Parts describe the *withdrawn* readable-message design and the seven-component derivation path; the current design is in `SIGNATURE_FORMAT.md` and `KEY_DERIVATION.md` (see `docs/README.md`). Kept for its evidence, not as a specification. "Spec §…" references in this file point to the *original* specification, retained only in the private development history; the current normative specification is `../PROJECT_SPEC.md`.

# Phase 0 findings

Date: 2026-12-06 (updated after the first physical reports, same day). Evidence labels used throughout: **[source]** read from firmware/SDK/spec source, **not** verified on a device;
**[device]** observed on physical hardware (Ledger Nano S and `trezorctl` observations so far; see §9–§10); **[mock]** from our mocks (proves nothing about hardware).
Nothing in this file is a hardware-compatibility claim.

## 1. EntryPoint

* Target: **EntryPoint v0.9.0**, tag `v0.9.0` of `eth-infinitism/account-abstraction`, commit `b36a1ed52ae00da6f8a4c8d50181e2877e4fa410`.
* Canonical address `0x433709009B8330FDa32311DF1C2AFA402eD8D009`; SenderCreator `0x0A630a99Df908A81115A3022927Be82f9299987e`
  (from the release notes; **verify code hash against the audit report before any deployment**, as the release notes themselves say).
* Solidity `0.8.28`, `evmVersion: cancun`, `viaIR`, optimizer runs `1_000_000`. `PackedUserOperation` is unchanged from v0.7/v0.8.
* v0.9 changes that touch us: `paymasterSignature` (paymaster data no longer all inside `userOpHash`); block-number validity ranges
  (high bit of `validAfter/validUntil`); **`initCode` is ignored if the account already exists** (no revert), which matters for our
  first-UserOp deployment and for "deploy through direct submission" tests.
* `userOpHash` is EIP-712-style (domain `ERC4337`, v1, chainId, EntryPoint) since v0.8. This is what lets a wallet display UserOp fields;
  see D2.
* **`handleOps` accepts only a plain EOA caller** (`tx.origin == msg.sender && msg.sender.code.length == 0`; `EntryPoint.sol` `nonReentrant`). Consequences for spec §5.1 (verified by running
  the real contract, not just reading it): a smart-contract wallet cannot be the direct-submission EOA, **and neither can an EOA that has an EIP-7702 delegation (it has code)**. The "externally controlled
  submission EOA" option must warn about and detect this. Wallet-managed submission EOAs must never be delegated.
* ERC-7562: our `validateUserOp` writes only the account's own storage (`keys[...]`, own slots); that is covered by STO-010 (own
  storage always accessible). Needs confirmation by an actual validation-trace run in Phase 1 (not yet done).

## 2. Hardware derivation: what the source says  [source]

### Ledger Ethereum app (app-ethereum `1.24.0`, SDK `hw-app-eth 7.14.1`)
* The app is loaded with OS-enforced derivation prefixes (`makefile_conf/chain/ethereum.mk`): **`44'/60'`**, `45'`, `12381/3600` (ETH2 BLS).
  Any ETH path must start with `44'/60'`. This is enforced by BOLOS, not by the app, so no app update inside the project's control changes it.
* Beyond the prefix the app parses an arbitrary length-prefixed path (`parseBip32`, SDK `MAX_BIP32_PATH` = 10) with no schema check in the app source.
  So `m/44'/60'/9999'/chain'/acct'/key'` (and one level deeper) is *expected* to work, hardened or not. **Unverified on device.**
* `getPublicKey` always returns the full uncompressed public key next to the address (even with no on-screen confirm) and optionally the chain code. Our adapter discards it.
* Signing: `personal_sign` shows the message on device without blind signing. Hashed EIP-712 (`signEIP712HashedMessage`) requires
  *blind signing* enabled (`dataAllowed`). Full EIP-712 (`signEIP712Message`) is **filter-driven**: clear display relies on filters
  from Ledger's Crypto Assets List keyed by (chainId, verifyingContract, schema hash); a custom contract has none, so expect either
  raw/unfiltered display or a blind-signing requirement depending on app version. **This is the central open question for D2.**
* SDK privacy: `signEIP712Message` by default queries `crypto-assets-service.api.ledger.com` with chainId + verifyingContract. Our diagnostic disables it (`calServiceURL: null`).
  Production must too (and the bundled Node ESM builds of `@ledgerhq/*` don't load under Node ESM: use the CJS builds).

### Trezor (firmware `core/src/apps/ethereum/keychain.py` + `common/paths.py` + `keychain.py`, main branch)
* Allowed Ethereum schemas under **Strict** safety checks (the default):
  `m/44'/60'/0'/0/[0-100]`, `m/44'/60'/[0-100]'/[0,1]/[0-1000000]`, `m/44'/60'/[0-100]'`, `m/44'/60'/0'/[0-100]`, and Casa `m/45'/60/…`
  (slip44 may also be 1 / the network's slip44). Everything else is rejected with `ForbiddenKeyPath`: **no prompt, no override** in Strict.
* With safety checks relaxed to `PromptAlways`/`PromptTemporarily`, any path (except SLIP-25 "locked" paths) is accepted but the device shows an
  unknown-derivation-path warning (`ButtonRequest_UnknownDerivationPath`). Only the user can change this setting (Suite/device). We must never change it silently.
  `PromptTemporarily` is believed to reset on reboot (Trezor documentation, not re-checked here).
* Consequences under Strict: `9999'`/`10000'` accounts are rejected (outside `[0-100]`); a hardened change or index is rejected; depth ≠ 5 (or 3/4 for the short schemas) is rejected.
  The only free dimensions are account `0–100'` (hardened), `change ∈ {0,1}`, address index `0–1,000,000` (**unhardened**).
* `ethereumGetAddress` returns only the address (no public key). Do not call `getPublicKey` (xpub).
* Typed data: full structured signing (device displays fields) and a hash-only variant (`domain_separator_hash`+`message_hash`). Model One is believed to support only the hash variant (**from memory, not verified**); the connect type definitions confirm both variants exist.

## 3. Consequences for the derivation spec §4.2  [source-derived analysis]

1. The spec's fully hardened namespace is **likely fine on Ledger** and **only reachable on Trezor with relaxed safety checks** (a per-operation device warning).
2. A scheme that works under Trezor Strict cannot be fully hardened and cannot give injective chain separation (≈ 101 × 2 × 1,000,001 slots).
3. An unhardened leaf under a hardened parent `P` is safe only while `P`'s xpub (key+chain code) is never exposed. If it is, one leaf private key
   (recoverable by a quantum adversary from a retired key's public key) reveals `P`'s private key and all siblings. If `P` is the standard account node
   `m/44'/60'/a'` it reveals the user's ordinary wallet keys for account `a`. Some dapp-side Ledger/Trezor integrations export a public key *with chain code* near `m/44'/60'/0'` to derive addresses locally (**from memory of those codebases; not verified in this session**). This is exactly
   the "ancestor public-key exposure" threat in the spec, and it is why full hardening matters.
4. The proposal's literal `m/44'/60'/9999'/<chainId>/0` has unhardened chain/index components, which contradicts spec §4.1 ("hardened wherever possible").
   Documented as a spec/proposal inconsistency; it is included in the diagnostics so we can see device behaviour, not endorsed.
5. A chainId ≥ 2^31 cannot be one BIP-32 index. Options (D1): reject, or split into `hi31'/lo31'` (supports < 2^62). Both are in the diagnostics.

## 4. Spec/proposal inconsistencies found

| # | Where | Issue | Handling |
|---|-------|-------|----------|
| 1 | Proposal paths | Unhardened chain/index components | see §3.4, D1 |
| 2 | Proposal "signature over the entire UserOp including `<nextSignerAddress>`" | `userOpHash` excludes the signature field, so nextSigner is not covered unless bound explicitly | spec §3.3 already requires explicit binding; D2 |
| 3 | Proposal emergency tool "set next signer to account 9998" | A fixed derivable key becomes the new emergency authority; a second failed attempt needs a different one, and it must be chain/account separated | recovery tool must pick the next *unused* index by querying `keys`; D3 |
| 4 | Proposal "replace with an empty UserOp to force-rotate" | An empty op still needs fee funding, a bundler that accepts it, and a nonce; does not help if the bundler is the censor | direct submission (spec §5.1) is the real remedy |
| 5 | Spec §3.2 "`keys` ∈ {0,1,2}" + §11.1 "retire potentially compromised authorities in validation" | With role-less symmetric keys the emergency key cannot be distinguished, and enumerating revoked keys loses a race to an attacker who keeps rotating | D3 |
| 6 | Spec §3.8 vs current EIP-8141 draft | The draft changed on 2026-12-05 (PROOF frames, protocol verifiers). See §5 | Phase 1.1 |

## 5. EIP-8141 (draft, `ethereum/EIPs@7188434`, 2026-12-05)

Reviewed only enough to scope Phase 1.1; **the draft changes weekly**, so nothing is pinned for implementation yet.
* Signature check is now a **PROOF frame** `(SECP256K1_VERIFIER 0x81a1 [provisional], key = signer address, msg, proof = v‖r‖s)`; the account's VERIFY frame tests the claim with `HASCLAIM`. `v ∈ {0,1}`, low-s required.
* With `msg = 0` the signed message is the canonical `sig_hash` = keccak of the elided tx. That is a **raw 32-byte digest**, which Ledger/Trezor Ethereum apps cannot sign.
  An explicit `msg` (e.g. an EIP-191/712 wrap of something) is allowed, but it **cannot wrap `sig_hash` itself** because the PROOF frame's `msg` is part of what `sig_hash` hashes (circular).
  Workaround would be a custom account-computed digest over the non-PROOF frames: departs from "use the canonical hash" in spec §3.8. **Open obstacle for hardware signers under 8141.**
* Mempool validation prefix ends at the frame that sets `payer`; the frame after it (our rotation SENDER frame) is *outside* mempool simulation, so
  "rotation cannot revert" must come from checks done in the VERIFY frame, not from mempool enforcement. Gas-limit and structure checks on the next frame (FRAMEPARAM / FRAMEDATALOAD) are the lever.
* Atomic batch flags, `APPROVE` scopes, and nonce semantics (APPROVE increments the sender nonce) are as spec §3.8 assumes.

## 6. Licensing and supply chain  [source]

* `@trezor/connect`, `@trezor/connect-core`, `@trezor/connect-data`, `@trezor/crypto-utils` are under the **Trezor Reference Source License (T-RSL)**: reference
  use only, distribution outside the licensee's company excluded. **We cannot bundle them in an MIT-licensed browser extension or static recovery HTML.**
  MIT-licensed: `@trezor/connect-web`, `@trezor/transport`, `@trezor/protobuf`, `@trezor/protocol`, `@trezor/transport-common`. But `connect-web` loads its implementation from `connect.trezor.io`
  (vendor-hosted executable code, which conflicts with spec §9 "do not load executable JavaScript from remote servers" and the recovery tool's independence).
  This needs a decision (D4). Not legal advice; the T-RSL text should be reviewed by someone qualified.
* Ledger libraries are Apache-2.0; they pull in `axios`, `@ethersproject/*`, `node-hid` (native). `npm audit` reports vulnerabilities in the dev tree (16 low/high at install); to be triaged in Phase 6.
* `@trezor/connect` is **no longer used anywhere** in this repository (removed from the diagnostics, see §11).

## 7. Development environment

* Node 22, npm 9 (pnpm absent), Python 3.14. **No USB** (as stated).
* Foundry `1.10.1` is installable in the VM (checksum verified against the release's published sha256; same-origin, so integrity not authenticity; sigstore attestation is published alongside). Solidity compiler downloads work. So contract work is not blocked by tooling.
* No headless browser; the browser diagnostics got a jsdom smoke test only (**not** a WebHID/WebUSB test).

## 8. What is verified about the diagnostics so far

* **[device]** Ledger Nano S: the Ledger backend ran end to end over Node HID, WebHID and WebUSB (§9). Its first-contact bugs (ESM load, error classification) are fixed.
* **[mock/fake]** Automated: 23 JS tests (runner against mock Ledger/Trezor policies, adapter wiring, jsdom bundle smoke test, runner + direct Trezor adapter + real signer package against a fake WebUSB Trezor), 12 `@bunker/signer-trezor` tests, 10 Python tests (stub device). These prove logic and wiring only.
* **Not verified on any physical device:** the Trezor direct backend (node-usb and WebUSB), the Python backend, the safety workflow, Ledger with blind signing off, Ledger hashed/full EIP-712 on other models, `file://`.

## 9. First physical results: Ledger Nano S  [device]

Source: maintainer-run diagnostics, 2026-12-06: Node HID, WebHID (Chrome 157), WebUSB, suites standard/full. **One device only:** Nano S, Ethereum app **1.16.0**
(not the 1.24.0 we read source for), blind signing **enabled in every run** (an off-run is still missing). A Nano S is a legacy, memory-constrained model; do not generalise to S+/X/Stax/Flex.

| Question | Result |
|---|---|
| Fully hardened 7-component path `m/44'/60'/9999'/chain'/acct'/role'/key'` (and depth 3 to 10, `2^31-1'` components, high accounts, unhardened leaves, proposal-literal paths) | **All derived silently**, identically over Node HID, WebHID, WebUSB. Only depth 11 was refused (`0x6a80`, as the SDK/app limit of 10 predicts). Ledger does not reject any path shape we need. No "unusual path" warning is visible to the SDK; a warning on the device screen would not have been reported (maintainer did not mention one). |
| Distinct paths give distinct addresses; same path is deterministic | pass (hash fingerprints) |
| Derive latency | unhardened leaf (`m/44'/60'/100'/1/999901`): **~1.27 s** per address; hardened-only path (scan): **~0.51 s** per address, identical across transports. Consistent with an unhardened step needing an extra public-key computation; not investigated further. A 20-key sequential scan costs ~10 s. |
| `personal_sign` of a 32-byte digest / 52-byte binary / ASCII text (on the strict-shaped test path) | **signs, signature verified against the derived address.** ASCII text is **fully readable** on the device. Binary payloads are shown as an **escaped `\x..\x..` byte string**, "not human readable", the user could not tell hash from message. |
| Full EIP-712 (`signEIP712Message`) | **`0x6d00` INS_NOT_SUPPORTED** on the first call (33 ms, before any user interaction). **Not** "app not open": the Ethereum app was open (`getAppAndVersion` said so) and `personal_sign` worked seconds earlier. Consistent with the Nano S app lacking the full-EIP-712 instructions (**not verified**). |
| Hashed EIP-712, hardened-path signing, rotation simulation, 4k/16k payloads | **not tested**: the runner aborted after the `0x6d00` (bug, fixed, see below). **Still open.** |
| Signing time | dominated by the human; 7 to 90 s per prompt. |

**Runner bug (fixed):** `0x6d00`/`0x6e00` were classified as `app_not_open`, which is fatal, so one unsupported instruction hid ~20 tests. Now: such errors are *unsupported* results; the run aborts only if a liveness probe (`getAppAndVersion`, must report an `Ethereum*` app) fails. Signing formats and the rotation-simulation steps are independent. Regression tests included.
The Ledger tests also show the diagnostics themselves work end to end on three transports.

## 10. Trezor observations  [device: trezorctl, maintainer-run] and [source]

* **[device]** Strict mode: `trezorctl ethereum get-address -n "m/44'/60'/9999'/0/0"` fails with `DataError: Forbidden key path`. Matches source.
* **[device]** After `trezorctl set safety-checks prompt`, derivation succeeded for `m/44'/60'/9999'/0/0`, `m/44'/60'/9999'/1'/0'/0'/0'` and `m/44'/60'/9999'/42161'/0'/0'/0'`; the device showed a **wrong-derivation-path warning** and allowed the operation. (Model/firmware not recorded: please add. **Signing on these paths is not yet tested.**)
* **[device]** The JS diagnostics via `@trezor/connect` (Bridge and NodeUsb transports) and `connect-web` all failed (`Transport_Missing`; `TrezorConnect2.on is not a function`). Root cause not determined (it was not worth chasing: see §11); `@trezor/connect` is no longer used by the diagnostics.
* **[source]** `trezorctl set safety-checks prompt` is `SafetyCheckLevel.PromptTemporarily`. Firmware (`trezor-firmware` main, `core/src/apps/common/safety_checks.py`, `management/apply_settings.py`, read 2026-12-06):
  * `ApplySettings{safety_checks}` is guarded by a confirmation: hold-to-confirm for `PromptTemporarily`/`PromptAlways` ("are you sure"), a plain confirmation for `Strict`.
  * `PromptTemporarily` sets the **persisted** level to `Strict` and stores a **RAM cache** entry for the effective level. A restart drops the cache, so Strict is restored. `Features.safety_checks` reports the *effective* level (the cache wins).
  * **Hazard: `PromptTemporarily` on a device whose persisted level is `PromptAlways` silently overwrites the persisted `PromptAlways` with `Strict`.** An implementation that "temporarily" relaxes and later "restores Strict" would destroy a user's existing preference. `@bunker/signer-trezor` therefore refuses to send `PromptTemporarily` unless the effective level is `Strict` (tested, including a model of the hazard).
  * `ApplySettings{Strict}` clears the cache entry and persists Strict. It needs an on-device confirmation, so restoring cannot be silent either.
  * Not verified: whether a device lock/wipe also clears the cache; Model One (legacy C firmware) semantics.
* Path warnings in Prompt modes are a physical confirmation **per nonstandard-path operation** (`ButtonRequest_UnknownDerivationPath`); a bunker rotation will therefore need extra confirmations on Trezor. To be measured with the safety-workflow runs.

## 11. Trezor stack without Trezor Connect: feasibility  [source + local experiments; no device]

Question: can the CLI, extension and static recovery tool share one Trezor implementation on the MIT low-level packages, for Node USB and browser WebUSB, with no Suite/Bridge/vendor-hosted code?

**Licences, pinned 10.0.1 (checked in the installed packages: `package.json` and `LICENSE.md`):** `@trezor/transport`, `@trezor/transport-common`, `@trezor/protobuf`, `@trezor/protocol`, `@trezor/schema-utils`, `@trezor/utils`, `@trezor/type-utils`: **MIT**. `@trezor/connect`: `SEE LICENSE IN LICENSE.md` (T-RSL). Transitive: `@bufbuild/protobuf` Apache-2.0 AND BSD-3-Clause; `@sinclair/typebox`, `ts-mixer`, `bignumber.js`, `cross-fetch`, `node-fetch`, `whatwg-url`, `tr46`, `usb`, `node-addon-api`, `node-gyp-build`, `buffer`, `events`, `base64-js`, `ieee754` MIT; `tslib` 0BSD; `webidl-conversions` BSD-2-Clause. All permissive. `npm audit --omit=dev`: 0 vulnerabilities for the signer package. (Not legal advice.)

**Architecture finding.** In v10 the layering is: `@trezor/transport-common` has `AbstractApiTransport` and **`UsbApi`, which takes any object implementing the WebUSB device API** (`getDevices`, `open`, `claimInterface`, `transferIn/Out`, …); `@trezor/transport` only adds `NodeUsbTransport` (= `UsbApi` + the `usb` package's WebUSB shim) and a UDP emulator transport. So **one `UsbApi` serves both `navigator.usb` and `usb`'s WebUSB**; the sessions/background logic runs in-process (no shared worker). `@trezor/protobuf`'s `protobufManager` encodes/decodes messages once the needed `*_pb` descriptors are `load()`ed (we load only common, management, ethereum and EIP-712). We did **not** need to write USB or protobuf code ourselves.

**What exists now (`packages/signer-trezor`, TypeScript strict):** a v1-protocol session (`Initialize`/`GetFeatures`, `EthereumGetAddress` with `show_display=false`, `EthereumSignMessage`, `EthereumSignTypedHash`, `ApplySettings`), `ButtonRequest`/`PassphraseRequest` handling, error mapping, and the consent/verify/restore safety workflow. 12 tests run it against a **fake WebUSB device** that speaks the real v1 framing and protobuf bytes; the firmware behaviour in the fake is a model of the source above. That tests our logic and the packages' framing/encoding path; **it is not evidence about a physical Trezor.**

**Browser bundle evidence:** `npm run bundle-check` bundles the signer for the browser from local packages: **~250 KB minified**; no `connect.trezor.io`, no `@trezor/connect`, no remote URLs (only licence-comment links); Node's `crypto` is stubbed because `@trezor/protocol` imports it for THP (Safe 7), which we do not use. The diagnostics' browser page now uses this with `navigator.usb` (jsdom smoke test only: **WebUSB behaviour in a real browser is untested**). WebUSB needs a user gesture (`requestDevice`), a Chromium browser and a secure context.

**Limitations / risks (honest list):**
1. **Safe 7 (and later THP-only devices):** they speak the THP protocol (encrypted channel, pairing, credentials). The low-level packages ship THP framing/codecs, but the handshake and pairing logic live in `@trezor/connect-core` (T-RSL, not usable). Our JS stack covers **protocol v1 only** (One, T, Safe 3, Safe 5). Python trezorlib ≥ 0.20 implements THP and is the fallback CLI backend for Safe 7. A native THP implementation would be a sizeable, security-sensitive project: not started.
2. **Full structured EIP-712** (`EthereumSignTypedData`) needs the multi-step struct/value request protocol; not implemented in TS yet (the hash-only call is). Needed only if D2 picks full EIP-712 on Trezor. Python covers it for testing today.
3. Exclusive access: WebUSB/node-usb fail if Suite/Bridge/another tab holds the interface. The first device error is `LIBUSB_ERROR_ACCESS` without udev rules.
4. **Model One** on the host-side PIN matrix: our session cancels such requests; unsupported by design (documented).
5. Unverified on hardware: everything above. Message type numbers and field names come from `@trezor/protobuf`'s generated descriptors, not from us.
6. Upstream API drift: pinned exact versions; `AbstractApiTransport`/`UsbApi` are exported but documented only by source.

**Conclusion:** feasible and already shaped for sharing; the remaining unknown is first contact with a physical Trezor (including the Strict→Prompt flow), which the new `npm run trezor` / `trezor:safety` runs will answer.

## 12. Second physical round: Ledger Nano S, Trezor Model T (T2T1 fw 2.8.1)  [device]

Reports analysed: Ledger Node HID (standard), Ledger WebHID (standard, full), Trezor direct WebUSB (browser), Trezor direct node-usb, Trezor Python
(standard, safety-workflow). Hardware compatibility facts are in `HARDWARE_COMPATIBILITY.md`; this section records what was *learned about the experiment*.

**Results**
* Both devices derive the fully hardened depth-7 test path and produce `personal_sign` signatures that verify locally against the derived address. D1 approved by the maintainer on this basis.
* Ledger: hashed EIP-712 works (hash-only display); full EIP-712 `0x6d00`. **All Ledger runs had blind signing ON**; the off case is untested.
* Trezor: hashed EIP-712 (`EthereumSignTypedHash`) answers `Failure_UnexpectedMessage` on fw 2.8.1 from our stack and from trezorlib 0.13.10 (two independent clients). Full EIP-712 has **no result** (JS backend does not implement it; the Python verification module was missing).
* The Trezor was already in `PromptTemporarily` in every run (`safetyWorkflowRequested: false`, initial level reported by the device). The Strict to Prompt to Strict transition has therefore **never been exercised on hardware**; the Python "safety workflow" run only observed `changed: false`.

**Defects in the diagnostics themselves (found by reading these reports; fixed in tool v0.2.0)**
1. Missing host module (`eth_keys`) after the device had already signed: the user was asked to confirm dozens of operations whose signatures could not be checked, and the failures were reported as device failures (`unknown`). Fixed: host preflight and a local verification self-test run before any device contact; the five outcome classes are separated (`host_dependency_problem`, `device_communication_failure`, `device_refused` / `device_unsupported`, `signed_and_verified`, `signed_but_local_verification_failed`).
2. A `PassphraseEntry` button request on the first derivation was reported as "accepted with device warning" (path warning). Fixed: only `*DerivationPath*` requests count as path warnings; every prompt kind is still recorded.
3. Observations were collected after sequences of operations ("how many screens in total?"), so the numbers are unreliable (for example 33 or 8 screens for a whole rotation run). **Those numbers are discarded.** Fixed: announce before each operation, observe immediately after it, automatic capture of protocol-level prompts kept separate from physical presses, "unknown" and skipping are valid answers.
4. The browser form kept a stale "Nano S" model string on a Trezor run. Fixed: the detected device is authoritative and a mismatch is flagged in the report.
5. Re-running the broad derivation survey to investigate signing was wasteful. Fixed: `focus` / `transition` suites, `--only` / `--skip`, `--resume` (carries over results with identical device and conditions such as blind-signing state).
6. The Trezor Python run used trezorlib 0.13.10 (not the pinned 0.20.2): an older system package was picked up before the virtual environment existed.

**Still unknown, not inferred:** the display of the canonical readable message on either device; Ledger behaviour with blind signing off; Trezor full EIP-712; physical screen/press counts; the Trezor Strict to Prompt to Strict transition; why Trezor Connect failed.

## 13. Third physical round: focused tests (Ledger Nano S blind signing OFF; Trezor Model T)  [device]

Reports analysed: Ledger Node HID focus (blind signing OFF), Trezor Node focus (from Strict, with the consent workflow), Trezor Node `safety` suite (from Strict), Trezor Python focus (trezorlib 0.20.2, from Strict). The `transition` suite report itself was not among the files; the Strict → Prompt → Strict evidence is the `safetyWorkflow` block of the safety/focus/Python runs.

* **Ledger, blind signing OFF:** `personal_sign` of the canonical readable messages (LF, pipe variant, recovery), ASCII text and binary all signed and verified. Hashed EIP-712 refused with an on-screen "blind signing must be on" (`0x6a80`), a compatibility limit, not a diagnostic failure. The Nano S pages the text in small chunks (maintainer-reported counts: 12 presses for the 110-char text, 21 for the 249-byte variant, 29 for the 362-byte recovery message). The step "derive" showed nothing on the device (silent derivation).
* **Trezor Model T, Node:** the three canonical messages signed and verified; line breaks shown as line breaks; 5 screens/confirmations (normal), 7 (recovery); the hardened derive showed `PassphraseEntry` then `UnknownDerivationPath` button requests (the first is correctly *not* counted as a path warning any more, only the second is).
* **Trezor Model T, Python trezorlib 0.20.2:** full structured EIP-712 signed and verified for the rotation struct and the 10-field UserOp struct (5 screens each); these were run from Strict through the same consent workflow.
* **Safety workflow:** from Strict: consent, apply `PromptTemporarily` (device hold-to-confirm, one `ProtectCall` button request), runs, restore `Strict` (one `ProtectCall`), `restored: true`, `finalLevel: Strict` in Node and Python. Earlier reports in which consent was declined (`safety_declined`, nothing changed, tests marked not executed) are recorded as such and are not evidence about the device.
* **Diagnostics note:** answers were collected right after each operation (the protocol worked): screens and confirmations were conflated in the answers ("screens = confirmations"), so per-category counts are not separable; automatic protocol capture exists for Trezor only.

Maintainer decisions based on this: D2 approved (ERC-4337), D3 retire-list semantics approved, D4 confirmed, D6 approved; no further hardware feasibility testing is a prerequisite for the contracts or shared library.
