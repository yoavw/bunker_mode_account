# Bunker Mode hardware diagnostics (tool v0.2.0)

Tells us which **derivation paths** and **signing formats** real Ledger and Trezor devices accept. It is the Phase 0 diagnostics tool of the Bunker Mode project; it is not the wallet (see `docs/WALLET.md` and `docs/HARDWARE_E2E.md` for the end-to-end procedures).

| Backend | Device | Use |
|---|---|---|
| `npm run ledger…` / browser page | Ledger (Node HID, WebHID, WebUSB) | `@ledgerhq/*` (Apache-2.0) |
| `npm run trezor…` / browser page | Trezor (node-usb, WebUSB) | our shared `@bunker/signer-trezor` on `@trezor/transport-common` + `@trezor/protobuf` (MIT). **No Trezor Connect, Suite, Bridge or hosted code.** v1 wire protocol only (Model One / T / Safe 3 / Safe 5) |
| `python/trezor_diagnostics.py` | Trezor (any model trezorlib supports, incl. Safe 7) | python-trezor (LGPL-3.0, installed by you). Independent of the JS stack; same plan, same report schema |

> **Evidence so far:** this diagnostics tool was run by the maintainer on a Ledger Nano S and a Trezor Model T (fw 2.8.1); the end-to-end wallet runs (CLI and browser extension) used a Trezor Model T and a Ledger Nano S+ (`docs/HARDWARE_COMPATIBILITY.md`). No other model or firmware is claimed. Results from mocks/fakes
> are stamped `MOCK` and prove nothing about hardware. Nothing is audited or formally verified.

## Safety

* Never broadcasts a transaction, never needs funds, never exports a seed, private key or xpub.
* **Derive-only** for real wallet paths; **signing** (synthetic messages only) uses just two dedicated test paths and refuses any other:
  `m/44'/60'/100'/1/999901` (inside Trezor's strict schema) and `m/44'/60'/8888'/1'/0'/0'/0'` (fully hardened, depth 7: the shape of the earlier derivation version 1 with the test slot `8888'`; the production derivation, version 2, has eight components and is covered by the `path8` test below). Signing reveals those throw-away test keys' public keys to this host. **Never use them as a bunker authority.**
* Trezor safety checks are changed **only** with `--trezor-safety-workflow` / `--trezor-transition` (below); otherwise only observed. Never `PromptAlways`; a device already in a Prompt mode is never modified.
* Reports contain no addresses, public keys, signatures or hashes (salted 4-byte fingerprints; the salt is not saved).

## Install (Linux) and host preflight

```bash
sudo apt install -y build-essential libusb-1.0-0-dev libudev-dev   # only if no prebuilt native binary matches
cd <repo root>
npm ci --include=dev          # include dev: TypeScript, @types/*, esbuild are needed to build the workspace
sudo cp tests/hardware/udev/20-ledger-bunker-diag.rules tests/hardware/udev/51-trezor-bunker-diag.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules && sudo udevadm trigger     # then replug the device
cd tests/hardware
npm run preflight             # toolchain, deps, build with the LOCAL compiler, local signature-verification self-test. No device is contacted.
# Python backend (optional):
python3 -m venv .venv && . .venv/bin/activate && pip install -r python/requirements.txt && node bin/preflight.mjs python
```

**Preflight runs automatically before every run and before anything touches a device.** It catches: an old or missing TypeScript (including a different `tsc`
on `PATH`), missing `@types/*` (usually `npm ci` without dev dependencies: `NODE_ENV=production`), missing native `usb`/HID bindings, build failures, and a
broken local signature-verification path (for Python: missing `eth_keys`/`eth_hash`, wrong `trezorlib` version). Each failure prints a `FIX:` line.
The runner repeats the verification self-test itself, so even the browser build refuses to start asking for confirmations if verification cannot work.

Close **Trezor Suite, Ledger Live and any other tab/app that holds the device** (exclusive access). Ledger: unlock and open the Ethereum app. Trezor: unlock it.

## How a run behaves

* **Outcome classes are never mixed up** (`outcome` in every result, counted in the report header): `host_dependency_problem` (says nothing about the device) ·
  `device_communication_failure` · `device_refused` / `device_unsupported` (a result, not a malfunction) · `signed_and_verified` ·
  `signed_but_local_verification_failed` (a signature was produced but did not verify: investigate; neither success nor device failure). Also `skipped_by_user` and `not_run`.
* **Before** every test that needs you, the tool says what is about to happen, what the device should show, and what to count (screens and confirmations are
  separate). **Immediately after that one operation** it asks for your observations, next to what it captured automatically (Trezor protocol button requests; Ledger
  exposes none). Automatic protocol prompts are **not** your physical presses. Answers `unknown` or blank are valid and never a failure. `s` skips a test (recorded as
  skipped), `q` stops the run (the report is still written). `--no-pause` shows the announcements without waiting; `--no-ask` disables all questions.
* **Nothing pointless is attempted:** on a Strict Trezor, tests on the nonstandard path are `not_executable (strict_mode…)` without asking you to confirm anything
  (add `--trezor-safety-workflow`); operations a backend cannot perform (full EIP-712 in the JS Trezor backend) are marked up front and never offered to you.
* **Selection and resume:** `--list` shows what a command would run; `--only id|group|prefix*,…` and `--skip …` select; `--resume reports/X.json` carries over `pass`/`unsupported`
  results from the same device and identical conditions (Ledger blind-signing state, Trezor safety level) and runs only what is missing; `--force` repeats everything. A v1 report
  is accepted (conditions are taken from its device block, its retroactive observations are dropped). Carried-over results are marked.

## Focused test for derivation spec v2 (eight components): `path8`

One derive and one `personal_sign` of a synthetic 32-byte digest per device on `m/44'/60'/0'/8888'/1'/0'/0'/0'` (the version-2 shape with the test slot `8888'`; **never a bunker authority**). The signature is verified locally against the derived address. Nothing else is repeated. Signing reveals that throw-away key's public key to this host.

| Device | Command (from `tests/hardware`) | Before you start | What to observe |
|---|---|---|---|
| Ledger | `npm run ledger:path8` | unlock, open the Ethereum app, Settings → **Blind signing: NOT enabled (OFF)**; the tool asks you to state the setting | **derive:** normally no screen (silent). **sign:** a *review/sign message* flow showing the 32 bytes as hex or escaped text: count the screens, note what is displayed, confirm once. Tell the tool if the device refused (e.g. blind-signing message) |
| Trezor | `npm run trezor:path8` | unlocked; if in Strict the tool explains and asks you to type `relax` for the **temporary** Prompt mode (device hold-to-confirm); restored afterwards (device confirm) | **hold-to-confirm** to enable (if Strict); **derive:** an "unknown derivation path"/path warning to confirm; **sign:** the path warning again, then the message (32 bytes, shown as hex) to confirm; at the end a confirm to restore Strict. Count each screen and press |

The tool announces each operation before it happens and asks for your observations immediately after it. Send the `.json` and `.txt` reports. Both runs were done on 2026-12-07 (Nano S with blind signing ON and OFF; Model T through the temporary Prompt workflow) and are in `docs/evidence/2026-12-07-path8/`. A mock run proves nothing about hardware; only reports stamped physical-device count.

## Earlier focused tests (historical)

These were the round that followed the first surveys. The readable-message tests (#1, #3) concern a design that was withdrawn (the account now signs a 32-byte hash, `docs/SIGNATURE_FORMAT.md`); they are kept because the suites still exist and their results are recorded in `docs/HARDWARE_COMPATIBILITY.md`. Derivation acceptance is established; do not repeat the surveys.

| # | Command (from `tests/hardware`) | Establishes | You will be asked to confirm/observe (approx.) |
|---|---|---|---|
| 1 | `npm run ledger:focus -- --model "Nano S" --app-version 1.16.0` with Ledger **blind signing OFF** | canonical readable message on a Ledger (readable? line breaks? screens?) incl. the 362-byte recovery message; `personal_sign` of text/binary and hashed EIP-712 with blind signing off | 7 signing confirmations (one per announced test) |
| 1b | only if #1 shows a failure: switch blind signing ON and `npm run ledger:focus -- --resume reports/<run #1>.json` | whether blind signing is the cause | same, only differing tests |
| 2 | Restart the Trezor (so it is in Strict), then `npm run trezor:transition` | the D6 Strict → temporary Prompt → Strict transition on hardware, restore verified by read-back and by the path being refused again | hold-to-confirm (enable), one path warning, one confirm (restore); asks consent first |
| 3 | `npm run trezor:focus` | canonical readable message on the Model T through the production JS stack (readable? line breaks? screens?) | consent + hold + restore (if Strict), 1 path warning for the derive, then per message: path warning + message confirm |
| 4 | `python3 python/trezor_diagnostics.py --suite focus --only 'sign.test.hardened.typed.*' --safety-workflow` (venv active) | full structured EIP-712 on the Model T: does it sign, and which fields are displayed | same workflow, 2 signings |

Tests 3 and 4 may be run with the Trezor left in Prompt mode (they then touch nothing); if it is in Strict they use the consent workflow and restore Strict.
Skim each `.txt` report before sending; send the `.json` and `.txt` files from `reports/`.

## Other runs

```bash
npm run ledger -- --suite standard        # broad survey (Ledger)
npm run trezor -- --suite standard        # broad survey (Trezor, Strict observed only)
npm run trezor:safety                     # short suite inside the temporary Prompt workflow
npm run browser                           # builds dist/index.html, serves http://localhost:8765 (WebHID/WebUSB need a secure context; localhost qualifies)
node bin/diagnostics.mjs <family> --list --suite focus
```

The browser page offers the same suites, `only`/`skip`, resume from a JSON report, the same announce/observe panel, and the Trezor workflow checkbox. It uses WebUSB directly (no popup, no vendor code).

### Temporary Prompt-mode workflow (explicit opt-in, Trezor)

1. Reads the effective level. **Already `PromptAlways`/`PromptTemporarily`: nothing is touched and nothing is restored** (your preference stays; for the transition test this means it cannot run, and it says how to get to Strict).
2. **Strict:** explains why and what else Prompt mode relaxes; you must type `relax`. Anything else changes nothing.
3. Sends `ApplySettings{safety_checks: PromptTemporarily}`; the device demands its own hold-to-confirm. Rejecting there changes nothing.
4. Reads the level back (does not trust the `Success`), runs the tests (each nonstandard-path operation then needs a physical confirmation).
5. Always attempts to restore `Strict` (also after failure/Ctrl-C; the device asks you to confirm), reads back, reports `restored: true/false` and the protocol button requests of each phase.
6. If restoring fails: unplug/replug the Trezor. Firmware source says temporary mode is a RAM cache entry, so a restart returns to Strict. A power-cycle after a disconnection during signing was observed to return a Trezor Model T to Strict in the maintainer's CLI run (`docs/evidence/2026-12-09-physical-cli-8903c29/`); other models and firmware are not covered.
It never requests `PromptAlways`, and never `PromptTemporarily` over `PromptAlways` (the firmware would silently overwrite a persisted `PromptAlways` with `Strict`).

## Layout

| Path | Purpose |
|---|---|
| `bin/preflight.mjs` | host preflight (toolchain, deps, local-compiler build, verification self-test); `bin/diagnostics.mjs` CLI; `bin/export-plan.mjs` plan export |
| `src/paths.mjs`, `src/plan.mjs` | path catalogue and test paths; suites (quick/standard/full/safety/focus/transition) |
| `src/runner.mjs`, `src/interact.mjs`, `src/report.mjs`, `src/errors.mjs` | transport-independent runner (Node and browser), announce/observe wording, reports, error and outcome classes |
| `src/messages.mjs` | synthetic messages, the withdrawn readable-message candidate (kept for the historical tests), local verification |
| `src/adapters/` | `ledger*.mjs`, `trezor-direct*.mjs`, `mock.mjs` |
| `python/` | python-trezor backend, `plan.json` (generated: `npm run gen:plan`; `npm test` fails if stale), stub tests |
| `../../packages/signer-trezor` | shared Trezor protocol/safety implementation (also used by the CLI and the browser extension) |
| `browser/`, `test/` | browser UI/bundler; mock, fake-device, workflow and bundle tests |

Python tests: `PYTHONPATH=<site-packages with eth-keys> python -m unittest -v test_diagnostics` inside `python/`.
