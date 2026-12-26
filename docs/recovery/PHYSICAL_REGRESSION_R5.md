# Focused physical regression for R5: guided interface, Ledger, MetaMask as the external transaction submitter

Status: **not yet run by a human.** Everything the page, the Ledger or MetaMask is said to display below is either marked **expected** (taken from automated tests with mocks, or from earlier physical runs of other flows) or **unknown**. Nothing in this document is physical evidence until you fill in section 9. Existing safety rules are NOT replaced: read `PHYSICAL_TEST_PROCEDURE.md` sections 4.6, 5 and 6.1 (Ledger preparation, common rules, "BEFORE YOU CLICK" boxes) as well; the condensed version is in section 1.

What this test establishes if it passes (and only that): the guided five-stage interface, with a physical Ledger as the recovery authenticator, a separate funded MetaMask account as the external submitter of `EntryPoint.handleOps`, the outer request rejected once, the identical signed operation reused after a reload and a delay without the Ledger or a session file, and the result verified independently on chain. It uses **one new Bunker signature**.

## 0. Build under test

| Item | Value |
|---|---|
| Source commit that produces the artifact | `d8155f4a40d9af432a7ce32043a927aff1ca76e8` (branch `recovery/r5-final`). Later commits on that branch change documents only; the artifact hash below is what counts |
| Expected `recovery.html` sha256 | `a828d0a85527d1a2e20b10461a46568a0af8b8dd635af4e926e960645515b2ec` |
| Size | 1,580,646 bytes |
| Root build | `npm ci && (cd contracts && forge build) && npm run build:recovery` → `packages/recovery-app/dist/recovery.html` |
| Check | `sha256sum packages/recovery-app/dist/recovery.html` must equal the expected hash, or stop |

Evidence category of this test when done: **physical** (Ledger Nano S+, MetaMask) on **your development chain** (chain 1337, real EntryPoint v0.9). Not a public network. Not `file://`.

## 1. Safety rules (condensed; the full text is in `PHYSICAL_TEST_PROCEDURE.md`)
* Throwaway material only: a device/seed/passphrase that guards nothing, test accounts, no production keys.
* Ledger: firmware and Ethereum app versions written down; **blind signing DISABLED**; reading addresses needs no confirmation, so an unannounced prompt on the device is **rejected and recorded**.
* Approve a signing request only if the device display is readable and consistent with the page's hash (see 6.2); otherwise reject, record it, and do not work around it.
* MetaMask: use a dedicated test profile/account; never type a seed or password into anything but MetaMask; do not change unrelated MetaMask settings to make a step pass without recording the change.
* Do not use `file://`; use the loopback server (section 3). Do not disable any browser security feature.
* This document never tells you to reset, restart, reconfigure, remove or re-create your development chain or its containers. It issues **only read commands** against the chain, plus the transactions the test itself sends. The one environment action it mentions (stopping the bundler) is your own choice, uses `docker stop` only, and is reversed with `docker start`; set no restart policy.
* Nothing secret in the record: no private keys, keystores, passwords, seed words; record addresses only as far as you are willing to (the repository record redacts them).

## 2. Required initial state (check it, write the values down)
Set shell variables (your own values; the commands below only read):
```
RPC=http://127.0.0.1:<your node port>     A=<the Bunker account>      EP=0x433709009B8330FDa32311DF1C2AFA402eD8D009
L=<Ledger-derived recovery key on the Bunker path>     X=<another active key you will retire>
N=<a NEW address you control (software), the replacement>     M=<the MetaMask test account that will pay>
BUNDLER=<your bundler URL, to prove it is down>
```
| # | Required state | Check |
|---|---|---|
| S1 | The account is deployed; `L` and `X` are **active** (state 1); `N` is **never** (0) | `cast call $A "keys(address)(uint8)" $L --rpc-url $RPC` (expect 1), same for `$X` (1) and `$N` (0) |
| S2 | `M` is a plain EOA: **no code, not delegated** | `cast code $M --rpc-url $RPC` → `0x` (a value starting `0xef0100` is an EIP-7702 delegation: use another account) |
| S3 | `M` is **not** any key of the account (the page refuses an authority as the payer) | `cast call $A "keys(address)(uint8)" $M --rpc-url $RPC` → `0` |
| S4 | `M` holds enough native currency on the target chain for the outer transaction (the page states the amount, rounded up; start with comfortably more) | `cast balance $M --rpc-url $RPC` |
| S5 | The account can fund the operation (an EntryPoint deposit, or a native balance for the prefund) | `cast call $EP "balanceOf(address)(uint256)" $A --rpc-url $RPC` and `cast balance $A --rpc-url $RPC` |
| S6 | No Bunker operation of this account is pending anywhere | `cast call $EP "getNonce(address,uint192)(uint256)" $A 0 --rpc-url $RPC` — write `NONCE0` down |
| S7 | Starting values written down | `cast nonce $M --rpc-url $RPC` (`MNONCE0`), `cast block-number --rpc-url $RPC` (`BLOCK0`) |
| S8 | MetaMask has the **target network added and selected** (chain id 1337, your node's RPC URL) and account `M` selected | In MetaMask; the page never switches networks for you |

**Bundler stopped.** Your plan has the bundler off. Record how you did it (for instance `docker ps --filter name=<your bundler container>` shows nothing running) and prove it is unreachable *before* the first request and again at the end:
```
curl -s -m 3 -X POST $BUNDLER -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' ; echo "exit=$?"
```
Expected: no JSON answer (connection refused / non-zero exit). Also, the server in section 3 is started **without** `--bundler` and **without** `--allow-submit`, so the page itself has no bundler or write path at all: it can only read (`/rpc`); all writing happens through MetaMask.

## 3. Start the page
```
cd <your checkout>/packages/recovery-app
node tools/serve.mjs --file dist/recovery.html --sha256 a828d0a85527d1a2e20b10461a46568a0af8b8dd635af4e926e960645515b2ec --rpc $RPC --port 8787
```
(or `python3 tools/serve.py` with the same flags). It prints the hash it serves; compare with `curl -s http://127.0.0.1:8787/ | sha256sum`. Open `http://127.0.0.1:8787/` in Chrome (record the version). **Do not** open the file directly. The page opens in the guided view; the node field takes `/rpc`.

## 4. The run

### 4.1 Opening, stage 1 "Find my account"
Click **Recover my account**. Enter the account `A`, chain id `1337`, node `/rpc`; run the check.
* Expected: one concise success line of the form "Account verified: _n_ active keys found, _m_ retired." (counts must match S1/your account) and the discovery listing `L`, `X` active. Any other class (could not complete / unrecognized implementation / conflicting observations / verified with limitations) → record the exact text; do not continue until you understand it.
* Write down the **block** the page reports.

### 4.2 Stage 2 "Access my recovery key": the Ledger
> **BEFORE YOU CLICK the Ledger option.** Unlock the Ledger and open the **Ethereum** app (blind signing disabled). Chrome will open its device chooser: choose the Ledger. **Reading addresses needs no confirmation on the Ledger. If it asks you to confirm anything, that was not announced: reject and record it.**

* Expected: the page derives the standard Bunker path(s), recognizes `L` as an **active** authority and says which key will sign. If none is active the page offers "Look further"; record that.

### 4.3 Stage 3 "Choose new keys and remove compromised ones"
Replacement method: **paste an address** → `N`. Tick the statement that you hold independent access (it is required; the check must not pass without it). Choose to retire `X`. The page lists: keys that stay active, keys retired automatically (the signing key, by the account's mandatory rotation), keys you chose to retire.
* Expected: `N` is shown as an address the page did **not** derive on hardware (no derivation evidence); equal-authority explanation present. Write down the lists exactly as shown.

### 4.4 Stage 4 "Review and recover": review, choose the submitter, check the wallet, sign (the one Bunker signature)
1. Read the concise review. Expand "Full review": record the **userOpHash**, the operation's maximum fee, and whether "to be signed by" is used before a signature exists (it must not say "signed by" yet).
2. **Choose how to submit: "Pay with my existing wallet".** Read the note shown **before** you choose: the wallet may forward the signed UserOperation (including the recovery signature) to its own RPC or simulation/security services; this test accepts that.
3. > **BEFORE YOU CLICK "Look for browser wallets" / connect.** MetaMask will ask to connect the page. Connect **only `M`**, on the **target network**. Expect nothing else. If MetaMask is on another network the page must **refuse and not switch it**: record that, then select the target network yourself in MetaMask and check again ("Check the wallet now (reads only: nothing is sent)").
4. Expected preflight, **before** the Ledger can sign: the selected account `M`; the wallet's network equals the target chain; non-delegated EOA; balance; separation from the Bunker authorities (S2-S4). Record the **three fee lines** exactly as shown: (a) the maximum fee of the recovery operation, authorized by the Bunker signature; (b) the page's own estimate of the outer cost, labelled as used only for the feasibility check; (c) "chosen by your wallet" — the real maximum fee will be shown only in MetaMask. The estimate must not be described as a cap on the wallet's fee.
5. > **BEFORE YOU CLICK "Sign" (the only Bunker signature of this test).** Decide now: you will **approve on the Ledger only if** the message on its screens is readable in full and consistent with the page's expected hash (the page shows the 32-byte message hash prominently; the device may render it as a mixture of ASCII and escaped bytes over several screens, so compare piece by piece and do not expect identical formatting). If it is not readable, or not consistent, **reject on the device**, record it, and stop for analysis (a second attempt counts as another physical signature). The Ledger shows the message only; it cannot show what the operation does, which is why you checked the review above. Do not unplug.
6. Click Sign; approve on the Ledger under the rule above. Record verbatim what the Ledger displayed (form, number of screens, complete or not) and compare with the page's hash.
7. The page prompts to **save the signed operation** (prominent, not mandatory; **for this test, do save it**) → `signed-op.json`. Immediately:
   ```
   sha256sum signed-op.json      # SIGNEDHASH: write down
   ```
   Disconnect the Ledger and put it away. It is **not needed again**.
* Expected state line: prepared → signed. Nothing has been sent. Check: `cast call $EP "getNonce(address,uint192)(uint256)" $A 0 --rpc-url $RPC` still equals `NONCE0`; `cast nonce $M` still equals `MNONCE0`; `cast call $A "keys(address)(uint8)" $N` still `0`.

### 4.5 First outer request: **REJECT** it in MetaMask
> **BEFORE YOU CLICK "Review the exact request" and then "Send with my wallet".** Decision made in advance: **reject** the transaction in MetaMask. Before pressing Reject, look at it and record: the network; from = `M`; **to = the EntryPoint address `$EP`**; value **0**; the data begins with the `handleOps` selector `0x765e827f`; MetaMask's own maximum-fee display; any warning or simulation result it shows (this is the wallet contacting its own services: record what you see). Do **not** approve. Press **Reject**.

* Expected page wording (from the automated tests; the wording is new and not yet user-tested): the page says the wallet **reports** that you rejected the request; **no transaction hash** came back; your recovery signature was already handed to the wallet and **may have been forwarded**, so treat the recovery key as **possibly exposed**; a rejection is **not proof** that nothing was broadcast, so the page checks the chain; your signed operation is **kept** and can be sent again, or via a bundler or a gas-paying key; **no new recovery signature is asked for**. The page must not say "nothing was sent" as a fact.
* Verify independently that **nothing changed on chain** (this is the evidence, not MetaMask's answer):
  ```
  cast nonce $M --rpc-url $RPC                                                     # == MNONCE0
  cast call $EP "getNonce(address,uint192)(uint256)" $A 0 --rpc-url $RPC            # == NONCE0
  cast call $A "keys(address)(uint8)" $N --rpc-url $RPC                            # 0
  cast logs --from-block $BLOCK0 --address $EP "UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)" <USEROPHASH> --rpc-url $RPC   # no output
  ```
* **Bundler still stopped** (repeat the `curl` of section 2). The page asked the Ledger for nothing.

### 4.6 Preservation across rejection
```
sha256sum signed-op.json      # must equal SIGNEDHASH
```
The page's userOpHash (Full review) must equal the one you recorded and the one in the file (the `userOpHash` field of the file, readable in a text editor, or compute it with the independent snippet of `PHYSICAL_TEST_PROCEDURE.md` section 2).

### 4.7 Delay and fresh state
Close the tab. Wait until the chain head is **at least 300 blocks past `BLOCK0`** (and at least 10 minutes): `cast block-number --rpc-url $RPC`. Purpose: the earlier defect was a block pinned across a long user interaction becoming unreadable on the node ("state not available: historical state"); the new page must take fresh snapshots. Record the head when you resume.

### 4.8 Resume from the opening screen (no Ledger, no session file)
Open `http://127.0.0.1:8787/` in a **new tab** (new page session). Click **Resume a saved recovery operation**, choose `signed-op.json`.
* Expected: only the node is asked for; the file is verified (claimed account, network, genesis), the node's answers are checked against it; you land **straight on the submission screen** (no discovery needed). No "state not available" or pinned-block error appears. Ledger disconnected; no Bunker signature is requested at any point. If the page says "Could not complete" because of the node, record the exact text.
* The page still offers "Pay with my existing wallet". Read the note again; connect `M` on the target network; the preflight (S2-S4) is repeated and must be green **before** anything is sent.

### 4.9 Second outer request: **APPROVE** it in MetaMask
> **BEFORE YOU CLICK "Send with my wallet".** Decision made in advance: **approve**. First confirm in MetaMask: network = target; from = `M`; to = `$EP`; value 0; data begins `0x765e827f`; and read MetaMask's own **maximum fee** (this, not the page's estimate, is the outer fee you are approving; record it). Then approve. Do not speed up or cancel afterwards unless you are testing that deliberately (it is not part of this test).

* Expected: the page shows a transaction hash and "still waiting / checking the chain" (it never claims inclusion from the hash), then **included** for this operation. Record the hash and block.
* Completion screen: it leads with **"Recovery successful — all requested changes have been verified on-chain"** only if the new key states are verified; record the exact text, the three short lines (execution; confirmation depth; node-reported finality), the **standing qualification** about undiscovered authorities, and the offer of a **fresh discovery** after resuming from a signed operation. If the page shows an incomplete state instead, record it verbatim: that is a finding.

## 5. Independent on-chain verification (after the run; reads only)
```
cast call $A "keys(address)(uint8)" $L --rpc-url $RPC      # the signing key rotated: expect 2 (retired) automatically, as in earlier runs
cast call $A "keys(address)(uint8)" $X --rpc-url $RPC      # 2 (retired)
cast call $A "keys(address)(uint8)" $N --rpc-url $RPC      # 1 (active)
cast call $EP "getNonce(address,uint192)(uint256)" $A 0 --rpc-url $RPC   # NONCE0 + 1
cast nonce $M --rpc-url $RPC                                # MNONCE0 + 1 (exactly one transaction from M)
TX=<hash shown by the page>
cast receipt $TX --rpc-url $RPC                              # status 1; from $M; to $EP
cast calldata-decode "handleOps((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)[],address)" "$(cast tx $TX input --rpc-url $RPC)"   # ONE op; sender $A; the second argument (beneficiary) == $M
cast logs --from-block <block of $TX> --to-block <block of $TX> --address $EP "UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)" <USEROPHASH> --rpc-url $RPC   # success = true
curl ... (the bundler check of section 2)                  # still unreachable
```
Check that `L` and `X` are exactly the keys you intended to retire and that no other key of the account changed (`keys(...)` for any other key you track). If your account's rotation rule retires `L` and the page said so in stage 3, that matches; if the states differ from what the page promised, that is a finding.

## 6. What to watch for (record, do not work around)
1. **Wording**: "to be signed by" before a signature exists; the rejection text of 4.5; the three fee statements of 4.4; the exact submission endpoint shown (for external-wallet submission: MetaMask and its own RPC; for the page: `/rpc`); no repeated identical warnings.
2. **Wallet behaviour you cannot see from the page**: which service MetaMask contacted, whether it showed simulation results, whether its fee suggestion differs from the page's estimate. The page cannot observe this; write down what MetaMask displays.
3. **Ledger display** as in 4.4 step 6.
4. **Anything unannounced** on the Ledger or in MetaMask: record and reject.

## 7. What a pass does NOT show
Not `file://`; not other devices or wallets; not a public network; not wallet-managed speed-up or cancellation of the outer transaction (covered only by mocks and the dev-chain tests); not that the recovery signature was kept private by MetaMask (the disclosure is part of this mode: treat the authority as exposed after the first request and after any wallet-mode send); not usability for real users; not that the account is secure (all active keys have equal authority; undiscovered authorities can exist).

## 8. If something goes wrong
* The first request is approved by mistake: the transaction may be mined; run the section 5 checks and report; the page's reconciliation (read-only) will say what it finds.
* The page cannot reach the node: check `RPC` and the server; do not restart your chain; report the page's exact message.
* MetaMask shows something other than `to = $EP` / value 0: **reject**, record, stop.
* You lose the signed file before the second request: the Bunker signature is lost with it; do not sign again casually: a new signature is a new physical attempt; record it.

## 9. Results record (fill in; the person who held the devices signs off)
Header: date; tester; commit (`git rev-parse HEAD`); sha256 of the file (served and built); Chrome version; OS; MetaMask version; Ledger firmware and Ethereum app version, blind signing disabled (yes/no); chain id; how the bundler was stopped.

| Step | Expected | Observed (verbatim where asked) | Result |
|---|---|---|---|
| 4.1 account line | success line, counts | | |
| 4.2 Ledger discovery | `L` active | | |
| 4.3 lists | stays active / retired / chosen | | |
| 4.4 preflight | `M`, network, non-delegated, balance, separation green before signing | | |
| 4.4 three fee lines | (a), (b), (c) as described | | |
| 4.4 Ledger display | readable? screens? matches page hash? | | |
| 4.5 MetaMask request | to `$EP`, value 0, `0x765e827f`, its max fee | | |
| 4.5 rejection wording | as described; no "nothing was sent" | | |
| 4.5 chain unchanged | nonces, keys, no event | | |
| 4.6 file preserved | same sha256, same userOpHash | | |
| 4.7 delay | head ≥ BLOCK0 + 300; no pinned-block error | | |
| 4.8 resume | only node asked; straight to submission; no Ledger | | |
| 4.9 approved request | to `$EP`, value 0, selector, its max fee | | |
| 4.9 completion | success line only after verification; qualification | | |
| 5 on-chain | keys, nonce +1, `M` nonce +1, beneficiary `M`, success event, bundler down | | |

Record failures and surprises as findings; a pass of this table is what lets the "guided interface with a physical Ledger" and "MetaMask as an external submitter" statements be made, with exactly the limits of section 7.
