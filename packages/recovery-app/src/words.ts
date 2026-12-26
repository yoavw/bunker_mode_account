// Plain-language wording for planner refusals, verification failures, signing outcomes and import results. Pure text, unit-tested. The library's own `detail` is always kept
// (shown after the plain sentence) so that nothing the planner said is hidden.
import type { Refusal, RefusalCode } from '@bunker/recovery-core/plan';

const REFUSAL: Partial<Record<RefusalCode, string>> = {
  'context-identity-failed': 'The chain identity checks of the account did not pass, so nothing can be planned.',
  'context-binding-mismatch': 'The checked account and the discovery result do not belong together. Check the account and look up its keys again.',
  'implementation-untrusted': 'The account runs code this tool does not recognise, so the key states cannot be interpreted with the Bunker Mode rules. Nothing is planned against it.',
  'implementation-unreadable': 'The account\'s code could not be read. Nothing is planned.',
  'discovery-reorged': 'The block the discovery was pinned to was replaced by a reorganization. Run the check and the discovery again.',
  'discovery-unresolved': 'The discovery is unresolved: the pinned block could not be looked up again, or the second endpoint was unavailable. Run discovery again, or give the explicit acknowledgement below (it says what was not checked).',
  'discovery-cross-check-disagreement': 'The second endpoint DISAGREES with the first. This cannot be acknowledged away: run the check and the discovery again with endpoints you trust.',
  'state-unreadable': 'The node did not answer a key-state question. Nothing is assumed: an unreadable answer is never treated as "never authorized".',
  'authenticator-invalid': 'The authenticating authority is not a valid address.',
  'authenticator-not-active': 'The authenticating authority is not active in the account at the pinned block, so it cannot authorize anything.',
  'authenticator-uncertain-outcome': 'An earlier signing attempt with this authority ended uncertain or "declined by the provider". A signature may exist. A DIFFERENT plan with this authority needs your explicit acknowledgement below; the identical plan can be retried from the signing step.',
  'address-invalid': 'This is not a valid Ethereum address.',
  'address-zero': 'The zero address cannot be an authority.',
  'address-bad-checksum': 'The capital letters of this address do not match its checksum: it may have a typing error. Nothing was used.',
  'address-not-fresh': 'This address is already known to the account (active or retired). Only a never-authorized address can be added.',
  'address-is-authenticator': 'This address is the authority that will sign. The replacement must be a different address.',
  'address-duplicate': 'This address appears twice in the plan.',
  'address-reserved': 'This address is already reserved by another plan in this session or in an imported file. Use a different address, or discard that plan.',
  'address-exposed': 'This address has RECORDED signing exposure (it signed something, on this or another account). It is refused unless you give an explicit, informed override with a reason below. "Never authorized here" does not mean "never exposed".',
  'access-not-stated': 'For a pasted address you must state that you hold independent access to it. The tool cannot establish ownership from an address.',
  'hardware-derivation-missing': 'The hardware-derived replacement is missing its device or derivation path.',
  'method-unknown': 'Unknown way of choosing the authority.',
  'override-invalid': 'The override needs a reason (1 to 256 characters) and must name the replacement or an addition.',
  'acknowledgement-invalid': 'An acknowledgement needs a text.',
  'retire-replacement': 'You asked to retire the replacement itself.',
  'retire-addition': 'You asked to retire an authority that this same plan adds.',
  'retire-duplicate': 'The same authority is listed twice to be retired.',
  'no-controllable-authority': 'LOCK-OUT: after this plan no active authority would remain that you can reach with a confirmed control path. The plan is refused and nothing can be signed.',
  'no-independent-fallback': 'You asked for an independent fallback, but after this plan none would remain besides the replacement.',
  'replacement-not-active-after': 'The replacement would not be active after the plan. Refused.',
  'call-shape-refused': 'The plan would contain a call this tool never constructs. Refused.',
  'too-many-additions': 'Too many additional authorities in one plan.',
  'too-many-retirements': 'Too many retirements in one plan.',
  'gas-schedule-unsupported': 'The gas schedule of this chain is not one the tool knows. Enter an explicit verification gas limit in the advanced settings.',
  'execution-reverts-in-simulation': 'The additional changes would fail when simulated. Nothing is signed.',
  'gas-estimate-unavailable': 'The call gas could not be estimated by your node.',
  'funding-insufficient': 'The account cannot pay the maximum fee of this operation (EntryPoint deposit plus native balance).',
  'fee-cap-too-low': 'The fee cap is too low for the current base fee.',
  'operation-read-failed': 'A read from your node needed for the operation failed.',
};
export function refusalLine(r: Refusal): string { return `${REFUSAL[r.code] ?? 'The plan was refused.'} (${r.code}${r.address ? `, ${r.address}` : ''})`; }
export const refusalText = refusalLine;

export const SIGNING_OUTCOME_WORDS = {
  signed: 'A signature was produced and checked independently: it was made by the authority you chose, over exactly the hash of the plan you reviewed.',
  declinedDevice: 'You declined on the device. The tool records this conservatively: the authority stays marked as possibly exposed.',
  declinedProvider: 'The wallet REPORTED that you declined (code 4001). This is NOT proof that no signature exists: a wallet can report a decline while a signature was already produced. The authority stays possibly exposed and its reservations stay in force.',
  uncertain: 'The outcome is UNCERTAIN: a signature may or may not exist. Nothing was used. The authority stays possibly exposed and the replacement stays reserved.',
};
export const ALTERNATIVES_TEXT = [
  'Retry the IDENTICAL plan (an explicit click; the tool never retries by itself).',
  'Or choose a different authenticating authority, only if you accept that the earlier one may already have exposed its public key.',
  'Never build a different plan and ask the same authority to sign it unless you explicitly acknowledge the earlier uncertain attempt.',
];
export const CLOSE_PAGE_TEXT = 'This page keeps everything in memory only. Closing or reloading it forgets the plan, the exposure records and any signature. Save the signed operation FIRST, then the session file. After a restart without saved files, earlier signing attempts cannot be ruled out: nothing will be classified as unexposed or fresh because history is missing.';
export const INTERRUPTION_TEXT = [
  'If the page closed or crashed after a signing request: do not assume the authority is unexposed. It may have signed.',
  'If you saved the signed operation: import it on the start page. It is verified again and its signer is recorded as exposed.',
  'Otherwise: either retry the IDENTICAL plan explicitly, or reconcile on the chain (what does the account say now?), or pick another authority you control. Never let a different plan be signed silently.',
];

export const ELIGIBILITY_WORDS: Record<string, string> = {
  eligible: 'could be submitted now (the chain agrees at this moment)',
  unchecked: 'not checked against the chain (no checked account), so it is NOT treated as submittable',
  'stale-nonce': 'cannot be submitted: the account\'s operation counter has moved on (the operation is stale)',
  'authenticator-not-active': 'cannot be submitted: the signing authority is no longer active in the account',
  'replacement-ineligible': 'cannot be submitted: a replacement or addition is no longer eligible (already used, reserved or with recorded exposure)',
  'implementation-untrusted': 'cannot be submitted: the account runs code this tool does not recognise',
  'binding-mismatch': 'cannot be applied here: the file is bound to a different chain or account (it is kept only as foreign evidence)',
  'shape-refused': 'cannot be submitted: the file is inconsistent or carries no valid signature',
};

export interface ScenarioAnswers { priorExposure: string; keyCompromise: string; seedCompromise: string; presentControl: string; independentAccess: string }
/** the scenario answers only INFORM the review text; they never change a plan or a choice */
export function scenarioAdvice(s: ScenarioAnswers): string[] {
  const out: string[] = [];
  const none = Object.values(s).every((v) => v === '');
  if (none) out.push('You did not answer the scenario questions. That is fine: the tool does not need them and they change nothing in the plan.');
  if (s.keyCompromise === 'yes' || s.seedCompromise === 'yes') out.push('You said the key or the seed it comes from may be compromised. Signing with a possibly compromised authority is risky; an authority that is independently controlled and has never signed may be the better choice for authenticating. The tool did not change your choice.');
  if (s.priorExposure === 'yes' && s.keyCompromise !== 'yes' && s.seedCompromise !== 'yes') out.push('You said this authority has signed before and you do not suspect its key was stolen. Using it may be preferable to needlessly exposing an unused emergency authority.');
  if (s.priorExposure === 'no' || s.priorExposure === 'unknown') out.push('Signing exposes the public key of this authority. The tool cannot know whether it was exposed before, and an emergency role proves nothing about that.');
  if (s.presentControl === 'no') out.push('You said you do not control this authority right now: signing is only possible if you can actually use it.');
  if (s.independentAccess === 'no') out.push('You said you have no access to an authority on a separate device or seed. After this plan your access depends on the replacement you choose; make sure you can keep it.');
  if (s.independentAccess === 'yes') out.push('You said you have independent access elsewhere. The tool recorded this only as your statement.');
  return out;
}

// ---- R3b: submission, completion, resume, exposure evidence ----------------------------------------------------------------------------------
/** how the importer classifies recoverable signature material (R3 review section 1): the four classes in plain words */
export const EVIDENCE_WORDS: Record<string, { label: string; text: string }> = {
  'verified-authentication': { label: 'Verified authentication signature', text: 'A signature over the reviewed operation that recovers to the stated authority: that authority really signed, and its public key is exposed.' },
  'recoverable-unknown-provenance': { label: 'Recoverable key of unknown provenance', text: 'A public key can be recovered from the imported material, but this is NOT proof that its holder signed (recovery yields a key from any structurally valid values). It is kept conservatively as possible exposure.' },
  'alternative-digest': { label: 'Recoverable under an alternative digest interpretation', text: 'A public key is recoverable only if the material is read under another digest interpretation (the claimed hash or the typed-data reading). Kept conservatively as possible exposure.' },
  unparseable: { label: 'Unparseable material', text: 'The signature material could not be read at all. No conclusion: this is not evidence that no signature exists.' },
};
/** evidence kinds recorded in a session, in plain words */
export const EXPOSURE_KIND_WORDS: Record<string, string> = {
  signed: 'a verified signature by this authority',
  uncertain: 'a signing attempt with an uncertain outcome',
  'declined-by-provider': 'a signing request the wallet reported as declined (not proof that nothing was signed)',
  'exported-for-external-signing': 'a package exported for signing elsewhere',
  'recoverable-unknown-provenance': 'a key recoverable from imported signature material of unknown provenance',
  'alternative-digest': 'a key recoverable under an alternative digest interpretation',
};
/** why a genuine signature can no longer be submitted (stale-but-valid): the code the library reports -> what happened and what to do */
export const STALE_WORDS: Record<string, string> = {
  'stale-nonce': 'The account\'s operation counter has moved on: this operation, or another one with the same counter, was already executed or replaced. Check the result of the operation: it may already have taken effect.',
  'authenticator-not-active': 'The authority that signed is no longer active in the account (for example because this very operation already ran). Check the result of the operation.',
  'replacement-no-longer-fresh': 'A replacement or addition named in the operation is no longer a never-authorized address (it was already used).',
  'funding-insufficient': 'The account can no longer pay the operation\'s maximum fee (deposit plus native balance). Fund the account or the EntryPoint deposit; the signature itself is unchanged.',
  'implementation-untrusted': 'The account now runs code this tool does not recognise. Nothing is submitted.',
  'address-reserved': 'A replacement or addition is reserved by another plan in this session.',
  'address-exposed': 'A replacement or addition has recorded exposure evidence: it needs your FRESH confirmation of that specific risk (below).',
};
export const BUNDLER_STATE_WORDS: Record<string, { tone: 'pass' | 'warn' | 'fail' | 'info' | 'unknown'; label: string; text: string }> = {
  accepted: { tone: 'info', label: 'Accepted by the bundler', text: 'The bundler took the operation into its pool. This is NOT inclusion and NOT execution: the status shows whether it was included, and the result is then verified against the chain.' },
  rejected: { tone: 'fail', label: 'Rejected by the bundler', text: 'The bundler gave a definite validation refusal for this operation. Nothing is pending there. The signature still exists: it stays recorded as exposure.' },
  uncertain: { tone: 'warn', label: 'UNCERTAIN: the operation may be pending', text: 'The request failed or the answer is ambiguous, so the bundler may have received the operation. It has NOT been released anywhere else. Save the signed operation now. You can send the IDENTICAL operation again (to this or another bundler) or submit it directly; no signing authority is needed for that.' },
  'hash-mismatch': { tone: 'fail', label: 'The bundler returned a different hash', text: 'The hash returned by the bundler is not the hash this tool computed. This is NOT treated as acceptance.' },
  'refused-before-send': { tone: 'warn', label: 'Not sent: the checks before submission failed', text: 'Immediately before sending, the tool checked the chain and the session again and something no longer holds. Nothing was sent.' },
};
export const DIRECT_STATE_WORDS: Record<string, { tone: 'pass' | 'warn' | 'fail' | 'info' | 'unknown'; label: string; text: string }> = {
  accepted: { tone: 'info', label: 'Accepted by the node', text: 'The node took the outer transaction. This is NOT inclusion: wait for the receipt (status below); the result is then verified against the chain.' },
  rejected: { tone: 'fail', label: 'Rejected by the node', text: 'The node gave a definite validation refusal (for example not enough funds or a fee below the base fee). The exact bytes stay held in this page; the nonce is NOT released by an answer.' },
  unknown: { tone: 'warn', label: 'UNCERTAIN: the transaction may be pending', text: 'The node did not give a clear answer. The transaction may be in the mempool or mined. The nonce is NOT released. Look at its status below, retransmit the IDENTICAL bytes, or replace it with higher fees at the same nonce.' },
  refused: { tone: 'warn', label: 'Not sent', text: 'The checks before this action failed. Nothing was sent.' },
  busy: { tone: 'warn', label: 'Busy', text: 'Another direct-submission action of this submission key is in progress.' },
  'already-mined': { tone: 'info', label: 'Already mined', text: 'A receipt already exists for this nonce: nothing is sent again.' },
};
export const SAVE_PROMPT_TEXT = 'Saving is never automatic and never required, but it is the only protection against losing the signature: this page keeps everything in memory only. Downloads are files generated in your browser; nothing is uploaded.';
export const LOSS_TEXT = [
  'Everything in this page is in memory only. If it is lost (closed, reloaded, crash) and you have no saved file, you lose: the reviewed plan, the signed operation, the record of which authorities may have signed (so the tool can no longer warn you that an authority is exposed), reservations of replacements, any generated key whose backup you did not save, and the submission key held for direct submission.',
  'What you do NOT lose: the chain is the source of truth. Check the account again and look up its authorities; the current key states are read from the chain. If your operation was already executed you will see the authorities as rotated.',
  'What you cannot recover: whether an authority signed something earlier (exposure). Treat every authority you used in the lost session as exposed. A signed operation that was never submitted and was not saved cannot be reconstructed: sign a new plan.',
  'With a saved signed operation you can resume without the original authority: check the account, load the file ("Resume a saved recovery operation") and submit it. With a saved session file you also keep the exposure record. Save both.',
];

export const COMPLETION_WORDS: Record<'complete' | 'complete-awaiting-confirmations' | 'incomplete' | 'not-included' | 'inconsistent' | 'unresolved' | 'implementation-unknown-or-changed', { tone: 'pass' | 'warn' | 'fail' | 'info' | 'unknown'; label: string }> = {
  complete: { tone: 'info', label: 'COMPLETE (as far as this tool can establish)' },
  'complete-awaiting-confirmations': { tone: 'warn', label: 'Executed; waiting for confirmations' },
  incomplete: { tone: 'fail', label: 'INCOMPLETE' },
  'not-included': { tone: 'warn', label: 'Not included' },
  inconsistent: { tone: 'fail', label: 'Inconsistent: do not rely on it' },
  unresolved: { tone: 'unknown', label: 'Unresolved: the chain could not be read well enough' },
  'implementation-unknown-or-changed': { tone: 'warn', label: 'Included, but the present state is NOT asserted: the account implementation is unknown or changed' },
};
/** the three separate statements of the completion view (R4 review section 1): a depth is never finality, nothing claims exclusive control */
export const COMPLETION_LINES = {
  observed: 'Execution observed and the intended key states verified',
  depth: 'Confirmation depth (blocks on top of the inclusion block)',
  finality: 'Protocol finality as reported by the node',
  depthNote: 'A depth is only a count of blocks. It is not finality and it does not say the account is secure.',
  finalityNote: 'Reported by the node through its own finalized/safe block tags, and only when the node reports them. It is never derived from the confirmation depth.',
} as const;

/** the three values of a hash comparison at a device (PHYSICAL_TEST_PROCEDURE.md section 1): never "the device shows the hash" */
export const HASH_COMPARISON_TEXT = [
  'Three values are involved and they are different things. (1) The canonical UserOperation hash (userOpHash) is the EntryPoint hash of the operation, shown above. (2) The 32 raw bytes handed to the signer (as the message of a standard Ethereum message-signing request) are those same 32 bytes, supplied as a message, not as text. (3) The EIP-191 digest is keccak256 of "\\x19Ethereum Signed Message:\\n32" plus those bytes: it is what is actually signed, and it is shown above as "EIP-191 digest actually signed".',
  'Your device or wallet may render the 32 bytes of (2) in its own way: hexadecimal, a mix of ASCII characters and escaped bytes, paged over several screens, or not at all. It is not assumed to show (1) in hexadecimal or in full. Write down exactly what it shows, and compare it with the values above or with your own independent computation. If what it shows cannot be read in full or equals neither (1) nor (3), reject the request on the device.',
  'None of the three values shows what the operation does (the authorities added or retired, the fee, the calldata). Only the review above shows that; a matching value on the device only proves that the device received the bytes this page showed you.',
] as const;

// ---- R5b: ordinary-user wording ----------------------------------------------------------------------------------------------------------------
/** the equal-authority statement for ordinary users (the long engineering version stays in explain.ts) */
export const EQUAL_AUTHORITY_PLAIN = 'Every active key has the same power over the account. There is no special recovery key: a key you use to recover, or add as a safety net, has no privileged recovery rights, and anyone who controls any active key can act for the account. That is why retiring compromised keys matters more than adding new ones.';
/** shown once, concisely, wherever a result is presented: never "secure", never "exclusive control" */
export const STANDING_QUALIFICATION = 'This check cannot rule out keys it never discovered. It does not mean the account is secure, and it does not show that you alone control it.';
