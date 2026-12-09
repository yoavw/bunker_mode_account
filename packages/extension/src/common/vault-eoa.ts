// The submission EOA in the extension: an independent random key (never derived from the bunker seed), stored ONLY as a password-protected vault record
// (PBKDF2-SHA-256 ≥ 600 000 iterations + AES-256-GCM, versioned). The decrypted key exists only in the memory of the extension page that unlocked it; it is never put in
// chrome.storage (session or otherwise). Ordinary bundler submission and reconciliation never need it.
import { privateKeyToAccount } from 'viem/accounts';
import { bytesToHex, hexToBytes, type Address, type Hex } from 'viem';
import { W } from './ctx.ts';
import { kvGet, kvPut } from './db.ts';

export interface EoaRecord { address: Address; rec: W.VaultRecord }
export async function createEoa(password: string): Promise<Address> {
  if (await kvGet('vault:eoa')) throw new Error('a submission EOA already exists: replacing it needs the explicit replace flow (balance check and sweep)');
  const key = W.generateEoaKey(); const address = privateKeyToAccount(key).address;
  const rec = await W.sealSecret(password, hexToBytes(key), `eoa:${address.toLowerCase()}`);
  await kvPut('vault:eoa', { address, rec } satisfies EoaRecord); return address;
}
export const eoaAddress = async (): Promise<Address | undefined> => (await kvGet<EoaRecord>('vault:eoa'))?.address;
export async function unlockEoa(password: string) {
  const v = await kvGet<EoaRecord>('vault:eoa'); if (!v) throw new Error('no submission EOA has been created');
  const key: Hex = bytesToHex(await W.openSecret(password, v.rec));
  const acct = privateKeyToAccount(key); if (acct.address.toLowerCase() !== v.address.toLowerCase()) throw new Error('decrypted key does not match the recorded address');
  return acct; // lives in this page's memory only
}
