// Builds the chain reader from the endpoints the USER typed. All network access lives in @bunker/recovery-core (rpc.ts); this file never names a network API.
import { ChainReader, RecoveryError, platformRpcClient } from '@bunker/recovery-core';
import type { RpcClient } from '@bunker/recovery-core';

/** absolute http(s) URL; a path such as `/rpc` is resolved against the page origin ONLY when the page itself is served over http(s) (the optional local proxy) */
export function resolveEndpoint(input: string, base: string | undefined = typeof location === 'undefined' ? undefined : location.href): string {
  const s = input.trim();
  if (s === '') throw new RecoveryError('bad-endpoint', 'enter the address of your Ethereum node (RPC endpoint)');
  if (s.startsWith('/') && !s.startsWith('//')) {
    if (!base || !/^https?:/i.test(base)) throw new RecoveryError('bad-endpoint', 'a path such as /rpc only works when this page is served by the local server; type a full http(s):// address instead');
    return new URL(s, base).toString();
  }
  return s;
}
/** the endpoints the user typed in step 1, resolved (kept in memory only): the default destination of the outer transaction in direct mode is the same node */
let typedPrimary = '';
export const primaryEndpointText = (): string => typedPrimary;
/** an RPC client for a SUBMISSION destination: no automatic retries, so every send is a visible, recorded attempt (an automatic retry would only be an identical retransmission) */
export const submissionClient = (endpoint: string): RpcClient => platformRpcClient(resolveEndpoint(endpoint), { retries: 0 });
export function makeReader(primary: string, secondary: string): ChainReader {
  typedPrimary = primary.trim();
  const p = platformRpcClient(resolveEndpoint(primary));
  const s = secondary.trim() === '' ? undefined : platformRpcClient(resolveEndpoint(secondary));
  return new ChainReader(p, s);
}
