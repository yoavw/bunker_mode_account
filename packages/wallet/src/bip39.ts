// Thin wrapper so the software signer needs no extra dependency: viem re-exports BIP-39 helpers.
import { mnemonicToSeedSync as m } from '@scure/bip39';
export const mnemonicToSeedSync = (mnemonic: string, passphrase = ''): Uint8Array => m(mnemonic, passphrase);
