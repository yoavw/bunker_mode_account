# R1a status: `@bunker/recovery-core` (read-only milestone)

Branch `recovery/r1-readonly-app`. Evidence levels: `[auto]` automated test in this repository (unit/oracle/dev-chain on the suite's own geth `bunker-geth-rec`, test keys), `[probe]` observed once in a probe (none new in R1a), `[none]` not tested. Nothing here is audited. The contracts are unchanged.

## What exists

`packages/recovery-core` (ESM, TypeScript, viem/ox/@scure pinned; `@bunker/signer-trezor` only for the Trezor transport). Independent of `@bunker/wallet|core|cli|recovery|signers-hw|verifier|extension`: `scripts/check-boundary.mjs` and `test/boundary.test.ts` walk imports and dependencies (`@bunker/core` and `@bunker/verifier` are test oracles under `test/oracle/` only). `[auto]`

| Module | Content |
|---|---|
| `hash.ts` | EntryPoint v0.9 `userOpHash` (paymaster-signature and EIP-7702 handling), strict UserOperation JSON parsing (packed and unpacked) with limits. Oracles: core, verifier, Python. |
| `signature.ts` | strict 65-byte parse (v 27/28/31/32, low-s), recovery, `fromPersonalSign` (v 0/1/27/28 to 31/32, high-s normalization, signer check, non-65-byte blobs refused). |
| `abi.ts` | selectors/topics, encoders and strict decoders (rotateAndExecute, retireKeys, addKeys, keys, factory, Upgraded, EntryPoint). Encoders exist for R2; nothing signs or sends. |
| `rpc.ts` | the ONLY network module: JSON-RPC over an injected `fetch`, user endpoints only, retry/timeout/batch limits, validated responses, optional second endpoint with disagreement recording. |
| `chainIdentity.ts` | chain id, optional genesis hash, canonical EntryPoint code hash, factory code and `ACCOUNT_IMPLEMENTATION`. |
| `implementation.ts` | masked runtime code hashes, trust-list import, classification (`docs/recovery/IMPLEMENTATION_TRUST.md`). |
| `discovery.ts` | log enumeration (adaptive chunks, failed ranges), `keys()` at one pinned block, Upgraded evidence, derivation scan, `completeness: 'incomplete' | 'conditional'`. |
| `descriptor.ts` | strict `bunker-recovery-descriptor/1` parser, offline CREATE2 recomputation, on-chain claim checks, `bunker-expected-addresses/1` adapter. |
| `keystore.ts`, `rawkey.ts` | Web3 v3 / raw key IMPORT only (bounds before KDF, worker-capable KDF, address mismatch refused). |
| `authority.ts`, `local.ts`, `hardware.ts`, `eip1193.ts` | read-only `AccessMethod` types and implementations (private key/keystore/mnemonic, Ledger, Trezor with consent-gated temporary Prompt, EIP-6963/EIP-1193 connect and active-authority check). |
| `session.ts` | in-memory exposure/reservation aggregation, conservative merge, `bunker-recovery-session/1` JSON. |

## Evidence

* Unit + oracle tests: `npm test -w @bunker/recovery-core` `[auto]`.
* Source gates (`test/policy.test.ts`): no signing or transaction method names, no storage APIs, no `eval`/`new Function`, no console output, `fetch` only in `rpc.ts` `[auto]` (grep-level defense in depth, not a sandbox).
* Python: `PYTHONPATH=/tmp/pydeps python3 packages/recovery-core/scripts/check_recovery_vectors.py` recomputes userOpHash, signature recovery, calldata encodings, three throw-away keystores (scrypt r8/p1 and n=2^17, scrypt r1/p4, pbkdf2), the known-implementation hashes from `contracts/out`, and the descriptor fixture's CREATE2 account `[auto]`.
* Dev chain: `tests/recovery` (`npm run test:recovery-chain`, own geth container on 127.0.0.1:8646): complete discovery, external authority only, derived labels, wrong chain id, wrong factory, untrusted implementation (other code, other EntryPoint immutable), upgrade mid-history, range-limited RPC, pruned ranges, cross-RPC disagreement, descriptor counterfactual vs `factory.getAddress`, one pinned block, read-only request audit `[auto]`. The harness signs with test keys; the library cannot.

## Not claimed

* No recovery operation can be signed or sent with this package. No recovery application (UI, build, CSP) exists; R1a is the library only.
* Discovery is never "complete": at best `conditional` on log completeness; silent log truncation by a provider is detectable only by cross-checking a second endpoint.
* The canonical EntryPoint hash comes from the repository's genesis file, not from a public chain.
* Hardware: Trezor and Ledger paths are tested with fakes/mocks only (`[auto]`); no physical device was used `[none]`. EIP-1193 is tested with mocks; no real wallet `[none]`. No browser was used `[none]`.
* The keystore KDF inline mode blocks the thread; the worker path is tested with a fake worker (no real Web Worker). JavaScript gives no zeroization guarantee.
* Duplicate JSON keys in descriptors are not detected (last wins); all-uppercase addresses are accepted (FORMATS.md requires a checksum only for mixed case).
* Immutable kinds are identified by their declaration in the compiler AST (`scripts/immutable-kinds.mjs`; `ast = true` in `contracts/foundry.toml`), not by numeric AST id, which differs between compilation contexts (see `IMPLEMENTATION_TRUST.md`).
* Implementation-history completeness is only as good as the logs; a prior implementation could have changed state without events.

## Known limitations and findings

* ox 0.14.67 `Keystore.scryptAsync` ignores `r` and `p` (hard-coded r=1, p=8) and derives the wrong key for the standard r=8, p=1; this package uses the synchronous `Keystore.scrypt`. A regression test pins the bug. The primary wallet's use of `scryptAsync` (R1b) should be checked.
* The log scan halves chunks on any error until `chunk.min`; a provider that returns errors for every range yields failed ranges and an incomplete result, bounded by `maxRequests`.
* `ChainReader` compares only block-pinned and identity reads; head-dependent reads are not compared.

## Follow-ups F1-F4 (recovery-core)
`session.ts` (claims vs observed, chain binding, foreign evidence, global exposure by address), `discovery.ts` (`observedGaps`, `conditions`, `canonicality`, always-true `unknownAuthoritiesPossible`; `ChainReader.blockHashEach`), `keystore.ts` (`weakKdf`, `allowBelowFloor`). Evidence: unit tests `[auto]` (`npm test -w @bunker/recovery-core`).
