# Implementation trust (recovery-core, decision D3 / D12)

Status: implemented in `packages/recovery-core/src/implementation.ts` (R1a, read-only). Evidence `[auto]`: unit tests, a regeneration test, a Python recomputation and the dev-chain suite. No audit.

## What is trusted, exactly

Trust comes only from (a) the **built-in list** below and (b) a trust list the user **explicitly imports** (`bunker-implementation-trust/1`). A recovery descriptor never adds trust and an address alone is never identity.

Runtime bytecode embeds deployment-specific values (immutables), so the hash is taken over the runtime code with every immutable region (compiler `immutableReferences`, each 32 bytes) **zeroed**. The zeroed values are then checked separately: every `entryPoint` region must equal the expected EntryPoint v0.9 address (left padded), every `self` region must equal the implementation's own address.

| Contract | Built from | Masked runtime code hash (keccak256) | Length | Immutable regions |
|---|---|---|---|---|
| SimpleBunkerModeAccount | `contracts/src/SimpleBunkerModeAccount.sol` | `0xec36c8366bbcd970cec8d1582929c8f3de02b1b5240203739aa0927b8c8fa88c` | 8332 | entryPoint@551, entryPoint@1022, entryPoint@1518, self@3036, self@3280, entryPoint@4062, entryPoint@6536 |
| BunkerAccountFactory | `contracts/src/BunkerAccountFactory.sol` | `0xf243032ce0f2bfbc9b47581e9e0d70f4ed806be95edad7e88ff90a9410a36b0b` | 1910 | implementation@217, implementation@500, implementation@880 |
| OpenZeppelin ERC1967Proxy (account runtime) | `lib/openzeppelin-contracts` | `0x7f79b8b370510aa3a9ea8536a9459c92de9493272cd5fe45c02364cfe254a9a7` | 100 | none |
| EntryPoint v0.9.0 (canonical address, raw hash) | genesis deployment | `0x14ee3fe0191de027aecf20ffd7dbd985f5023b898fa429485d2dfe2286b42750` | 22425 | n/a (hash is valid only at `0x433709009B8330FDa32311DF1C2AFA402eD8D009`) |

Build: solc 0.8.28+commit.7893614a, evm `cancun`, via-IR, optimizer runs 1000000, `bytecode_hash = none` (`contracts/foundry.toml`). A different compiler or settings give different hashes and are NOT recognized.

## How the list is generated

`node packages/recovery-core/scripts/gen-implementation-hashes.mjs` (after `forge build`) reads `contracts/out`, zeroes the immutable regions and writes `src/known-implementations.json` (also the ERC1967Proxy creation code used to recompute counterfactual addresses offline). `--check` regenerates and fails on any difference; `test/implementation.test.ts` does the same, and `scripts/check_recovery_vectors.py` recomputes the hashes independently in Python. solc keys `immutableReferences` by AST id, and AST ids differ between compilation contexts (the full repository, the ERC-4337-only copy without `native/`, other Foundry versions), so no id is pinned anywhere. `contracts/foundry.toml` sets `ast = true` (the AST goes into the artifacts; no bytecode changes) and `scripts/immutable-kinds.mjs` identifies each immutable by its declaration (`__self` of OZ UUPSUpgradeable, `ENTRY_POINT`, `ACCOUNT_IMPLEMENTATION`): declaring source, contract and variable, checked against `linearizedBaseContracts` and against exactly the keys the compiler reports. An unknown, missing, ambiguous or inconsistent mapping, or an artifact without AST, makes the generator and the test fixtures fail instead of guessing (`test/immutableKinds.test.ts`). The canonical EntryPoint hash comes from `tests/bundler/env/genesis.json` (the canonical v0.9.0 deployment; `tests/bundler/env/verify-entrypoint.mjs` shows the compiled EntryPoint equals it modulo immutables and the metadata trailer). It is NOT checked against a public network in this repository.

## Classification of an account (`classifyImplementation`)

The ERC-1967 slot `0x360894a1...2bbc` is read with `eth_getStorageAt` at a **pinned block number**, never through a proxy function; the implementation code is fetched at the same block. Results:

* `trusted-current`: masked hash found (built-in or imported), EntryPoint immutable matches the expected EntryPoint (and the trust entry names it), `self` immutable matches, **and** the account's own runtime code equals the known ERC1967Proxy.
* `untrusted`: anything else with an implementation (unknown hash, other EntryPoint, foreign self immutable, no code, look-alike proxy), with reasons.
* `not-a-proxy`: no code at the account, empty or malformed slot.
* `unreadable`: an RPC error.

## Advanced trust-list import

`{"format":"bunker-implementation-trust/1","entries":[{"codeHashMasked":"0x..","entryPoint":"0x..","note":"..","codeLength":N?,"immutables":[{"kind":"entryPoint|self","start":N,"length":32}]?}]}`. Limits: 64 KiB, 32 entries, note 256 chars, 16 regions, strict unknown-field rejection. `immutables`/`codeLength` default to the built-in account layout; another build must state its regions (a deviation from the brief's three-field shape: a hash cannot be reproduced without the regions). An imported entry is trusted only for the EntryPoint it names and only if that equals the expected one.

## Current implementation versus history

This classifies the **current** implementation only. History is handled by `discoverAuthorities` (Upgraded logs, implementation at creation from the factory log); any evidence of a change makes the result `incomplete`, and a recognized current implementation does not show that earlier ones used the same event or storage rules.
