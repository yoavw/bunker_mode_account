# Hardware compatibility matrix

Only what was **observed on a physical device** is stated as fact; everything else is labelled. Source: the maintainer's diagnostic reports (tool v0.1.0 and v0.2.0, 2026-12-06), analysed in `PHASE0_FINDINGS.md` §12–13.
Nothing here is formally verified or audited. **Evidence levels used below:** `[device]` = observed on a physical device by the maintainer (user-performed, as reported); `[auto]` = automated tests with software keys or fakes (**not** hardware evidence). End-to-end wallet flows **have** been run physically by the maintainer: the CLI on Trezor Model T and Ledger Nano S+ (`docs/evidence/2026-12-09-physical-ledger-trezor/`, `2026-12-09-physical-cli-8903c29/`) and the production browser extension on the same two devices (`docs/evidence/2026-12-09-interactive-browser/`; summary table below).
Models we do not own are **untested**, not "supported". Do not infer compatibility with other Ledger or Trezor models, other firmware or other Ethereum app versions.

Devices tested: **Ledger Nano S**, Ethereum app 1.16.0 (blind signing ON in the first runs, OFF in the focus run); **Trezor Model T (T2T1)**, firmware 2.8.1, PIN and passphrase enabled.

## Derivation and signing with the approved path (D1 version 1, seven components: `m/44'/60'/9999'/chain'/account'/role'/key'`; tests use the `8888'` slot)

> **2026-12-07: the production path is now version 2, `m/44'/60'/family'/9999'/chain'/index'/role'/key'` (eight components; `docs/KEY_DERIVATION.md`).** The table below was first observed on the seven-component shape (history). **The eight-component shape is now physically verified `[device]`** with the focused `path8` suite, one derive + one `personal_sign` of a synthetic 32-byte digest on `m/44'/60'/0'/8888'/1'/0'/0'/0'` (test slot, never a bunker authority), signature verified locally against the derived address (reports in `docs/evidence/2026-12-07-path8/`):
>
> | Device | Result `[device]` |
> |---|---|
> | Ledger Nano S, Ethereum app 1.16.0 | derive accepted silently; `personal_sign` signed and verified **with blind signing ON (6 screens) and with it OFF (7 screens)** (two runs) |
> | Trezor Model T, firmware 2.8.1 (Strict, PIN, passphrase) | derive accepted with device warning (`UnknownDerivationPath`) in the temporary Prompt workflow; `personal_sign` signed and verified (3 screens); **Strict → PromptTemporarily → Strict** applied and restored, final level Strict read back; an earlier run in which consent was declined changed nothing and attempted no signing |
>
> **2026-12-09, Ledger Nano S+ (maintainer's end-to-end run, `docs/evidence/2026-12-09-physical-ledger-trezor/`) `[device]`:** firmware 1.1.0 → 1.70, Ethereum app 1.10.3 → 1.24.0; derivation needs no confirmation; the end-to-end operations passed with blind signing disabled. **The on-device rendering of the raw 32-byte message depends on the Ethereum app version:** with app 1.10.3 it appeared as a mixture of literal ASCII characters and escaped bytes such as `\xf7` (not reliably comparable with the hexadecimal hash); with app 1.24.0 it appeared as a proper `0x` hexadecimal message. Do not assume hexadecimal on any other model/app version; if the message cannot be read as hex, reject and update the app. The signed bytes and the signature format are unchanged by this.
>
> No further derivation feasibility testing is needed. The end-to-end flow has since been exercised physically (see the evidence table below). Still untested on hardware: other models and firmware, and the browser items listed in the table.

| Capability | Ledger Nano S | Trezor Model T |
|---|---|---|
| Derive the fully hardened 7-component path | yes, silently `[device]` (Node HID, WebHID, WebUSB) | Strict: refused (`Forbidden key path`); Prompt mode or the D6 temporary workflow: yes, each use shows an "unknown derivation path" confirmation `[device]` (Node USB, browser WebUSB, Python trezorlib 0.20.2) |
| Other path shapes (depth 3 to 10, high indices) | all accepted silently, depth 11 refused (`0x6a80`) `[device]` | accepted in Prompt mode with the warning; paths inside Trezor's standard schemas silent `[device]` |
| **Current format (revised D2)**: `personal_sign` of the 32-byte standard `userOpHash` (signature `v = 31/32`); the 32/52-byte binary probes below are the same primitive | **yes with blind signing OFF** `[device]`; the screen shows the digest as hex/escaped bytes, not the operation | **yes** `[device]` |
| *Withdrawn earlier candidate*: `personal_sign` of a canonical readable ASCII message (241 B, 362 B for recovery) | worked with blind signing OFF `[device]` but needs ≈21 to ≈29 button presses; **no longer the account's format** (removed to minimise on-chain code) | worked, 5 to 7 screens `[device]` |
| `personal_sign`, ASCII text / binary | both fine with blind signing OFF `[device]` | fine `[device]` |
| Hashed EIP-712 | works with blind signing ON, **refused with it OFF** `[device]` | `Unexpected message` `[device]` |
| Full structured EIP-712 (the `v = 27/28` signature type: `PackedUserOperation` under the ERC-4337 domain) | `0x6d00` unsupported on this model/app `[device]` | works via Python trezorlib (2 tests verified; 2 and 10 fields shown, 5 screens) for other structs; **the actual `PackedUserOperation` struct was not tested on hardware**; not implemented in the TS backend |
| Temporary Prompt-mode workflow (D6) | n/a | **Strict → PromptTemporarily → Strict succeeded in Node and in Python** `[device]`: initial Strict, changed, restored, final Strict (read back from the device); each of apply and restore showed one protocol-level `ProtectCall` button request. Earlier aborted runs (consent declined) are not evidence of anything |
| Latency (derive) | hardened ≈0.52 s/address; unhardened leaf cold ≈1.27 s `[device]` | in-schema ≈0.47 s; hardened median ≈1.4 s (confirmation time included or not: not observed) `[device]` |

## What the current format does and does not give you on hardware (maintainer-stated limitations)

* **`personal_sign` of an opaque digest is not clear signing, regardless of the blind-signing setting.** The device shows a hash; the setting only decides whether it will sign such data. Native EIP-712 can be used on compatible devices (type `v = 27/28`). Disabling blind signing on a Ledger does **not** protect against a compromised host and must not be described as doing so. Display of the operation is the job of the independent operation verifier and, later, vendor clear-signing support for the standard ERC-4337 structure and the bunker `rotateAndExecute` calldata (`SIGNATURE_FORMAT.md` §6).
* **The replacement signer is security-critical and cannot be verified from the signing screen.** The user cannot generally tell from that screen that the displayed address is the intended next hardware-derived key; a compromised host can ask for authorisation of its own replacement signer. This is accepted for the reference implementation (documented in `THREAT_MODEL.md`); native hardware support that derives and verifies the replacement signer would improve it.
* A 32-byte digest needs far fewer confirmations than the withdrawn readable messages; the user-facing counts of the final flow are untested.

## End-to-end wallet evidence by device, firmware, transport and surface (all `[device]`, user-performed; no other model, firmware or app version is claimed)

| Device | Firmware / app | Surface and transport | What was exercised physically | Not exercised physically |
|---|---|---|---|---|
| Trezor Model T (T2T1) | fw 2.8.1 (Strict, PIN, passphrase) | **CLI**, Node USB (`@bunker/signer-trezor`) | deployment, ordinary operations through Rundler, rotation, direct `handleOps` with Rundler stopped, key addition, definitive rejection, physical disconnection, exposure resolution, independent emergency recovery, safety-check relax/restore with readback | other firmware |
| Trezor Model T | fw 2.8.1 | **Production Chromium extension**, WebUSB (Chrome, Ubuntu) | passphrase, fully hardened 8-component derivation, deployment, safety Strict→Prompt→Strict with readback (`trezorctl` confirmed), deposit, rotation-only signing, bundler submission and inclusion | direct submission in the browser, rejection/disconnection in the browser; **the WebUSB chooser from the signing window failed**; after the fix (Authorize/Revoke on the wallet page) the maintainer revoked, reauthorized through the extension UI, signed and executed a transaction `[device]` (`2026-12-09-chooser-regression`) |
| Ledger Nano S+ | fw 1.1.0→1.70, Ethereum app 1.10.3→1.24.0 (blind signing off) | **CLI**, Node HID | same list as the Trezor CLI row, except Trezor-specific safety checks | other firmware/app versions |
| Ledger Nano S+ | firmware and Ethereum app versions **not recorded** for the browser run | **Production Chromium extension**, WebHID (Chrome, Ubuntu) | derivation of both initial hardened keys, deployment, rotation-only signing, bundler submission and inclusion (block 153967) | direct submission, rejection/disconnection in the browser; **the WebHID chooser failed and a locked device could not be retried in the same window**; the chooser fix was then verified physically (revoke, reauthorize through the extension UI, signed and executed a transaction `[device]`, `2026-12-09-chooser-regression`); the **locked-device retry has not been independently retested** |
| Ledger Nano S | Ethereum app 1.16.0 | diagnostics only (Node HID, WebHID, WebUSB) | derivation and `personal_sign` primitives | no end-to-end wallet run |

Not tested at all: Ledger Nano X / Stax / Flex, Trezor One / Safe 3 / Safe 5 / Safe 7, other firmware, Firefox, other operating systems.

## Transports and stacks

| Stack | Result |
|---|---|
| Ledger via Node HID, WebHID, WebUSB (`@ledgerhq/*`) | works `[device]` (focus run: Node HID) |
| Trezor via `@bunker/signer-trezor` (`@trezor/transport-common` + `@trezor/protobuf`, MIT) over **node-usb** and **browser WebUSB**, no Connect/Suite/Bridge/hosted code | works `[device]`: derive, `personal_sign`, safety-level read, temporary Prompt workflow (Node); browser: derive + `personal_sign` (earlier run); the canonical-message focus run was Node only |
| Trezor Python `trezorlib` 0.20.2 (optional backend) | works `[device]`: derive, full EIP-712, temporary Prompt workflow |
| Trezor Connect (Bridge, NodeUsb, browser) | failed in the maintainer's runs; root cause not determined; **removed** (D4) |
| Trezor Safe 7 (THP) | untested; the JS stack speaks protocol v1 only; native THP deferred (D4) |
| Other models (Ledger Nano X / S Plus / Stax / Flex, Trezor One / Safe 3 / Safe 5) | **untested** |

## Still to be tested on hardware (after the wallet components exist)

The locked-Ledger retry in the browser (the chooser flow itself is verified); browser direct submission and rejection/disconnection; the static recovery page: its physical coverage (Ledger Nano S+, Trezor Model T, MetaMask; guided interface) is recorded in `docs/recovery/PHYSICAL_EVIDENCE.md`; other models and firmware; user-facing confirmation counts in the browser flows.
