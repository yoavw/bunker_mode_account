# R1c status: read-only static recovery application

> R2b update: the application now has 11 steps (planning, review, signing and artifacts were added after step 5; the former step 6 "Next steps" is step 11 "Save and next steps"), a Warnings area, and the file contains signing code (see `R2_STATUS.md`, `DEPENDENCIES.md` section 3a). The "no signing of any kind" statements below describe the R1c milestone. Storage, network and CSP properties are unchanged. The Web Locks stub was removed from the storage-stub test (Web Locks are not storage; they are tested separately).

Artifact: `packages/recovery-app/dist/recovery.html` (build: `npm run build:recovery` at the repository root, which also rebuilds the workspace dependencies; prints size, **sha256**, gate results, size by package). Optional loopback server: `packages/recovery-app/serve/serve.mjs`. Dependency graph, gates and CSP policy: `docs/recovery/DEPENDENCIES.md`.

**Scope of this milestone.** The app identifies an account, verifies chain/EntryPoint/factory/account code and the ERC-1967 implementation, derives or imports recovery-authority ADDRESSES (Ledger, Trezor, EIP-1193 wallet, raw key, keystore, recovery phrase), discovers authorities at one pinned block, explains the result with its limits, and exports a public descriptor and a text summary. **There is no signing of any kind**: no `personal_sign`, `signPersonalMessage`, `ethereumSignMessage`, `eth_sendTransaction`, `eth_sign*` in the app or recovery-core (source gate, bundle gate, tests). Nothing is stored (no IndexedDB, localStorage, sessionStorage, cookies, Cache API, File System Access, clipboard). The app contacts only endpoints the user types.

**`file://` is NOT claimed to work for users.** It works in headless Chromium in docker (below). The user-facing claim needs the manual checks in section 3. The loopback alternative (`serve.mjs`) is documented and tested in the same headless setup.

## 1. Evidence that is automated and headless (Chromium 156 in docker, not stable Chrome)

`npm run test:recovery-app-browser` (own geth `bunker-geth-r1c` on 127.0.0.1:8746, genesis with the canonical EntryPoint v0.9; own Chromium, remote debugging 9434). 29 tests in `packages/recovery-app/test/browser/app.test.mjs`, all passing at this commit. The harness deploys a real implementation, factory and accounts (active, retired and external authorities; one account on a factory whose implementation has a wrong EntryPoint inside) and signs one rotation; the app signs nothing.

| Req. | What is shown |
|---|---|
| (a) | Full flow on the built file via `file://` and via `serve.mjs` (CSP also as an HTTP header): chain, EntryPoint, factory, known implementation, one pinned block; mnemonic-derived addresses with their states; discovery lists 3 active, 1 retired, CONDITIONAL status, no failed ranges, "only the initial implementation was seen"; step 5 counts (3 active, 1 retired, 2 reachable, 1 not reachable), equal-authority text, no "safe" wording; exported descriptor passes recovery-core's strict parser, `hints.complete=false`, derived vs external records, no secrets; the descriptor re-imported in a fresh page verifies its claims against the chain. |
| (b) | Storage disabled: `indexedDB`, `localStorage`, `sessionStorage`, `caches`, `document.cookie`, `navigator.storage/locks/serviceWorker`, the File System Access pickers all replaced by throwing, recording stubs; the complete flow works and **no stub was touched**. |
| (c) | A node without CORS headers: message explains CORS, `--http.corsdomain`, and the `serve.mjs --proxy` option with `/rpc`. A CORS-enabled node works from `file://`. `serve.mjs --proxy` works from the loopback origin with `/rpc`; `/rpc` on `file://` is refused with an explanation. |
| (d) | Untrusted implementation (wrong EntryPoint inside), wrong chain id, wrong factory, address without code, descriptor of another account, hostile/malformed/counterfactual-mismatching descriptors (refused whole, never echoed, nothing filled in), trust-list import (shown as the user's decision) and malformed trust list. |
| (e) | EIP-1193 mocks announced by EIP-6963: connect, account change (active, retired, none, active), disconnect, a non-authority account, a contract-account address (warning), step 5 reach via `eth_accounts`. The mock records every method and **throws on any signing/sending/chain-switch method; the test asserts none was called.** |
| (f) | Raw key (valid/invalid, field cleared, key never displayed), keystore (scrypt r8p1 and pbkdf2 fixtures, wrong password, password field cleared, key derivation ran in the Web Worker created from an inline Blob on `file://`), wrong structure and oversized KDF parameters (N=2^22, N=2^20/r=16/p=4, pbkdf2 c=4e9, non-keystore JSON) refused in under 3 s with no progress indicator, recovery phrase (bad checksum refused, passphrase changes addresses, fields cleared). |
| (g) | Separate TEST build (`dist-test/recovery-test.html`, contains `__BUNKER_TEST_HOOK__`; the production file does not, build gate): fake Trezor (`@bunker/signer-trezor/testing`) with consent, temporary Prompt mode and Strict read-back; refused consent; dismissed chooser = "nothing changed"; already-relaxed device untouched; Ledger transport mock (derived addresses equal the harness's, `getAddress` always with display=false and chainCode=false, dismissed chooser, Ethereum-app-closed advice, range/custom-path validation before the device is touched). In both mocks `requestDevice` is invoked synchronously inside the click handler (`window.event` is a click) and `usb.requestDevice` receives the Trezor filters, `hid.requestDevice` the Ledger vendor filter. A unit test also checks that `requestDevice` is the first `await` of the authorize functions. |
| (h) | In every flow tests assert: no console or page errors, no CSP violations, and every request is either the page itself or a user-entered endpoint (recorded through the page's request events). 320 px: no horizontal overflow on any step; every control has a label; steps are real buttons; keyboard focus moves. |

Other automated checks (`npm test -w @bunker/recovery-app`, no docker): 10 logic tests (security view, export, verdicts, error texts, labels), 9 gate/build tests (negative cases for every gate, two separate builds byte-identical, test build differs, `serve.mjs` behaviour), source gates.

## 2. NOT verified

* The real browser device chooser on `file://` and on loopback (headless has none: `usb.requestDevice` stays pending, `hid.requestDevice` returns no device). Permission persistence on `file://`.
* A physical Ledger or Trezor: the app derives through `getAddress` (Ledger, display=false) and `ethereumGetAddress` (Trezor, show_display=false), exercised only against doubles. The Trezor firmware's real behaviour with temporary Prompt mode is the signer-trezor library's own unverified-on-device claim.
* MetaMask or any real wallet, with and without "Allow access to file URLs". Only mocks.
* Stable Chrome (all runs are Chromium 156 headless), other browsers, Windows/macOS.
* Public RPC providers (the R0 probe could not reach one from the container) and CORS behaviour of real providers.
* Very long histories (the dev chain has a few hundred blocks): chunking/failed-range paths are covered by recovery-core unit tests, not by the browser.
* Memory handling: no claim of zeroization; secrets are dropped and fields cleared, nothing more.
* Accessibility beyond the checks above (no screen-reader run, no contrast audit).

## 3. Manual procedures to run next

**A. Stable Chrome, saved file (`file://`)**
1. Build, note the printed sha256, copy `dist/recovery.html` to a folder, open it from the file manager in stable Chrome.
2. Enter a public RPC endpoint you trust and a real account; confirm steps 1 and 2 work (otherwise note the exact message). Repeat with a local node without CORS and read the message.
3. Step 3: click "Authorize Ledger" (Ledger unlocked, Ethereum app open); confirm the chooser appears, then "Read addresses"; do the same for a Trezor (confirm the consent text, the two on-device confirmations, and that the read-back says Strict).
4. Close and reopen the file: confirm no device permission or data is expected to persist as a requirement (note what Chrome keeps).
5. Install MetaMask, first without then with "Allow access to file URLs": confirm whether the wallet is listed and connects.
6. Record Chrome version, OS, result of each step; only then update the claim for `file://`.

**B. Loopback**
1. `node packages/recovery-app/serve/serve.mjs --proxy https://YOUR-NODE`, open the printed `http://127.0.0.1:PORT/`, use `/rpc` as the endpoint; repeat 3 and 5 above (MetaMask needs no file-URL toggle there).

**C. Physical devices**
1. Ledger Nano S+: derive Bunker paths and a custom path; compare to a known address list; wrong app open; locked device; cancel the chooser.
2. Trezor Model T / Safe: derive a Bunker range on a Strict device; refuse consent; unplug mid-read and confirm the restore warning; device already in Prompt mode.
3. For each, confirm the device shows no signing screen at any time.

## 4. Deviations and open points

* The account address cannot be computed from chain/factory/family/index, so step 1 requires the account address (the other values are optional labels).
* The built-in trust list contains one entry (the reviewed build). `recovery-core` changes made in this branch: see the final report / `git log --grep 'recovery-core (r1c)'`.
* The artifact is about 1.1 MB (vendor hardware libraries, protobuf, noble, viem). Licence texts are included twice by request (visible block and HTML comment).

## 5. Follow-ups F1-F5 (this branch)
The app now shows the canonicality re-check, observed gaps vs conditions and "unknown authorities always possible", can import session files (claims / foreign evidence / exposure elsewhere), flags weak keystores with an advanced below-floor option, and `serve.mjs` is hardened (`test/serve.test.mjs`). Real-Chromium evidence (headless, docker, own geth): new group (i) in `test/browser/app.test.mjs`. Ports and container names of the browser harness can be overridden with `BUNKER_TEST_*` environment variables. Still no physical device or stable Chrome evidence.
