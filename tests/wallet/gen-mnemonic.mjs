#!/usr/bin/env node
// Generates a fresh DISPOSABLE BIP-39 mnemonic for the interactive software test, once, into .bunker-dev/sw-<profile>.mnemonic (mode 0600).
// It never prints the mnemonic. Refuses to overwrite an existing file unless --force. The file is read only by tests/wallet/sw-env.sh.
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { existsSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const args = process.argv.slice(2);
const profile = args.find((a) => !a.startsWith('--')) ?? process.env.SW_PROFILE ?? 'interactive';
const dir = join(fileURLToPath(new URL('../../.bunker-dev/', import.meta.url)));
const file = join(dir, `sw-${profile}.mnemonic`);
mkdirSync(dir, { recursive: true, mode: 0o700 });
if (existsSync(file) && !args.includes('--force')) { console.log(`${file} already exists: kept (the same disposable mnemonic is reused; pass --force to replace it, which makes accounts created with the old one unreachable)`); process.exit(0); }
writeFileSync(file, `# DISPOSABLE TEST MNEMONIC for the local dev chain only. Never put a real seed here.\n${generateMnemonic(wordlist, 128)}\n`, { mode: 0o600 });
chmodSync(file, 0o600);
console.log(`new disposable mnemonic written to ${file} (mode 0600, not printed)`);
