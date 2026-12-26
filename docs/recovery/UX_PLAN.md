# Recovery application: post-R4 simplified presentation (plan only)

Status: **implemented in R5b** (branch `recovery/r5b-ux`, see `R5B_STATUS.md`): the five-stage guided view is the default, the 13 steps are Advanced mode over the same state. The text below is the original plan (the open questions in section 8 were decided as: ordinary view is the default; the action choice is Advanced only; the optional status refresh lives in Advanced). Earlier status: **plan; the five-group presentation was not implemented.** R4b implemented, inside the unchanged 13 steps, only: the unsigned-operation resume panel (step 10), the structured risk presentation, the three-statement completion view, the optional read-only status refresh (step 11) and a one-sentence "next action" in step 11 (see `R4B_STATUS.md`). Source: the maintainer's R4 review (a working note, not part of the repository) section 6. For R4 the 13-step workflow (`USER_GUIDE.md` section 2) stays exactly as it is and there is no broad UI redesign. This document fixes the target so that later work changes presentation only, without changing what is checked, signed or sent.

## 1. Constraints (unchanged by this plan)

* The page stays one static, stateless HTML file that is **fully functional without** persistent storage, mandatory checkpoints, a hosted backend or the original wallet. Optional downloads (signed operation, unsigned operation, session file, public exports, outer transaction) continue; none becomes required.
* No confirmation semantics are weakened. The deterministic internal confirmation binding for a replacement with exposure evidence (address plus current evidence) stays; only its presentation is simplified (section 5).
* A newly generated private-key backup is verified from the saved file before the address may be authorized (as now).
* The recovery authenticator needs no ETH and sends no transaction; the submission key (direct mode) is a separate concept and is never presented as the authority.
* Nothing is signed, sent, retransmitted, fee-replaced or continued automatically because a status changed. Status refresh stays optional, user-enabled, read-only.
* Evidence wording stays strict: "completed" never means "secure" or "exclusive control"; execution observed and key states verified, confirmation depth reached, and node-reported finality are three separate statements.

## 2. The five groups

The ordinary-user view shows five headings, in order. Each group has one primary action, shows only what the user must decide, and keeps everything else behind "Details". The group the user is in is always visible, and every group can be revisited.

### 1. Find the account
* **User does:** enters the account address, the chain id and a node address (and, optionally, a second node); or opens a saved descriptor/session/operation file, which fills the same fields. Resuming an exported unsigned or signed operation also starts here.
* **Page does:** checks the chain, EntryPoint, factory and implementation; reads the authorities at one block; discovers them from history.
* **Shows by default:** a plain sentence: which authorities are active, which the user can reach, and one line on how much is unknown (qualified, never "complete"). The chain id is typed by the user, as now.
* **Collapsed:** block numbers, discovery windows and gaps, the cross-check endpoint details, history limits.
* **Stops with a plain explanation when:** the code is not a recognised implementation, the chain does not match, the node is unreachable (with the CORS/loopback-server help text).

### 2. Access a recovery authority
* **User does:** says what they hold (Ledger, Trezor, browser wallet, key file, recovery phrase, an offline signer) and connects it; chooses **which authority will sign** (never preselected; the plan retires it).
* **Page does:** reads addresses only; shows whether each reachable authority is an active authority of the account.
* **Shows by default:** the chosen authority, that it signs a message and that signing may expose its public key (one sentence), and device-specific "what you will see on the device" instructions placed **before** the action that asks the device.
* **Collapsed:** derivation paths, safety-mode details (the Trezor consent is still shown when needed), scrypt/keystore details.

### 3. Choose new authorities and retire compromised ones
* **User does:** chooses the replacement and ticks which authorities to retire (compromised ones first).
* **Shows by default:** three ways to supply a replacement, the first being the simplest: **paste** a fresh address generated in a wallet or device the user controls and state independent access; or **generate** one here (the encrypted backup must be saved and verified); or **derive** on a hardware wallet (the path to write down is shown). A one-line consequence for each (who controls it, what is not protected).
* **Replacement risk presentation:** see section 5.
* **Collapsed:** scenario questions, additional authorities, advanced management actions.

### 4. Review and recover
* **User does:** reads one review, chooses how to submit (bundler by default; direct as an alternative), signs, submits.
* **Shows by default:** one screen in plain language: who signs, which authority is retired, which authority is added, what remains active, the maximum fee and who pays, what remains uncertain. Then **Sign** and **Submit** as one guided sequence; the save prompt right after signing stays prominent.
* **Collapsed (advanced):** calldata decoding, the three hash values (userOpHash, the raw bytes handed to the signer, the EIP-191 digest) and plan hash, the unsigned operation, independent-verification checks. The statement "your device signs a hash, not this plan" and the device-comparison instruction stay in the main path whenever the signer is a device.
* **Submission states stay distinct** (accepted, rejected, uncertain, pending, included); "uncertain" leads directly to "save and send the identical operation again".

### 5. Confirm the outcome
* **User does:** nothing required; reads the result; optionally enables read-only status refresh; optionally downloads artifacts.
* **Shows by default:** (a) executed and the intended key states verified (or not, or inconsistent/unresolved); (b) the confirmation depth reached, labelled as depth; (c) node-reported finality, if reported, labelled as finality and never a substitute for (b). The known authorities still active. The continuation offer when execution reverted after validation (input only, nothing signed). The limits of discovery.
* **Never says:** secure, exclusive control, finalized (unless the node reported it).

## 3. Advanced view

An "Advanced" switch shows the **current 13-step workflow unchanged**, including every detailed panel, so nothing the existing browser tests, reviewers or experienced users depend on disappears. The ordinary view is a presentation over the same state and the same functions; it must not add a second code path that signs, sends or decides. State is shared: switching views loses nothing. Deep links to a detailed step (for example from an error text) open the advanced view at that step.

## 4. Mapping the 13 steps to the five groups

| Step (current) | Group (ordinary view) | Handling in the ordinary view |
|---|---|---|
| 1 Identify the account | 1 Find the account | The form. |
| 2 Check the account | 1 Find the account | Automatic after step 1; result as one sentence; failure stops with an explanation. |
| 3 Reach an authority | 2 Access a recovery authority | "What do you hold?" and connect. |
| 4 Discover authorities | 1 Find the account | Automatic; shown as the "who can act" summary. |
| 5 What it means | 1 Find the account | The qualified reading becomes the summary text. |
| 6 Choose an action | 3 Choose new authorities and retire compromised ones | Default "secure the account"; "look only" and "advanced management" are in Advanced. |
| 7 Choose the authority that signs | 2 Access a recovery authority | The choice is explicit; nothing preselected. |
| 8 Choose the replacement | 3 Choose new authorities and retire compromised ones | The three methods, retirement ticks, replacement risk text; second-endpoint acknowledgement stays here when relevant. |
| 9 Review | 4 Review and recover | The single plain-language review; detail collapsed. |
| 10 Sign | 4 Review and recover | Submission method first (direct feasibility before signing, as now), then Sign; offline signing export/import under "sign elsewhere". |
| 11 Submit | 4 Review and recover | Send; resume from a saved signed or unsigned operation also enters here. |
| 12 Verify the result | 5 Confirm the outcome | The three separate statements (a), (b), (c). |
| 13 Save and resume | 5 Confirm the outcome | Downloads and "what happens if you close this page" in plain words; the post-signing save prompt stays in group 4. |

Order is not strictly linear: group 2 and group 3 can be done in either order after group 1, and the user can return to an earlier group; a change in an earlier group invalidates the plan exactly as it does today.

## 5. The straightforward path: pasted external replacement through a bundler

This is the path the ordinary view optimises. The user wants to replace a lost or suspect authority with an address from another wallet and send the result through a bundler.

1. **Find the account:** account address, chain id, node address. Everything else is automatic.
2. **Access a recovery authority:** connect the device or wallet holding a reachable authority; select it.
3. **Choose new authorities:** choose **Paste**; paste the fresh address; tick "I control this address in a wallet or device that is independent of the accounts I am recovering from"; tick the compromised authorities to retire.
4. **Review and recover:** read the single review; the submission method defaults to **bundler** and asks for one field, the bundler address; **Sign**, then **Send**. No gas key, no funding, no feasibility step (those exist only for direct mode).
5. **Confirm the outcome:** the three statements; the optional download of the signed operation was offered right after signing.

Defaults in this path: bundler submission; no extra safety deposits; no questions about scenarios (the scenario questions only change review wording and move to details); nothing is saved unless the user chooses.

**Replacement risk statement (presentation only).** When a pasted address has no recorded exposure, no warning beyond the independence statement. When evidence says the replacement key may already have been exposed, the main text says: *this address may already have been exposed; authorizing it may undermine Bunker protection; choosing another fresh address is preferable.* The full address and the detailed evidence are in an expandable section. An explicit override remains available and is bound to the actual current evidence (the tick is re-required if new evidence appears); the internal confirmation binding is unchanged.

## 6. What users must NOT be required to understand

None of these may appear in the ordinary view as something to read, set or decide (they may appear in Advanced and in error explanations when the user must act):

* journals, the exposure journal, nonce lanes, submission ledgers, reservations, session or plan hashes, storage formats;
* browser storage, IndexedDB, locks, checkpoints (the page needs none; if it ever mentions storage it is to say that nothing is stored);
* ERC-4337 internals: packed fields, EntryPoint versions, the difference between the three hash values, EIP-191 versus EIP-712, signature type bytes, key state numbers (0/1/2), gas fields, simulation and estimation;
* deployment modes, CORS, loopback servers (only the plain-language remedy when a node cannot be reached);
* the difference between the recovery authority and the submission key, except in direct mode where it is explained in place;
* what a finalized block is, beyond the one-line distinction in group 5.

They **must** still be told, in plain words: that the signing authority is retired and its key may have been exposed by signing; that the replacement's safety depends on who controls it; that discovery may be incomplete; that a device shows a hash and not the operation; what to save and why after signing; and what an uncertain submission means.

## 7. Acceptance checks for the later implementation

* Both views drive the same functions and state; a test proves that the sequence of calls and the bytes signed and sent are identical for the same inputs in both views.
* The straightforward path of section 5 is performed end to end by a user who does not see any term from section 6 (usability check by a person, not an assistant).
* Every gate of the current build (stateless, no storage APIs, CSP, allowlists, deterministic build) still passes; no new network destinations.
* Wording tests for the outcome statements (a), (b), (c) and for "never secure / never exclusive control".
* Device instructions precede the action that asks the device (the same sequential rule as `PHYSICAL_TEST_PROCEDURE.md`).

## 8. Decisions and outstanding acceptance checks (updated in R5c)

### 8.1 RESOLVED (approved by the maintainer in the R5 review)

1. **Default view.** The guided five-stage interface is the default view on first load.
2. **Advanced actions.** The step 6 action choice ("look only", advanced account management) is reachable only in Advanced mode, not in the guided view.
3. **Status refresh.** The optional, read-only status refresh stays in Advanced mode (the continuation offer stays with the outcome in stage 5).
4. **Device instructions.** Device-specific signing instructions and the expected displayed values appear before the action that asks the device (the sequential rule of `PHYSICAL_TEST_PROCEDURE.md`).
5. **Gas payer is never the recovery authenticator.** The refusal to use the same account as both the recovery authenticator and the gas-paying EOA is kept; there is no override.
6. **Hardware-derivation evidence lookup.** The UI-side lookup is acceptable as long as it keeps the exact-match behaviour: a pasted address keeps hardware evidence only when it EXACTLY equals an address derived in this session.
7. **No persistence.** No persistent browser storage and no mandatory session-file checkpoints (section 1 stands).

### 8.2 OUTSTANDING (genuinely open; none can be closed by software tests)

1. **Real-user usability evaluation** of the straightforward path (section 5) by a person who does not see the section 6 terms (section 7, second check). Never performed; headless tests do not replace it.
2. **Physical device testing of the guided interface:** the guided UI with a physical Ledger, and MetaMask as a funded external transaction submitter with real network selection (the external-wallet wording of R5c, including the rejection and fee statements, has only been exercised against a mock wallet and a dev chain).
3. **Firmware and browser versions** and the remaining physical-evidence items: collected separately by the maintainer; the results are not part of this repository yet.
4. **Exact device-displayed wording** (the former question 4): what each device really displays before the hash comparison is known only from the physical results of `PHYSICAL_TEST_PROCEDURE.md`; the plain review's wording for it stays provisional until then.
5. **Wording of the external-wallet rejection and the three fee statements** (R5c, `R5C_STATUS.md`) is an engineering proposal; a user has not read it yet.


## Known usability limitations and future work (after the R6 physical rehearsal; deliberately NOT addressed in recovery-v0.1.0)
1. **Separate device authorization.** "Authorize Ledger" (and the Trezor equivalent) is a separate click before reading addresses or signing. A future version should request device access automatically as part of the intended action, within the browser's user-activation requirement for WebHID/WebUSB.
2. **Restoring an unsigned session.** After "put it back in the form" the page returns to stage 3 although no signing key is established; the user must discover that stage 2 has to be repeated. A future version should detect the missing prerequisite and guide the user to it.
3. **Overall simplicity.** The guided view is simpler than R5 but a novice user would probably still find it confusing: fewer actions, clearer navigation and a better separation of essential information from optional technical detail remain future work.
4. **The save location before signing** (stage 5, in a fold) is hard to find; the signing and submit screens offer their own save only after signing.
5. No formal usability study has been performed; **novice usability is not established.**
