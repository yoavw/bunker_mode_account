// Plain-language explanation of failures. Messages from the core never contain secrets or full endpoint URLs.
import { KeystoreError, ParseError, RecoveryError, RpcError } from '@bunker/recovery-core';

export interface Explained { title: string; detail: string; help: string[] }
export const CORS_HELP: string[] = [
  'A web page may only talk to a node that explicitly allows it (CORS). A node started with default settings usually does not.',
  'Option 1: allow this page on your node (for example geth: --http.corsdomain "*"). Public RPC providers normally already allow browsers.',
  'Option 2: run the optional local server shipped with this tool: node tools/serve.mjs --rpc http://YOUR-NODE (or, without Node, python3 tools/serve.py --rpc http://YOUR-NODE), open the printed 127.0.0.1 address and type /rpc as the endpoint. To submit, add --bundler URL and/or --allow-submit (paths /bundler and /rpc-submit). The proxy only forwards your requests, each path with its own method list; it is not trusted for correctness.',
  'Also check that the address is right, that the node is running, and that a page opened from https:// is not asked to use a plain http:// node (browsers block that).',
];
const KEYSTORE_TEXT: Record<string, string> = {
  'too-large': 'This file is larger than a keystore can be (64 KiB). It was not opened.',
  'bad-encoding': 'This file is not UTF-8 text, so it is not a keystore.',
  'bad-json': 'This file is not valid JSON, so it is not a keystore.',
  'bad-shape': 'This file does not have the structure of a keystore.',
  'bad-version': 'Only keystore version 3 (Web3 Secret Storage) is supported.',
  'bad-cipher': 'This keystore uses an unsupported cipher (only aes-128-ctr is supported).',
  'bad-ciphertext': 'This keystore does not hold exactly one 32-byte private key.',
  'bad-iv': 'This keystore has a malformed initialisation vector.',
  'bad-mac': 'This keystore has a malformed integrity value.',
  'bad-kdf': 'This keystore asks for key-derivation settings outside the safe range this tool accepts (too little or far too much work). It was refused BEFORE any heavy computation, so nothing was run.',
  'kdf-below-floor': 'This keystore protects the key with less key-derivation work than this tool accepts by default, so the file is easy to brute-force. It was refused BEFORE any heavy computation. If this is an existing backup you must read, tick the Advanced option below the file chooser, and then replace the backup with a new one.',
  'bad-address': 'The address field of this keystore is malformed.',
  'bad-metadata': 'The extra information in this keystore is malformed or too large.',
  'mac-mismatch': 'Wrong password, or the file is damaged. Nothing was imported. Type the password again.',
  'bad-key': 'The file decrypted to something that is not a valid private key.',
  'address-mismatch': 'The address written in the file does not match the key inside it. The import was refused.',
  'kdf-failed': 'The key derivation failed.',
};
export function explainError(e: unknown): Explained {
  // R4b: the node does not serve the state of RECENT blocks (not an archive node, or it lags): never presented as an unknown or incompatible account implementation; the raw node text is kept for diagnostics
  if (e instanceof RecoveryError && e.code === 'historical-state-unavailable') return { title: 'The node could not serve recent state', detail: e.message, help: ['This is about the node, not about your account or its implementation. The tool already retried on newer blocks automatically.', 'Try again in a moment, or use a node that serves the state of the latest block (any normal full node does).'] };
  if (e instanceof RpcError) {
    if (e.kind === 'transport') return { title: 'Could not reach the node', detail: `${e.message}. The browser reported a network failure; the most common cause on a local node is CORS.`, help: CORS_HELP };
    if (e.kind === 'timeout') return { title: 'The node did not answer in time', detail: e.message, help: ['Check that the node is running and reachable, then try again.'] };
    if (e.kind === 'http') return { title: 'The node refused the request', detail: e.message, help: ['A key may be missing from the endpoint address, or the provider may be rate limiting you.'] };
    if (e.kind === 'invalid-response') return { title: 'The node sent an answer this tool does not accept', detail: e.message, help: ['Nothing from this answer was used. Check that the address really is an Ethereum JSON-RPC endpoint.'] };
    return { title: 'The node reported an error', detail: e.message, help: [] };
  }
  if (e instanceof KeystoreError) return { title: 'Keystore not imported', detail: KEYSTORE_TEXT[e.code] ?? 'The keystore could not be imported.', help: [] };
  if (e instanceof ParseError) return { title: 'File refused', detail: `${e.message}. Nothing from the file was used.`, help: [] };
  if (e instanceof RecoveryError) return { title: 'Cannot continue', detail: e.message, help: [] };
  const name = (e as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return { title: 'The browser refused the request', detail: 'The browser did not allow this action (permission denied, or the page is not allowed to use this feature here).', help: ['Hardware access needs a secure page (https:// or http://127.0.0.1) and a Chromium-based browser.'] };
  return { title: 'Something went wrong', detail: e instanceof Error ? e.message.slice(0, 200) : 'unexpected error', help: [] };
}
/** Ledger status words -> advice (hw-app-eth / transport errors carry a numeric statusCode) */
export function explainLedger(e: unknown): Explained {
  const sc = (e as { statusCode?: number } | null)?.statusCode;
  const name = (e as { name?: string } | null)?.name;
  if (sc === 0x6e00 || sc === 0x6d00 || sc === 0x6e01 || sc === 0x6511 || sc === 0x6a82) return { title: 'Open the Ethereum app on your Ledger', detail: 'The Ledger answered but the Ethereum app is not open (or not installed).', help: ['Unlock the Ledger, open the Ethereum app, then try again.'] };
  if (sc === 0x5515 || sc === 0x6b0c) return { title: 'The Ledger is locked', detail: 'Unlock the device with its PIN, open the Ethereum app, then try again.', help: [] };
  if (sc === 0x6985) return { title: 'Refused on the device', detail: 'The request was refused on the Ledger. Nothing changed.', help: [] };
  if (name === 'TransportOpenUserCancelled' || name === 'NotFoundError') return { title: 'Nothing changed', detail: 'No device was chosen.', help: [] };
  if (name === 'TransportInterfaceNotAvailable') return { title: 'The Ledger is busy', detail: 'Another program or browser tab may be using the device. Close it and try again.', help: [] };
  return explainError(e);
}
