# `SimpleBunkerModeAccount` compared with the standard `SimpleAccount` (account-abstraction v0.9.0)

Purpose: a reviewer who knows `SimpleAccount` should be able to find every bunker-specific difference here and understand why it exists.
Source of truth: `contracts/src/SimpleBunkerModeAccount.sol` (about 140 non-blank, non-comment lines by a simple count, including the storage struct and events; see `SIMPLIFICATION_REPORT.md`) against `lib/account-abstraction/contracts/accounts/SimpleAccount.sol` (73 non-comment lines).
`BaseAccount`, `TokenCallbackHandler`, `UUPSUpgradeable`, `Initializable` (OpenZeppelin), `ECDSA` and `MessageHashUtils` (OpenZeppelin) are **inherited or imported unchanged**. Not audited, not formally verified.

## 1. What is the same

| | Reused from |
|---|---|
| `validateUserOp`, `_requireFromEntryPoint`, `_payPrefund`, nonce handling, `getNonce`, `Call` struct, `executeBatch` loop and `ExecuteError` | `BaseAccount` (unchanged) |
| `entryPoint()` as an immutable, `_disableInitializers()` in the constructor, `receive()`, `addDeposit`, `getDeposit` | same as `SimpleAccount` |
| UUPS upgrades (`upgradeToAndCall`, `proxiableUUID`, ERC-1967 slot), authorisation by `_authorizeUpgrade` | `UUPSUpgradeable`; the check is `msg.sender == address(this)` where `SimpleAccount` allows `owner` or `this` |
| Token callbacks (ERC-721/1155 receive, ERC-165) | `TokenCallbackHandler` (unchanged) |
| ECDSA recovery with low-`s` and zero-address rejection; EIP-191 wrapping | OpenZeppelin `ECDSA.tryRecover`, `MessageHashUtils.toEthSignedMessageHash` |
| The signed digest: the standard EntryPoint `userOpHash` | `EntryPoint` (as `SimpleAccount`) |
| Counterfactual deployment: `ERC1967Proxy` + `Create2`, `initCode = factory ‖ createAccount(...)` | same pattern as `SimpleAccountFactory`; the factory is first-party (`BunkerAccountFactory`, 32 lines) because `initialize` takes a key list |

## 2. What differs, and why it is necessary

| # | Difference | Why bunker mode needs it |
|---|---|---|
| 1 | `address owner` → `mapping(address => uint8) keys` (0 never, 1 active, 2 retired) in an ERC-7201 namespaced struct; `initialize(address[])` (non-empty, non-zero, distinct) | several independent signing authorities (rotating + emergency); "retired" must be terminal (a retired key can never be used again) |
| 2 | `rotateAndExecute(next, calls)` is the only execution entry point of a UserOperation; it is `EntryPoint`-only, ignores `next` and forwards `calls` to `executeBatch` (the existing `BaseAccount` infrastructure) | puts the replacement signer into `callData`, so the standard `userOpHash` already commits to it: no custom digest, domain or signature field |
| 3 | `_validateSignature`: read `next` (one fixed head word, structure checked, malformed ⇒ revert: `MalformedOperation` for selector/length, the standard `abi.decode` revert for a dirty address word); recover signer; check `keys[signer] == 1`, `next ≠ 0`, `keys[next] == 0`; **then** retire the signer and authorise `next` (two writes) | validation-time atomic rotation: the key whose public key the signature exposes is retired even if execution reverts or runs out of gas; a failed authentication writes nothing. Nothing else happens in validation |
| 4 | `_recover`: 65 bytes; `v` 27/28 → typed `userOpHash`, `v` 31/32 → `personal_sign` wrapping (Safe convention); anything else fails | hardware wallets that cannot render EIP-712 can still sign (an opaque-digest `personal_sign`); both authenticate the same operation |
| 5 | `_requireForExecute` = `msg.sender == address(this)` (`SimpleAccount`: EntryPoint **or owner**) | no key may execute directly, and the EntryPoint may not call `execute`/`executeBatch` itself: otherwise a UserOperation could carry calldata without rotation parameters. Validation additionally accepts only the `rotateAndExecute` selector |
| 6 | `withdrawDepositTo` (owner-only) removed | no key has direct authority; withdrawal is an ordinary authenticated execution calling the EntryPoint |
| 7 | `addSignedHash` / `isValidSignature` over a `signed` mapping; no ECDSA recovery | off-chain message authorisation without ever letting a rotating key sign off-chain data (a replay of such a signature would otherwise expose an active key) |
| 8 | `KeyAuthorized`, `KeyRetired`, `HashSigned` events; `keys`, `signed` views | state discovery by recovery tooling after failed or repeated attempts |
| 9 | `retireKeys(address[])`, self-only: `0/1/2 → 2` for each address, idempotent | additional retirement is account management, an ordinary authenticated execution like `addSignedHash` or an upgrade, not a validation parameter; not atomic with the rotation (`THREAT_MODEL.md`) |
| 10 | `addKeys(address[])`, self-only: `0 → 1` for each address; zero address, active and retired keys revert (state 2 is never left); shares the internal authorization routine and the `InvalidKey` error with `initialize` | additional signing authorities after initialization (parallel operations, independent nonce lanes) without any validation complexity; an ordinary authenticated execution like `retireKeys`; undone with a reverting execution; same privileges as every other key |

## 3. What is deliberately not here

No `owner`, no direct-execution path for keys, no custom EIP-712 domain or type, no extra digest, no readable-message reconstruction (that design was withdrawn), no assembly beyond the 3-line ERC-7201 slot accessor, no scheme byte, no modules, no `setImplementation` wrapper (standard `upgradeToAndCall`), no runtime native-feature flag.

## 4. Security-sensitive entry points of the minimal implementation

| Entry point | Who may call | Notes |
|---|---|---|
| `validateUserOp` | EntryPoint | the only place signing authority changes |
| `rotateAndExecute` | EntryPoint | execution; ignores `next` |
| `execute`, `executeBatch` | the account itself | only reachable from inside `rotateAndExecute` or a nested self-call |
| `addSignedHash`, `retireKeys`, `addKeys`, `upgradeToAndCall` | the account itself | the account-configuration set; only from an authenticated execution |
| `initialize` | once per proxy (not on the implementation) | via factory proxy constructor |
| `isValidSignature`, `keys`, `signed`, `getDeposit`, `getNonce`, `entryPoint`, `proxiableUUID`, `supportsInterface`, ERC-721/1155 callbacks | view/pure | |
| `receive`, `addDeposit` | anyone | funds in |

The optional, experimental `NativeBunkerModeAccount` (extends the minimal account; tied to one EIP-8141 draft revision and one client; not part of the ERC-4337 implementation) adds `verifyNativeV1` (only from `0xaa`, frame 0), `rotateNativeV1` (the account itself, only in the frame-1 context), and `eip712Domain` (view): see `docs/native/EIP8141_DESIGN.md`.
