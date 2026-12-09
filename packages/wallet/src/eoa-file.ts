// Node file storage of the submission EOA (scrypt + AES-256-GCM encrypted file, or an explicit unencrypted opt-in for unattended use). Not part of the platform-free
// root export: import from `@bunker/wallet/node`. The browser keeps the same kind of key in the PBKDF2 vault (vault.ts).
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';

interface FileV1 { version: 1; address: Address; mode: 'encrypted' | 'plaintext'; kdf?: { name: 'scrypt'; n: number; r: number; p: number; salt: string }; iv?: string; tag?: string; ct?: string; key?: Hex }
const SCRYPT = { n: 1 << 15, r: 8, p: 1 } as const;
const kdf = (pass: string, salt: Buffer, n: number, r: number, p: number): Buffer => scryptSync(pass, salt, 32, { N: n, r, p, maxmem: 256 * 1024 * 1024 });

export function saveEoa(path: string, key: Hex, opts: { passphrase?: string; plaintextUnattended?: boolean }): Address {
  const address = privateKeyToAccount(key).address;
  let f: FileV1;
  if (opts.passphrase) {
    const salt = randomBytes(16); const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', kdf(opts.passphrase, salt, SCRYPT.n, SCRYPT.r, SCRYPT.p), iv);
    c.setAAD(Buffer.from(address.toLowerCase()));
    const ct = Buffer.concat([c.update(Buffer.from(key.slice(2), 'hex')), c.final()]);
    f = { version: 1, address, mode: 'encrypted', kdf: { name: 'scrypt', ...SCRYPT, salt: salt.toString('hex') }, iv: iv.toString('hex'), tag: c.getAuthTag().toString('hex'), ct: ct.toString('hex') };
  } else if (opts.plaintextUnattended) f = { version: 1, address, mode: 'plaintext', key };
  else throw new Error('refusing to store the submission key unencrypted without the explicit unattended opt-in; supply a passphrase');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (existsSync(path)) throw new Error(`${path} already exists: replacing a submission key needs the explicit replace flow (balance check and sweep offer)`);
  writeFileSync(path, JSON.stringify(f, null, 2), { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best effort */ }
  return address;
}
export const eoaInfo = (path: string): { address: Address; mode: FileV1['mode'] } => { const f = JSON.parse(readFileSync(path, 'utf8')) as FileV1; return { address: f.address, mode: f.mode }; };

export function loadEoaKey(path: string, passphrase?: string): Hex {
  const f = JSON.parse(readFileSync(path, 'utf8')) as FileV1;
  if (f.mode === 'plaintext') return f.key!;
  if (!passphrase) throw new Error('the submission key is encrypted: a passphrase is required');
  const d = createDecipheriv('aes-256-gcm', kdf(passphrase, Buffer.from(f.kdf!.salt, 'hex'), f.kdf!.n, f.kdf!.r, f.kdf!.p), Buffer.from(f.iv!, 'hex'));
  d.setAAD(Buffer.from(f.address.toLowerCase())); d.setAuthTag(Buffer.from(f.tag!, 'hex'));
  const key = (`0x${Buffer.concat([d.update(Buffer.from(f.ct!, 'hex')), d.final()]).toString('hex')}`) as Hex;
  if (privateKeyToAccount(key).address.toLowerCase() !== f.address.toLowerCase()) throw new Error('decrypted key does not match the recorded address');
  return key;
}
