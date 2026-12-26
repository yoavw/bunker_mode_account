# R5c: external-wallet rejection and fee wording

Branch `recovery/r5c-wording` (from `recovery/r5-integration` 8db015b). Wording and behaviour accuracy only; no contract change, no new signing path.

## 1. Rejection (EIP-1193 4001)

Requirement: the recovery signature is already inside the `eth_sendTransaction` request, so a rejection does not undo the disclosure and is not chain evidence.

Renames (every consumer updated: `ExternalSendState`, `ExternalState`, `ExternalAttempt.outcome` / `.resolved`, reconcile's `resolved` logic, app outcome/poll/send-button logic, tests):

| where | old | new |
|---|---|---|
| send result state, attempt outcome | `not-sent` | `rejected-by-wallet` |
| reconcile state, attempt `resolved` | `not-sent` | `no-transaction-found` |
| app element id | `ext-notsent` | `ext-rejected` |

`not-sent` remains only in `direct.ts` / `ledger.ts` `OuterTx.broadcast[].outcome` (the local-key final-guard case, where it IS true: nothing was broadcast by this app). Unchanged.

New field `signatureDisclosedToWallet: true` on every send result once the request reached the wallet (submitted, rejected-by-wallet, ambiguous). Exposure bookkeeping: the ledger disclosure is recorded before the request and nothing clears it; a test asserts it stays after a rejection and after reconciliation, and that a second request adds a second record.

Strings (old -> new):

* core `detail` / ledger detail: `the user rejected the request in the wallet (EIP-1193 4001): nothing was sent` -> `REJECTED_DETAIL`: the wallet reports that the user rejected the transaction request (EIP-1193 4001) and returned no transaction hash; the recovery signature was nevertheless already handed to the wallet inside that request and may have been forwarded to its RPC, simulation or security services; it stays recorded as disclosed and the recovery authority must still be considered potentially exposed; a rejection is not proof that no transaction was broadcast (the chain is the evidence, check by operation hash); the signed operation is kept and can be submitted by a bundler, a local gas-paying key or another wallet request after that check; no new recovery signature is needed.
* reconcile with no candidate: `the user rejected the wallet request and no transaction for this operation exists on the chain` -> `the wallet reported that the user rejected the request, and no transaction for this operation was found on the chain so far (blocks A to B...). This is an observation, not proof: the recovery signature was already disclosed to the wallet and the authority stays potentially exposed`. With no request at all: `no external-wallet request was made for this operation, and no transaction for it was found on the chain so far`.
* app outcome notice: `You rejected the request in your wallet. Nothing was sent. You can send again, or use a bundler or a gas-paying key instead. Your recovery signature is not asked for again.` -> `Your wallet reports that you rejected the request.` + `No transaction hash came back, but your recovery signature was already handed to the wallet and may have been forwarded: treat the recovery key as possibly exposed. A rejection is not proof that nothing was broadcast; this page checks the chain. Your signed operation is kept: after that check you can send it again, or use a bundler or a gas-paying key. Your recovery signature is not asked for again.` The full core detail is under "Details".
* step 11 next-action line: `Nothing was sent. You can review and send again...` -> a rejection-specific line (reports rejection, signature already handed over and possibly forwarded, press "Check what happened", then send again / bundler / gas key, no new signature); the old "nothing was sent" wording remains only for the case where no request was made.
* The app now runs the read-only reconciliation automatically after a rejection (as it already did for submitted/ambiguous), so the fallback buttons appear once the chain has been checked. It never signs.
* `EXTERNAL_WALLET_DISCLOSURE_TEXT` gains "even if you then reject the request"; `EXTERNAL_WALLET_LIMITS_TEXT` says a rejection does not undo the disclosure and is not proof.

## 2. Fees

Three quantities, kept apart (core report/review and app panel):

* (a) maximum UserOperation fee authorized by the signature: new `maxUserOperationFee` = (verification + call + preVerification gas) x maxFeePerGas of the operation (existing `maxAuthorizedFee`), shown with `ethAmount` (exact, rounded up never down).
* (b) our estimate of the outer transaction cost (`worstCaseCost`, field name kept): labelled an estimate used only for the feasibility check.
* (c) the actual outer fee: chosen and shown by the wallet. What the request contains: `{from,to,data,value}` plus a `gas` suggestion (omitted when `omitGas`); no `maxFeePerGas` / priority fee. New review field `requestCarriesGas`. The estimate is not enforced.

Strings: `Worst-case cost` rows -> `Estimated outer cost (feasibility check only)` (preflight) and, in the request review, `Maximum fee of the recovery operation` (hint: authorized by your recovery signature, enforced by the account and the EntryPoint) + `Fee of the wallet transaction` (chosen by your wallet; approve the maximum fee it shows; may differ from our estimate). Gas-limit/arithmetic details moved to an expander `Advanced: gas and fee details`. Core `funding` check: `covers the conservative worst-case outer cost ... the wallet chooses its own fees` -> `covers OUR ESTIMATE of the outer transaction cost ... used only for this feasibility check; it does not constrain the wallet, which chooses the actual outer fees and shows them for approval` (the failure text likewise). The review summary's `Maximum fee` hint (effects panel) now adds that this is the most the signature lets the operation charge and that an own-wallet or gas-key submission is paid separately at a fee chosen and shown by the wallet or key. USER_GUIDE.md updated (rejection bullet, "Three different fees").

Direct mode: unchanged. There the app itself signs the outer transaction with the local key, so its fee fields ARE the cap that is signed; its "Worst-case outer cost" wording is therefore still accurate and was left alone (maintainer may want it labelled "estimate" too for symmetry).

## 3. Tests

Changed/added: `packages/recovery-core/test/r5a.external.test.ts` (rejection: state, no hash, disclosure flag and ledger record remain, wording mentions forwarding / potential exposure / not proof / operation kept / no new signature; reconcile verdict wording; after rejection the SAME op (hash, signature, calldata) goes out again and `requestsBunkerSignature` stays false; new test for the exact max UserOperation fee, estimate labelling, and request fields); `tests/recovery/e2e/r5a.test.mjs` (rejection on the dev chain); `packages/recovery-app/test/browser/r5bext.test.mjs` (review fee labels, rejection text, same operation then goes through the bundler). Rehearsals / other suites did not match the old strings (grep).

## 4. Results

* `npm run build:recovery`: gates all passed, deterministic double build; `dist/recovery.html` sha256 a828d0a85527d1a2e20b10461a46568a0af8b8dd635af4e926e960645515b2ec, 1580646 bytes. `allowlist/signing-code.json` and `bundleCounts` needed no change.
* recovery-core unit: 442 tests, 442 pass (was 441 + 1 new). recovery-app `test:self` (unit + gates): 83 / 83 pass on a clean environment. One earlier run in a shell that still exported my dev-chain `BUNKER_REC_*` variables hung in `serve.conformance` and was then reported 82/83 after I interrupted it; the clean rerun passed 83/83. I did not investigate the cause further (labelled: environment interference, unproven).
* Headless Chromium (own geth/Rundler/Chromium containers, mock EIP-1193 wallet), one suite at a time: `r5bext` 7/7, `r5b` 10/10, `r4b` 11/11.
* Dev chain (own geth with BUNKER_GETH_MINER_GASPRICE=100000000 and Rundler, mock wallet): `tests/recovery/e2e/r5a.test.mjs` 11/11.
* All containers and volumes created for this run were removed.

## 5. Not run / limitations

Not run: wallet, extension and rehearsal suites, browser suites other than r5bext/r5b/r4b (r2b, r3b, app), `tests/recovery/e2e` files other than r5a (r3a/r4a were not touched), any physical device or real MetaMask. Evidence labels: unit = mocked; browser = headless Chromium with a mock EIP-1193 wallet against a local geth/Rundler; e2e = dev chain with a mock wallet. The wording has not been read by a real user.
