# Physical evidence: what is missing from the earlier runs

Companion to `PHYSICAL_EVIDENCE.md` (the record of the four maintainer-run physical recoveries on build `b947e4e`, artifact sha256 `f80427ad…`). This list separates **missing documentation** (the capability WAS exercised physically; only a fact was not captured, and can be supplied from memory, device, logs or the chain without repeating anything) from **functionality that genuinely needs a new physical test** (never exercised physically, or exercised only on an older build whose behaviour has since changed). Nothing below is claimed as established. Addresses, keys, keystores, passwords and seeds are never to be written into the record.

## Status after physical runs 5 and 6 (added for recovery-v0.1.0; the tables below are the original list)
Section B, item by item, as far as the maintainer-reported records in `PHYSICAL_EVIDENCE.md` show: **B1** MetaMask as external submitter: exercised in runs 5 and 6 (development chain). **B2** guided interface with a physical Ledger: exercised in runs 5 and 6. **B3** rejection of the outer wallet request, then submission of the same operation: exercised in run 6 (rejection handled correctly, retry approved; byte-equality of the two requests was **not** captured physically; automated test F2 only). **B4** resume of a **signed** operation from the opening screen: **not** exercised in run 5 or 6 (run 6 resumed a saved **session** file). **B5** delayed review / fresh snapshots (300 blocks): **not** exercised physically; automated only. **B6** target-network handling in the wallet: not separately recorded. **B7** resume of an **unsigned operation file**: **not** exercised (run 6 used a session file). **B8** Ledger-derived address pasted as replacement: run 5 used a Ledger-derived replacement according to its record, details not recorded. **B9, B11, B12, B13**: unchanged (not exercised / not claimed). **B10**: the Ledger in the guided interface yes (runs 5, 6); the Trezor in the guided interface **no**. Section A items remain missing documentation unless the maintainer supplies them. The optional discard-and-reuse leg of the run-6 procedure was not exercised.

## A. Missing documentation (collect what is still available; no re-test needed)

| # | Item | Where it comes from | Why it matters |
|---|---|---|---|
| A1 | Ledger Nano S+ **firmware version** and **Ethereum app version** | Ledger Live > My Ledger, or the device: Settings > About; app version in Ledger Live (installed apps) | Rendering of the 32-byte message depends on the Ethereum app version; the record has neither |
| A2 | Trezor Model T **firmware version** | `trezorctl get-features` (fields `major_version`, `minor_version`, `patch_version`) or Trezor Suite > Device | The record has none (the older procedure notes 2.8.1 only for earlier Node runs) |
| A3 | Trezor **Strict restored after signing, checked independently** (run 3) | If still observable: `trezorctl get-features` field `safety_checks` now should read Strict (this proves the CURRENT state, not the state right after the run; say which). Otherwise record "not captured" | The central check of the Trezor procedure; only the restoration after derivation was checked independently |
| A4 | **Bundler stopped** during the Trezor direct `handleOps` (run 3) | Your own shell history or terminal scrollback (`docker ps`, process list, or a failed `curl` to the bundler port at that time); otherwise record "not captured" | Without it the run shows direct submission worked, not that the bundler path was absent |
| A5 | **What each device displayed for the signing request** (Ledger run 1; Trezor run 3; MetaMask run 2 already noted as raw 32-byte hex) | Memory or photos; record the form (hex, ASCII mixture, escaped bytes, number of screens) and whether the whole value could be read | Answers whether a user can compare the hash on the device; the page text says "may display it differently" without a recorded example |
| A6 | Operating system and version of the laptop; the Chrome flags/policies in use (none expected) | `uname -a` / System info | Missing from the environment table |
| A7 | Whether the Ledger was used with blind signing disabled in run 1 | Ledger Ethereum app settings | The procedure requires disabled; the record does not say |
| A8 | The commit/hash of the build tested was recovered by rebuild (`b947e4e`, `f80427ad…`); keep your own `sha256sum` output of the file you ran if you still have it | Terminal history | Confirms the rebuild identification independently of the sha1 you reported |
| A9 | Block numbers and nonce transitions of runs 1-4 are recorded; keep the `cast` outputs you ran (key states, nonce, `UserOperationEvent`) if still on screen or in history | Terminal history | Raw evidence for the independent on-chain confirmation |

## B. Capabilities exercised physically only on the OLD build, or never (need a new test, in priority order)

| # | Capability | Status | Covered by the planned focused regression? |
|---|---|---|---|
| B1 | **MetaMask as external transaction submitter** (`eth_sendTransaction` of `handleOps`; preflight; disclosure; reconciliation by hash) | Never run physically (built in R5) | **Yes** |
| B2 | **Guided five-stage interface** with a physical Ledger | Never run physically (the four runs used the old 13-step view) | **Yes** |
| B3 | **Rejection of the outer wallet request** and later use of the identical signed operation | Never run physically | **Yes** |
| B4 | **Resume from a saved signed file on the opening screen** in the new interface (without the original signer or session file) | Resume of a signed operation was exercised on the old interface (run 1) | **Yes**, now through the new route |
| B5 | **Delayed review** (fresh-snapshot behaviour in the new interface) | The snapshot fix was validated physically by runs 1-4 only incidentally | **Yes** |
| B6 | **Network selection in the wallet** as the target network (not a different chain) | In run 2 MetaMask was on Arbitrum while the target was chain 1337 (personal_sign needs no switch); external submission needs the target network | **Yes** |
| B7 | Resume of an **unsigned** operation, then signing | Headless/rehearsal only | No |
| B8 | A Ledger-derived address pasted as replacement (hardware-derivation evidence retained) in the new UI | Old UI only (run 1 used pasted replacement; run 3 a Trezor-derived replacement) | No |
| B9 | Zero-deposit native-balance prefunding on a real device flow | Automated real-EntryPoint/Rundler tests only | No |
| B10 | Trezor and Ledger flows through the NEW guided interface | Old interface only | Ledger yes (B2); Trezor no |
| B11 | Device-unplug, wrong-app, locked-device and rejection-on-device cases | Specified in `PHYSICAL_TEST_PROCEDURE.md`; not reported as run | No |
| B12 | `file://` operation with hardware or MetaMask | Not claimed; physical runs used the loopback server | No (stays unclaimed) |
| B13 | Any other hardware model, any public network | Out of scope | No |

## C. What does NOT need repeating
Earlier physical signing with Ledger, Trezor, MetaMask `personal_sign` and a keystore, real Rundler submission, direct submission with a separate EOA, and stateless resumption of a signed operation succeeded on `b947e4e`. The later builds changed the interface, not the signing or verification core; only the capabilities in B need new physical evidence, and the focused regression (`PHYSICAL_REGRESSION_R5.md`) covers B1-B6 with ONE new Bunker signature.
