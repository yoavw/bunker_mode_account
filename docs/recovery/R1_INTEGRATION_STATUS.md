# R1 / R1b integration status (review checkpoint before R2)

Branch `recovery/r1-integration` = `recovery/r0-design` + `recovery/r1c-app` (includes R1a library work) + `recovery/r1-readonly-app` + `recovery/r1b-wallet-backup`, merged without conflicts, plus one integration commit (portability cross-test, fixture corrections, descriptor secret-name refusal). **No recovery-operation signing exists anywhere.** Nothing is pushed; `main` and the published history are untouched; the contract is unchanged.

## What exists
* **`packages/recovery-core`** (independent library; no `@bunker/wallet|core|cli|recovery|signers-hw|verifier` import, enforced by test and gate): userOpHash, signatures (personal_sign conversion v->31/32, high-s normalisation), ABI codecs, the single validated RPC module, chain identity, implementation trust by masked runtime code hash (D3), discovery with conditional completeness and implementation-change evidence (D12), strict descriptor and expected-address parsers (D2), keystore/raw-key import with bounds before KDF (D8), read-only local/hardware/EIP-1193 access, in-memory session registry. `docs/recovery/R1A_STATUS.md`, `IMPLEMENTATION_TRUST.md`.
* **`packages/recovery-app`** -> `dist/recovery.html`, one self-contained, stateless, read-only file: no storage APIs, one network module, CSP with script/style hashes, TCB allowlist, URL allowlist, deterministic build, optional loopback server with same-origin proxy. `docs/recovery/R1C_STATUS.md`, `DEPENDENCIES.md`.
* **Primary-wallet preparation (R1b)**: Web3 keystore export/verify, independent recovery-key generator with verified saved backup (D1, D8), software emergency-key export (dev-chain test signer only), externally supplied emergency authority at creation and later, journal format 2 with refusal of unsupported records (D10), public descriptor export, external signing (unsigned export recording intent first, signature import with verification). CLI and extension. `docs/recovery/R1B_STATUS.md`.
* **Portability**: `tests/recovery-portability/cross.test.mjs` reads artifacts written by the CLI and the extension with the independent importers (no seed/journal/derivation metadata).

## Results on the integrated branch (software keys, headless Chromium, local dev chains; no hardware, no real wallet)
| Check | Result |
|---|---|
| root `npm run build`, `npm test` | build exit 0; core 49, signer-trezor 25, wallet 127, signers-hw 3, verifier 21, cli 1, recovery 0, hardware 38, recovery-app 19 |
| `@bunker/recovery-core` | 133 / 133 (0 skipped) |
| boundary gate, known-implementation regeneration check | OK |
| Python cross-checks | `check_recovery_vectors.py` OK; `check_keystore_python.py --manifest` 15 files OK |
| portability cross-test | 7 / 7 |
| recovery-core dev-chain suite (own geth :8646) | 15 / 15 |
| recovery-app real-Chromium suite (own geth :8746; file:// and loopback; storage-disabled; CORS; provider mocks; keystore/raw key; fake hardware; request audit) | 29 / 29 |
| artifact | `dist/recovery.html` 1 113 185 bytes (see MANIFEST for sha256); two builds identical |
Results on the individual branches before merging (R1b, one suite at a time on the shared dev chain): recovery-prep CLI e2e 68/68, extension recovery-prep 23/23, cli-e2e 36/36, concurrency-e2e 35/35, hardware-ux-e2e 44/44, wallet e2e 33/33, extension run.mjs 51/51. **Not re-run after the merge** (the merge was conflict-free and touched only root wiring/lockfile): the wallet/extension dev-chain suites.

## Not verified (explicit)
Real chooser on `file://` and real device permissions; any physical Ledger/Trezor in the recovery app; MetaMask with the real file-URL toggle or hardware-backed addresses; stable Chrome; public RPC providers; physical use of the new wallet exports with real hardware. `file://` is **not** claimed to work for users; the loopback server is the documented alternative.

## Findings during integration
* Cross-test found that the shared **synthetic descriptor fixtures were inconsistent** (a claimed implementation address with a counterfactual that does not recompute to the account), so the "invalid-*" cases were being refused for the wrong reason; fixed, and the tests now assert each is refused for its own reason. One fixture (`invalid-deep-nesting`) was off by one level.
* `recovery-core` now **refuses secret-named fields anywhere inside descriptor `extensions`** (privateKey, mnemonic, seed, xpub, chain code, keystore, password...): the wallet-side validator already did; the independent parser silently accepted them.
* `ox`'s async scrypt ignores `r` and `p` (hard-codes r=1, p=8): both the wallet and recovery-core use only the synchronous functions; a regression test pins it.

## Open questions (needing your decision before R2)
1. 1.1 MB artifact: acceptable, or replace the Ledger library by a minimal own APDU implementation (smaller TCB, unverified on a device)?
2. Extend the built-in implementation trust list beyond the single reviewed build?
3. Old CLI binaries open a format-2 journal silently (safety-critical state stays in old record types): is a format-check release needed?
4. pbkdf2 keystores accepted on import (interop), written never: keep?
5. `x-bunker.role` for generated recovery keys; a scrypt worker for the wallet exports; extension export of never-authorised keys (see `R1B_STATUS.md` §6).

## Review follow-ups F1-F5 (branch `recovery/r1-followups-core`; automated and headless evidence only, no hardware)
* **F1 imported claims.** `confirmedRetired` is gone from `SessionState`: imported retirement statements are `claimedRetired` (source/time); `observedRetired` is filled only from this run's pinned reads (`observeFromDiscovery`, `revalidateClaims`, which reports promoted/contradicted/unreadable and drops nothing). Artifacts are bound to chainId + genesis hash + EntryPoint + account (+ factory); mismatching or unbound artifacts become visible **foreign evidence** (`importSession`). Session JSON additive fields in `FORMATS.md` §4.
* **F2 cross-account exposure.** `exposureByAddress` / `aggregateExposure` / `exposureReport` aggregate by signing address across accounts and chains (kinds signed / uncertain / declined-by-provider / exported-for-external-signing); imports only add; an address with exposure elsewhere cannot be a fresh replacement; the app's review shows "exposure elsewhere".
* **F3 discovery.** `unknownAuthoritiesPossible` is always `true`; new `observedGaps`, `conditions`, `canonicality` (`verified-at-time` / `reorged` / `unresolved`), `usableForDecisions` (true only for `verified-at-time`). The pinned block is re-read from every configured endpoint. Behaviour change: a configured second endpoint that fails the re-check makes the result `unresolved` and `incomplete` (before: ignored).
* **F4 keystores.** `weakKdf` identification; default floors unchanged; advanced `allowBelowFloor` (checkbox, off by default) lowers the hard floors to scrypt N 2^10 / pbkdf2 c 10 000 with unchanged upper bounds.
* **F5 server.** Origin/Content-Type/size/batch/timeout limits, method allowlist (`--allow-submit` for submission), no CORS, tests with an in-process fake upstream; `DEPENDENCIES.md` §4b states that structural validation does not establish truthful chain data.
