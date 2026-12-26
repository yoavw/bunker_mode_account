// The review model (R2_SPEC section 7): PLAIN DATA (no UI, no markup) of what the user must see before any signature request: facts, warnings and uncertainties.
// No green marks for unknown exposure: an address without evidence is "no evidence recorded", never "safe". The review is computed from the plan and (optionally) a fresh
// verification outcome; it never reads the chain itself.
import { hashMessage, hexToBytes } from 'viem';
import type { Address, Hex } from 'viem';
import { formatPath, parsePathString } from '../authority.ts';
import { formatEtherExact } from '../amount.ts';
import type { VerifyOutcome } from './verify.ts';
import type { AuthorityFact, Plan } from './types.ts';

export type Severity = 'critical' | 'warning' | 'info';
export interface ReviewFact { id: string; group: 'account' | 'authenticator' | 'replacement' | 'additions' | 'retirements' | 'result' | 'discovery' | 'fees' | 'signing'; label: string; value: string }
export interface ReviewWarning { id: string; severity: Severity; text: string }
export interface ReviewModel {
  planHash: Hex; userOpHash: Hex;
  /** what the signer's device/wallet displays or signs: the EIP-191 digest of the 32 raw hash bytes (for comparison on a device that shows it) */
  eip191Digest: Hex;
  facts: ReviewFact[]; warnings: ReviewWarning[]; uncertainties: string[];
  /** the tradeoff sentences the user must read for the selected authenticator and the doctrine of equal authority */
  statements: string[];
  /** a signature request may only follow when this is true: a verification passed AND no critical warning blocks it */
  readyForSigning: boolean;
}
// R5a: the ETH figure is EXACT (never a rounded-down approximation of a cost)
const wei = (n: bigint): string => `${n} wei (${formatEtherExact(n)} ETH)`;
const gwei = (n: bigint): string => { const m = (n + 999_999n) / 1_000_000n; return `${m / 1000n}.${(m % 1000n).toString().padStart(3, '0')} gwei`; };   // rounded UP to 3 decimals: a fee is never understated
const who = (f: AuthorityFact | undefined): string => (f ? f.exposure.level === null ? 'no exposure evidence recorded (this does NOT mean the key was never exposed)' : `recorded exposure: ${f.exposure.level}${f.exposure.elsewhere ? ' (also on other accounts/chains)' : ''}` : 'unknown');

export function review(plan: Plan, verification?: VerifyOutcome): ReviewModel {
  const facts: ReviewFact[] = []; const warnings: ReviewWarning[] = []; const uncertainties: string[] = []; const statements: string[] = [];
  const f = (group: ReviewFact['group'], id: string, label: string, value: string) => facts.push({ id, group, label, value });
  const w = (id: string, severity: Severity, text: string) => warnings.push({ id, severity, text });
  const fact = (a: Address) => plan.facts.find((x) => x.address.toLowerCase() === a.toLowerCase());
  const b = plan.binding;
  f('account', 'account', 'Account', b.account); f('account', 'chain', 'Chain id', String(b.chainId)); f('account', 'genesis', 'Genesis hash', b.genesisHash); f('account', 'entrypoint', 'EntryPoint', b.entryPoint);
  if (b.factory) f('account', 'factory', 'Factory', b.factory);
  f('account', 'pinned', 'State read at block', `${plan.pinnedBlock.number} (${plan.pinnedBlock.hash})`);
  // authenticator
  f('authenticator', 'authenticator', 'Selected signing authority (to sign this operation; your explicit choice)', plan.authenticator.address);
  f('authenticator', 'authenticator-exposure', 'Exposure of the authenticator', who(fact(plan.authenticator.address)));
  if (plan.authenticator.control) f('authenticator', 'authenticator-control', 'Control path', `${plan.authenticator.control.kind} (${plan.authenticator.control.strength})`);
  statements.push('Signing exposes the public key of the authenticating authority. The mandatory rotation in this operation retires that authority.');
  statements.push('This application never chooses the authenticating authority for you and never falls back to another one. Choose it by the threat you are recovering from: prior public-key exposure, suspected key or seed compromise, present control, independent access.');
  // replacement
  const rep = plan.replacement;
  f('replacement', 'replacement', 'Mandatory replacement authority', rep.address);
  f('replacement', 'replacement-method', 'How it was chosen', rep.method === 'pasted' ? 'pasted address (no key, no proof of possession)' : rep.method === 'generated' ? 'generated locally (encrypted keystore backup)' : `hardware-derived on a ${rep.device ?? 'device'}`);
  if (rep.path) { let p = rep.path; try { p = formatPath(parsePathString(rep.path)); } catch { /* shown as given */ } f('replacement', 'replacement-path', 'Derivation path (keep it for your future access)', p); }
  f('replacement', 'replacement-control', 'Control path', `${rep.control.kind} (${rep.control.strength})`);
  f('replacement', 'replacement-exposure', 'Exposure evidence', who(fact(rep.address)));
  statements.push('The application never retains replacement private keys. YOU must retain independent access to every replacement authority you rely on.');
  if (rep.method === 'pasted') w('pasted-replacement', 'warning', 'A pasted address: this application cannot establish who controls it or whether its key was exposed earlier; state 0 does not prove non-exposure. Your statement of independent access is recorded as a CLAIM, not as verified control.');
  if (rep.method === 'generated') w('generated-backup', rep.control.strength === 'verified' ? 'info' : 'warning', rep.control.strength === 'verified' ? 'The saved backup of the generated replacement was verified.' : 'The saved backup of the generated replacement has NOT been verified yet: signing is refused until the saved file is selected back and decrypted to the same address.');
  plan.additions.forEach((a, n) => {
    f('additions', `addition-${n}`, `Additional authority ${n + 1}`, `${a.address} (${a.method}; control ${a.control.kind}, ${a.control.strength}; ${who(fact(a.address))})`);
    if (a.method === 'pasted') w(`pasted-addition-${n}`, 'warning', `${a.address} is a pasted address: ownership and earlier exposure cannot be established; the control claim is a statement of the user.`);
    if (a.method === 'generated' && a.control.strength !== 'verified') w(`generated-addition-${n}`, 'warning', `The saved backup for the generated addition ${a.address} has not been verified yet.`);
  });
  if (plan.additions.length === 0) f('additions', 'additions-none', 'Additional authorities', 'none');
  for (const [n, r] of plan.retirements.entries()) f('retirements', `retire-${n}`, `Authority to retire ${n + 1}`, `${r} (state at the pinned block: ${fact(r)?.state ?? 'unreadable'}; ${who(fact(r))})`);
  if (plan.retirements.length === 0) {
    f('retirements', 'retire-none', 'Authorities to retire', 'none besides the authenticator');
    w('retire-advice', 'warning', 'Adding new authorities without retiring a possibly compromised one leaves that authority fully able to act (every authority has equal power; there is no special emergency key). Prefer RETIRING compromised authorities.');
  }
  // result
  f('result', 'active-after', 'Active authorities afterwards (among those examined)', plan.lockout.activeAfter.join(', ') || 'none');
  f('result', 'controllable-after', 'Of those, with a control path', plan.lockout.controllableAfter.map((c) => `${c.address} (${c.kind}, ${c.strength})`).join(', ') || 'none');
  f('result', 'assurance', 'Basis of your future control', plan.lockout.assurance === 'verified' ? 'verified control path' : plan.lockout.assurance === 'pending' ? 'a generated key whose backup is not yet verified' : 'your own statement only (a claim)');
  if (plan.lockout.assurance === 'claimed') w('control-claimed', 'warning', 'After this operation your only usable authority rests on your own STATEMENT of independent access: it was not verified by this application.');
  if (plan.lockout.assurance === 'pending') w('control-pending', 'warning', 'Your future control depends on a generated key whose saved backup has not been verified yet.');
  const unknownActive = plan.facts.filter((x) => x.role === 'remaining' && x.state === 1 && !x.control);
  if (unknownActive.length) w('unknown-remaining', 'warning', `${unknownActive.length} other authority(ies) stay active and have no known control path: ${unknownActive.map((x) => x.address).join(', ')}`);
  w('not-secured', 'info', plan.lockout.note);
  // discovery
  const d = plan.discovery;
  f('discovery', 'completeness', 'Discovery', `${d.completeness.toUpperCase()}${d.completeness === 'conditional' ? ' (conditional on the listed assumptions; never complete)' : ''}`);
  f('discovery', 'canonicality', 'Canonicality of the pinned block', d.canonicality);
  d.conditions.forEach((c, n) => f('discovery', `condition-${n}`, 'Assumption', c));
  if (d.incompleteReasons.length) d.incompleteReasons.forEach((c, n) => f('discovery', `incomplete-${n}`, 'Observed problem', c));
  if (d.completeness === 'incomplete') w('discovery-incomplete', 'warning', 'Discovery is INCOMPLETE: authorities that were not found may exist. The account is not secured by this operation alone.');
  if (d.upgradeEvidence) w('upgrade-evidence', 'warning', 'The account implementation changed during its history: earlier or later implementations may have followed other rules.');
  if (d.canonicality === 'unresolved') w('canonicality-unresolved', 'critical', 'The canonicality of the pinned block could not be re-checked (unresolved). You acknowledged this condition.');
  uncertainties.push(...d.conditions, 'Unknown authorities may exist: discovery can never prove that the listed authorities are the only ones.', 'No key is ever "known unexposed": absence of recorded evidence is not evidence of absence.');
  // fees
  f('fees', 'max-fee', 'Maximum fee you authorize', `${wei(plan.fees.maxAuthorizedFee)} = (verification ${plan.operation.verificationGasLimit} + call ${plan.operation.callGasLimit} + preVerification ${plan.operation.preVerificationGas} gas) x maxFeePerGas ${gwei(plan.fees.maxFeePerGas)}`);
  f('fees', 'priority-fee', 'Priority fee', gwei(plan.fees.maxPriorityFeePerGas));
  f('fees', 'payer', 'Who pays', plan.funding.fromAccountBalance > 0n ? `the ACCOUNT itself: ${wei(plan.funding.fromDeposit)} from its EntryPoint deposit and ${wei(plan.funding.fromAccountBalance)} from its native balance (the deposit is short)` : `the account's EntryPoint deposit (${wei(plan.funding.deposit)})`);
  f('fees', 'gas-basis', 'Gas basis', `verification: ${plan.gas.verification.basis}${plan.gas.verification.schedule ? ` (${plan.gas.verification.schedule})` : ''}; call: ${plan.gas.callGas.basis}; preVerification: ${plan.gas.preVerificationGasBasis}`);
  if (plan.execution.status === 'unknown') w('execution-unknown', 'warning', `The additional changes could not be simulated (${plan.execution.reason ?? 'unavailable'}).`);
  if (plan.fees.capped) w('fee-capped', 'info', 'The fee was limited by the cap you set.');
  // signing facts
  f('signing', 'user-op-hash', 'userOpHash (compare on your device if it shows one)', plan.userOpHash);
  const digest = hashMessage({ raw: hexToBytes(plan.userOpHash) });
  f('signing', 'eip191', 'Digest to be signed (EIP-191 of the 32 hash bytes)', digest);
  f('signing', 'plan-hash', 'Plan hash', plan.planHash);
  statements.push('Your device or wallet signs a HASH, not this plan: it cannot show you the authorities, the fee or the calldata. This review is the only place they are shown; the hash binds them.');
  // overrides and acknowledgements
  for (const o of plan.overrides.exposure) w(`override-${o.address}`, 'critical', `You overrode recorded exposure of ${o.address} (reason: ${o.reason}). Recorded evidence: ${o.evidence.map((e) => `${e.kind} on ${e.account}@${e.chainId}`).join('; ')}`);
  for (const a of plan.acknowledgements) w(`ack-${a.kind}`, 'critical', `Acknowledged: ${a.kind} - ${a.text}`);
  for (const t of plan.warnings) w(`plan-${warnings.length}`, 'warning', t);
  const critical = warnings.filter((x) => x.severity === 'critical' && !x.id.startsWith('override-') && !x.id.startsWith('ack-') && x.id !== 'canonicality-unresolved');
  return { planHash: plan.planHash, userOpHash: plan.userOpHash, eip191Digest: digest, facts, warnings, uncertainties, statements, readyForSigning: !!verification && verification.ok && critical.length === 0 };
}
