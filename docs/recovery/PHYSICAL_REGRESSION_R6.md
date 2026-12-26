# Final focused physical rehearsal for R6: guided Ledger recovery, MetaMask pays, one rejection, one retry

Status: **executed once by the maintainer (run 6 in `PHYSICAL_EVIDENCE.md`); this file is the procedure that was followed.** Everything the page, the Ledger or MetaMask is said to display below is marked **expected** (taken from automated tests with mocks, or from earlier physical runs of other flows) or **unknown**. Nothing in this document is physical evidence until the results table (section 10) is filled in. This document replaces `PHYSICAL_REGRESSION_R5.md` for this rehearsal; the safety rules of `PHYSICAL_TEST_PROCEDURE.md` (4.6 Ledger preparation, 5 common rules, 6.1 "BEFORE YOU CLICK" boxes) still apply and are condensed in section 1.

What a pass establishes (and only that): the **changed R6 guided workflow** with one physical Ledger signature, a separate MetaMask account as gas payer, the saved-session restore path (and, optionally, the discard path of 4.7, which the maintainer's run did not exercise), one deliberate MetaMask rejection followed by a retry of the identical signed operation (no second Ledger signature), and independent on-chain verification. It uses **one new Bunker signature**.

Out of scope on purpose (earlier evidence or automated-only, see `RELEASE.md` section 4): other devices, a Trezor, encrypted-backup rehearsals, direct-key submission, the 300-block delayed resume (automated only), speed-up/cancel of the outer transaction.

## 0. The build under test, and how to obtain and reproduce it

| Item | Value |
|---|---|
| Physically tested file | `recovery.html`, 1,628,831 bytes, sha256 `4d03d864a9afc2ca1d5955a3ce2c5d568116e3ac3f8f2b96d0c7b1d375fdc8f1`, built from development commit `cced13d0ef4e5d0890a03c67b1f43305f5687fb7` (which is **not** in the public history) |
| Published release file | different hash: it differs from the tested file only in inert licence-notice text (`RELEASE.md` section 2, with the comparison tool and its result) |

To follow this procedure with the published release, build it as described in `RELEASE.md` section 3 (standalone HTML: `npm ci`, `npm run build:recovery`, compare the sha256 **and** `wc -c`; no Foundry, Solidity or submodules needed; a tracked-files archive is not a complete Solidity build environment) and use the published hash wherever this document names the tested hash (section 3 below). If the hash differs from the published one, **stop** and report it (with `node --version` and `npm --version`).

Evidence category of this test when done: **physical** (Ledger Nano S+, MetaMask) on **your development chain** (chain id 1337, real EntryPoint v0.9). Not a public network. Not `file://`.

## 1. Safety rules (condensed)
* Throwaway material only: a device and seed that guard nothing, test accounts, no production keys.
* Ledger: firmware and Ethereum app versions written down; **blind signing DISABLED**; reading addresses needs no confirmation, so an unannounced prompt on the device is **rejected and recorded**.
* Approve a signing request only if the device display is readable and consistent with the page's hash (4.9); otherwise reject, record it, stop.
* MetaMask: dedicated test profile/account; never type a seed or password into anything but MetaMask; do not change unrelated MetaMask settings to make a step pass without recording the change.
* Do not use `file://`; use the loopback server (section 3). Do not disable any browser security feature.
* **Nothing in this document resets, restarts, reconfigures, removes, re-creates or redeploys your chain or its containers.** It issues only read commands against the chain, plus the transactions the test itself sends. Do not run `dev-setup.sh`, `env:up`, or any other setup script. The single environment action mentioned (stopping the bundler, section 2.3) is your own choice: `docker stop` only, undone with `docker start`; no restart policy.
* Nothing secret in the record: no private keys, keystores, passwords, seed words; record addresses only as far as you are willing to (the repository record redacts them).
* The page learns nothing secret from the Ledger or MetaMask and sends nothing anywhere except to the node through the loopback server's read-only `/rpc` (the server has no write path, section 3).

## 2. Required initial state: independently verified, not assumed

### 2.1 Variables
```
RPC=http://127.0.0.1:<your node port>      EP=0x433709009B8330FDa32311DF1C2AFA402eD8D009
A=<the Bunker account>                      # the account of physical run 5
L=<expected current active authority>       # expected: the replacement of physical run 5; it must be the address your Ledger derives at m/44'/60'/0'/9999'/1337'/43'/1'/3'
N=<a NEW address you control (software), the replacement: never used by this account>
M=<the MetaMask test account that will pay the gas>
BCONT=<your bundler container name>         BUNDLER=<your bundler URL>      BS=<the bundler's signer address, if you know it (optional)>
```
**Values you expect are not values you have confirmed: check each with the commands below.**

### 2.2 Checks (write each result down; stop on any mismatch you cannot explain)
| # | State required | Check |
|---|---|---|
| R5-a | After physical run 5 the account has exactly the states run 5 produced. Expected from the run-5 record: `L` active; the Ledger key that signed run 5 retired; the run-5 replacement is `L` | `cast call $A "keys(address)(uint8)" $L --rpc-url $RPC` → `1`; the retired run-5 signing key `R5K` (the address you recorded): `cast call $A "keys(address)(uint8)" $R5K --rpc-url $RPC` → `2` |
| R5-b | Nonce | `cast call $EP "getNonce(address,uint192)(uint256)" $A 0 --rpc-url $RPC` → expected `6`. Write `NONCE0` down. **If it is not 6, do not proceed on the assumption that it is: find out why first** |
| R5-c | The account is a deployed Bunker account | `cast code $A --rpc-url $RPC` is non-empty |
| S1 | `L` is the address your Ledger will derive at index 43, role 1, key 3 | The page shows the derived address in stage 2; it must equal `$L` (checked in 4.2). Do not skip |
| S2 | `N` is **never** used by the account | `cast call $A "keys(address)(uint8)" $N --rpc-url $RPC` → `0` (state 2 = retired cannot be reused) |
| S3 | `M` is a plain EOA: no code, **not** EIP-7702-delegated | `cast code $M --rpc-url $RPC` → `0x` (a value starting `0xef0100` is a delegation: use another account) |
| S4 | `M` is not an authority of the account | `cast call $A "keys(address)(uint8)" $M --rpc-url $RPC` → `0` |
| S5 | `M` can pay the outer transaction (the page states the amount, rounded up; start with comfortably more) | `cast balance $M --rpc-url $RPC` |
| S6 | The account can fund the operation (EntryPoint deposit, or a native balance for the prefund) | `cast call $EP "balanceOf(address)(uint256)" $A --rpc-url $RPC` and `cast balance $A --rpc-url $RPC` |
| S7 | Starting values | `cast nonce $M --rpc-url $RPC` (`MNONCE0`), `cast block-number --rpc-url $RPC` (`BLOCK0`), `cast nonce $BS --rpc-url $RPC` if `BS` is known (`BSNONCE0`) |
| S8 | MetaMask has chain id 1337 added (your node's RPC URL) and **selected**, and account `M` selected | In MetaMask; the page never switches networks for you |

The number of keys **after run 5** is a thing to read, not to assume: the run-5 record found one active and eight retired keys at the end of that run. Expected on the first page of this test, if the states above hold: "1 active, 8 retired". Whatever the page and `cast` say, write both down; a difference between them is a finding.

### 2.3 Bundler stopped (your decision, your commands)
The bundler must be down for the whole of the external-wallet submission, to show the page and MetaMask do the work alone. Do it yourself; this document never stops or starts anything for you.
```
date -u                                                                       # record
docker stop $BCONT                                                            # only this, nothing else
docker inspect -f '{{.State.Status}} finished={{.State.FinishedAt}}' $BCONT   # exited, with a timestamp BEFORE the first MetaMask request
curl -s -m 3 -X POST $BUNDLER -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' ; echo "exit=$?"
```
Expected: no JSON answer (connection refused, non-zero exit). Repeat the `curl` and the `inspect` at the end (section 5). Afterwards `docker start $BCONT` if you want it back (not part of the test; record that you did). The page's server (section 3) is started **without** `--bundler` and **without** `--allow-submit`, so the page has no bundler or write path at all.

## 3. Start the page (read-only server)
```
cd <your checkout>/packages/recovery-app
node tools/serve.mjs --file dist/recovery.html --sha256 <the sha256 of the file you built> --rpc $RPC --port 8787
```
(or `python3 tools/serve.py` with the same flags). It prints the hash it serves; confirm with `curl -s http://127.0.0.1:8787/ | sha256sum`. Open `http://127.0.0.1:8787/` in Chrome (record the version). Do not open the file directly. The server exposes `/rpc` (read-only methods) only: `curl -s -m 3 -X POST http://127.0.0.1:8787/bundler -d '{}' ; echo` answers **HTTP 404** (no such path on this server), and `/rpc-submit` likewise: `curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8787/bundler -d '{}'` prints `404`.

Hints for the page: the node field takes `/rpc`; chain id `1337`.

## 4. The run
Every step that can open a Ledger or MetaMask prompt has a **BEFORE YOU CLICK** box with the decision to take *before* clicking. There are exactly these prompts in the whole test:

| Prompt | Where | Decision made in advance |
|---|---|---|
| Chrome device chooser (Ledger) | 4.2 | choose the Ledger (a browser dialog, not a device confirmation) |
| MetaMask "connect" | 4.8 | approve connecting **only `M`** (it may not appear if this origin is already connected) |
| Ledger signing request | 4.9 | approve **only** if readable and consistent with the page's hash |
| MetaMask transaction request #1 | 4.11 | **REJECT** |
| MetaMask transaction request #2 | 4.12 | **APPROVE** (after checking its fields) |

Anything else on the Ledger or in MetaMask is unannounced: **reject it, record it, stop.**

### 4.1 Stage 1 "Find my account": one action
Click **Recover my account**. Enter `A`, chain id `1337`, node `/rpc`; click **Find my account** (this one action verifies the account and finds its keys; there is no separate lookup button).
* Expected: "Account verified: _n_ active keys found" with the counts of section 2.2; the key list shows `L` active. Record the exact line and the reported block.
* A "could not complete" or any other class: record the exact text and stop until you understand it. No technical step numbers should appear anywhere in this ordinary view (record any).

### 4.2 Stage 2 "Access my recovery key": the guided Ledger settings, account index 43
> **BEFORE YOU CLICK the Ledger option and "Authorize Ledger".** Unlock the Ledger and open the **Ethereum** app (blind signing disabled). Chrome opens its device chooser: choose the Ledger. **Reading addresses needs no confirmation on the Ledger. If it asks you to confirm anything, that was not announced: reject and record it.**

1. Open the Ledger option (**stay in the ordinary view; do not open Advanced**). The collapsed settings section (named "Account index" in the automated tests) is the place for the index. Click **Authorize Ledger**, then **Read addresses from the Ledger**.
2. **Expected with the default index 0:** nothing active is found, and the page says to try **another account index** (the expected hint says that "looking further does not help when the account index is wrong"), and the settings open by themselves. This is from automated tests with a Ledger double; the real device behaviour is unknown. Record what you see.
3. Type **43** in the account-index field; **Read addresses from the Ledger** again.
4. Expected: the derived address for role 1, key 3 appears **as an active authority** and equals `$L` (section 2.2 S1). **If the address shown is different from `$L`, stop**; do not select it. If key 3 is not in the default scan range, use the page's "Look further" and record that you needed it (a usability finding). Also record the exact text about how many authorities you can reach.
5. Select that authority, then **Continue: choose the replacement**.

### 4.3 Stage 3 "Choose new keys": pasted replacement, no redundant validation
1. Choose to **paste an address** and paste `N`. Tick the statement of independent access (required; the plan must not build without it).
2. If the account has other active keys, the page lists them with a choice to retire them; with one active key there is nothing else to choose. Write down the lists exactly as shown (stays active / retired automatically: the signing key, by the account's mandatory rotation / chosen to retire).
3. Click **Build and check the plan** (the only action; there must be no separate "Check and use this address" step; record if there is).
* Expected: the plan builds and you land on the review; `N` is shown as an address the page did **not** derive on hardware (no derivation evidence), and the equal-authority explanation is present. A refusal (for example "reserved by another plan") must name the reason: record it.

### 4.4 Review (the plan; no signature yet)
Read the concise review. Expand **Full review** and record: the **userOpHash**, the maximum fee of the operation, and that the wording says "To be signed by" (never "signed by") before a signature exists.
Click **Continue to signing**. (This is the moment the new key `N` is **reserved** by the plan.) The signing screen appears. **Do not sign yet.**

### 4.5 Save an unsigned session (nothing is exposed by this)
Use the stage navigation at the top to open **5. Confirm recovery**, open the fold **Save or export your records**, click **Download session file (exposure evidence, claims)** → `session-1.json`. It holds public data only (addresses, hashes, plan state). Record `sha256sum session-1.json`.
* **Do NOT use "Save the unsigned operation to a file" in this rehearsal.** That action records that the signing key may be used elsewhere (the Ledger key becomes *possibly exposed* and the plan "attempted" and no longer discardable); it is covered by automated tests only and is not needed here.
* The location of this save (stage 5, in a fold, before signing) is **not** where the signing and submit screens offer their save. Record whether you found it without help and how long it took; this is a usability finding, not a failure.

### 4.6 Reload and restore from the opening screen (the R5 orphaned-reservation defect)
Close the tab. Open `http://127.0.0.1:8787/` in a **new tab**. Click **Resume a saved recovery operation** and choose `session-1.json`.
* Expected: the page recognizes it as a **session file** (not "not a recovery operation file"), shows its claims (account, network, plans, an unfinished plan), asks only for the node (`/rpc`), verifies the account and the network against the file, discovers the keys, and lands on **stage 3** with a panel **"There is an unfinished plan for this account"** showing the account, the signing key `L` (retired by the plan), the new key `N` (reserved), the state **Prepared**, and a statement that no signature has ever been made for it. A file that does not match the verified chain or account must be reported and not applied.
* **Continue with it:** click **Continue: put it back in the form** (a restored plan has no operation, only its keys and state). Expected: the form is filled again, the reservation is released and taken again by the rebuilt plan, the statement of independent access is **not** carried over (tick it again), and the Ledger access must be re-established (the file never holds device access): go to stage 2, authorize and read at index 43 as in 4.2 (same prompts), select `L`, continue. Record every action you needed and anything that was unclear.
* Rebuild: **Build and check the plan** → review → **Continue to signing**.

### 4.7 Optional (no extra signature): discard and release a restored unsigned plan
Skip this leg if you prefer a shorter run; the signature in 4.9 does not depend on it.
1. On the signing screen again, open stage 5 and download `session-2.json` as in 4.5. Close the tab; open a new tab; resume with `session-2.json` as in 4.6.
2. On the unfinished-plan panel click **Discard this unfinished plan (free its new key)**. Expected: "The plan was discarded: its new key and additional keys are free again (released). No signature had been made for it."
3. Prove the release: choose **paste an address**, paste `N`, tick the statement, and **Build and check the plan**. Expected: accepted (without the discard it would say that `N` is reserved by another plan). Then continue as in 4.2/4.3/4.4 (Ledger access again) to the signing screen.
* Check independently that discarding changed nothing on chain: `cast call $EP "getNonce(address,uint192)(uint256)" $A 0 --rpc-url $RPC` still equals `NONCE0`; `cast nonce $M` still equals `MNONCE0`.

### 4.8 Connect MetaMask and let the page check the gas payer
1. On the signing screen choose **"Pay with my existing wallet"** (read the note shown before you choose: MetaMask may forward the signed UserOperation, including the recovery signature, to its own RPC or simulation services; this rehearsal accepts that). Do not use another way.
2. > **BEFORE YOU CLICK "Look for browser wallets" / "Connect MetaMask".** MetaMask may ask to connect this origin. Decision in advance: connect **only `M`**, on chain 1337. Approve nothing else. If it asks nothing (already authorized), record that.
3. Expected: the wallet list shows the name MetaMask announces (taken from the wallet's own announcement, never guessed); connecting needs no click beyond the listed ones; the page then checks **by itself**, without any "check" button: the selected account `M`; its network equals the target (if MetaMask is on another network the page must **refuse and not switch it**: record it, switch in MetaMask yourself, and the page re-checks by itself); not delegated; balance; not an authority of the account. If MetaMask does not answer within about 20 seconds (or 30 seconds for a prompt) the page says so and offers Cancel / Try again: record the exact text.
4. Record the **three fee lines** as shown: the maximum fee of the recovery operation (authorized by the Bunker signature); "our estimate (feasibility check only)"; "fee of the wallet transaction: chosen by your wallet".

### 4.9 Sign once with the Ledger
> **BEFORE YOU CLICK "Sign with the Ledger" (the only Bunker signature of this test).** Decision in advance: you approve on the Ledger **only if** the message on its screens is readable in full and consistent with the **Expected message hash** the page shows above the button (the device may render it as a mixture of ASCII and escaped bytes across several screens: compare piece by piece, do not expect identical formatting). If unreadable or inconsistent: **reject on the device**, record it, and stop for analysis (a second attempt is another physical signature). The Ledger shows the message only; it cannot show what the operation does, which is why you read the review. Do not unplug.

Expected before you click: the signing button is enabled only after the wallet check is green; the Ledger is **not** asked to authorize a second time if it was authorized in this page session (if the page was reloaded in 4.6/4.7, it was authorized again in that session); the hash is displayed before the sign button. Click once. Record verbatim what the Ledger displayed (form, number of screens, complete or not) and compare with the page's hash.
* Expected after signing, with **no further click**: the page independently verifies the signed operation and moves to the submit screen with a short summary ("The recovery operation is signed", state "Signed, not yet submitted"). Nothing has been sent: check that `getNonce` still equals `NONCE0`, `cast nonce $M` still `MNONCE0`, and `cast call $A "keys(address)(uint8)" $N` is still `0`.

### 4.10 Save the signed operation
On the submit screen click **Save the signed operation to a file** (the one save action; optional in the product, **do it in this test**) → `signed-op.json`. Immediately:
```
sha256sum signed-op.json      # SIGNEDHASH: write down
```
The Ledger is not needed again: disconnect it and put it away.
Check the submit screen: **one** primary action, **"Submit recovery with MetaMask"**; the facts shown: gas payer `M`, sent to **the EntryPoint (not your account)**, network 1337, value 0, the three fee lines; the privacy disclosure appears **once**; no method chooser is shown again; there is no separate "Review the exact request" step or "Check the wallet now" step. Record anything that contradicts this.

### 4.11 First MetaMask request: **REJECT**
Verify the bundler is still down (the `curl` of 2.3).
> **BEFORE YOU CLICK "Submit recovery with MetaMask".** Decision made in advance: **REJECT** the transaction in MetaMask. Before pressing Reject, look at it and record: the network; from = `M`; **to = the EntryPoint `$EP`**; value **0**; the data begins with `0x765e827f` (`handleOps`); MetaMask's own maximum fee; any warning or simulation text (that is MetaMask contacting its own services: write down what you see). Do **not** approve. Press **Reject**.

* Expected page wording (from automated tests; the wording is not user-tested): "Your wallet reports that you rejected the request"; **no transaction hash** came back; your recovery signature was already handed to the wallet and **may have been forwarded**, so treat the recovery key as **possibly exposed**; a rejection is **not proof** that nothing was broadcast, so the page checks the chain; your signed operation is **kept**, can be submitted again or sent another way; the recovery signature is **not asked for again**. The page must **not** say "nothing was sent" as a fact. It should still offer to save the signed operation.
* Verify independently that **nothing changed on chain**:
  ```
  cast nonce $M --rpc-url $RPC                                                   # == MNONCE0
  cast call $EP "getNonce(address,uint192)(uint256)" $A 0 --rpc-url $RPC          # == NONCE0
  cast call $A "keys(address)(uint8)" $N --rpc-url $RPC                          # 0
  cast logs --from-block $BLOCK0 --address $EP "UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)" <USEROPHASH> --rpc-url $RPC    # no output
  sha256sum signed-op.json                                                       # == SIGNEDHASH
  ```
* The page's own state: no hash shown for a transaction; the operation hash shown equals the one recorded in 4.4.

### 4.12 Retry: the same operation, **APPROVE** the second request
**Do not sign again.** The same primary action should be available again (record if it is not, and what the page says).
> **BEFORE YOU CLICK "Submit recovery with MetaMask" the second time.** Decision made in advance: **APPROVE**. First confirm in MetaMask: network = target; from = `M`; to = `$EP`; value 0; data begins `0x765e827f`; read MetaMask's own **maximum fee** (this, not the page's estimate, is the outer fee you approve; record it). If any field differs, **reject** and stop. Then approve. Do not speed up or cancel the transaction afterwards.

* Expected: the page shows a transaction hash and "waiting / checking the chain" (it never claims inclusion from the hash alone), then **monitors and verifies by itself, with no click**, and lands on the completion screen. Record the hash and the block.
* The Ledger was asked for nothing in this step (it is put away). Record that.

### 4.13 Completion screen
Expected: the lead **"Recovery successful"** only after on-chain verification of the new key states; the three short lines (execution; confirmation depth; node-reported finality); the **standing qualification** that undiscovered authorities cannot be ruled out; and the counts of **active and retired keys reflecting the state after the recovery**, not the state found at the start. With the expected starting state (1 active, 8 retired; `L` retired and `N` active by this operation) the correct counts are **1 active, 9 retired**. A display of the starting counts, or a mixture, is the R5 stale-count defect: record it as a finding.

## 5. Independent verification (after the run; reads only)
```
# the R6 outcome
cast call $A "keys(address)(uint8)" $L --rpc-url $RPC        # 2  (retired: the signing key rotates automatically)
cast call $A "keys(address)(uint8)" $N --rpc-url $RPC        # 1  (active)
cast call $A "keys(address)(uint8)" $R5K --rpc-url $RPC      # still 2 (run-5 state unchanged)
cast call $EP "getNonce(address,uint192)(uint256)" $A 0 --rpc-url $RPC    # NONCE0 + 1  (7 if NONCE0 was 6)

# the outer transaction
TX=<hash shown by the page>
cast tx $TX from  --rpc-url $RPC          # == $M  (not the bundler's signer)
cast tx $TX to    --rpc-url $RPC          # == $EP (the EntryPoint, not $A)
cast tx $TX value --rpc-url $RPC          # 0
cast tx $TX input --rpc-url $RPC | cut -c1-10                                  # 0x765e827f
cast calldata-decode "handleOps((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)[],address)" "$(cast tx $TX input --rpc-url $RPC)"
                                           # ONE operation; its sender == $A; the beneficiary (second argument) == $M
cast nonce $M --rpc-url $RPC               # MNONCE0 + 1  (exactly ONE transaction from $M: the rejected request never reached the chain)

# receipt and inclusion block
cast receipt $TX --rpc-url $RPC            # status 1 (success); from $M; to $EP; blockNumber = INC
cast receipt $TX blockNumber --rpc-url $RPC
cast logs --from-block $INC --to-block $INC --address $EP "UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)" <USEROPHASH> --rpc-url $RPC
                                           # success = true; the userOpHash equals the one the page showed in 4.4 and 4.11 (this ties both MetaMask requests to the SAME operation)
cast block $INC --rpc-url $RPC             # the transactions list contains $TX

# the bundler was not involved
docker inspect -f '{{.State.Status}} finished={{.State.FinishedAt}} started={{.State.StartedAt}}' $BCONT     # still exited; finished BEFORE the first request
curl -s -m 3 -X POST $BUNDLER -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' ; echo "exit=$?"    # no answer
cast nonce $BS --rpc-url $RPC              # (if BS is known) == BSNONCE0: the bundler's signer sent nothing
```
Compare the **R5 state** (section 2.2) with the **R6 state** above and write both in the results table. If `L` and `N` are not exactly what the page promised in 4.3 and 4.13, that is a finding.

## 6. What to watch for (record, do not work around)
1. **Counts of your actions**, in particular any step the page asked for that you think was unnecessary, any control you could not find, any step number from the Advanced view, any repeated warning.
2. **Wallet behaviour the page cannot see**: which service MetaMask contacted, whether it showed simulation results, whether its fee differs from the page's estimate.
3. **Ledger display** as in 4.9.
4. **Anything unannounced** on the Ledger or in MetaMask: reject, record.
5. **Timing**: how long each automatic check took, and whether the page ever looked frozen.

## 7. What a pass does NOT show
Not `file://` (do not claim it); not other devices or wallets (no Trezor retest here; not other firmware); not a public network; not the 300-block delayed resume (automated only); not the deliberate rejection **of the signing** on a device; not speed-up or cancel of the outer transaction; not that MetaMask kept the recovery signature private (the disclosure is part of this mode: treat the signing key as exposed after the first request); not usability for real users; not that the account is secure (every active key has equal authority; undiscovered authorities may exist).

## 8. If something goes wrong
* The first request is approved by mistake: the transaction may be mined; run section 5 and report; the page's reconciliation (read-only) will say what it finds. This is then a different test; do not repeat it casually.
* The page cannot reach the node: check `RPC` and the server; do not restart your chain; report the exact message.
* MetaMask shows `to` other than `$EP`, or a non-zero value: **reject**, record, stop.
* You lose `signed-op.json` before the second request: the page still holds the operation until you close the tab; **do not close it**. If it is lost, the Bunker signature is lost with it; a new signature is a new physical attempt: record it.
* The Ledger shows something unreadable or inconsistent: reject, record, stop.

## 9. After the run
Fill in section 10; send me the record (redacted as you prefer). Do not paste private keys, keystores, passwords or seed words. Nothing is pushed, tagged or published until you approve (`RELEASE.md`).

## 10. Results record (fill in; the person who held the devices signs off)
Header: date; tester; commit (`git get-tar-commit-id` output); sha256 of the built and of the served file; Chrome version; OS; MetaMask version; Ledger firmware and Ethereum app version; blind signing disabled (yes/no); chain id; how and when the bundler was stopped.

| Step | Expected | Observed (verbatim where asked) | Result |
|---|---|---|---|
| 2.2 run-5 state | `L`=1, `R5K`=2, nonce 6 | | |
| 4.1 account line | verified, counts as 2.2 | | |
| 4.2 default index | nothing active, hint to try another account index | | |
| 4.2 index 43 | derived key 3 == `L`, active | | |
| 4.3 plan | one action builds it; no separate validation | | |
| 4.4 review | "To be signed by"; userOpHash noted | | |
| 4.5 session save | found without help? sha256 | | |
| 4.6 restore | session file recognised; panel with the plan; Prepared | | |
| 4.6 continue | form refilled; steps needed | | |
| 4.7 discard (optional) | released; `N` accepted again | | |
| 4.8 MetaMask | name from the wallet; automatic check green; three fee lines | | |
| 4.9 Ledger display | readable? screens? matches the page's hash? | | |
| 4.9 after signing | automatic verification; submit screen; nothing sent | | |
| 4.10 signed file | sha256; one primary action; disclosure once | | |
| 4.11 request 1 | to `$EP`, value 0, `0x765e827f`; REJECTED | | |
| 4.11 wording | as described; no "nothing was sent" | | |
| 4.11 chain unchanged | nonces, keys, no event, same file hash | | |
| 4.12 retry | same action available; no Ledger; APPROVED | | |
| 4.13 completion | success only after verification; counts after recovery | | |
| 5 on-chain | keys; nonce +1; `M` nonce +1; beneficiary `M`; success event; same userOpHash; bundler down | | |

Record failures and surprises as findings. A pass of this table is what allows the statements "guided Ledger recovery with MetaMask as a separate gas payer, with rejection and retry of the identical operation, on a development chain" and nothing more.
