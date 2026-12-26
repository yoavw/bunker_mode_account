# Interactive software-signer test of the CLI (local dev chain, disposable mnemonic)

You run this yourself, **one step at a time**, and look at the reviews, status displays and results. It exercises the actual `bunker` CLI, the standalone verifier and the recovery CLI (usable without the wallet database, but built on the wallet libraries: not code-independent) with a **software signer** whose seed is a freshly generated **disposable** mnemonic. No hardware, no real funds, no production network.
The hardware procedure (`HARDWARE_E2E.md`) comes afterwards and covers only device-specific integration; everything account-management related is exercised here.

`tests/wallet/rehearse-doc.mjs` runs every command of this document literally (a different profile and mnemonic) as an *additional* check that the instructions work as written. It is not a substitute for doing the test yourself.

## 0. Ground rules
* **Run every command from the repository root** unless a step says otherwise.
* Use **one terminal** for the whole test. Shell variables set by steps (`HASH`, `KEYA`, …) live in that terminal. **Resume in a new terminal:** `cd` to the repository root, run `source tests/wallet/sw-env.sh interactive` (step 2), and re-obtain a variable only if a later step needs it: `HASH=$(lasthash)` gives the most recent operation; `bunker ops` lists all of them.
* **The mnemonic** is generated once (step 2) into `.bunker-dev/sw-interactive.mnemonic` (mode 0600). `sw-env.sh` reads it into the environment variable `BUNKER_TEST_MNEMONIC` of the current shell only. It is **never printed** by any command here; do not `cat` that file, do not paste it into any transcript you share. The wallet state (`.bunker-dev/sw-interactive/`) is separate from the mnemonic: resetting the wallet keeps the mnemonic.
* **Never use a real seed.** The software signer is refused by the CLI on any chain id except local dev chains (1337, 31337, 1338), needs `BUNKER_INSECURE_SOFTWARE_SEED=1` (set by `sw-env.sh`), and the file/profile are named "disposable". Do not put a hardware wallet's mnemonic anywhere in this procedure.
* State directories are separate per purpose: `.bunker-dev/sw-interactive` (this test), `.bunker-dev/sw-rehearsal` (the automated rehearsal of this document), `.bunker-dev/ledger` / `.bunker-dev/trezor` (hardware), plus the throw-away directories of the automated test suites.
* At prompts the CLI asks you to **type `yes`**. Prompts appear *after* the review; read the review first.

## 1. Environment (shared steps in `DEV_ENVIRONMENT.md`)
Do **E1–E4** of `docs/DEV_ENVIRONMENT.md`: prerequisites, build, start geth + Rundler (and install the CREATE2 deployer), deploy the current implementation + factory + test assets. Use E5 there for stop / restart / reset. After that, check:

<!-- run {"id":"S1","expect":["factory 0x90f30dce29975014AB1D548ebA1f4823B12f1B90: code present"]} -->
```bash
node tests/wallet/dev-tools.mjs chain
```

## 2. Disposable mnemonic and shell environment

<!-- run {"id":"S2a","expect":["disposable mnemonic","not printed|kept"],"notExpect":["[a-z]+ [a-z]+ [a-z]+ [a-z]+ [a-z]+ [a-z]+ [a-z]+ [a-z]+ [a-z]+ [a-z]+ [a-z]+ [a-z]+$"]} -->
```bash
node tests/wallet/gen-mnemonic.mjs         # first time: creates the mnemonic; later runs keep it
```

<!-- run {"id":"S2b","expect":["profile=\\w+","mnemonic=present","factory=0x90f30dce"]} -->
```bash
source tests/wallet/sw-env.sh interactive              # run this in every terminal you use for the test
```
It defines `bunker`, `bunker-verify`, `bunker-recover`, `devtools`, `lasthash`, `keyaddr`, `sw-reset-state` and the variables `RPC BUNDLER CHAIN_ID FACTORY REVERTER TOKEN NFT MULTI SINK ACCOUNT EOA`. It changes nothing on disk.

## 3. Wallet setup

<!-- run {"id":"S3a","expect":["configuration written","m/44'/60'/0'/9999'/1337'"]} -->
```bash
bunker init --rpc $RPC --chain-id $CHAIN_ID --schedule prague --factory $FACTORY \
  --bundler $BUNDLER --priority-fee-gwei 1 --finality-depth 1 --signer software
```
`--schedule prague` is the dev chain's gas schedule (required, no default). `--finality-depth 1` is a **confirmation-depth heuristic** because this chain has no finality; the CLI labels it that way everywhere. `init` also records the chain's early-block hash (protection against stale state after a reset).

<!-- run {"id":"S3b","expect":["submission EOA 0x","NO authority"]} -->
```bash
bunker eoa create --unattended-plaintext   # random independent key that only pays outer gas; unencrypted file: dev chain only
```

<!-- run {"id":"S3c","expect":["sent 1 ETH to"]} -->
```bash
devtools fund "$(bunker eoa address)" 1    # fund the submission EOA (it pays the outer transactions of direct submission)
```

<!-- run {"id":"S3d","expect":["rotating key  0x","emergency key 0x","both keys read back as active"]} -->
```bash
bunker deploy                              # type yes
```
Derives the first normal ("rotating", role 1) and emergency (role 0) keys from the mnemonic, creates the account through the factory (paid by the submission EOA) and reads both keys back as ACTIVE.

<!-- run {"id":"S3e","expect":["account=0x[0-9a-fA-F]{40}"]} -->
```bash
source tests/wallet/sw-env.sh interactive              # re-run so $ACCOUNT and $EOA are set now that they exist
echo "account=$ACCOUNT  submission EOA=$EOA"
```

<!-- run {"id":"S3f","expect":["sent 0.05 ETH to"]} -->
```bash
devtools fund $ACCOUNT 0.05                # the ACCOUNT's own spendable ETH (for the value transfers below)
```
<!-- run {"id":"S3g","expect":["deposited in"]} -->
```bash
bunker deposit --amount 0.5                # EOA -> the account's EntryPoint deposit; it pays UserOperation gas and is NOT spendable by calls; type yes
```
<!-- run {"id":"S3h","expect":["native balance \\(spendable by its calls\\) 0.05","EntryPoint deposit \\(pays UserOperation gas\\) 0.5"]} -->
```bash
devtools balances $ACCOUNT $EOA            # read straight from the chain
```

## 4. Basic status

<!-- run {"id":"S4","expect":["normal +key m/44'/60'/0'/9999'/1337'/0'/1'/0' +0x[0-9a-fA-F]{40} +ACTIVE","EMERGENCY key m/44'/60'/0'/9999'/1337'/0'/0'/0' +0x[0-9a-fA-F]{40} +ACTIVE","EntryPoint deposit 0.5","none recorded"]} -->
```bash
bunker status
```
Expect: the account deployed; one ACTIVE **normal** key (`…/1'/0'`) and one ACTIVE **EMERGENCY** key (`…/0'/0'`); deposit 0.5; native balance 0.05; `Key exposure … none recorded`.

<!-- run {"id":"S4b","expect":["1 active normal key\\(s\\) and 1 active emergency key\\(s\\)","READ-ONLY, no hardware contacted"]} -->
```bash
bunker keys list                           # read-only: no signer is contacted; states are authoritative keys() reads, path/address associations are local records (labelled)
```
**Independent on-chain confirmation** (a plain RPC read, no wallet code; the same with `cast call $ACCOUNT "keys(address)(uint8)" ADDR --rpc-url $RPC`):

<!-- run {"id":"S4c","expect":["= 1 \\(ACTIVE\\)","implementation 0xf4750F7648b0F66F157a83A8132404d923AAfd3d"]} -->
```bash
devtools keystate $ACCOUNT "$(keyaddr normal 0)"
```

## 5. Normal operations

### 5.1 Send ETH through the bundler

<!-- run {"id":"S5a","expect":["REPLACEMENT KEY +0x[0-9a-fA-F]{40} +m/44'/60'/0'/9999'/1337'/0'/1'/1'","direct submission: READY","ACCEPTED by the bundler","INCLUDED in block \\d+","application execution: SUCCEEDED","signing key: RETIRED"],"notExpect":["handleOps sent"]} -->
```bash
bunker send --to $SINK --value 0.0001      # read the review, type yes
```
**Review:** `userOpHash`, the **signing key** (`…/1'/0'`, "will be retired"), the **REPLACEMENT KEY** (`…/1'/1'`), the call (`send 0.0001 native to …cafE`), gas, fees, maximum fee, and `direct submission: READY` (the fallback was checked *before* signing).
**Expected:** `submission attempted → ACCEPTED by the bundler (an acceptance only; nothing is included yet)`, then `INCLUDED in block N, enclosing transaction 0x…`, `application execution: SUCCEEDED`, the actual cost, `signing key: RETIRED` with retirement `CONFIRMED … CONFIRMATION-DEPTH HEURISTIC; this is NOT protocol finality` (or `OBSERVED at the chain tip only` right after inclusion) and `replacement key: ACTIVE`.
**State change:** key `…/1'/0'` ACTIVE → RETIRED, key `…/1'/1'` unused → ACTIVE.

<!-- run {"id":"S5b","expect":["= 2 \\(RETIRED \\(permanent\\)\\)"]} -->
```bash
devtools keystate $ACCOUNT "$(keyaddr normal 0)"          # the old key: 2 = retired, permanently
```
<!-- run {"id":"S5c","expect":["= 1 \\(ACTIVE\\)"]} -->
```bash
devtools keystate $ACCOUNT "$(keyaddr normal 1)"          # the new key: 1 = active
```

### 5.2 Send directly through the EntryPoint, with the bundler STOPPED
This proves that neither **submission** nor **gas estimation** needs a bundler.

<!-- run {"id":"S5d","expect":["bunker-rundler"]} -->
```bash
docker stop bunker-rundler                 # the bundler is now down
```
<!-- run {"id":"S5e","expect":["no bundler is contacted","direct submission: READY","handleOps sent by the submission EOA: 0x","INCLUDED in block \\d+","application execution: SUCCEEDED"],"notExpect":["ACCEPTED by the bundler"]} -->
```bash
devtools balances $ACCOUNT $EOA            # note the numbers: before
bunker send --to $SINK --value 0.0001 --via direct      # type yes
devtools balances $ACCOUNT $EOA            # after
```
**Expected:** the review contains `warning … bundler estimate unavailable … using the local conservative values` (the optional bundler estimate failed, the local bounds were used); gas shows `(state-override-simulation)`; `direct submission: READY`; `handleOps sent by the submission EOA: 0x…`; `INCLUDED`. No bundler was contacted for submission.
**Balances:** the account's native balance fell by 0.0001 (the transferred value); its **EntryPoint deposit** fell by the actual gas cost of the operation; the submission EOA's balance fell by the outer transaction's gas **minus** the reimbursement it receives as beneficiary (a few thousand gwei-sized units on this chain: the net cost is small but nonzero).
**State change:** `…/1'/1'` RETIRED, `…/1'/2'` ACTIVE.

<!-- run {"id":"S5f","expect":["bunker-rundler"]} -->
```bash
docker start bunker-rundler                # bring the bundler back
until curl -s localhost:3000/health | grep -q ok; do sleep 1; done; echo bundler ready
```

### 5.3 History and the exposure journal

<!-- run {"id":"S5g","expect":["depth heuristic","Key exposure","RETIREMENT CONFIRMED"],"notExpect":["finalized"]} -->
```bash
bunker ops
```
Each operation shows its hash, a status that keeps **inclusion, application execution and signer retirement apart** (for example `included; execution ok; signer retired, confirmed by depth heuristic`), the decoded nonce lane and sequence, signer → replacement, and what is known about the signature (never submitted / submission attempted / accepted / sent). The default output is concise (the last 15 operations, rejected and abandoned ones hidden, exposure lists truncated); `bunker ops --verbose` shows everything including every submission attempt. Every retired signer shows under `RETIREMENT CONFIRMED (confirmation-depth HEURISTIC, not protocol finality)` (on a chain with a finalized tag: `RPC-reported finalized block`); nothing is "possibly exposed" or "exposed". **The journal is `$BUNKER_HOME/journal.jsonl`** (append-only; it contains signatures of pending operations, so keep it private; it never contains keys).

## 6. Additional signing authorities (`addKeys`), parallel operations, retirement

### 6.1 Authorise another normal key

<!-- run {"id":"S6a","expect":["SECURITY: addKeys → authorises 1 new signing key","INCLUDED in block \\d+","application execution: SUCCEEDED"]} -->
```bash
bunker keys add --key next                 # type yes
```
The review marks the call **SECURITY: addKeys** with the new address and shows the replacement key. `--key next` picks the first never-used key index (above the replacement of this very operation).

<!-- run {"id":"S6b","expect":["2 active normal key\\(s\\) and 1 active emergency key\\(s\\)"]} -->
```bash
bunker keys list
```
Expect **two** ACTIVE normal keys (the rotated one and the added one) and one emergency key.

### 6.2 Two independently pending operations, different keys and nonce lanes
Both operations are **signed but not submitted** (`--no-submit`), so they are really pending at the same time: different signing keys, different **nonce lanes** (`--lane`), and **different replacement keys**.

<!-- run {"id":"S6c","expect":["signed: 0x","NOT submitted \\(--no-submit\\)","is EXPOSED"]} -->
```bash
set -- $(activeidx normal); echo "active normal key indices: $1 $2"
bunker send --to $SINK --value 0.0001 --lane 0 --signer-key $1 --no-submit      # type yes
```
<!-- run {"id":"S6d","expect":["signed: 0x","NOT submitted \\(--no-submit\\)","is EXPOSED"]} -->
```bash
set -- $(activeidx normal)
bunker send --to $SINK --value 0.0002 --lane 1 --signer-key $2 --no-submit      # type yes
```
<!-- run {"id":"S6e","expect":["UNRESOLVED operations \\(2\\)","EXPOSED, still active"]} -->
```bash
bunker ops
```
**Expected:** two operations with status `signed`, nonces `0…` and `18446744073709551616…`-style (lane 1 = 2^64), **different signers and different `next` columns**: the wallet **reserved a distinct replacement key for each prepared operation**, so the two locally prepared operations cannot collide on the same replacement key (the second `send` skipped the index reserved by the first). Both signers are listed as `EXPOSED, still active` (a signed operation exists that anybody holding it could submit).

<!-- run {"id":"S6f","expect":["ACCEPTED by the bundler","INCLUDED in block \\d+","application execution: SUCCEEDED"]} -->
```bash
bunker submit "$(signedhashes | head -1)"      # no device is involved: the signature already exists
```
<!-- run {"id":"S6g","expect":["ACCEPTED by the bundler","INCLUDED in block \\d+","application execution: SUCCEEDED"]} -->
```bash
bunker submit "$(signedhashes | head -1)"
```
<!-- run {"id":"S6h","expect":["2 active normal key\\(s\\)"],"notExpect":["EXPOSED, still active"]} -->
```bash
bunker keys list; bunker ops | tail -8
```
Both signers are RETIRED, their two replacements are ACTIVE, nothing is pending.

### 6.3 Retire an additional key, and the refusal to authorise a retired one

<!-- run {"id":"S6i","expect":["SECURITY: retireKeys → permanently retires 1 key","INCLUDED in block \\d+","application execution: SUCCEEDED"]} -->
```bash
KIDXB=$(activeidx normal | tail -1); KEYB=$(keyaddr normal $KIDXB); echo "retiring normal key $KIDXB = $KEYB"
bunker keys retire --address $KEYB         # type yes
```
<!-- run {"id":"S6j","expect":["= 2 \\(RETIRED \\(permanent\\)\\)"]} -->
```bash
devtools keystate $ACCOUNT $KEYB           # on-chain: state 2
```
<!-- run {"id":"S6k","expect":["would revert: key is in state 2"],"exit":"nonzero"} -->
```bash
echo "re-authorising key index $KIDXB"
bunker keys add --key $KIDXB                # type yes
```
The wallet **refuses** (`addKeys(…) would revert: key is in state 2`) before anything is signed: a retired address can never be authorised again. The rotation also kept an unrelated normal key ACTIVE (check with `bunker keys list`).

## 7. Execution failure: the key is retired anyway

<!-- run {"id":"S7a","expect":["REPLACEMENT KEY","call to 0x[0-9a-fA-F]{40}, 4 bytes of data","THE APPLICATION CALL REVERTS IN SIMULATION","INCLUDED in block \\d+","application execution: REVERTED","the intended action did NOT happen","signing key: RETIRED"]} -->
```bash
bunker send --to $REVERTER --data "$(devtools sig 'boom()')" --call-gas 200000      # type yes
```
`REVERTER.boom()` always reverts. The wallet cannot estimate gas for a call that reverts, so you supply `--call-gas`. **Expected:** the review starts with `!!! THE APPLICATION CALL REVERTS IN SIMULATION !!!` and spells out that the key will still be retired and fees charged; after inclusion `application execution: REVERTED: the intended action did NOT happen (validation and the rotation still persisted)`, `signing key: RETIRED`, `replacement key: ACTIVE`. `bunker ops` shows `execution REVERTED` for this operation, separately from the retirement status.

<!-- run {"id":"S7b","expect":["= 2 \\(RETIRED"]} -->
```bash
devtools keystate $ACCOUNT "$(lastsigner)"
```
The signing key is **RETIRED** (state 2); `bunker keys list` shows its replacement ACTIVE; the account is still usable:

<!-- run {"id":"S7c","expect":["INCLUDED in block \\d+","application execution: SUCCEEDED"]} -->
```bash
bunker send --to $SINK --value 0.0001      # type yes: a normal operation with the new key
```

## 8. Pending operations, retransmission, fee replacement, exposure

Four different things, and only the last two ask for a new signature:
| What | Command | New bunker signature? |
|---|---|---|
| retransmit the **identical signed UserOperation** | `bunker submit HASH` | no |
| submit it through **another path** (another bundler, or directly) | `bunker submit HASH --bundler URL` / `--via direct` | no |
| replace **our outer transaction** (same EOA nonce, higher fee) | `bunker submit HASH --via direct --replace-outer` | no |
| change the signed **UserOperation fees** or **calls** | `bunker replace HASH` (fee-only) / a new `send` | **yes** |

### 8.1 Retransmission and another path
<!-- run {"id":"S8a","expect":["signed: 0x","NOT submitted"]} -->
```bash
bunker send --to $SINK --value 0.0001 --no-submit      # type yes: signed, not delivered
HASH=$(lasthash); echo $HASH
```
<!-- run {"id":"S8b","exit":"nonzero","expect":["SUBMISSION FAILED, outcome unknown","NOT known that it rejected","MAY have been disclosed"],"notExpect":["bundler REJECTED"]} -->
```bash
bunker submit $HASH --bundler http://127.0.0.1:9 --wait 1     # a bundler that is not there: delivery fails, the operation stays signed
```
<!-- run {"id":"S8c","expect":["ACCEPTED by the bundler","INCLUDED in block \\d+","application execution: SUCCEEDED"],"notExpect":["SIGNATURE REQUEST"]} -->
```bash
bunker submit $HASH                        # the SAME signed operation through the configured bundler: no device, no new signature
```
<!-- run {"id":"S8d","expect":["signed: 0x","NOT submitted"]} -->
```bash
bunker send --to $SINK --value 0.0001 --no-submit      # type yes
HASH2=$(lasthash)
```
<!-- run {"id":"S8e","expect":["handleOps sent by the submission EOA","INCLUDED in block \\d+","application execution: SUCCEEDED"],"notExpect":["ACCEPTED by the bundler"]} -->
```bash
bunker submit $HASH2 --via direct          # the same signed operation, another path: directly through the EntryPoint
```

### 8.2 Replace our own outer transaction (no bunker signature)
<!-- run {"id":"S8f","expect":["signed: 0x","NOT submitted"]} -->
```bash
bunker send --to $SINK --value 0.0001 --no-submit      # type yes
HASH3=$(lasthash)
```
<!-- run {"id":"S8g","expect":["handleOps sent by the submission EOA: (0x[0-9a-f]{64})","not included \\(yet\\)"]} -->
```bash
bunker submit $HASH3 --via direct --outer-max-fee-wei 1 --outer-priority-wei 1 --wait 1    # a deliberately under-priced outer tx: it sits in the pool
devtools txpool
```
**Expected:** `handleOps sent …: 0x<TX1>`, `not included (yet)`, and `transaction pool: pending 1`. (On this dev chain geth keeps an under-priced transaction pending; that is how we get a stuck one. Copy `<TX1>`.)

<!-- run {"id":"S8h","expect":["handleOps sent by the submission EOA: 0x","INCLUDED in block \\d+","application execution: SUCCEEDED"]} -->
```bash
TX1=$(lasttx)
echo "first outer tx: $TX1"
bunker submit $HASH3 --via direct --replace-outer         # same EOA nonce, fee bumped by >= 12.5 %: NO device, NO new signature
```
<!-- run {"id":"S8i","expect":["unknown to the node|replaced"]} -->
```bash
devtools tx $TX1                           # the first outer transaction was replaced and dropped
```

### 8.3 Change the signed fees: needs a new signature
<!-- run {"id":"S8j","expect":["signed: 0x","NOT submitted"]} -->
```bash
bunker send --to $SINK --value 0.0001 --no-submit      # type yes
HASH4=$(lasthash)
```
<!-- run {"id":"S8k","expect":["FEE-ONLY REPLACEMENT","maxFeePerGas .* → ","SIGNATURE REQUEST #1","INCLUDED in block \\d+","application execution: SUCCEEDED"]} -->
```bash
bunker replace $HASH4                      # shows the fee change, asks for a NEW signature (type yes); same nonce, same replacement key, same calls
```
<!-- run {"id":"S8l","expect":["void_signer_retired"]} -->
```bash
bunker ops | grep -E "^$HASH4"             # the superseded variant: its signer is retired, it can no longer take effect
```
Both signed variants were kept in the journal until the signer's retirement was confirmed. Changing the **calls** is a new `send` with a full review (never a "replace").

### 8.4 Definitive rejection versus unknown outcome (software-only fault injection)
These two commands use `BUNKER_TEST_FAULT`, which exists only on the software signer, to simulate the two device failure modes.

<!-- run {"id":"S8m","expect":["SIGNATURE REQUEST #1","no signature was produced"]} -->
```bash
BUNKER_TEST_FAULT=reject bunker send --to $SINK --value 0.0001      # type yes
```
<!-- run {"id":"S8n","notExpect":["POSSIBLY EXPOSED"]} -->
```bash
bunker ops | grep -vE "^    0x[0-9a-fA-F]{40}  \(depth"
```
A definitive rejection proves that no signature was produced: **no key is marked exposed**; the operation is `abandoned`/`prepared` only.

<!-- run {"id":"S8o","exit":"nonzero","expect":["SIGNATURE REQUEST #1","UNKNOWN outcome","POSSIBLY EXPOSED"]} -->
```bash
BUNKER_TEST_FAULT=disconnect bunker send --to $SINK --value 0.0001      # type yes
```
<!-- run {"id":"S8p","expect":["POSSIBLY EXPOSED, still active","signing_unresolved","UNRESOLVED operations"]} -->
```bash
bunker ops | grep -vE "^    0x[0-9a-fA-F]{40}  \(depth"
```
A transport failure cannot prove that no signature was produced, so the key is conservatively **POSSIBLY EXPOSED** and the operation `signing_unresolved`.

**Resolve it:** a prepared rotation of that same key retires it; the unresolved operation's reserved replacement key is not reused.
<!-- run {"id":"S8q","expect":["WARNING: key 0x[0-9a-fA-F]{40} has \\d+ unresolved operation","INCLUDED in block \\d+","application execution: SUCCEEDED"]} -->
```bash
bunker rotate                              # type yes (warns that the key has an unresolved signing attempt)
```
<!-- run {"id":"S8r","expect":["void_signer_retired"],"notExpect":["POSSIBLY EXPOSED"]} -->
```bash
bunker reconcile >/dev/null; bunker ops | grep -vE "^    0x[0-9a-fA-F]{40}  \(depth"
```
The key is retired (confirmed at the depth heuristic), the old attempt is `void_signer_retired`, nothing is unresolved.

## 9. Independent operation verification (offline)
The verifier never sees the network. **Do not upload operations, signed or not, to any online service.**

### 9.1 Export an unsigned operation *before* you confirm it
<!-- run {"id":"S9a","expect":["unsigned operation written to","Independent check, offline","INCLUDED in block \\d+","application execution: SUCCEEDED"]} -->
```bash
bunker send --to $SINK --value 0.0001 --export $BUNKER_HOME/op-review.json      # the file is written BEFORE the prompt; read the review, type yes
```
While the CLI waits at `Sign this operation…`, in a second terminal (same repository root) you can run the printed `node packages/verifier/dist/src/cli.js … --expected-signer … --expected-next …` command, or open the HTML page (9.3).

### 9.2 Verifier CLI
<!-- run {"id":"S9b","expect":["canonical userOpHash","handed to personal_sign","EIP-191 digest","recovered signer","AGREE","REPLACEMENT SIGNING KEY","send 0.0001"]} -->
```bash
bunker-verify $BUNKER_HOME/op-review.json --chain-id $CHAIN_ID
```
### 9.3 Verifier in a browser (offline)
<!-- run {"id":"S9c","skip":"manual: opens a browser"} -->
```bash
npm run build:html -w @bunker/verifier     # writes packages/verifier/dist/verifier.html (one file, no external resources)
```
Open `packages/verifier/dist/verifier.html` in your browser (file://). Paste the contents of `$BUNKER_HOME/op-review.json`, enter chain id `1337`, optionally the expected signer / replacement address, click **Verify**. Check:
* **Application calls:** `call 0  send 0.0001 native to 0x…cafE`; for `addKeys` / `retireKeys` operations (export one with `bunker keys add --key next --export FILE` and answer `no` at the prompt) `SECURITY: addKeys authorises …` / `retireKeys permanently retires …`, listed as CRITICAL findings.
* **Current signing authority:** shown after you enter *expected signer* (and, for a signed export, as `(d) recovered signer`); **replacement signing authority:** `REPLACEMENT SIGNING KEY 0x…` (CRITICAL finding; enter it independently as *expected replacement* to get a PASS/BLOCK check).
* **Nonce and fees:** `nonce N (lane L, sequence S)`, gas limits, `maxFeePerGas`, worst-case cost.
* The four distinct values: **(a)** canonical `userOpHash`; **(b)** the message handed to `personal_sign` (what a device would display: the same 32 bytes); **(c)** the EIP-191 digest actually signed; **(d)** the recovered signer.
The page cannot make network requests (its Content-Security-Policy forbids them).

### 9.4 Verify a SIGNED operation after submission
<!-- run {"id":"S9d","expect":["written to .*WITH the signature","recovered signer +0x[0-9a-fA-F]{40} +\\[personal"]} -->
```bash
bunker export "$(lasthash)" --out $BUNKER_HOME/op-signed.json --with-signature
bunker-verify $BUNKER_HOME/op-signed.json --chain-id $CHAIN_ID
```
The signed file is written with mode 0600; it is a local file, keep it local. (d) now shows the recovered signer and signature type (`personal`, v 31/32). In the browser, paste this file instead to see the same.

## 10. Independent emergency recovery (no wallet state)
Scenario: one of your normal keys is believed **compromised** (it may have signed something, or its device was lost). The **emergency** key permanently retires it, with the standalone tool, **without the wallet's database or exposure journal**.

First make sure two normal keys are active (so one survives):
<!-- run {"id":"S10a","expect":["INCLUDED in block \\d+","application execution: SUCCEEDED","2 active normal key\\(s\\)"]} -->
```bash
bunker keys add --key next                 # type yes
bunker keys list
BAD=$(keyaddr normal $(activeidx normal | head -1)); echo "compromised (assumed): $BAD"
```
Now run the recovery tool as if the wallet did not exist: another directory, `BUNKER_HOME` pointing nowhere, only the chain, the factory, the family/index and the mnemonic.

<!-- run {"id":"S10b","expect":["account 0x[0-9a-fA-F]{40} deployed","known bunker implementation","ACTIVE","every ACTIVE key must be treated as possibly exposed"]} -->
```bash
mkdir -p /tmp/bunker-recovery-work && cd /tmp/bunker-recovery-work
BUNKER_HOME=/nonexistent/none bunker-recover scan --rpc $RPC --chain-id $CHAIN_ID --factory $FACTORY \
  --family 0 --index 0 --schedule prague --signer software --scan-gap 8
cd - >/dev/null
```
`--scan-gap 8` because the wallet used many key indices (holes from abandoned operations): with no journal the tool must scan further. The account address is **recomputed from the mnemonic + factory** (salt convention), not read from the wallet.

<!-- run {"id":"S10c","expect":["REPLACEMENT KEY +0x[0-9a-fA-F]{40} +m/44'/60'/0'/9999'/1337'/0'/0'/\\d+'","SECURITY: retireKeys → permanently retires 1 key","direct submission: READY","SIGNATURE REQUEST #1 \\(m/44'/60'/0'/9999'/1337'/0'/0'/0'\\)","included in block \\d+, enclosing transaction 0x","application execution SUCCEEDED","Fee policy: priority fee","authenticating emergency key","replacement emergency key \\(must be ACTIVE\\)","requested target \\(must be RETIRED\\)","every expectation holds at the chain tip","HEURISTIC","device derivations: \\d+"]} -->
```bash
mkdir -p /tmp/bunker-recovery-work && cd /tmp/bunker-recovery-work
BUNKER_HOME=/nonexistent/none bunker-recover retire --rpc $RPC --chain-id $CHAIN_ID --factory $FACTORY \
  --family 0 --index 0 --schedule prague --signer software --finality-depth 1 --scan-gap 8 \
  --eoa-key-env DEV_FUNDER_KEY --retire $BAD --state-dir /tmp/bunker-recovery-work/state      # type yes
cd - >/dev/null
```
**Expected:** a dedicated operation **signed by the EMERGENCY key** (`…/0'/0'`), whose replacement is a **new emergency key** from a fresh index with a gap; `SECURITY: retireKeys … <BAD>`; direct submission only (this tool never uses a bundler; any funded EOA key pays, here the public dev key); then the **review** (it names the fee policy: the priority fee defaults to the node's suggestion with a **1 gwei floor**, and `--priority-fee-gwei X`, `--base-fee-multiplier M`, `--max-fee-cap-gwei X` set it explicitly), the inclusion (`included in block N, enclosing transaction 0x…`, `application execution SUCCEEDED`), and then **three** authoritative checks, each read at one block for the implementation and all key states together: the **authenticating emergency key** (must be RETIRED: a rotation retires the key that signed), the **replacement emergency key** (must be ACTIVE) and each **requested target** (must be RETIRED), at the chain tip (*observed*) and at the confirmation level (here the depth heuristic, labelled *not protocol finality*), with a `✔ as expected` or `✘ NOT as expected` per item and an overall `RESULT`. If the retirement call itself failed while validation succeeded, the report says so: the emergency key was still **rotated**, nothing requested was retired, and it names the index to use next. The scan prints `device derivations: N` (on a Trezor each non-standard path is a confirmation).

<!-- run {"id":"S10d","expect":["= 2 \\(RETIRED"]} -->
```bash
devtools keystate $ACCOUNT $BAD            # independent on-chain read: state 2
```
**Fewer device derivations (hardware).** A full scan derives every examined path; with `--account ADDR` the tool does not derive keys 0 to compute the address, `--hint-normal 0,3 --hint-emergency 4` examines only those indices (a **targeted, non-exhaustive** scan; `retire` then needs `--next-emergency-key N`, a fresh never-used index), and `--scan-cache FILE` stores the derived addresses (addresses only, untrusted) for the next run. The signing and replacement keys are always derived live and every state is re-read from the chain before anything is signed. This is not part of the rehearsed blocks; it is covered by `tests/wallet/recovery-e2e.mjs` R6–R8 (software signer only; the reduction on a real Trezor has not been measured).
**Resume normal operation with the wallet.** The wallet's own journal knows nothing about this retirement; reconcile it against the chain, then look at the keys:
<!-- run {"id":"S10e","expect":["NO derivation path known locally","EMERGENCY +m/44'/60'/0'/9999'/1337'/0'/0'/0' +0x[0-9a-fA-F]{40} +retired","EMERGENCY +m/44'/60'/0'/9999'/1337'/0'/0'/\\d+' +0x[0-9a-fA-F]{40} +ACTIVE +\\[association: re-derived on the device just now","1 active normal key\\(s\\) and 1 active emergency key\\(s\\) with a known derivation path"]} -->
```bash
bunker reconcile >/dev/null
bunker keys list              # READ-ONLY: the keys introduced by the recovery tool have no local record yet, so they are reported as having NO derivation path known locally (not misclassified)
bunker keys list --rederive   # explicit device (here: software) derivation and scan: associates them and records the paths
```
The emergency key was rotated (old one retired, new one ACTIVE), the compromised key is retired, and **one normal key survives**. The wallet picks the lowest *active* normal key automatically:
<!-- run {"id":"S10f","expect":["INCLUDED in block \\d+","application execution: SUCCEEDED"]} -->
```bash
bunker send --to $SINK --value 0.0001      # type yes
```
(If **no** normal key survived you would first authorise one with the new emergency key; this wallet signs with the normal role by default. That path is not part of this test.)
**What recovery does not show:** retiring a key does not prove an attacker has not already used its authority.

## 11. Submission EOA management

<!-- run {"id":"S11a","expect":["submission EOA 0x","balance "]} -->
```bash
bunker eoa show                            # balance and funding advice (a multiple of one worst-case outer transaction, never a fixed ETH figure)
```
**Excessive funding warning:** fund it far above the operational reserve and look again.
<!-- run {"id":"S11b","expect":["sent 20 ETH to"]} -->
```bash
devtools fund $EOA 20
```
<!-- run {"id":"S11c","expect":["far above the operational reserve","sweep the excess to the bunker account"]} -->
```bash
bunker eoa show
```
**Unintended non-native assets** (an ERC-20, two ERC-721 and ERC-1155 units land on the EOA by mistake). *The wallet does not discover them automatically* (not implemented, see §13): you name the contracts, so first look:
<!-- run {"id":"S11d","expect":["minted erc20","ERC-20 +0x[0-9a-fA-F]{40}: 100","ERC-721 .* #\\d+: owner","ERC-1155 .* id 1: 5"]} -->
```bash
NID=$(date +%s)                            # NFT ids must be unused on this chain: derive them from the clock
devtools mint erc20 $EOA 100; devtools mint erc721 $EOA $NID; devtools mint erc721 $EOA $((NID+1)); devtools mint erc1155 $EOA 1 5
devtools holdings $EOA $NID $((NID+1))
```
**Sweep back to the bunker account** (default destination). The sweep has **two modes**; make sure you know which one you are in:
- **reserve** (default, ordinary maintenance): sends the excess and keeps an operational reserve on the EOA (the same figure `bunker eoa show` uses as the target, three worst-case outer transactions; override with `--reserve-wei N`);
- **drain** (`--drain`, for retiring or replacing the EOA): sends everything it can and leaves only unused fee headroom.

First a dry run (nothing is sent; the preview names the mode, the native amount computed from a **gas estimate against the real destination**, and the estimated remaining balance):
<!-- run {"id":"S11e","expect":["mode: keep an operational reserve","ERC-20 .*→ 0x","ERC-721 .* #\\d+ →","ERC-1155 .* id 1: 5 →","estimated gas \\d+ for a transfer to 0x","estimated native balance remaining on the EOA: at least","NOT atomic","dry run; pass --execute"]} -->
```bash
bunker eoa sweep --token $TOKEN --erc721 $NFT:$NID,$NFT:$((NID+1)) --erc1155 $MULTI:1
```
**Why the native gas is estimated:** a transfer to a smart-contract account such as the bunker proxy costs more than the 21,000 gas of a plain transfer (about 26,000 on this account, because the proxy forwards the call). A fixed 21,000-gas limit **reverts**. The sweep therefore estimates with the real sender, destination and amount, adds a margin, subtracts the *maximum* gas cost from the amount, and re-estimates at the final amount until the limit covers it. It re-reads the balance after the token transfers (they cost gas) before computing the native amount.
<!-- run {"id":"S11f","expect":["CONFIRMED +ERC-20","CONFIRMED +ERC-721","CONFIRMED +ERC-1155","CONFIRMED +native","sweep complete: every attempted transfer was verified","native balance remaining on the EOA"]} -->
```bash
bunker eoa sweep --token $TOKEN --erc721 $NFT:$NID,$NFT:$((NID+1)) --erc1155 $MULTI:1 --execute      # type yes
```
Every step is checked: the **receipt status** (a reverted transaction is shown as `REVERTED`, never as sent), and then the **effect** (ERC-20 and ERC-1155 balance on the EOA is 0, `ownerOf` is the destination, and the native balance change equals `value + fee`). The sweep is **not atomic**. What it guarantees and what it does not:
- Each step ends as `CONFIRMED` (receipt ok **and** effect verified: for ERC-20/ERC-1155 the destination's balance rose by exactly the planned amount, for ERC-721 `ownerOf` is the destination, for native the EOA's balance fell by value + fee), `PARTIAL` (the destination received only part, as a fee-on-transfer or rebasing token does; the amounts are printed), `NOT_EFFECTIVE`, `REVERTED`, `UNVERIFIED` (the receipt was ok but the verification reads failed: nothing is established, the transfer may well have happened), `ESTIMATION_FAILED` (the native transfer could not be planned, e.g. the recipient rejects ETH) or `UNKNOWN`.
- Anything other than `CONFIRMED` (except a legitimate no-op such as an empty balance or a balance below the reserve) makes the sweep **incomplete** and the exit status non-zero. Assets that could not even be planned (their gas estimate reverted, or the estimation request failed) are listed and also make it incomplete, and they **block a drain**.
- `UNKNOWN` means a send error or a missing receipt: that does **not** show the transaction was not sent or will not be mined. The sweep **stops there and sends nothing further**, and it refuses to start while the EOA has pending transactions. Check the EOA's transactions (and the hash printed), then run it again.
- Running it again re-plans from the current balances and only attempts what is still on the EOA. That is safe **only when nothing from the previous run is still pending**; the sweep checks the EOA's pending nonce, but it keeps no journal of its own.
<!-- run {"id":"S11g","expect":["ERC-20 .*: 100","ERC-721 .* #\\d+: owner "]} -->
```bash
devtools holdings $ACCOUNT $NID $((NID+1)); devtools balances $ACCOUNT $EOA
```
**Expected balances:** the account now holds the ERC-20, both NFTs and the ERC-1155 units. The account's native balance rose by the swept amount (the `native` line of the sweep), and the EOA still holds **at least the reserve** (it paid the fees of the five transactions out of the excess, not out of the reserve). Run the sweep again: it should report `nothing would be sent` for native and have no tokens to move.
**Draining** (for retiring the EOA; the EOA ends with almost nothing, only the unused part of the fee headroom): fund it again, then preview and execute:
<!-- run {"id":"S11i","expect":["sent 1 ETH to","mode: DRAIN","estimated native balance remaining on the EOA: at least","dry run; pass --execute"]} -->
```bash
devtools fund $EOA 1
bunker eoa sweep --drain                   # dry run: mode DRAIN
```
<!-- run {"id":"S11j","expect":["mode: DRAIN","CONFIRMED +native","sweep complete: every attempted transfer was verified"]} -->
```bash
bunker eoa sweep --drain --execute         # type yes
```
<!-- run {"id":"S11k","expect":["sent 3 ETH to"]} -->
```bash
devtools fund $EOA 3                       # operational funds again for the remaining steps
bunker eoa show
```
A drain **withholds the native transfer** if any token or NFT transfer in the same run failed (draining would leave no gas to retry it). The sweep does not claim to find every asset: **only the contracts and ids you list, plus native currency, are checked**; other assets may remain on the address.
**Wallet-built transfers to the submission EOA are refused:**
<!-- run {"id":"S11h","expect":["WARNING: this operation sends","refusing; add --allow-eoa-recipient"],"exit":"nonzero"} -->
```bash
bunker send --to $EOA --value 0.001        # type yes
```
**Deleting the key** (`bunker eoa delete`) checks the native balance, tells you that token balances are NOT checked automatically, and needs a typed confirmation; try it last, only if you want to. `bunker eoa export` prints the private key after a typed confirmation.

## 12. Stop, restart, reset
See `DEV_ENVIRONMENT.md` E5. After a **reset** the wallet refuses to run with its stale state: try it if you want (it destroys the chain): `(cd tests/bundler && npm run env:up) && bash tests/wallet/dev-setup.sh`, then `bunker status` → *"this state directory … belongs to a DIFFERENT chain …"*. Fix: `sw-reset-state`, then repeat from step 3 (the same disposable mnemonic still works).

## 13. What this test cannot show (identified, not hidden)
Not implemented or not exercised here, kept on `docs/CHECKLIST.md`:
* **Submission EOA:** automatic discovery of unintended non-native assets, warnings when a token/NFT arrives from outside the wallet (impossible to prevent), OS-keychain storage (the key is an encrypted file or, as here, an explicitly unencrypted dev file), checks for non-native assets before deletion/replacement.
* **No CLI command** exists for: counterfactual deployment through the first UserOperation, rotating *to* a chosen index, authorising a key with the emergency key in one command, signing with the emergency role by `send` unless `--role emergency` (untested here).
* Finality: this chain has none; `depth` heuristic only. Outer-gas bound on schedules other than Prague. Other bundlers. The browser extension (`docs/EXTENSION.md`). Formal verification and audit (neither exists).
* Chain manipulations beyond stopping the bundler and an under-priced outer transaction (reorgs, censorship) are not available through the CLI.

## 14. Next
When this works for you, run `HARDWARE_E2E.md` once per device (Ledger, then Trezor), each with its own state directory; it covers only device-specific integration.
