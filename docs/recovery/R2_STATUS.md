# R2b status: recovery application UI for planning, review, signing and portable artifacts

Branch `recovery/r2b-app` (from the R2a head). Library: `@bunker/recovery-core` R2a (`/plan`, `/artifact`, `/sign`, `/replacement`), unchanged by R2b (no recovery-core change was needed). Binding specification: `R2_SPEC.md`. User documentation: `USER_GUIDE.md`. **The application submits nothing**: the submit step explains that submission arrives in the next release and offers the signed operation artifact and the session artifact for download. No real signature is ever sent to an RPC endpoint or a bundler.

Evidence levels: `[auto-headless]` automated in headless Chromium 156 in docker against an own geth dev chain with the real EntryPoint v0.9, factory and implementation (the HARNESS signs and submits where stated; the app never submits); `[mock]` Ledger transport double, fake Trezor (`@bunker/signer-trezor/testing`), EIP-1193 mock, all only in the separate TEST build (`dist-test/recovery-test.html`, contains `__BUNKER_TEST_HOOK__`; the production file does not); `[none]` not tested.

## 1. What exists

| Area | Content |
|---|---|
| Flow | 11 steps: identify, check, reach an authority, discover, what it means (R1), then **6 choose an action** (look / secure / advanced), **7 authenticating authority** (explicit, never preselected, scenario questions that only inform the review text), **8 replacements and retirements** (three methods, eligibility in words, lock-out result), **9 review** (R2a review model in plain language, advanced: operation JSON, calldata decode, hashes), **10 sign**, **11 save and next steps** (signed operation, session file, classification and continuation plan, import, public exports). A start-page panel imports saved operation/session files for verification. A Warnings area is always visible. |
| State | One in-memory session object (`SessionRef`) per verified account/chain, aggregated across plans (reservations, exposure); a different account starts a new session that carries the old one as foreign evidence; session artifact export/import; no storage API anywhere. |
| Signers | `signPlan` for local key / keystore (KDF in the worker) / mnemonic, EIP-1193 (`personal_sign` only), Ledger, Trezor (consent, temporary Prompt, Strict read back), offline (export with intent first, import of a bare signature or a signed artifact). |
| Gates | `scripts/gates.mjs`, `allowlist/signing-code.json`; see `DEPENDENCIES.md` section 3a. |

## 2. Evidence (this branch)

* `npm test -w @bunker/recovery-app`: unit, gate and serve tests (counts in the final report); includes negative cases for the signing gates and the wording tests.
* `npm run test:browser` (own geth `bunker-geth-r2b`, own Chromium): `test/browser/app.test.mjs` (R1 suite, adapted to 11 steps; the Web Locks stub moved out of the storage-stub list) and `test/browser/r2b.test.mjs`:
  * (a) ordinary workflow with a LOCAL imported key and a PASTED replacement; the harness submits `handleOps` from a plain EOA; authenticator and retirement retired, replacement active, untouched authority unchanged. [auto-headless]
  * (b) generated replacement: signing disabled until the SAVED backup is verified (wrong file, wrong password, right file); the keystore written by the app is decrypted by `scripts/check_keystore_python.py` and by recovery-core; raw export needs the typed confirmation and is a file, never displayed. [auto-headless]
  * (c) hardware replacement with the fake Trezor (consent, derivation info, Strict read back) and the Ledger double (getAddress never with display or chain code); `requestDevice` runs inside the click. [mock]
  * (d) signing: local keystore (worker), EIP-1193 mock (wrong account, 4001 with no automatic retry, account change mid-request, garbage/contract-style blob, provider error, high-s; the mock throws on `eth_sendTransaction`/`eth_sign`/typed data/chain switch and the test asserts none was called), fake Trezor with Strict restoration, Ledger double (the hash shown is the hash sent; 0x6985 is a definite device decline), offline (bare signature and signed artifact). [auto-headless/mock]
  * (e) uncertain outcome keeps exposure and reservation (same replacement refused as reserved; a different plan with the same authenticator refused until acknowledged); abandoned plan releases its reservation; divergent imported session files merge conservatively, exposure elsewhere needs an informed override. [auto-headless]
  * (f) stale nonce, authenticator no longer active, replacement ineligible: not submittable but signature valid and exposure recorded (shown as three separate answers); binding mismatch is foreign evidence; flipped bytes and hostile files are detected. [auto-headless]
  * (g) execution reverting after validation: the app classifies INCOMPLETE and offers the continuation plan (authenticated by the replacement, chosen explicitly); the continuation was planned, reviewed, signed in the app and executed by the harness. [auto-headless]
  * (h) every storage API throwing during the whole flow: nothing touched; reload forgets everything and says so; Web Locks absent / throwing / contended never block unless another page holds the lock (and then only until the user ticks the override). [auto-headless]
  * (i) request audit: only the user-entered endpoints; RPC methods limited to reads; no `eth_send*`/signing/`UserOperation` method reaches the node; the real signature appears in no RPC or bundler body; the bundler estimate carries a dummy signature from a non-authority key; no console errors, no CSP violations; 320 px layout of the new screens and labels. [auto-headless]
  * (j) the same workflow on `file://` and on the loopback server. [auto-headless]

## 3. NOT claimed

No physical Ledger or Trezor signature, no real MetaMask or other wallet, no stable Chrome, no other browser or OS, no public RPC provider, no bundler (only a mock for the estimate), no submission, no `file://` claim for users beyond the headless evidence. The Trezor fake cannot reject a signing request on the device. No zeroization of secrets (JavaScript offers none). Discovery stays conditional; the app never says an account is secured. Real devices and wallets are the maintainer's job (section 5).

## 4. Limitations and deviations

* Trezor interrupted-safety blocking is implemented in the app (`src/signing.ts`) because recovery-core's block is keyed by the session object, which app sources must not touch (gate); a Trezor not confirmed back in Strict blocks further Trezor signing in the page until acknowledged.
* Local-key signing asks for the secret again at signing time (and again for a retry): secrets are never kept.
* Rebuilding a plan releases reservations of earlier plans that were never put in front of a signer; plans that had a signing attempt keep theirs.
* A generated key's backup verification invalidates the current plan: it must be rebuilt (control strength changes).
* Web Locks are a best-effort check between pages of this tool in one browser profile; they are not storage and were removed from the storage-stub list of the R1 test.
* The importer's over-conservatism (any recoverable signature records exposure for the address it recovers to) is inherited from R2a; open decision.
* Existing R1 wording changed: the summary text no longer says "no signing in this build".

## 5. Manual physical test procedures (short)

**Ledger (Nano S+/X)**: 1. Use a dev-chain or testnet account whose active authority is a Bunker path on the Ledger (`serve.mjs` or the saved file in stable Chrome). 2. Steps 1 to 4, step 3 Ledger: Authorize, then Read addresses. 3. Steps 6 to 9 with a pasted replacement. 4. Step 10: Authorize Ledger, Sign; compare the hash on the device with step 9. 5. Reject once on the device: expect "Declined on the device". 6. Retry the identical plan, approve. 7. Download the signed operation; verify it with the start-page import.

**Trezor**: 1. Same account type on a Strict Trezor. 2. Step 3 Trezor: Authorize, Read (confirm the Prompt change and its restoration on the device). 3. Steps 6 to 9. 4. Step 10: Authorize, Sign; confirm the temporary Prompt mode and the message; check that the page reports "Strict was restored and read back". 5. Unplug during signing: expect "uncertain" and the block notice after a failed restoration.

**MetaMask**: 1. Import the authority's key into a throw-away profile of MetaMask. 2. Step 3: Look for browser wallets, Connect; the tool must report "Active authority". 3. Step 10: Sign; MetaMask must show a message to sign (the 32-byte hash), no transaction. 4. Reject: expect "Declined, as reported by the wallet ... NOT proof". 5. Switch account during the request: expect "uncertain".

**A REAL recovery on a throw-away dev-chain account** (to run later): 1. Start a dev chain with the EntryPoint v0.9 and deploy the factory and an account with three authorities (A active signer, B "compromised", C other). 2. Open the saved file, steps 1 to 4 with the chain id typed. 3. Secure the account: authenticator A, a fresh address from another wallet as replacement, retire B. 4. Review, sign, download the signed operation and the session file. 5. Submit it OUTSIDE this tool (this release cannot) with a plain transaction calling `handleOps`. 6. Check the states: A retired, B retired, replacement and C active. 7. Close the page, reopen, import the saved operation: expect "stale-nonce", signature valid, exposure recorded.
