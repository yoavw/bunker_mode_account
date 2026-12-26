# recovery-v0.1.0: the experimental standalone recovery page

**Status: experimental research software. Not audited (no formal security audit of any part of this repository, including this page and the libraries it bundles). No usability study with novice users has been performed. Do not use with funds you cannot afford to lose; do not rely on it as the only way to recover an account.** The contracts are unchanged by this release. Equal authority is a property of the account design: every active key has the same power over the account, so this tool cannot make an account secure, cannot prove that no undiscovered authority exists, and never claims exclusive control.

## 1. What is released
* `recovery.html`: one self-contained HTML file (no external scripts, styles, fonts or downloads; no persistent browser storage; it contacts only the node, bundler or wallet you choose). Built from `packages/recovery-app` and `packages/recovery-core`. A small loopback server (`packages/recovery-app/tools/serve.mjs` or `serve.py`) serves it with the hash pinned and a read-only `/rpc` proxy; hardware wallets and MetaMask need an `http://127.0.0.1` origin (`file://` is **not** tested and **not** claimed).
* The source of that page, its tests, and the documents under `docs/recovery/`.
* Not part of this release: the separate native PROOF backport; any CLI/extension release; any contract change.

## 2. Artifact identity: the physically tested file versus the published file
| | Physically tested (run 6) | Published release asset |
|---|---|---|
| File | `recovery.html` of source commit `cced13d0ef4e5d0890a03c67b1f43305f5687fb7` (development history, not part of the public history) | `recovery.html` built from the commit tagged `recovery-v0.1.0` |
| Size | 1,628,831 bytes | **1,684,237 bytes** |
| sha256 | `4d03d864a9afc2ca1d5955a3ce2c5d568116e3ac3f8f2b96d0c7b1d375fdc8f1` | **`0a5cfad09c97df686c73663aef23cd8c55a77729db21c3d2c464087f8b77412a`** |

**The published file was not itself tested on physical devices.** It differs from the tested file **only in inert licence-notice text** (the visible `Licences` section and the trailing HTML comment). Established with `packages/recovery-app/scripts/compare-artifacts.mjs`:
```
node packages/recovery-app/scripts/compare-artifacts.mjs <physically-tested recovery.html> <published recovery.html> --allow-notices
```
Result (run on the final build): **byte-identical** Content-Security-Policy (including the sha256 of the script and of the style), `<style>` (282 / 7,110 bytes), the whole `<script>` (1,491,779 bytes: all executable JavaScript, which contains the embedded key-derivation worker), and the HTML skeleton (every other tag, attribute and text, 1,538 bytes); different only in the two notice regions, which the tool also checks are inert (no markup in the visible text, no comment terminator inside the comment): the visible text grows from 63,983 to 91,364 bytes and the comment from 64,173 to 92,198 bytes. Signing, verification and network code, the CSP and every executable attribute are therefore unchanged. The tested file can be rebuilt from the source archive of `cced13d` (the maintainer holds it) to repeat the comparison.

Changed notice entries: the vendored elliptic 6.6.1 / hmac-drbg / minimalistic-crypto-utils texts (new), eight packages that ship no licence file (text from upstream), five Ledger packages (a note on the declared-versus-shipped licence, plus the full Apache-2.0 text), and a `SUPPLEMENTARY NOTICES` section. Details and the unresolved points: `LICENCE_VERIFICATION.md`.

## 3. Reproducing the published HTML (standalone) and full repository verification
**Standalone HTML only.** Needs Node.js and npm (verified with Node 22.22.1 / npm 9.2.0) and the network access of `npm ci`; **no Foundry, no Solidity, no Git submodules**. From a checkout of the tag, or from a tracked-files source archive (`git archive`):
```
set -euo pipefail
npm ci
npm run build:recovery        # runs the gates and builds twice: it fails if the two outputs differ
test "$(sha256sum packages/recovery-app/dist/recovery.html | cut -d' ' -f1)" = 0a5cfad09c97df686c73663aef23cd8c55a77729db21c3d2c464087f8b77412a && echo HASH-OK
test "$(wc -c < packages/recovery-app/dist/recovery.html)" -eq 1684237 && echo SIZE-OK
```
Optional, for people who prefer not to run npm install scripts when only reproducing the HTML: `npm ci --ignore-scripts` instead of `npm ci` gives the identical artifact (verified for the predecessor commit; see `DEPENDENCY_REVIEW.md` section 10). The default procedure above is the one this release documents and tests.

The build script of earlier commits printed the JavaScript string length (a few bytes too small); it now prints the UTF-8 byte length. This changes the build message only, not the file: always compare the hash and `wc -c`.

**A tracked-files `git archive` is not a complete standalone Solidity build environment**: Git submodule contents (`contracts/lib/forge-std`, `account-abstraction`, `openzeppelin-contracts`) are absent from it, so `forge build`, the contract tests and the dev-chain tests cannot run from it. That is irrelevant to reproducing the HTML. **Full repository verification** (contracts, every test suite) needs a proper Git checkout with the pinned submodules: `git clone <repository> && cd <repository> && git checkout recovery-v0.1.0 && git submodule update --init --recursive && git submodule status` (every line must show the pinned commit without a leading `+` or `-`), then `npm ci`, `(cd contracts && forge build)` and the test commands of the README. State which of the two verifications you performed.

Serve it on loopback with the hash pinned: `node packages/recovery-app/tools/serve.mjs --file packages/recovery-app/dist/recovery.html --sha256 <hash> --rpc <your node>`; compare with `curl -s http://127.0.0.1:<port>/ | sha256sum`. Do not weaken any browser security setting.

## 4. Evidence, kept distinct
| Category | What it covers | Source |
|---|---|---|
| **Earlier physical evidence, runs 1 to 4** (build `b947e4e`, maintainer-reported) | Ledger Nano S+ end to end; MetaMask 13.55.0 as authenticating wallet with a generated replacement and bundler submission; Trezor Model T (WebUSB) end to end with a separate gas-paying EOA and direct `handleOps`; encrypted-keystore resume and rotation. Changes confirmed with `cast`. Gaps recorded there (for example firmware versions not recorded) | `PHYSICAL_EVIDENCE.md` |
| **Earlier physical evidence, run 5** (R5 build `a828d0a8…`) | Guided interface, Ledger at account index 43, MetaMask as external `handleOps` submitter, one Ledger signature, executed and verified; independent `cast` checks of the key states and the nonce (5 to 6) were later supplied. The rejection/retry and delayed resume were not performed | `PHYSICAL_EVIDENCE.md` |
| **New physical evidence, run 6** (the tested file above, **not** the published file) | Guided Ledger flow at account index 43, pasted replacement, an unsigned session saved, the page reloaded, the session resumed and "put it back in the form"; the R5 orphaned-reservation problem did not recur; signing with the Ledger; a **deliberate MetaMask rejection** handled correctly; **retry** with MetaMask approved and the recovery succeeded; completion screen showed one active and nine retired authorities after inclusion (screenshot taken at 5 of 12 confirmations, before node-reported finality: finality is **not** established by it); independent `cast`/Docker checks: key states, nonce 6 to 7, one `handleOps` with one UserOperation, successful `UserOperationEvent`, the UserOperation hash equal to the hash displayed before signing, bundler container stopped | `PHYSICAL_EVIDENCE.md` run 6 |
| **Automated: headless Chromium with mock wallets and hardware test doubles** | The complete guided flow (23 user actions, bound 26; 43 in the test is the Ledger account index), saved-session restore and discard, connection robustness (timeouts, cancel, late answers), rejection then another way, **rejection then retry with the same wallet and identical calldata (test F2)**, completion counts after recovery; all persistent-storage APIs trapped | `packages/recovery-app/test/browser/` |
| **Automated: real services on a development chain** (real EntryPoint v0.9, real Rundler) | Planning, software-key signing, bundler and direct submission, replacement, external-wallet submission with a mock wallet that really sends, resume, snapshots, **the 300-block delayed resume (automated only)** | `tests/recovery/`, `tests/recovery-rehearsal/` |
| **Unit tests** | Core logic, formats, the build's gates and determinism | `npm test` |
| **Not tested** | `file://` with hardware or MetaMask; hardware other than Ledger Nano S+ and Trezor Model T; wallets other than MetaMask; browsers other than the recorded Chrome; any public network or real value; the Trezor in the R6 guided interface (test double only); MetaMask speed-up or cancel; the 300-block delayed resume and the optional discard-and-reuse leg **physically**; a rejection of a Ledger signing request; byte-equality of the rejected and retried MetaMask requests **physically** (automated F2 only); real-user usability |

## 5. Security assumptions
* The browser, the operating system, the hardware wallet and its firmware, MetaMask, and the loopback server are trusted; so is the node's answer **only after** the page re-checks it independently (the page is built to verify, not to trust). A node that lies cannot make the page sign something other than what it displays, but it can deny service.
* The page's protection against a tampered file is the reproducible build, the published hash and the pinned loopback server; the CSP cannot defend against malicious code inside the file itself (`IMPLEMENTATION_TRUST.md`).
* **Equal authority:** every active key controls the account, including retiring the emergency key; undiscovered authorities may exist; the tool cannot rule that out (the completion screen says so).
* A signature handed to an external wallet (MetaMask) may be forwarded by it to its own services; after a wallet-mode send or rejection the signing key is treated as exposed. A signed or attempted plan cannot be released; a recovery signature is never requested twice for one operation.
* Hardware prompts differ between firmware versions; firmware versions were not recorded for runs 1 to 4.
* A formal security audit has **not** been performed.

## 6. Known limitations and deferred work
Usability (maintainer's findings of run 6; **not addressed in this release**): (A) "Authorize Ledger" is a separate action from reading addresses or signing (a future version should request device access as part of the intended action, within the WebHID user-activation requirement); (B) after restoring an unsigned session the page returns to stage 3 although no signing key is established and the user has to find out that stage 2 must be repeated (a future version should guide there); (C) the guided view is simpler than R5 but a novice user would probably still find it confusing (fewer actions, clearer navigation, a clearer split between essential and technical information). The save location before signing (stage 5, inside a fold) is hard to find. **Novice usability has not been established.** Further: the 30 s connection-prompt timeout can end a slow wallet approval; attempted or signed plans cannot be released; the Ledger needs two clicks (authorize, then read); the wallet connection takes two clicks.
Dependencies (decided, deferred): no semver or axios override, no reclassification of `puppeteer-core`, no Puppeteer/jsdom/Ledger upgrade or downgrade, no migration to Ledger's Device Management Kit, no `npm audit fix` (`DEPENDENCY_REVIEW.md`). The CLI and extension dependency risks have not received the application-specific assessment the recovery page received.
Licences: which licence applies to five bundled Ledger packages (declared Apache-2.0, shipped MIT) and the copyright holder of four `LedgerHQ/ts-libs` packages could not be established from upstream; the notices say so and reproduce both texts (`LICENCE_VERIFICATION.md`).

## 7. Related documents
`USER_GUIDE.md`, `PHYSICAL_EVIDENCE.md`, `PHYSICAL_REGRESSION_R6.md` (the procedure of run 6), `DEPENDENCY_REVIEW.md`, `LICENCE_VERIFICATION.md`, `UX_PLAN.md`, `IMPLEMENTATION_TRUST.md`, `../../THIRD_PARTY_LICENSES.md`.
