#!/usr/bin/env node
// bunker-verify <file.json|-> [--chain-id N] [--entry-point ADDR] [--expected-signer ADDR] [--expected-next ADDR] [--expected-list FILE] [--signature 0x..] [--rpc URL] [--handle-ops-calldata 0x.. ] [--index N]
import { readFileSync } from 'node:fs';
import type { Address, Hex } from 'viem';
import { formatReport, operationsFromHandleOps, verifyOperation } from './verify.ts';

const args = process.argv.slice(2);
const flag = (k: string): string | undefined => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const file = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1]!.startsWith('--')));
try {
  const chainId = Number(flag('chain-id'));
  if (!Number.isInteger(chainId) || chainId <= 0) throw new Error('--chain-id is required (the chain id is part of the signed digest)');
  let ops: Record<string, unknown>[];
  const hoc = flag('handle-ops-calldata');
  if (hoc) ops = operationsFromHandleOps(hoc as Hex);
  else {
    if (!file) throw new Error('usage: bunker-verify <operation.json|-> --chain-id N [--expected-signer A] [--expected-next A] [--rpc URL]');
    const j = JSON.parse(readFileSync(file === '-' ? 0 : file, 'utf8'), (_k, v) => v) as Record<string, unknown>;
    ops = [j];
  }
  const idx = Number(flag('index') ?? 0);
  const out = await verifyOperation({ operation: ops[idx]!, chainId, entryPoint: flag('entry-point') as Address | undefined, signature: flag('signature') as Hex | undefined, expectedSigner: flag('expected-signer') as Address | undefined, expectedNext: flag('expected-next') as Address | undefined, expectedList: flag('expected-list') ? readFileSync(flag('expected-list')!, 'utf8') : undefined, rpc: flag('rpc') });
  console.log(formatReport(out));
  process.exitCode = out.findings.some((f) => f.blocking) ? 2 : 0; // 2 = the operation is wrong or unsafe as it stands; security-sensitive operations alone do not change the exit code
} catch (e) { console.error(`error: ${(e as Error).message}`); process.exitCode = 1; }
