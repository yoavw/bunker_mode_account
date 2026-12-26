# Physical evidence record (maintainer-run, recovery application)

Status: this file records only what the maintainer reported. Anything not listed here is NOT established. Addresses, keys, keystores, passwords and seeds are deliberately omitted (same redaction approach as the initial public release).

## Build under test
- Source commit: `b947e4e` ("MILESTONE: snapshot manager complete ...", branch `recovery/r4b-app`).
- Artifact: `recovery.html`, sha256 `f80427add1b802455fca46f02fa2eab0d9853a6997771d92dd081fbf9fbc784e`, sha1 `37462b14651f57d72313beb2cd65cc40a7910a5b` (the maintainer's reported hash; a deterministic rebuild of `b947e4e` reproduces both).
- This is NOT the later R4b final artifact (`43c28374…`, commit `f4bb941`). The later build differs only by: (1) the eligibility box no longer shows a stale result while a new check runs; (2) the Ledger/Trezor/wallet notice states that the device may display the 32 bytes differently from hex.
- Deployment: all four runs used the optional loopback server (`tools/serve.mjs`). Direct `file://` access to the local RPC was blocked by CORS. **No `file://` hardware or MetaMask compatibility is claimed.**
- Chain: maintainer's local development chain (geth, chain id 1337) with real EntryPoint v0.9 and real Rundler. No public network.

## Environment
| Item | Value |
|---|---|
| Browser | Chrome 157.0.8103.50 |
| MetaMask | 13.55.0 |
| Ledger | Nano S+ — firmware and app versions NOT RECORDED |
| Trezor | Model T — firmware version NOT RECORDED |
| OS | not recorded |

## Results (maintainer-reported)
| # | Authority | Result |
|---|---|---|
| 1 | Ledger Nano S+ (WebHID) | Connection, Bunker derivation, recognition of an active hardware emergency authority, discovery of active and retired authorities, pasted replacement, additional authority, explicit retirement of another authority, physical signing, export of the signed operation; application closed, Ledger disconnected, application reopened, ONLY the signed operation imported (no session file); verification and submission without the original signer through real Rundler; executed and verified independently on chain (block 188592, nonce 2→3). |
| 2 | MetaMask 13.55.0 (real EIP-1193) | Provider discovery/connection, authentication by an independently managed address with no Bunker derivation metadata, generated software replacement with saved and re-verified encrypted keystore, real `personal_sign` (MetaMask showed the raw 32-byte message as hex; its network was Arbitrum while the target was chain 1337 — signing worked without a switch), bundler submission, executed and verified (block 189551, nonce 3→4). |
| 3 | Trezor Model T (WebUSB) | Connection, derivation of eight addresses, temporary Prompt mode, Strict restored after derivation (checked independently with trezorctl), hardware-derived replacement, physical signing, separate generated gas-paying EOA with verified backup, insufficient funding detected before exposing the recovery authority, funded, direct `handleOps`, executed and verified (block 191066, nonce 2→3). |
| 4 | Encrypted keystore (software) | Fresh session without database or session file, import of the backup generated during run 2, derivation of the expected authorized address, authentication of another recovery operation, rotation to a previously derived Ledger address without connecting the Ledger, real bundler submission, executed and verified (block 191951, nonce 4→5). Shows the generated backup is usable for later independent recovery, not merely decryptable. |

All four: every intended authority-state change and nonce increment confirmed independently with `cast`.

## Not established / do not claim
- Independent post-signing Strict-mode check on the Trezor (not yet supplied).
- Confirmation that the bundler process was stopped during the Trezor direct submission (not yet supplied).
- `file://` operation with hardware or MetaMask; stable-release compatibility beyond the Chrome version above; any hardware model other than Nano S+ and Model T; any public network.
- Native-balance prefunding with zero EntryPoint deposit (physical accounts already had deposits) — covered only by automated real-EntryPoint/Rundler tests.
- What the Ledger and Trezor displayed for the signing request was not reported in this record; to be added if the maintainer supplies it.
- The first-milestone defects now fixed in later builds (stale eligibility display, Ledger notice wording) were present in the tested build.

---

# Run 5: focused R5 regression (guided interface, Ledger, MetaMask as external submitter), maintainer-reported

Reported by the maintainer after the run; addresses, keys, paths and the operation hash are deliberately omitted (same redaction approach). Anything not listed is NOT established.

## Build under test
- Source commit `72d75bf9e9acd39982c3b20f4587f97c2d3a0712` (branch `recovery/r5-final`); the maintainer rebuilt `recovery.html` locally and obtained sha256 `a828d0a85527d1a2e20b10461a46568a0af8b8dd635af4e926e960645515b2ec`, equal to the published expected hash (also reproduced independently on a second machine for the earlier R5 integration build `5d9ceabb…`).
- Deployment: loopback server (not `file://`). Chain: maintainer's development chain, chain id 1337, real EntryPoint v0.9. No public network.

## Result (maintainer-reported)
| Item | Observed |
|---|---|
| Authenticator | physical Ledger Nano S+, a Bunker-derived authority with a **non-default account index (43)**; ONE Ledger recovery signature produced |
| Operation | pasted replacement authority replaced/rotated per the plan (a Ledger-derived replacement was used in the end, see findings), one additional authority retired; initial account nonce 5, final nonce 6 (confirmed by the independent checks below) |
| Gas payer | a separate MetaMask EOA with zero balance initially; the application prevented recovery signing until it was funded with 0.001 ETH |
| Submission | MetaMask displayed the actual `handleOps` transaction with the expected UserOperation fields and the beneficiary; approved; included at block 346551 |
| Page result | success execution observed, requested key-state changes verified, confirmation depth reached, node-reported finality; the signed operation was exported |
| Independent `cast` checks | SUPPLIED by the maintainer after the run (see "Independent on-chain checks" below) |

## Independent on-chain checks of run 5 (maintainer-reported; addresses omitted)
Performed by the maintainer with read-only calls against the development chain **after** the run (and before the R6 rehearsal), chain id 1337:
- The previous signing authority (the Ledger key at account index 43 that signed): key state **2 (retired)**.
- One additional authority that the operation retired: key state **2 (retired)**.
- The replacement authority: key state **1 (active)**.
- EntryPoint nonce of the account (key 0): **6** (it was 5 before the run: exactly one operation executed).
- The MetaMask gas-payer account holds a non-zero remaining balance (value not recorded here).
- At the time of these checks geth was running and Rundler (the bundler) was **stopped**. **This is a statement about the moment of the checks only. It is NOT evidence that the bundler was stopped throughout run 5** and is not claimed as such.
These checks confirm the key-state changes and the nonce increment of run 5 that the page reported. They confirm nothing about the rejection/retry or the delayed resume, which were not performed in run 5.

## Not performed (do not claim)
- The planned deliberate rejection of the first outer request and the retry with the identical signed operation (time constraints). Existing automated coverage only.
- The planned 300-block delay and fresh-snapshot check on this build.
- Resume of the signed operation from the opening screen without the Ledger (not reported for this run).
- Firmware/app versions, browser version for this run, MetaMask version for this run: not reported here.

## Findings (usability and functional; all to be addressed in the R6 cleanup)
Guided interface still too complicated for a novice; discovery could be skipped, leaving hardware access with no authorities to select; no way to choose the hardware account index in the guided view (Advanced mode required); a pasted replacement had to be separately checked before the plan could be built; exporting a session file and reloading produced a refused session file on the opening screen and an unrecoverable orphaned replacement reservation with no way to discard the plan (a different replacement had to be chosen); with MetaMask, Ambire and Rabby installed, selecting MetaMask hung (the real MetaMask provider itself was unresponsive; disabling the other two wallets and reloading resolved it); the post-signing page was a long page with duplicated controls, "Next: submit the signed operation" submitted nothing, "Send with my wallet" stayed disabled until "Review the exact request" was clicked, disabled buttons showed a busy cursor; the completion screen showed the ORIGINAL discovery counts ("2 active, 6 retired") instead of the post-recovery state; wording referred to nonexistent step numbers in the guided view, the privacy statement ignored wallet forwarding, and the wallet preflight after signing said nothing had been signed.

---

# Run 6: focused R6 rehearsal (guided Ledger recovery, session restore, MetaMask rejection then retry), maintainer-reported

Reported by the maintainer after the run, together with independent read-only `cast` and Docker checks. Addresses (including the hardware-derived test authorities), keys, transaction and operation hashes, and local paths are deliberately omitted here (same redaction approach); the maintainer keeps the detailed record privately. Anything not listed is NOT established.

## Build under test
- Source commit `cced13d0ef4e5d0890a03c67b1f43305f5687fb7`; `recovery.html` 1,628,831 bytes, sha256 `4d03d864a9afc2ca1d5955a3ce2c5d568116e3ac3f8f2b96d0c7b1d375fdc8f1`. The maintainer rebuilt it independently from the source archive on a second machine and obtained exactly this hash and size; all artifact gates passed, including the double build.
- **The published release artifact is not necessarily this exact file**: the release changes only inert licence-notice text (see `RELEASE.md` and the comparison result recorded there). The final file was **not** physically tested.
- Deployment: loopback server (not `file://`), read-only `/rpc`, started without `--bundler` and without `--allow-submit`. Chain: the maintainer's development chain (chain id 1337, real EntryPoint v0.9). No public network.
- Browser, MetaMask and Ledger firmware/app versions for this run: not reported here.

## Observed by the maintainer (page and wallets)
| Item | Observed |
|---|---|
| Account lookup and Ledger | The guided Ledger flow worked with a Bunker-derived authority at **account index 43**, selected through the guided settings without entering Advanced mode |
| Replacement | The pasted-address replacement workflow worked |
| Session save and restore | An **unsigned session file** was saved; the page was reloaded; the session was resumed from the opening screen and "put it back in the form" was chosen. **The orphaned-reservation problem of run 5 did not recur** |
| Signing | The Ledger signing authority had to be re-established after the restore (see finding B); the operation was reviewed and signed once with the Ledger |
| First MetaMask request | **Deliberately rejected.** The rejection handling worked correctly (maintainer's judgement) |
| Retry | The recovery was submitted with MetaMask again and the second request was **approved**; the recovery succeeded |
| Completion screen | Correctly showed **one active and nine retired** authorities, refreshed after inclusion. The screenshot of the completion screen was taken at **5 of 12 confirmations, before node-reported finality**: this record does **not** establish finality from that screenshot |

## Independent on-chain and environment checks (maintainer-reported, read-only)
- Chain id 1337. The signing authority is in state **2 (retired)**; the replacement authority in state **1 (active)**; the two authorities retired in earlier runs remain in state **2**.
- The EntryPoint nonce of the account (key 0) was **6 before and 7 after** the recovery: exactly one operation executed.
- The outer transaction was included at **block 923681**, receipt status **success**, **103,059 gas** used; its sender is the MetaMask gas-paying account, its destination is the EntryPoint, its value is zero, and its calldata begins with the `handleOps` selector `0x765e827f`.
- The decoded `handleOps` calldata contains **exactly one UserOperation**: the correct account, nonce 6, empty `initCode`, empty `paymasterAndData`, a rotation to the intended replacement authority, empty application calls, and a personal-sign style signature (`v = 31`). The **beneficiary is the gas-paying account**. The `UserOperationEvent` reports **success**.
- The UserOperation hash equals the **expected message hash the page displayed before signing**.
- **The bundler remained stopped.** Docker independently reported the bundler container as exited, with a finish time earlier than the run and no later start.

## Not established / do not claim (run 6)
- Whether the rejected and the retried MetaMask requests were byte-for-byte identical was **not captured physically**; that property is covered by the automated browser test F2 only (headless, mock wallet).
- The **optional discard-and-reuse leg** (discarding a restored unsigned plan and reusing its new key) was **not exercised physically**.
- The **delayed resume** (300 blocks) was **not exercised physically**; automated evidence only.
- The rejected request was MetaMask's; **a rejection of a Ledger signing request** was not part of this run.
- What the Ledger displayed for the signing request, and the Ledger/MetaMask/Chrome versions, are not recorded here.
- Node-reported finality for this run (see above). `file://` operation, Trezor in the R6 interface, any other device or wallet, any public network.
- Novice usability: **not established.** The maintainer considers the interface somewhat simpler than R5 but still likely to confuse a novice user.

## Findings of run 6 (usability; deferred to a future release, no product change in this release)
A. **Separate Ledger authorization.** "Authorize Ledger" is a separate user action from reading addresses or signing. A future version should request device access automatically as part of the intended action, within the WebHID user-activation requirement.
B. **Unsigned-session restoration.** After "put it back in the form" the page returned to stage 3 ("Choose new keys and remove compromised ones") with no established signing key; the maintainer had to find out that stage 2 ("Access my recovery key") must be repeated, select the Ledger key again, and return to stage 3. A future version should recognize the missing prerequisite and guide the user there.
C. **Overall usability.** Somewhat simpler than R5, but still confusing for a novice: fewer actions, clearer navigation, and a better separation of essential information from optional technical detail are future work.
