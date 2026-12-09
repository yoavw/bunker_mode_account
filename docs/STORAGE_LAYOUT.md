# Storage layout and semantics (ERC-7201 namespaced storage)

Status: implemented in `contracts/src/SimpleBunkerModeAccount.sol` (`_store()`), unchanged by the optional native (EIP-8141) implementation. Decision of the maintainer, 2026-12-07 (`DECISIONS_PENDING.md` D10): **retain namespaced storage**. Not audited, not formally verified.

## Layout

```solidity
/// @custom:storage-location erc7201:bunker.storage.Account
struct AccountStorage {
    mapping(address => uint8) keys;     // base slot + 0
    mapping(bytes32 => bool) signed;    // base slot + 1
}
// base = keccak256(abi.encode(uint256(keccak256("bunker.storage.Account")) - 1)) & ~bytes32(uint256(0xff))
//      = 0x0f2bcd2587afdbd855ad533b9b25471ecbec1fcf7a330f019d0cc94645445f00
```

| Slot | Content | Written by |
|---|---|---|
| `base + 0` (mapping) | `keys[address]`: `0` never authorised, `1` currently authorised, `2` permanently retired | `initialize` (0→1, once per proxy), `addKeys` (0→1), validation-time rotation (signer 1→2, next 0→1), `retireKeys` (0/1→2; 2→2 is a no-op) |
| `base + 1` (mapping) | `signed[hash]`: ERC-1271 registered hashes | `addSignedHash` (authenticated execution only) |
| ERC-1967 implementation slot | UUPS implementation address | `upgradeToAndCall` (authenticated execution only) |
| Initializable (OpenZeppelin v5 ERC-7201 slot) | initialization flag | `initialize` |

Nothing else is stored. In particular **no storage in the low slots 0, 1, 2, …** and no storage added by the optional native (EIP-8141) implementation, so the minimal and native implementations share one layout and an account can be upgraded between them in both directions with state and registered hashes preserved (tested in the EVM, and on one native client at one draft revision; see `docs/native/NATIVE_FEASIBILITY.md`).

## State semantics of `keys`

* `0`: eligible for future authorisation (as a replacement signer).
* `1`: currently authorised to sign UserOperations (and native transactions).
* `2`: **permanently prohibited from authorisation while a bunker implementation remains installed**. Terminal: no function of the implementation writes anything but `2` to an address whose state is `2`. Reached by being the authenticating signer of an operation, or through `retireKeys` (including for never-authorised addresses).
* Complete transition model: `0→1` initialization, mandatory rotation, `addKeys`; `0→2` `retireKeys`; `1→2` mandatory rotation, `retireKeys`; `2→2` idempotent `retireKeys`. **No transition out of `2`**; `addKeys` reverts on the zero address and on any state-1 or state-2 key. The number of active keys is not stored anywhere (no counter, no enumerable set); it can grow only through `addKeys`.
* Every authorised key has equal contract-level authority; "emergency" is a derivation convention (`KEY_DERIVATION.md`), not an on-chain role. There is no epoch, role or privileged recovery authority.

## Why namespaced storage here

Bunker mode is intentionally a *temporary* account implementation: a user may later move to an entirely different wallet implementation, possibly written by an unrelated team, **without changing the account address**. Unlike a conventional upgradeable application, the future implementation cannot be assumed to know this layout. A mapping in low slots could then collide semantically: a new implementation with an `owner`-style mapping at the same base slot that treats any nonzero value as an authorised owner would turn our retired keys (value `2`) into owners. The ERC-7201 namespace puts both mappings at hash-derived locations that an unrelated implementation will not use by accident. The only first-party assembly in the minimal account is the 3-line slot accessor; that cost is accepted.

## What this does and does not give

* It **reduces the risk of accidental collisions** with another implementation's ordinary variables, and keeps the native implementation's extra state (none) from colliding.
* It does **not** by itself guarantee safe migration to an arbitrary future wallet implementation. An implementation reading the same namespace (or any slot, deliberately) can interpret or overwrite it; the new implementation's initialization requirements (an `initializer`/owner setup that the proxy's existing initialization flag might block or bypass), storage layout and authorization model must be considered by whoever authorizes the upgrade. After an authorised upgrade to a different implementation none of this document's guarantees (nor the properties in `FORMAL_VERIFICATION_PLAN.md`) hold.
* Within bunker implementations, ERC-7201 plus the shared layout is what makes upgrading minimal ↔ native state-preserving; the test `NativeUpgradeTest` compares `keys`, the registered hash and the implementation slot after each step.

## Tests

`contracts/test/native/NativeBunkerModeAccount.t.sol` (`NativeUpgradeTest`), `tests/native/test/account.mjs` U1 (one real client), `SimpleBunkerModeAccount.t.sol` (`test_upgrade_*`), invariant model over `keys`.
