# Incremental physical retest (existing Ledger and Trezor accounts)

Status: most of the checks below (read-only commands without hardware, one-derivation rotation, added-key provenance, prepared addresses, rejection, disconnection, exposure resolution, expected-address list, independent recovery on the Trezor; the read-only, attempt-history and one-derivation rotation checks on the Ledger) were run physically by the maintainer on a Trezor Model T and a Ledger Nano S+ against the CLI revision recorded in `docs/evidence/2026-12-09-physical-cli-8903c29/` `[device]`. That evidence does not mention step 2 (explicit re-derivation) or step 7 (externally set Prompt mode), covers the CLI at that revision only, and says nothing about the browser extension or later code. The procedure is kept so that a targeted retest can be repeated after later changes; the closing addendum (`keys verify`) has **not** been run on hardware `[none]`. See `docs/HARDWARE_COMPATIBILITY.md` for the evidence table.

Purpose: check **only what changed** after the maintainer's first physical run (an earlier private development snapshot): hardware-free read-only commands, one derivation per ordinary operation, early Strict restoration, correct provenance of an added key, prepared addresses, per-attempt signing history, clean Trezor disconnect teardown. Nothing here resets the dev chain, regenerates a wallet or changes the derivation; your state directories `.bunker-dev/ledger` and `.bunker-dev/trezor` and their journals are used as they are. Run Ledger first, then Trezor.

**Read each step's block before you run its commands.** Every step has: *Device*, *Expect*, *Stop if*, then the commands. Interaction counts are what the CLI prints (`[device summary for this command: N address derivation(s), M signature request(s)]`); on a Trezor each derivation additionally shows one unknown-path confirmation, as you observed, and the signature shows the path warning and the message screen. Report any count or screen that differs; do not guess. Results count as `[device]` evidence only when you have run the step yourself on the device.

## 0. Update (no device)
**Expect:** `npm ci` succeeds (the lockfile overrides `node-fetch`'s old `whatwg-url`, which avoids the Node `DEP0040 punycode` warning). `npm run build` finishes without errors. **Stop if** the build fails.
```bash
git pull   # or unpack the source archive
npm ci --include=dev && npm run build
source tests/wallet/hw-env.sh ledger        # later: trezor (a new terminal, or run it again)
```

## 1. Read-only commands without the hardware
**Device:** **unplug it** (and for Ledger close the app). **Expect:** no prompt of any kind; every command ends immediately; no `device summary` line; `mode: READ-ONLY, no hardware contacted`; the active normal key (Ledger index 10, Trezor index 7) and the active emergency key (index 2) listed `ACTIVE` with `[association: locally recorded, NOT re-verified now]` or `taken from the journal`; exposure notes; no unresolved exposure. Keys that commands from before this change set authorised with `keys add` were not recorded locally, so they may appear as `ACTIVE <address> [NO derivation path known locally …]`: that is correct and expected, not an error (step 2 resolves it). **Stop if** any command asks for the device or fails with a device error.
```bash
bunker keys list
bunker keys list --verbose
bunker status
bunker ops
```

## 2. Explicit re-derivation (device needed)
**Device:** plug in, unlock; Ledger: open the Ethereum app; Trezor: type `relax` when asked and hold-to-confirm; passphrase as usual. **Expect:** the summary prints N derivations and **0** signature requests (N is about the number of keys ever used plus up to 4 untouched indices per role (the default `--scan-gap 4`); write N down). Trezor: N unknown-path confirmations, then `restored to Strict (read back from the device)`. Every line says `[association: re-derived on the device just now]`; **no `MISMATCH`**; keys that had no path now have one. Afterwards check on the Trezor: `trezorctl get-features | grep -i safety_checks` must say Strict. **Stop if** `MISMATCH` appears (wrong passphrase/device/seed or a damaged record): do not continue and report the output to the maintainer.
```bash
bunker keys list --rederive
trezorctl get-features | grep -i safety_checks      # Trezor only
```
**Then unplug again and run `bunker keys list`:** the keys are now listed with their paths, still without the device.

## 3. Ordinary operation: one derivation, one signature
**Device:** plug in. **Expect (before you approve anything):** review lines `signing key … [address from a local record, not re-derived now: the signature must recover to it, or nothing is submitted]` and `REPLACEMENT KEY … [derived live on the device in this command]`. Ledger: the message on the device is rendered according to your Ethereum app version (current apps: `0x…` hexadecimal; if you see ASCII mixed with `\x..` escapes, **reject and update the Ethereum app**; write down model, app version and what you saw). Trezor: one unknown-path confirmation for the derivation, then the path warning and the message screen for the signature. Compare the message with `userOpHash`, then approve. **After approving, expect in this order:** `signed: 0x… (persisted before submission)`; Trezor: `Trezor safety checks restored to Strict (read back from the device)`; `[device summary … 1 address derivation(s), 1 signature request(s)]`; and only **then** `submission attempted → ACCEPTED by the bundler` and `INCLUDED`. **Stop if** the summary says 2 derivations, or Trezor restoration is printed after `ACCEPTED`/`handleOps sent`. Trezor: run `trezorctl get-features | grep -i safety_checks` right away: Strict.
```bash
bunker rotate
```

## 4. Added key: correct provenance
**Expect:** the review line `SECURITY: addKeys` shows the new address and path with `[derived live on the device in this command: role 1, normal]`; it must **not** show `EXTERNALLY SUPPLIED` and there must be no `not controlled by this wallet` warning. Summary: **2 derivations, 1 signature request**. Trezor: two unknown-path confirmations, then the signature screens. Approve after comparing the hash. `INCLUDED`.
```bash
bunker keys add --key next
bunker keys list           # unplugged is fine: the added key is now recorded locally with its path
```

## 5. Prepared addresses (public addresses only)
**Expect:** one session; summary **4 derivations (1 identity anchor + 3), 0 signature requests**; Trezor: 4 unknown-path confirmations, no signature screen; restoration confirmed. The output says the addresses are not reserved, not authorised and not evidence, and that they are stored together in the config (privacy). `keys list --verbose` (device unplugged) lists them as prepared. The next ordinary operation still derives its replacement **live**: summary **1 derivation, 1 signature**, and its replacement path equals the first prepared normal path (the prepared one is not reserved and does not block it). **Stop if** a signature is requested during `prederive`.
```bash
bunker keys prederive --count 3
bunker keys list --verbose
bunker rotate
bunker keys prederive --clear              # removes them again (no device)
```

## 6. Signing-attempt history: reject, retry, disconnect, rotate
**6a. Device:** at the message screen **reject**. **Expect:** `signing was refused by the device: no signature was produced`; Trezor: restoration confirmed; summary 1/1. `bunker ops` hides it by default.
```bash
bunker rotate
```
**6b. Device:** run again; when the terminal prints `>>> SIGNATURE REQUEST #1` and the message is on the screen, **unplug the cable** (do not press anything). **Expect:** `signing failed with an UNKNOWN outcome`, `POSSIBLY EXPOSED`, `nothing to resubmit`; Trezor: a warning that Strict could not be restored because the device was disconnected, with replug advice. There must be **no** `Session background error TypeError` and **no** punycode warning. Replug (Ledger: reopen the app). Trezor: after replug `trezorctl get-features | grep -i safety_checks` must say Strict.
```bash
bunker rotate
```
**6c. No device needed. Expect:** if the retry has the same `userOpHash` as the rejected attempt (as on your devices), **one** operation with `signing attempt #1 … REJECTED on the device` and `signing attempt #2 … FAILED with an unknown outcome`; the concise `bunker ops` shows `signing_unresolved` and `2 signing attempts for this operation`. If the hashes differ, two operations each with its own attempt.
```bash
bunker ops
bunker ops --verbose
```
**6d. Device:** approve this time. **Expect:** the warning that the key has an unresolved operation, the usual flow, `INCLUDED`. Then reconcile until the old key shows `RETIREMENT CONFIRMED (depth …)`; `ops --verbose` shows the old operation as `void_signer_retired` **and still lists both attempts** (rejection and unknown outcome).
```bash
bunker rotate
bunker reconcile
bunker ops --verbose
```

**6e. Refusal wording (optional, needs no new device action).** After 6a, `bunker ops --verbose` for the rejected operation must say `REJECTED on the device`; the CLI message for a refusal that follows an **uncertain** attempt of the same operation (only possible if the identical operation is prepared again) would say `does NOT resolve an EARLIER attempt`. You cannot normally produce that case from the CLI (the reservation of the uncertain attempt makes the retry a different operation), so it is covered by automated tests only.

## 7. Trezor only: an externally set Prompt mode is left alone
**Device:** `trezorctl set safety-checks prompt` asks for a confirmation on the device. **Expect:** the wallet prints `[trezor safety] already_relaxed`, does **not** ask you to type `relax`, does not change the setting and does not restore anything; afterwards `trezorctl get-features | grep -i safety_checks` still reports the Prompt level you set. Then restore it yourself and verify. Do not use `--always`.
```bash
trezorctl set safety-checks prompt
bunker rotate
trezorctl get-features | grep -i safety_checks      # still Prompt: the wallet did not touch it
trezorctl set safety-checks strict
trezorctl get-features | grep -i safety_checks      # Strict
```

## 8. Independent recovery releases the device early (only if you repeat a recovery)
Not required for this retest. If you run `bunker-recover retire …` again on a spare account: **Expect** the line `signed: 0x… (persisted in …/journal.jsonl before submission)`, then (Trezor) `restored to Strict (read back from the device)` and the device summary, and only then `handleOps sent`.

## 9. Expected-address list for the independent verifier (no wallet database; Ledger then Trezor)
**Device:** plug in; Ledger: Ethereum app open; Trezor: `relax` + hold-to-confirm, one unknown-path confirmation per derivation. **Expect:** the tool derives **count + 1** public addresses for `--role normal --from 0` (16 + 1 = 17 in the example: key 0 of the emergency role is also derived to compute the account; `--role both` derives 2 × count), signs nothing, prints the PRIVACY note, writes the file, restores Strict (Trezor) before it finishes. The file contains no signature, xpub or key. **Stop if** a signature request appears or `--account` is reported as different from the computed account (different seed/passphrase/factory). Then run the verifier on an operation you exported with `bunker rotate --export op.json` (answer `no` at the signing prompt: nothing is signed): **Expect** `replacement list   matches entry role 1 (normal) key N` and the sentence that a match does not prove the list authentic; with a hand-edited account or a removed entry **Expect** a blocking `list REJECTED` / `NOT IN the supplied list` and exit status 2.
```bash
BUNKER_HOME=/nonexistent bunker-recover export-addresses --rpc $RPC --chain-id $CHAIN_ID --factory $FACTORY --family 0 --index 0 --signer $HW_SIGNER --role normal --from 0 --count 16 --out $BUNKER_HOME/../expected-$HW_SIGNER.json
bunker rotate --export $BUNKER_HOME/op-list.json      # type no at the signing prompt
bunker-verify $BUNKER_HOME/op-list.json --chain-id $CHAIN_ID --expected-list $BUNKER_HOME/../expected-$HW_SIGNER.json
```

## What to send back
For each device and step: the terminal output (it contains no seed, key or xpub), the device summary lines, the Ledger model/firmware/Ethereum-app version, the Trezor firmware, and anything that differed from *Expect* (counts, screens, order of lines). Independent recovery, deployment and the other paths you already ran are not part of this retest.

## Addendum 2026-12-09: targeted check for `keys verify` (not yet run on hardware `[none]`)
After an independent recovery, hardware-free reconciliation shows the new emergency authority as active with an unknown derivation path. To tie it to the device with **one derivation and no signature**: `bunker keys verify --role emergency --key N` (N = the index you recovered to). **Expect:** one derivation prompt (and, for a Trezor, the usual one-time relaxation consent and restoration), **no signature request**, `derived on the device now: 0x… (1 derivation, 0 signatures)`, `on-chain state: 1 (ACTIVE on this account)`, `verified: …` and the association recorded as a live derivation; a following `bunker keys list` (no hardware) shows that key with its path. **Stop if** a signature is requested, or the derived address differs from the active key (do not authorise anything until explained).
