// EIP-1193 browser wallets, READ-ONLY: EIP-6963 discovery, an explicit Connect (eth_requestAccounts), the selected address, verification of its authorization
// through OUR node, and handling of accountsChanged/disconnect. No signature, test signature, chain switch or transaction is ever requested from a provider.
import { boundedRead, connect, currentAccounts, discoverProviders, startConnection, verifyActiveAuthority, watch, withSnapshot } from '@bunker/recovery-core';
import type { AuthorityCheck, Eip1193Provider, ProviderDetail } from '@bunker/recovery-core';
import type { Address } from 'viem';
import type { VerifiedAccount } from './state.ts';

/**
 * The wallets this page can offer, as EXPLICIT provider objects. EIP-6963 announcements are the primary source: each one carries its own provider object and its own `info` (name, rdns, uuid) and is listed under
 * the name the WALLET announced. `window.ethereum` (and the legacy `window.ethereum.providers` array) is listed only for a provider object that no announcement carries, under a neutral name that says it did
 * not identify itself. A wallet is NEVER named from a provider flag such as `isMetaMask` (any extension can set it, and several wallets compete for `window.ethereum`); the page always uses the provider object
 * the user selected, never whatever `window.ethereum` happens to point to.
 */
export async function findProviders(): Promise<ProviderDetail[]> {
  const found = await discoverProviders(window, (type) => new Event(type), 400);
  const w = window as unknown as { ethereum?: Eip1193Provider & { providers?: unknown } };
  const legacy: Eip1193Provider[] = []; const eth = w.ethereum;
  if (eth && typeof eth.request === 'function') legacy.push(eth);
  if (eth && Array.isArray(eth.providers)) for (const x of eth.providers.slice(0, 16)) if (x && typeof (x as Eip1193Provider).request === 'function') legacy.push(x as Eip1193Provider);
  let n = 0;
  for (const l of legacy) {
    if (found.some((f) => f.provider === l) || found.some((f) => f.info.uuid.startsWith('window.ethereum') && f.provider === l)) continue;
    n += 1;
    found.push({ info: { uuid: n === 1 && l === eth ? 'window.ethereum' : `window.ethereum#${n}`, name: l === eth ? 'Browser wallet (window.ethereum)' : `Browser wallet (legacy provider ${n})`, rdns: 'window.ethereum', icon: '' }, provider: l });
  }
  return found;
}
/** the name shown for a wallet: exactly what it announced (EIP-6963 info), with its reverse-DNS id so that two wallets with the same name can be told apart; a legacy provider says it did not identify itself */
export const walletName = (d: ProviderDetail): string => (d.info.rdns.startsWith('window.ethereum') ? `${d.info.name}, did not identify itself` : d.info.name);
export const walletId = (d: ProviderDetail): string => (d.info.rdns.startsWith('window.ethereum') ? 'no EIP-6963 identity' : d.info.rdns);
export { boundedRead, connect, currentAccounts, startConnection, watch };
export async function verifyAddress(v: VerifiedAccount, address: Address): Promise<AuthorityCheck> {
  // R4b: a FRESH snapshot for every lookup (the block of step 2 may be long gone on a node that keeps only recent state)
  return (await withSnapshot(v.reader, (snap) => verifyActiveAuthority(v.reader, v.account, address, snap.number))).value;
}
