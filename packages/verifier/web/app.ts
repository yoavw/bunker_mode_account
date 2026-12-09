// Single-file offline UI: paste an operation (bundler JSON, packed JSON, or handleOps calldata), enter the chain id and the addresses you
// obtained independently, read the report. No network access (the page's CSP forbids it), no storage, no analytics.
import { formatReport, operationsFromHandleOps, verifyOperation } from '../src/index.ts';
import type { Address, Hex } from 'viem';

const $ = (id: string) => document.getElementById(id) as HTMLInputElement & HTMLTextAreaElement;
$('run').addEventListener('click', async () => {
  const out = $('out');
  try {
    const raw = $('op').value.trim();
    const chainId = Number($('chain').value);
    if (!Number.isInteger(chainId) || chainId <= 0) throw new Error('enter the chain id (it is part of the signed digest)');
    const ops = raw.startsWith('0x') ? operationsFromHandleOps(raw as Hex) : [JSON.parse(raw) as Record<string, unknown>];
    const rep = await verifyOperation({
      operation: ops[Number($('idx').value || 0)]!, chainId, entryPoint: ($('ep').value.trim() || undefined) as Address | undefined,
      expectedSigner: ($('signer').value.trim() || undefined) as Address | undefined, expectedNext: ($('next').value.trim() || undefined) as Address | undefined, expectedList: $('list').value.trim() || undefined,
    });
    out.textContent = formatReport(rep);
  } catch (e) { out.textContent = `error: ${(e as Error).message}`; }
});
