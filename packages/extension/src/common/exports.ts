// Operation exports for the INDEPENDENT verifier. The format is the one the CLI's `export` writes (W.operationJson): nothing browser-specific.
// An unsigned export is a pure function of what the journal recorded when the operation was prepared: it requests no signature, authorises no key and discloses no signature.
// A signed export carries a real signature and is security-sensitive.
import { W } from './ctx.ts';

export const unsignedJson = (journal: W.ExposureJournal, hash: `0x${string}`): string => {
  const rec = journal.ledger().ops.get(hash); if (!rec) throw new Error(`unknown operation ${hash}`);
  const f = rec.prepared.fields as W.OpFields | undefined; if (!f) throw new Error('the journal holds no operation fields for this operation');
  return W.operationJson(f); // no signature, by construction
};
export const signedJson = (journal: W.ExposureJournal, hash: `0x${string}`): string => { const s = W.loadSigned(journal, hash); return W.operationJson(s, s.signature); };
export function download(name: string, text: string): string {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 10_000); return url;
}
export const VERIFY_HELP = [
  'INDEPENDENT verification (this extension cannot do it for you: a page that runs the same code as the wallet is not an independent check):',
  '1. Take the exported JSON to the independent verifier: the offline single-file page (packages/verifier/dist/verifier.html, built from YOUR copy of the source tree) opened in a different browser or on another machine, or `bunker-verify op.json --chain-id N`.',
  '2. Produce the expected-address list with the independent recovery tool, NOT with this wallet and not from this extension\'s storage: `bunker-recover export-addresses --rpc URL --chain-id N --factory ADDR --family F --index I --signer hardware --role normal --from 0 --count 16 --out expected.json`.',
  '3. In the verifier give it the chain id and that list (`--expected-list expected.json`, or the page\'s "Expected-address list" box). A match says only that the REPLACEMENT address equals an entry of the list you supplied; it does not say the list is authentic.',
  '4. Compare the userOpHash the verifier prints with the one this window shows and with the message the device displays (the device shows the 32-byte hash, not the operation).',
].join('\n');
