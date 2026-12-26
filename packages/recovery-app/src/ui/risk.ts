// The user-facing presentation of a replacement/addition authority that has recorded exposure evidence (R4b, R4 review section 1). The MAIN warning is short and plain (this key may already have been
// exposed; authorizing it may undermine Bunker protection; choosing another fresh address is preferable). The full address and the detailed evidence are in an expandable section. The deterministic
// confirmation BINDING (address plus the current evidence) is unchanged: it is shown in the expandable section and is what a confirmation carries; the short text is never a confirmation by itself.
import { structuredRisk } from '@bunker/recovery-core/plan';
import type { StructuredRisk } from '@bunker/recovery-core/plan';
import type { ExposureEvidence } from '@bunker/recovery-core';
import { details, h, notice, p } from '../dom.ts';
import type { Child } from '../dom.ts';
import type { Address } from 'viem';

export function riskFromEvidence(address: string, evidence: readonly ExposureEvidence[]): StructuredRisk { return structuredRisk(address as Address, evidence); }
/** the plain main warning (no address, no evidence): rendered as a notice */
export const riskWarning = (r: StructuredRisk): HTMLElement => notice('warn', h('strong', null, 'This address may already be exposed. '), r.summary);
/** the expandable section: the full address, the evidence in plain words, and (optionally) the exact binding a confirmation must carry */
export function riskDetails(r: StructuredRisk, o: { binding?: boolean; open?: boolean } = {}): HTMLDetailsElement {
  const d = details('Show the address and the evidence', h('dl', { class: 'facts' }, h('dt', null, 'Address'), h('dd', { class: 'mono addr', 'data-risk-address': r.replacementAddress }, r.replacementAddress)),
    h('ul', { class: 'risk-evidence' }, ...r.evidence.map((e) => h('li', { 'data-evidence-kind': e.kind }, `${e.plain} (${e.kind}; ${e.account}@${e.chainId}; ${e.source})`))),
    o.binding ? h('div', null, p('The exact statement a confirmation is bound to (it names this address and the evidence above; if the evidence changes, it changes):'), h('blockquote', { class: 'risk-statement' }, r.binding)) : null);
  d.classList.add('risk-details'); if (o.open) d.open = true; return d;
}
/** warning + expandable details, as one block; `extra` goes after the details (a confirmation checkbox, an override form) */
export function riskBlock(r: StructuredRisk, o: { binding?: boolean; open?: boolean } = {}, ...extra: Child[]): HTMLElement {
  return h('div', { class: 'risk card', 'data-address': r.replacementAddress }, riskWarning(r), riskDetails(r, o), ...extra);
}
