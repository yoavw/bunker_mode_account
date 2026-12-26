# Bunker Mode recovery tool: user guide

> **Status: experimental research software, not audited, not usability-tested with novice users.** Read `RELEASE.md` for what has and has not been tested, the security assumptions and the known limitations.
>
> **Two views.** The page opens in the **guided view**: five stages ("Find my account", "Access my recovery key", "Choose new keys and remove compromised ones", "Review and recover", "Confirm recovery"). This guide is written around the numbered steps of **Advanced mode** (the same operations, one step each). Approximate mapping: stage 1 = steps 1, 2 and 4; stage 2 = steps 3, 6 and 7; stage 3 = step 8; stage 4 = steps 9 to 11; stage 5 = steps 12 and 13. Step numbers are not shown in the guided view.

This guide is for the day something has gone wrong with a Bunker Mode account (a lost device, a suspected leaked key) or, better, for the days before. It is written in plain language. The tool is a single HTML file. It stores nothing in your browser and contacts only the endpoints and wallets you choose: your node, and, when you submit, your bundler, your submission node or your own wallet (a wallet may pass the signed operation on to its own services).

**The tool sends something only when you press a send button, and only to the bundler or node you typed, or to your own wallet if you choose to pay with it.** It helps you check the account, plan a recovery, sign it, SUBMIT the signed operation (through a bundler, or directly with a separate gas key) and independently VERIFY the result. Saving files is always optional and never automatic.

## 1. Before you need it

1. **Keep your backups.** Keep the recovery phrase of each device or seed, and any keystore files, offline and in more than one place. The tool can never recover a key for you.
2. **Keep a recovery descriptor.** A Bunker Mode wallet can export a public descriptor file. It contains no secrets: it records the account, the chain and which authorities were created. It makes recovery faster, but the tool never trusts it; everything in it is checked against the chain.
3. **Have an independent emergency authority.** An authority on a different device and a different seed than your everyday ones. Write down where it is and how to use it.
4. **Know the limit.** All authorities have equal power. There is no special emergency key. If someone controls any active authority, they can act for the account, including retiring your emergency authority. An emergency authority only helps while it is still active.
5. **Check the tool itself.** Compare the SHA-256 of the file you hold with the value published with the release. Use a computer you trust. If you build the file yourself, use exactly `npm ci --include=dev` followed by `npm run build:recovery` at the repository root; the result is `packages/recovery-app/dist/recovery.html` and the build prints its SHA-256. `npm run build:recovery` rebuilds the workspace packages the page bundles (`@bunker/core`, `signer-trezor`, `wallet`, `verifier`, `recovery-core`) before bundling; building only inside `packages/recovery-app` (for example `tsc` or `build:self`) bundles whatever stale `dist` of those packages is on disk and can fail or produce a page that does not match the source.

## 1a. How to open the tool: three deployment modes

The page is the same file in every mode (same bytes, same checks). Only where the browser loads it from, and how it reaches your node, differs.

| Mode | How | Reaches your node | Use when |
|---|---|---|---|
| **Direct file** | Double-click `recovery.html` (a `file://` page). | Directly. The node must send CORS headers allowing the page (for geth `--http.corsdomain "*"` or the specific origin; a `file://` page has the origin `null`). | You use a hosted or self-configured node that allows CORS. Simplest, nothing else to run. |
| **Loopback server (Node)** | `node packages/recovery-app/tools/serve.mjs --file recovery.html --rpc http://YOUR-NODE` then open the printed `http://127.0.0.1:PORT/`. | Through the same-origin path `/rpc` (and `/bundler`, `/rpc-submit` if enabled). No CORS needed. | A local node without CORS (the common default), or a browser feature that needs a secure `http://127.0.0.1` origin. You have the repository and Node 20+. |
| **Loopback server (Python)** | `python3 serve.py --file recovery.html --sha256 EXPECTED --rpc http://YOUR-NODE` (one file, Python 3 standard library only: no pip, Node, npm or repository). | Same as above. | You only have Python (any recent Linux/macOS/Windows install) and the two files `recovery.html` and `serve.py`. |

**When CORS blocks direct mode.** If the page says the node could not be reached and the node is local or private, the browser almost certainly refused the cross-origin request (a default `geth`, `anvil`, `reth` or bundler sends no CORS headers). Either enable CORS on the node, or use a loopback server. In the page, type `/rpc` (and `/bundler`) as the endpoint; relative paths work only when the page was loaded over `http://`.

Loopback server flags (identical in both servers):

* `--rpc URL` blockchain RPC (read-only methods) at `/rpc`. `--bundler URL` ERC-4337 bundler at `/bundler`. `--submit-rpc URL` blockchain RPC used only to broadcast the outer transaction of direct submission, at `/rpc-submit` (defaults to the `--rpc` URL). **`/bundler` and `/rpc-submit` exist only with `--allow-submit`.** Without it they answer 404 and the server cannot be used to send anything.
* `--sha256 HEX` or `--sums SHA256SUMS`: the server verifies the page bytes before serving and refuses to start on a mismatch. The SHA-256 is always printed; compare it with the published value.
* `--port N` (default 8787, `0` = any free port). `--bind` accepts only `127.0.0.1`/`localhost`: the server never listens on the network.
* Open the printed address exactly (`127.0.0.1` or `localhost`, with the port). The server refuses any other `Host` or `Origin`.

The server can see the traffic you send through it (never your keys: the page signs locally and sends only the signed operation, and only to the destinations you choose). It is not trusted for correctness; the page checks everything against the chain.

## 2. How to recover: the guided path (the default view)

When you open the tool you see two choices: **Recover my account** (you know the account address, or have a recovery descriptor) and **Resume a saved recovery operation** (you saved a session file, or a signed or unsigned operation file, earlier). The five stages below are the default; the 13 detailed steps (section 2-advanced) are the same tool in **Advanced mode** (button at the top, or open the page with `#advanced`). Both views share everything: switching loses nothing, and no security check is skipped in the guided view.

1. **Find my account.** Enter the account address (or load a descriptor), the network (chain id) and your node's address, then press *Find my account*. The tool checks the network, the EntryPoint, the factory and the account's code, and then looks up the account's keys. A success is one line, for example *Account verified: 2 active keys found, 4 retired.* with the normal limitations one click away. Anything else is one of four distinct kinds of message: **could not be completed** (a node or data problem, not a finding about the account), **not recognised** (the account runs code the tool does not know: nothing is planned), **conflicting observations** (two nodes disagree, the network does not match, a block was replaced), or the verified result above.
2. **Access my recovery key.** Say what you hold: a Ledger, a Trezor, another Ethereum wallet (for example MetaMask), a saved encrypted backup (keystore file), a private key, a recovery phrase, or an offline signer. The tool uses sensible defaults (the standard Bunker Mode paths and a small range of key numbers), reads only addresses, and checks them against the account by itself. If none of the addresses it read is an active key, it offers to look at the next block of key numbers. Then you choose which active key will **sign**; nothing is chosen for you, and signing retires that key and makes its public key known. Paths and ranges are in Advanced mode.
3. **Choose new keys and remove compromised ones.** Choose the new key in one of three ways: paste an address from another wallet or device you control (the simplest), generate a key here (you must save the encrypted backup and show the tool that the saved file works), or derive a fresh address on a hardware wallet. If you paste an address that the tool itself derived on your hardware wallet in this session, it keeps that derivation as its evidence (no statement of ownership is needed); any other address needs your statement. The page shows which keys **stay active**, which are **retired automatically** (the signing key) and which you **chose to retire**. Every active key has the same power over the account; a recovery key has no special rights, so retiring compromised keys matters more than adding new ones.
4. **Review and recover.** First a short summary: the account, the network, the key that is *to be signed by*, the new key, other keys enabled or retired, the known keys that stay active, and the maximum fee and who pays. The full facts, gas, chain identity, calldata and hashes are under *Full review*. You approve explicitly; only then the signing section appears. It shows the **expected message hash** next to the signing action and tells you, before you sign, that a device or wallet shows a hash (possibly rendered in its own way), not the operation. A wallet may display another network than your account's: no switch is needed to sign a message. After signing, the tool offers to **save the signed operation** (never required). The operation's state is always stated: *prepared, signed, submitted, executed*. You then choose how to submit: through a bundler, with a gas-paying key you create or import, or with your existing wallet (read the caveat shown before you choose it; section 2a). The exact address the operation will be sent to, including its path, is shown.
5. **Confirm recovery.** The tool reads the chain itself. Only when the operation executed **and** the intended key states are verified does it say *Recovery successful: all requested changes have been verified on-chain*. It shows the newly active and the retired keys, then three short lines: execution, confirmation depth, and finality as reported by the node (separate things). It always adds that keys it never discovered cannot be ruled out and that this does not mean the account is secure. If you resumed from only a signed operation, it offers to look up the account's keys afresh. If the operation ran but not everything took effect, it says **incomplete** and offers the next action.

### What the guided path does by itself (R6a)

The guided path keeps every check of the 13-step view but runs the checks for you, so that there is one obvious action at each point:

* **Find my account** also looks up the account's keys. If the lookup cannot finish, the tool says why and offers *Try again*; the access and replacement stages stay closed until a lookup exists (a lookup that returned but could not read everything can be continued only after you tick an explicit acknowledgement).
* **Ledger and Trezor** use account index 0 by default. A collapsed section *Account index and derivation settings* holds the account index, chain, family and key numbers. If none of the addresses read is an active key, the tool suggests checking the account index as well as *Look further* (which reads more key numbers of the SAME account index and does not help when the index is wrong).
* **Build and check the plan** takes the pasted address as typed and checks it (and your statement that you hold independent access, which stays mandatory); there is no separate "check and use" step. A plan that passes goes straight to the review.
* **After signing** the tool verifies the signature independently and moves to the submit screen by itself. That screen shows a short summary of the signed operation, one primary submit action for the way you chose (bundler, *Submit recovery with <your wallet>*, or the gas-paying key), and an optional *Save signed operation*. Nothing is sent merely because the signature exists. *Use another way to submit* reuses the same signed operation.
* **After submitting** the tool follows the chain and verifies the result by itself. The confirmation screen's key counts are read again after the recovery (and say so); counts from the earlier lookup are labelled as earlier.

### Resuming from the opening screen

Choose **Resume a saved recovery operation** and load the file. The tool recognises four kinds of file and goes straight to the right place: a **session file** (public record of an earlier attempt) restores its exposure evidence and its unfinished plan and takes you to the choice of new keys, where the plan is shown; a **signed** operation goes to submission (and then confirmation); an **unsigned** operation goes to its review and authorization, then signing; a **recovery descriptor** fills in the account and network and takes you to the first stage. Any other file is explained (what it is and where it belongs), not just refused. The tool reads which account and network the file claims, asks only for your node and verifies everything against the chain independently.

### Unfinished plans (session restoration)

A plan keeps its new key reserved so that no second plan can use it. If you export the session file, reload the page and load the file again, the reserved plan comes back as an **unfinished plan** panel (in the choice of new keys, in the review and in the save step; in Advanced mode steps 8, 9 and 13): account, signing key, new key, keys it retires and its state. A **prepared** plan (never put in front of a signer, never exported, no signature) can be **continued** (its inputs are put back into the form; you state your independent access to the new key again) or **discarded**, which frees its new key. A plan for which a signing request was made, the operation was exported, or a signature exists keeps its reservation and the exposure of its signing key by design, because a signature may exist outside this page; continue with another new key, or load the saved operation file. The step that saves things offers one clearly labelled action for the operation of the page (the signed operation, or the unsigned one) next to the session file.

## 2-advanced. The 13 steps (Advanced mode)

1. **Identify the account.** Enter the account address, the chain id and your node's address. Entering the chain id matters: the tool will not plan against a chain it only learned from the node.
2. **Check the account.** The tool checks the chain, the EntryPoint, the factory and the account's code. If the code is not one it recognises, it stops.
3. **Reach an authority.** Show the tool what you hold: a Ledger, a Trezor, a browser wallet, a private key, a keystore file or a recovery phrase. At this point it only reads addresses.
4. **Discover authorities.** The tool rebuilds the list of authorities from your node's history, then asks the account about each one at one block.
5. **What it means.** A plain reading of the result: which authorities are active, which you can reach, what is unknown.
6. **Choose an action.** Look only, secure the account, or advanced management.
7. **Choose the authority that signs.** You choose. Nothing is preselected and the tool never switches to another one for you. Signing exposes that authority's public key, and the plan retires it. The scenario questions only change the text of the review.
8. **Choose the replacement.** The simplest way: generate a fresh address in a wallet or device you control, paste it, and say you hold independent access. Or let the tool generate a key (you must then save the encrypted backup and show the tool the saved file works), or derive a fresh address on a hardware wallet (write down the path shown). Tick the authorities you want retired: prefer retiring the ones you believe are compromised.
9. **Review.** Read it. It says who signs, what changes, what remains active, the maximum fee, and the hash your device will sign. Your device signs a hash, not this plan.
10. **Sign.** Use your hardware wallet, wallet, key file, or an offline signer. Before signing you say how the operation will be submitted. If you choose **direct** submission, the tool first checks (reads only, no signature) that it can really be sent: your separate gas key must exist, be backed up, have no delegation and be funded for the worst case. Your recovery authority is not asked to sign until that check passes. Right after signing the tool offers to save the signed operation.
11. **Submit.** The exact operation you reviewed and signed is sent, nothing else. See section 2a.
12. **Verify the result.** The page reads the chain itself: whether the operation was included, whether the outer transaction succeeded, whether the operation executed, whether the authority that signed is retired and the replacement active, which known authorities are still active. See section 2b.
13. **Save and resume.** Downloads (signed operation, session file, public exports) and what to do after an interruption.

## 2a. Submitting (step 11)

You can submit in three ways and switch between them at any time; the same signed operation is reused and **your recovery authority is never asked again**.

* **Through a bundler** (usual). A bundler is an ERC-4337 service. Type its address (with the loopback server: `/bundler`, started with `--bundler URL --allow-submit`). It is a different endpoint from your chain node. Opened from a file, the bundler must allow CORS (Rundler: `--rpc.corsdomain`). Your recovery authority needs no ETH: the account pays the fee from its EntryPoint deposit or its own balance.
* **Directly**, when no bundler is available. A **separate ordinary account** (the *submission key*) sends one transaction, `EntryPoint.handleOps`, and pays the gas. It must not be an authority of your account and must not be delegated. In this release the outer transaction is signed only with a **local key**: generate one in the page (make and VERIFY the encrypted backup before you send it any funds, and make a second copy with a different password) or import one you already have (kept in memory only, never stored). Fund it with the amount the feasibility check names. With the loopback server the node receiving the outer transaction is `/rpc-submit` (`--allow-submit`).

* **With my existing wallet** (for example MetaMask). The selected account of a wallet you already use pays the gas: your wallet signs and sends one transaction, `EntryPoint.handleOps`, that carries your signed operation. **Read this before you choose it:** your wallet may forward that request, and therefore your signed operation, to its own RPC provider or to a transaction-simulation or security service. This page cannot see or prevent that. (A bundler or a gas-paying key gives you tighter control over where the signature goes.) Details:
  * **Connecting.** Choose the wallet by its own announced name (the page never trusts a name derived from a flag such as isMetaMask and never uses whatever `window.ethereum` points to): only the wallet you choose is contacted. The page first asks which accounts are already shared (no prompt) and only if there is none asks the wallet to connect. Every connection or read request waits at most 20 to 30 seconds (nothing has been signed or handed over then); if the wallet does not answer you see why it may be busy, locked or in conflict with another wallet extension, with **Cancel** and **Try again**, and a late answer is ignored. The check below then runs by itself after connecting and whenever the wallet changes account or network; the "Check again" button is only a quiet re-check. The 10-minute wait of the actual send request below is separate and is not touched by any of this.
  * **It is checked before you sign.** (Only the connection asks the wallet for its accounts.) The page then reads, without sending or signing anything, the wallet's selected account and network. The account must be on **the same network as the Bunker account** (the page never switches your wallet's network or account), an ordinary account (not delegated), probably able to pay (if our estimate says it cannot, the page says exactly how much to send, rounded up), and **not one of the Bunker account's keys** (the gas payer is never a recovery key; this is refused without an override). Your recovery key is not asked to sign while this check fails.
  * **You see the exact request** (from, the EntryPoint as destination, value 0, who receives the gas refund, the calldata checked byte for byte against your signed operation) before the wallet is asked. Right before the request the page repeats the checks; a changed account, network or balance stops it.
  * **The wallet answer is not the result.** The page waits up to 10 minutes for your confirmation. A rejection is shown as *your wallet reports that you rejected the request*: no transaction hash came back, but **your recovery signature was already inside that request**, so it may have been forwarded and the recovery key stays possibly exposed; a rejection is not proof that nothing was broadcast, and the page then checks the chain (it may say "no transaction for this operation was found on the chain so far", which is an observation, not a guarantee). Any other error, or no answer, is shown as *still waiting: the outcome is not known* (never as "nothing was sent"): the page looks at the chain itself (the transaction hash, the operation's event, a bounded block scan) and says included, reverted, replaced, dropped or unknown.
  * **Three different fees.** (1) The **maximum fee of the recovery operation** is authorized by your recovery signature and enforced by the account and the EntryPoint; the page shows the exact amount. (2) An **estimate of the outer transaction cost** is used only to check that the wallet account can probably pay; it does not limit your wallet. (3) The **fee of the wallet's own transaction** is chosen by the wallet (the request carries a gas-limit suggestion and no fee fields): check the maximum fee your wallet shows and approve it there; it may differ from our estimate.
  * **No exact retransmission.** Your wallet holds the transaction's bytes, not this page; it manages its own nonce, speed-ups and cancellations. If the transaction fails or is rejected, **your recovery key is never asked again**: after the state is reconciled you can send the same signed operation through a bundler or a gas-paying key.

What the page tells you after sending, kept strictly apart:

| State | Meaning |
|---|---|
| **Accepted** | The bundler (or node) took it. **Not** inclusion, **not** execution. |
| **Rejected** | A definite validation refusal. Nothing is pending there. |
| **Uncertain** | The request failed or the answer is ambiguous: it may be pending. **Save the signed operation now**, then send the identical operation again (to this or another bundler) or submit directly. |
| **Pending** | The bundler or node knows it and there is no inclusion yet. |
| **Included** | The EntryPoint event for this operation was found on the chain (still verify step 12). |

The bundler's returned hash is compared with the hash the tool computed itself; a different hash is never treated as accepted. Immediately before each send the tool re-checks the chain and the session (chain id, genesis, EntryPoint code, nonce, authority, implementation, funding, exposure of the replacements); if something changed, **nothing is sent**.

**Direct mode, details.** The exact signed outer transaction is held in memory before it is broadcast and offered as a file. A node answer never frees its nonce: only the chain using the nonce, an identical retransmission, or an explicit same-nonce replacement move on. To raise the fee, replace the transaction at the same nonce: the sender, destination, value and the exact operation stay the same, so **no new signature of your recovery authority** is needed (only the submission key). The tool checks each replacement against the original.

**A replacement with recorded exposure.** If an operation (for example one you import) would authorize an address that has recorded signing exposure, the tool shows a deterministic statement of exactly that risk and refuses to send until you confirm it, freshly, now. A statement inside a file that says the risk was accepted earlier is never trusted, and new evidence makes an earlier confirmation stale.

## 2b. Verifying the result (step 12) and what "complete" means

The page checks the chain itself, never a bundler's say-so: the inclusion (EntryPoint event and the transaction carrying exactly your signed operation), the outer receipt status, the execution outcome, that the signing authority is permanently retired, that the replacement is active, that every intended addition and retirement happened, the known authorities that are **still active**, and the limits of the discovery.

The result is shown as **three separate statements**, which are never merged:

* **(a) Execution observed and the intended key states verified.** The operation was included, its outer transaction succeeded, its execution succeeded, and the planned key states hold now, in one consistent snapshot, under an account implementation the tool recognises. This is not finality and not exclusive control.
* **(b) Confirmation depth.** A count of blocks on top of the inclusion block, against the number you set (default 12). A depth is only a depth: it is never called finality.
* **(c) Protocol finality as reported by the node.** What the node says through its own *finalized* and *safe* block tags, compared with the inclusion block. Many development nodes report nothing or lag; then the page says "unavailable" or "not yet covered". It is never derived from (b) and never waited for.

* **Complete** means (a) holds and the depth (b) is reached. It never means "secure" and never claims exclusive control: authorities that were never discovered cannot be ruled out, and retiring a key does not undo an exposure that already happened. **Executed; waiting for confirmations** means (a) holds and the depth is not reached yet.
* **Included, but the present state is NOT asserted (implementation unknown or changed)** means the operation was included, but the account now runs code this tool does not recognise (for example it was upgraded after your operation). The page then shows the **historical inclusion on its own** and does not tell you which authorities are retired, active or still active now: it cannot read key states under unrecognised code. Do not rely on the old result; investigate the upgrade.
* **Incomplete** means the operation was included and the rotation happened, but the execution reverted after validation (for example an addition failed). The authority that signed is already retired, and authorities that were meant to be retired may still be active. The page offers a **continuation plan** through a still-active authority (usually your replacement). Nothing is signed automatically.
* **Not included, inconsistent, unresolved** are shown as such, with what was found.

## 2c. Resuming from a saved signed operation

After an interruption, or in a new page: check the account (steps 1 and 2), then in step 11 choose the saved signed-operation file. The tool verifies the signature, the binding to the account you checked, the current nonce, the implementation and the key states. **The original signing authority is not needed.** Results: *valid* (ready to submit), *needs confirmation* (an exposed replacement), *stale but valid* (a genuine signature whose operation can no longer be submitted: the counter moved on, the authority is no longer active, a replacement was already used, funding is missing; the reason is shown and the signature stays recorded as exposure), or *invalid* (altered, wrong signature, another chain/EntryPoint/account, or an unrecognised implementation).

### 2c-1. Resuming from a saved UNSIGNED operation (R4b)

You exported an **unsigned** operation (step 10, "an offline signer") and closed the page, or you stopped before signing. The file is all you need: no original session, no saved checkpoint, nothing stored in the browser.

1. Reopen the tool and check the account (steps 1 and 2). If you try the next step first, the panel tells you the account and chain id written in the file and asks you to enter them in step 1.
2. In **step 10**, open **"Resume an UNSIGNED operation"**, choose the file and press **"Discover the authorities and verify this operation"**. The page reads the account's history (step 4's discovery) and then verifies the file independently against the chain as it is now: that the file is consistent (its hashes are recomputed), that it is bound to this account and chain, the chain id, genesis and EntryPoint, that the signing authority is still active, that the replacement is still never-authorized, the nonce, the implementation, the funding, the exposure evidence, and a **lock-out analysis computed now** from the discovery (which authorities stay active, which of them you can reach). It decodes what the operation does from its calldata, not from the file's own summary. **Nothing is signed or requested.**
3. Read the result. A **stale** operation (the account's counter moved on, the authority is no longer active, a replacement was already used) or an **invalid** one is explained and offers no signing. A signed file is not an unsigned package (use section 2c).
4. To go on, tick the authorization. It shows the exact statement you authorize (it names the operation's hash, plan hash, account, chain and what changes). If the replacement has recorded exposure, you must also confirm that specific risk (section 3, "may already be exposed"). Then choose how you will sign (a device or wallet from step 3, a key or keystore you type, or an offline signer) and press **Continue to signing**. The signing buttons of step 10 stay disabled until then, and your signer is asked only when you press its button.
5. Sign, save the signed operation, submit (step 11) and verify (step 12) as usual. If you sign elsewhere, sign the 32 bytes of the userOpHash (the page shows them) and bring the signature back in the same step.

Importing the file recorded the signing authority as **possibly exposed** (the package was exported, so a signature may exist outside this page). The lock-out analysis rests on the discovery of this page and, for the replacement, on your earlier statement that you control it: it was not re-established here. The discovery is conditional as always.

### 2c-2. Optional read-only status refresh (step 11)

After sending, the status panel offers **"Refresh this status automatically (optional, read-only)"** with an interval (5, 15, 30 or 60 seconds; off by default). It only **reads**: the bundler's status for the operation and the chain. Whatever the status becomes (pending, unknown, unavailable, included, an outer transaction mined or its nonce used by another transaction, an operation that has gone stale or reverted), it only **shows** it. It never signs, sends, sends again, replaces fees or plans a continuation: those stay explicit buttons. It stops by itself when the operation is included or the outer transaction is mined, when you switch it off, when you leave step 11, after five failed reads in a row and after a bounded number of reads. Step 11 also states the **next action** in one sentence at all times.

## 2d. If the second node is unavailable or disagrees

With a second endpoint typed in step 1 the tool compares reads fixed to one block. **Unavailable** (it did not answer) is different from **disagreement** (it answered differently). If it is unavailable you may continue with the first node alone, after an explicit acknowledgement in step 8 that the independent cross-check was NOT completed. A disagreement can never be acknowledged away; use endpoints you trust. No second endpoint is required.

## 2e. What you lose if all in-memory state and all saved files are lost

* **Lost:** the reviewed plan, the signed operation (a signature that was never submitted and never saved cannot be reconstructed), the record of which authorities signed or may have signed (the tool can then no longer warn that an authority is exposed), reservations of replacements, a generated key whose backup you did not save, and the direct-submission key held in memory.
* **Not lost:** the chain is the source of truth. Check the account again and discover its authorities; the current key states are read from the chain. If your operation already ran, you will see the authorities as rotated.
* **Cannot be recovered:** whether an authority signed earlier. Treat every authority you used in the lost session as exposed.
* **What saves you:** the signed-operation file (resume and submit without the original authority), the session file (keeps the exposure record), a verified backup of any generated key, and for direct mode the outer-transaction file plus a backup of the submission key. None of this is automatic or required; the page offers it right after signing and again if a submission is uncertain.

## 3. What the warnings mean

* **Closing the page loses everything in memory.** Save the signed operation before anything else.
* **Concurrent recovery attempts.** Do not run two recoveries for the same account at the same time. In one browser the tool can sometimes notice this; across browsers and computers it cannot.
* **Untrusted computer.** Anything you type into a page can be read by malware on that computer. Prefer a hardware wallet.
* **"This address may already be exposed."** Shown when a replacement or additional address has recorded signing evidence in this session or in a file you imported. The short text says: this key may already have been exposed, authorizing it may weaken the protection Bunker gives this account, and choosing another fresh address is preferable. Open **"Show the address and the evidence"** for the full address, the evidence in plain words and the exact statement. To go on anyway you must confirm that specific risk: the confirmation is tied to the address and to the evidence as it is NOW, so new evidence makes an earlier confirmation stale. "State 0" never proves an address was never exposed.
* **Equal authority.** See section 1.
* **Discovery can be incomplete.** The account does not keep a list of its authorities. See section 4.
* **Importing secrets.** If you type a key, password or phrase, the tool uses it and drops it, but nobody can promise memory is wiped.

## 4. What "incomplete" and "conditional" mean

The tool never says "complete". **Conditional** means: no gap was seen, and it is only as good as your node's history. **Incomplete** means a part of the history could not be read, so authorities may exist that are not listed. In both cases unknown authorities may exist. Retiring a known compromised authority is still possible, but it does not secure the account.

## 5. What is NOT protected

* The account is never reported as "secure".
* An attacker who still controls any active authority, or who can reach the key of a replacement you chose, is not stopped.
* A pasted address: the tool cannot know who controls it or whether its key leaked earlier. "Never used by this account" does not mean "never exposed".
* A Bunker-derived replacement on the same seed does not protect against compromise of that seed.
* Actions already taken by an attacker are not reversed.
* Funds are not moved; this tool only changes authorities.

## 6. If something is interrupted

* If the page closed or crashed around a signing request, assume the authority may have signed. It is possibly exposed.
* If you exported an unsigned operation, resume it in step 10 (section 2c-1). If you saved the signed operation, resume it in step 11 (section 2c); on the start page the same file is verified and its signer recorded as exposed. It can be submitted without the original authority.
* If a wallet says you declined, that is the wallet's report, not proof that no signature exists.
* If a SUBMISSION is uncertain, save the signed operation and send the identical operation again, to another bundler, or directly (section 2a): no signing authority is needed.
* If the outcome of a SIGNING request is uncertain, you can retry the identical plan with one explicit click, or choose another authority you control. The tool never retries on its own and never signs a different plan with the same authority unless you acknowledge the earlier attempt.
* After a restart without saved files, the tool cannot know what was signed before. It will not call any authority unexposed or any address fresh because history is missing.
* If the operation was executed but only partly (the rotation happened, other changes did not), the tool says so (INCOMPLETE) and offers a continuation plan through a still-active authority.
