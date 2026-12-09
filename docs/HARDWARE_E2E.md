# Physical end-to-end test of the CLI on the local dev chain

**Status.** The maintainer ran this procedure on a **Ledger Nano S+** and on a **Trezor Model T** `[device]` (user-performed physical evidence, recorded in `docs/evidence/2026-12-09-physical-ledger-trezor/`; those first runs used an earlier private development snapshot, and the Ledger run partly older wording). A later physical regression of the CLI (one derivation per ordinary operation, hardware-free read-only commands, early Strict restoration, prepared addresses, per-attempt history; `docs/evidence/2026-12-09-physical-cli-8903c29/`, procedure `docs/HARDWARE_RETEST.md`) passed on the Trezor and, for the checks listed there, on the Ledger `[device]`. Code changed after that revision is `[auto]` only. **Do the software test first (`docs/SOFTWARE_E2E.md`)**; this procedure covers only the device-specific integration. The commands below were executed exactly as written by `tests/wallet/rehearse-doc.mjs` with the *software test signer* substituted for the device (see "Rehearsal" at the end). That proves the instructions, funding and expected terminal output; it proves nothing about a device.

Everything runs on a **local dev chain** (geth `--dev` + Rundler in docker). **No real funds.** The dev funder key is a public well-known key. Never reuse any key or address from this test elsewhere.

Run the whole procedure **once per device: Ledger first, then Trezor Model T.** Each device gets its own state directory (`.bunker-dev/ledger`, `.bunker-dev/trezor`), chosen by the argument of `hw-env.sh`.

| Part | Repeat for the second device? |
|---|---|
| **A. Setup once** (build, chain, contracts) | **No.** Reuse the same chain and contracts. (If you restarted the chain, repeat A3.) |
| **B. Per-device setup** (state dir, init, submission EOA, deploy, funding) | **Yes**, with `trezor` instead of `ledger` in step B1. |
| **C. Tests** (bundler send, direct send, add key, reject, disconnect, resolve) | **Yes.** |
| **D. Optional verifier check** | Yes if you did it the first time. |

Terminal transcripts contain only dev-chain addresses and hashes. The CLI never prints seeds, private keys or xpubs, and never prints a complete signed operation. (A signed operation is written to disk only by `bunker export HASH --with-signature`, which this procedure does not use.)

## Prerequisites
node ≥ 20, npm, docker, Foundry (`forge`), git checkout of this repository, the device with its normal PIN/passphrase setup. **Ledger:** unlock, open the **Ethereum** app (blind signing may stay OFF). **Trezor:** unlock; it may be in Strict mode: the CLI will explain a temporary switch to Prompt mode and ask you to type `relax` (it is restored at the end of every command; see "Trezor safety checks" below).

## A. Setup once
Shared with the software test: **`docs/DEV_ENVIRONMENT.md` E1–E4** (prerequisites, build, start the dev chain, deploy the contracts). Reuse the same chain and contracts for both devices. If you already did the software test, the chain and contracts are already there: check with `node tests/wallet/dev-tools.mjs chain` and skip to B.

<!-- run {"id":"A1b","expect":["Compiler run successful|No files changed|Nothing to compile"]} -->
```bash
npm run build
(cd contracts && forge build)
```

<!-- run {"id":"A2","skip":"the dev chain is already running in this rehearsal; env:up would recreate it"} -->
```bash
(cd tests/bundler && npm run env:up)       # pulls pinned docker images, starts geth (8545) and Rundler (3000)
```

<!-- run {"id":"A3","expect":["MATCH","\"factory\": \"0x[0-9a-fA-F]{40}\"","savedTo"]} -->
```bash
bash tests/wallet/dev-setup.sh             # CREATE2 deployment of the current contracts + test assets; records .bunker-dev/factory.txt
```

## B. Per-device setup (repeat with `trezor` for the second device)

<!-- run {"id":"B1","expect":["signer=software","factory=0x"]} -->
```bash
source tests/wallet/hw-env.sh ledger       # or: trezor.  Keep using THIS terminal; in a new terminal run this line again.
```

<!-- run {"id":"B2","expect":["configuration written","m/44'/60'/0'/9999'/1337'"]} -->
```bash
bunker init --rpc $RPC --chain-id $CHAIN_ID --schedule prague --factory $FACTORY \
  --bundler $BUNDLER --priority-fee-gwei 1 --finality-depth 1 --signer $HW_SIGNER
```
Prague is the gas schedule of this dev chain. `--finality-depth 1` is a **confirmation-depth heuristic** (this dev chain has no finality); the CLI labels it as such.

<!-- run {"id":"B3","expect":["submission EOA 0x","NO authority"]} -->
```bash
bunker eoa create --unattended-plaintext   # a random software key that only pays outer gas; unencrypted file: dev chain only
```

<!-- run {"id":"B4","expect":["sent 1 ETH to"]} -->
```bash
devtools fund "$(bunker eoa address)" 1    # funds the submission EOA (it pays for direct submission)
```

<!-- run {"id":"B5","expect":["rotating key  0x","emergency key 0x","both keys read back as active","device summary for this command: 2 address derivation"]} -->
```bash
bunker deploy                              # type yes when asked
```
**Device:** two address derivations, no signature. Expect the line `[device summary for this command: 2 address derivation(s), 0 signature request(s)]`.
*Ledger:* nothing on the screen (derivation is silent, as in the path8 test).
*Trezor:* if in Strict mode you first type `relax` in the terminal and **hold-to-confirm** the temporary Prompt mode on the device. Then each derivation shows an **unknown derivation path warning with the path**; it must read `m/44'/60'/0'/9999'/1337'/0'/1'/0'` (rotating key) and then `…/0'/0'/0'` (emergency key). Confirm those; if a path looks different, reject and stop. At the end the device asks one confirmation to restore Strict.

<!-- run {"id":"B6","expect":["sent 0.01 ETH to"]} -->
```bash
devtools fund "$(bunker account)" 0.01     # the ACCOUNT's own balance: spendable ETH for application transfers
```
The EntryPoint deposit (next step) pays for gas; it is **not** spendable by the account's calls. The account needs its own balance for the 0.0001 ETH transfers below.

<!-- run {"id":"B7","expect":["deposited in"]} -->
```bash
bunker deposit --amount 0.5                # EOA -> the account's EntryPoint deposit (pays UserOperation gas); type yes
```

<!-- run {"id":"B8","expect":["ACTIVE","EntryPoint deposit 0.5","native balance 0.01"]} -->
```bash
bunker status
```
Expect two ACTIVE keys (rotating `…/1'/0'`, emergency `…/0'/0'`), deposit 0.5, native balance 0.01, and `Key exposure (four different situations): none recorded`.

## C. Tests

In every test the review printed before the device prompt contains `userOpHash 0x…`, the **replacement key** (security-critical) and the calls. **The device shows only a 32-byte hash**, never the operation: that hash *is* the `userOpHash` line. In the earlier path8 test the device displayed such a 32-byte message as hex over **6 screens on the Ledger Nano S (blind signing ON; 7 with it OFF; a different model from the Nano S+ used for the end-to-end runs)** and **3 screens on the Trezor Model T**. Compare the hex on the device with the `userOpHash` line (a leading `0x` may or may not be shown, and it may be split over screens). If it does not match, **reject**.

**How the message is rendered depends on the device model and its Ethereum app version; do not assume hexadecimal.** On a Ledger Nano S+ the maintainer saw the raw 32-byte message as a mixture of literal ASCII characters and escaped bytes such as `\xf7` with Ethereum app 1.10.3 (impossible to compare reliably), and as a proper `0x…` hexadecimal string after updating to Ethereum app 1.24.0. If the message cannot be read as hexadecimal, **reject on the device and update the Ethereum app** (Ledger Live / Ledger Wallet); do not approve something you cannot compare. The signed bytes are the same on every version; the wallet does not introduce another signature format to suit an older display.

### C1. Send through the bundler (also: optional independent check, D)

<!-- run {"id":"C1","expect":["REPLACEMENT KEY","m/44'/60'/0'/9999'/1337'/0'/1'/1'","direct submission: READY","unsigned operation written","SIGNATURE REQUEST #1","signed: 0x","ACCEPTED by the bundler","INCLUDED","application execution: SUCCEEDED","device summary for this command: 1 address derivation\\(s\\), 1 signature request"],"notExpect":["handleOps sent"]} -->
```bash
bunker send --to $SINK --value 0.0001 --export $BUNKER_HOME/op-c1.json     # type yes at the prompt, then use the device
```
**Before you type `yes`** you may run the independent verifier (step D) in a second terminal on `$BUNKER_HOME/op-c1.json`.
**Device:** the CLI ends with `[device summary for this command: 1 address derivation(s), 1 signature request(s)]` (it was 2 derivations before: the probe of the next index and the replacement were the same path derived twice). The one derivation is the replacement `…/1'/1'`, **always derived live on the device**; the signing key `…/1'/0'` comes from the wallet's own record, must be ACTIVE on-chain, and the returned signature must recover to it or nothing is submitted. A derivation is **not a signature** (Ledger: silent; Trezor: one unknown-path warning, showing that path). The single signature request prints `>>> SIGNATURE REQUEST #1 (…path…)`; then the device shows the 32-byte message: compare it with `userOpHash` and confirm. *Trezor:* the summary line and `Trezor safety checks restored to Strict (read back from the device)` appear right after the signature, **before** `ACCEPTED by the bundler`.
**Expected terminal:** review with `REPLACEMENT KEY … …/1'/1'`; `direct submission: READY` (the fallback was checked *before* you signed); `signed: 0x…`; `accepted by the bundler`; `INCLUDED … execution succeeded`; `signing key: RETIRED`; retirement `CONFIRMED (… depth HEURISTIC …)` or `OBSERVED … NOT finalized` (the latter is normal immediately after inclusion; `bunker reconcile` later upgrades it).

### C2. Send directly, with the bundler stopped (proves the direct path does not depend on it)

<!-- run {"id":"C2a","expect":["bunker-rundler"]} -->
```bash
docker stop bunker-rundler                 # the bundler is now DOWN
```

<!-- run {"id":"C2b","expect":["direct submission: READY","SIGNATURE REQUEST #1","handleOps sent by the submission EOA","INCLUDED","application execution: SUCCEEDED","1 address derivation\\(s\\), 1 signature request"],"notExpect":["ACCEPTED by the bundler"]} -->
```bash
bunker send --to $SINK --value 0.0001 --via direct      # type yes, use the device
```

<!-- run {"id":"C2c","expect":["bunker-rundler"]} -->
```bash
docker start bunker-rundler                # bring the bundler back
```
**Device:** same as C1 (summary `1 address derivation(s), 1 signature request(s)`; the key is now `…/1'/1'` and the replacement `…/1'/2'`).
**Expected terminal:** `direct submission: READY`, **no** `ACCEPTED by the bundler`, `handleOps sent by the submission EOA: 0x…`, `INCLUDED`. (The bundler is down, so a silent dependency on it would fail.)

### C3. Authorise an additional key

<!-- run {"id":"C3","expect":["SECURITY: addKeys","not controlled|REPLACEMENT KEY","INCLUDED","application execution: SUCCEEDED","2 address derivation\\(s\\), 1 signature request","derived live on the device in this command"],"notExpect":["EXTERNALLY SUPPLIED","not controlled by this wallet"]} -->
```bash
bunker keys add --key next                 # type yes, use the device
```
**Device:** summary `2 address derivation(s), 1 signature request(s)` (the replacement and the key being authorised, both derived live). The review labels the new key `[derived live on the device in this command: role 1, normal]`; it must **not** say `EXTERNALLY SUPPLIED` or `not controlled by this wallet` (that was a defect in an earlier revision, since fixed: the key was derived in the same command but not passed to the review). The signature request is the same kind of 32-byte message. **What it represents:** an operation that rotates the signing key *and* calls `addKeys` on the account to authorise one more rotating key (`SECURITY: addKeys` line in the review, with the new address and path). The device cannot show that; the review and (optionally) the verifier do.

### C4. Definitive rejection on the device

<!-- run {"id":"C4","fault":"reject","expect":["SIGNATURE REQUEST #1","no signature was produced"],"notExpect":["UNKNOWN outcome"]} -->
```bash
bunker send --to $SINK --value 0.0001      # type yes; when the device shows the message, PRESS REJECT / CANCEL on the device
```
<!-- run {"id":"C4b","expect":["Key exposure","none recorded|RETIREMENT"],"notExpect":["POSSIBLY EXPOSED"]} -->
```bash
bunker ops
```
**Expected:** the CLI prints `signing was refused by the device: no signature was produced` (the operation is recorded as `signing_rejected` and the replacement-key reservation is released). `bunker ops` shows **no** possibly-exposed key (an explicit refusal proves that no signature exists). *Ledger:* the reject screen. *Trezor:* the cancel button on the message screen.

### C5. Device disconnection during signing (unknown outcome)

<!-- run {"id":"C5","fault":"disconnect","exit":"nonzero","expect":["SIGNATURE REQUEST #1","UNKNOWN outcome","POSSIBLY EXPOSED","nothing to resubmit","1 address derivation\\(s\\), 1 signature request"]} -->
```bash
bunker send --to $SINK --value 0.0001      # type yes.
```
**When to unplug:** wait until the terminal prints `>>> SIGNATURE REQUEST #1` and the device is showing the 32-byte message. **Unplug the USB cable now, before pressing anything on the device.** (Do not confirm.)
**Expected terminal:** an error and `signing failed with an UNKNOWN outcome (…). It is not known whether a signature was produced. Key 0x… is recorded as POSSIBLY EXPOSED (a signing was attempted) … nothing to resubmit` (the journal holds no signature, so the CLI does **not** suggest `bunker submit`). *Trezor only:* a warning that the safety checks were **not confirmed restored** (the device is gone, so the wallet cannot restore them explicitly), with advice to replug (the temporary Prompt mode is held in RAM and is cleared when the device restarts, which unplugging does). There must be **no** `Session background error TypeError …` and no punycode deprecation warning. Replug the device (Ledger: reopen the Ethereum app).
**Why this is the conservative result:** a transport failure cannot prove that no signature was produced (a signature might have been generated just before the cable came out), so the key is treated as **possibly exposed**.

<!-- run {"id":"C5b","expect":["POSSIBLY EXPOSED","signing_unresolved","UNRESOLVED operations"]} -->
```bash
bunker ops
```
**Expected:** a section `POSSIBLY EXPOSED, still active` listing the rotating key, and one operation with status `signing_unresolved`.

### C6. Resolve the uncertain exposure (safe workflow)

The key *may* have signed something, so retire it: the normal workflow is a **prepared rotation of that same key** (the replacement comes from a higher, never-used index; the unresolved operation's reserved replacement is not reused). Emergency recovery with the emergency key is only needed if the key is believed *compromised*; it is not exercised here.

<!-- run {"id":"C6","expect":["WARNING: key 0x[0-9a-fA-F]{40} has \\d+ unresolved operation","REPLACEMENT KEY","SIGNATURE REQUEST #1","INCLUDED","application execution: SUCCEEDED"]} -->
```bash
bunker rotate                              # type yes, use the device (one signature)
```
**Expected:** a warning that the key already has an unresolved signing attempt; then the usual flow and `INCLUDED`.

<!-- run {"id":"C6b","expect":["RETIREMENT CONFIRMED","void_signer_retired"],"notExpect":["POSSIBLY EXPOSED"]} -->
```bash
bunker reconcile && bunker ops
```
**Expected:** the old key moves to `RETIREMENT CONFIRMED (depth …)`; on a real chain it would first show `RETIREMENT OBSERVED, NOT FINALIZED` until the chain finalizes. The disconnected operation shows `void_signer_retired` (its signer can no longer authenticate), and the unresolved list is empty.

## D. Optional: check the operation independently (offline, no upload)

<!-- run {"id":"D1","expect":["canonical userOpHash","handed to personal_sign","EIP-191 digest","recovered signer","AGREE","REPLACEMENT SIGNING KEY"]} -->
```bash
bunker-verify $BUNKER_HOME/op-c1.json --chain-id $CHAIN_ID     # the CLI printed the full command with --expected-signer/--expected-next
```
The verifier needs no network and does not send the operation anywhere. Compare: **(a)** `canonical userOpHash` equals the CLI's `userOpHash`; **(b)** `message handed to personal_sign` is what the **device shows** (the same 32 bytes); **(c)** the EIP-191 digest is what is actually signed. For the replacement key the CLI prints `--expected-next <address>`: **obtain that address independently** (for example the address shown for `…/1'/1'` by the first device run) — if you just reuse the CLI's own output the check proves only internal consistency.
The same check offline in a browser: `npm run build:html -w @bunker/verifier`, open `packages/verifier/dist/verifier.html` (file:// is fine; the page's Content-Security-Policy forbids all network access), paste the contents of `op-c1.json`, enter chain id 1337. That page was tested in a real Chromium (see `docs/VERIFIER.md`). The exported file contains **no signature**; do not upload operations (signed or not) to any online service as part of this test.

## What this test does not show
Protection against a compromised host (the device shows a hash, not the operation), behaviour on a real network, finality (this chain has none; the depth heuristic is labelled), other models/firmware, the browser extension (see `docs/HARDWARE_COMPATIBILITY.md` for the separate browser runs). Independent emergency recovery with hardware is not part of this procedure (see `docs/RECOVERY.md`).

## Trezor safety checks
The device is released, and Strict restored with a read-back, **right after the last hardware interaction** (the signature, already persisted), not after submission and confirmation. Optional manual workflow instead of the wallet's temporary relaxation: `trezorctl set safety-checks prompt`, run a series of operations (the wallet then reports `already_relaxed` and changes and restores nothing), then `trezorctl set safety-checks strict` and `trezorctl get-features | grep -i safety_checks`. Do not use `--always` and do not leave Prompt mode on. Details: `docs/ADDRESS_RECORDS.md` §7.

The CLI changes the safety-check level only after you type `relax` and confirm on the device, never to PromptAlways, only when the level is Strict, and restores it at the end of every command (read back from the device). If restoration cannot be confirmed (disconnection, error) the CLI prints a warning and instructions: unplug and replug the device (the temporary mode lives in RAM) and check Settings > Safety checks in Trezor Suite. A pre-existing Prompt setting is left exactly as you had it.

## Read-only commands, prepared addresses, incremental retest
`bunker keys list`, `status`, `ops`, `reconcile` need **no hardware** (authoritative key states, associations from local records, labelled as such); `keys list --rederive` is the explicit way to re-verify on the device; `keys prederive` prepares public addresses in advance. See `docs/ADDRESS_RECORDS.md`. **Incremental physical retest of exactly these changes against the existing Ledger and Trezor accounts: `docs/HARDWARE_RETEST.md`.**

## Rehearsal
`node tests/wallet/rehearse-doc.mjs` runs every block above (except those marked as skipped, with the reason) with `ledger|trezor` replaced by `software`, `BUNKER_TEST_FAULT=reject|disconnect` for C4/C5, and checks the expected output shown. Latest transcript: `docs/evidence/2026-12-08-hw-procedure-rehearsal/` (software signer; **no device was involved**).
