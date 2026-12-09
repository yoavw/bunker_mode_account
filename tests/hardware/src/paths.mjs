// Derivation-path catalogue for the Bunker Mode hardware diagnostics.
//
// Every path is a plain array of uint32 (hardened = index | 0x80000000) so it
// can be handed to any SDK in the form it wants. NOTHING here is a decision:
// the catalogue exists to find out which shapes real devices accept.
export const H = 0x80000000;

export function parsePath(str) {
  const parts = str.replace(/^m\//, '').split('/').filter(Boolean);
  return parts.map((p) => {
    const hardened = p.endsWith("'") || p.endsWith('h');
    const n = Number(hardened ? p.slice(0, -1) : p);
    if (!Number.isInteger(n) || n < 0 || n >= H) throw new Error(`bad path component: ${p}`);
    return hardened ? n + H : n;
  });
}

export function formatPath(arr) {
  return 'm/' + arr.map((i) => (i >= H ? `${i - H}'` : `${i}`)).join('/');
}

export const pathString = (arr) => formatPath(arr).slice(2); // Ledger style, no "m/"

// ---------------------------------------------------------------------------
// Chain domain candidates. A chainId that does not fit in 31 bits cannot be a
// single BIP-32 index. This is ONE candidate mapping used only to exercise
// large indices on devices; the production mapping is an open decision.
export const CHAIN_IDS = {
  mainnet: 1n,
  sepolia: 11155111n,
  base: 8453n,
  // > 2^31: forces the "does not fit" case.
  largeChain: 0x1_0000_0001n,
};

// ---------------------------------------------------------------------------
// Path catalogue. `group` drives report structure; `expect` documents our
// *prior* belief from reading firmware/SDK source (NOT a compatibility claim).
const P = parsePath;
export const CATALOGUE = [
  // ---- baseline: standard Ethereum paths (derive only, never sign) --------
  { id: 'base.metamask', group: 'baseline', path: P("m/44'/60'/0'/0/0"), note: 'MetaMask/Trezor Suite account 1', realWalletPath: true },
  { id: 'base.metamask1', group: 'baseline', path: P("m/44'/60'/0'/0/1"), note: 'second address', realWalletPath: true },
  { id: 'base.ledgerlive', group: 'baseline', path: P("m/44'/60'/1'/0/0"), note: 'Ledger Live / Trezor Suite account 2', realWalletPath: true },
  { id: 'base.change1', group: 'baseline', path: P("m/44'/60'/0'/1/0"), note: 'BIP-44 change=1 (unused for ETH by most wallets)', realWalletPath: true },
  { id: 'base.legacyLL', group: 'baseline', path: P("m/44'/60'/0'/0"), note: 'Ledger Live legacy shape m/44\'/60\'/0\'/a (a unhardened)', realWalletPath: true },

  // ---- high hardened account indices (proposal) ---------------------------
  { id: 'high.9999', group: 'high-account', path: P("m/44'/60'/9999'/0/0"), note: 'proposal: emergency key' },
  { id: 'high.10000', group: 'high-account', path: P("m/44'/60'/10000'/0/0"), note: 'proposal: first rotating key' },
  { id: 'high.10001', group: 'high-account', path: P("m/44'/60'/10001'/0/0"), note: 'proposal: second rotating key' },
  { id: 'high.100', group: 'high-account', path: P("m/44'/60'/100'/0/0"), note: 'Trezor default account range upper bound (inclusive)' },
  { id: 'high.101', group: 'high-account', path: P("m/44'/60'/101'/0/0"), note: 'first account outside Trezor default range' },

  // ---- proposal literal: non-hardened chain component ---------------------
  { id: 'prop.chain1', group: 'proposal-literal', path: P("m/44'/60'/9999'/1/0"), note: "proposal text m/44'/60'/9999'/<chainId>/0, chainId=1 UNHARDENED" },
  { id: 'prop.sepolia', group: 'proposal-literal', path: P("m/44'/60'/9999'/11155111/0"), note: 'proposal, sepolia' },
  { id: 'prop.maxNonHardened', group: 'proposal-literal', path: [44 + H, 60 + H, 9999 + H, 0x7fffffff, 0], note: 'largest non-hardened chain component' },

  // ---- separate hardened chain and account components ---------------------
  { id: 'sep.depth6', group: 'chain-account-separation', path: P("m/44'/60'/9999'/1'/0'/0'"), note: "SPEC candidate m/44'/60'/9999'/chainDomain'/accountIndex'/keyIndex'" },
  { id: 'sep.depth6.k1', group: 'chain-account-separation', path: P("m/44'/60'/9999'/1'/0'/1'"), note: 'keyIndex 1' },
  { id: 'sep.depth6.a1', group: 'chain-account-separation', path: P("m/44'/60'/9999'/1'/1'/0'"), note: 'accountIndex 1' },
  { id: 'sep.depth6.sepolia', group: 'chain-account-separation', path: P("m/44'/60'/9999'/11155111'/0'/0'"), note: 'chainDomain 11155111' },
  { id: 'sep.depth6.maxIdx', group: 'chain-account-separation', path: [44 + H, 60 + H, 9999 + H, 0x7fffffff + H, 0x7fffffff + H, 0x7fffffff + H], note: "all of chain/account/key = 2^31-1 hardened" },
  { id: 'sep.depth5', group: 'chain-account-separation', path: P("m/44'/60'/9999'/1'/0'"), note: 'depth 5: chain hardened + index hardened, no account' },
  { id: 'sep.depth7.role', group: 'chain-account-separation', path: P("m/44'/60'/9999'/1'/0'/1'/0'"), note: "candidate m/44'/60'/9999'/chain'/acct'/role'/key' (role 1 = rotating)" },
  { id: 'sep.depth7.role0', group: 'chain-account-separation', path: P("m/44'/60'/9999'/1'/0'/0'/0'"), note: 'same, role 0 = emergency' },
  { id: 'sep.chainSplit', group: 'chain-account-separation', path: P("m/44'/60'/9999'/2'/1'/0'/1'/0'"), note: 'large chainId split into hi31/lo31 (chainId 0x1_0000_0001 = hi 2, lo 1), depth 8' },
  { id: 'sep.depth6.hard-mixed', group: 'chain-account-separation', path: P("m/44'/60'/9999'/1'/0'/0"), note: 'hardened chain/account, UNHARDENED key index' },

  // ---- fully hardened ------------------------------------------------------
  { id: 'hard.std', group: 'fully-hardened', path: P("m/44'/60'/0'/0'/0'"), note: 'standard depth, change+index hardened' },
  { id: 'hard.9999', group: 'fully-hardened', path: P("m/44'/60'/9999'/0'/0'"), note: 'high account, change+index hardened' },
  { id: 'hard.depth6', group: 'fully-hardened', path: P("m/44'/60'/9999'/0'/0'/0'"), note: 'depth 6 fully hardened' },

  // ---- strict-schema-shaped candidate (Trezor strict accepts m/44'/60'/[0-100]'/{0,1}/[0-1000000]) --
  { id: 'strict.a100c1', group: 'strict-schema-shaped', path: P("m/44'/60'/100'/1/0"), note: 'in-schema, account 100, change 1' },
  { id: 'strict.a100c1.hi', group: 'strict-schema-shaped', path: P("m/44'/60'/100'/1/999900"), note: 'in-schema, high address index' },
  { id: 'strict.idx1M', group: 'strict-schema-shaped', path: P("m/44'/60'/100'/1/1000000"), note: 'last in-schema address index (inclusive)' },
  { id: 'strict.idx1M1', group: 'strict-schema-shaped', path: P("m/44'/60'/100'/1/1000001"), note: 'first out-of-schema address index' },
  { id: 'strict.idxMax', group: 'strict-schema-shaped', path: P("m/44'/60'/100'/1/2147483647"), note: 'max non-hardened index' },

  // ---- depth / range limits (all under the mandatory 44'/60' prefix) ------
  { id: 'depth.3', group: 'depth-and-range', path: P("m/44'/60'/9999'"), note: 'depth 3' },
  { id: 'depth.4', group: 'depth-and-range', path: P("m/44'/60'/9999'/0'"), note: 'depth 4' },
  { id: 'depth.7', group: 'depth-and-range', path: P("m/44'/60'/9999'/0'/0'/0'/0'"), note: 'depth 7' },
  { id: 'depth.8', group: 'depth-and-range', path: P("m/44'/60'/9999'/0'/0'/0'/0'/0'"), note: 'depth 8' },
  { id: 'depth.10', group: 'depth-and-range', path: P("m/44'/60'/9999'/0'/0'/0'/0'/0'/0'/0'"), note: 'depth 10 (Ledger MAX_BIP32_PATH)' },
  { id: 'depth.11', group: 'depth-and-range', path: P("m/44'/60'/9999'/0'/0'/0'/0'/0'/0'/0'/0'"), note: 'depth 11 (expected rejected by Ledger)' },
  { id: 'range.acct.max', group: 'depth-and-range', path: [44 + H, 60 + H, 0x7fffffff + H, 0, 0], note: "account = 2^31-1 hardened" },
  { id: 'range.acct.0', group: 'depth-and-range', path: P("m/44'/60'/0'"), note: 'depth 3, account only' },
];

// ---------------------------------------------------------------------------
// Dedicated TEST key namespaces. Signing tests ONLY use these. They are chosen
// to be unused by wallets and to be distinct from every production candidate
// in the catalogue above. NEVER use a key from these paths as a bunker
// authority, and never sign test messages with a baseline/real wallet path.
export const TEST_PATHS = {
  // outside any Trezor strict schema: tests full-hardened candidate shape
  // same SHAPE as the approved production namespace m/44'/60'/9999'/chain'/acct'/role'/key' (depth 7) but a different
  // purpose slot (8888'), so test keys can never coincide with production authorities
  hardened: { id: 'test.hardened', path: P("m/44'/60'/8888'/1'/0'/0'/0'"), shape: "m/44'/60'/8888'/chain'/acct'/role'/key'" },
  // 2026-12-07 (derivation spec v2): the eight-component production shape m/44'/60'/family'/9999'/chain'/index'/role'/key' with the test slot 8888'.
  // Used only by the focused `path8` suite (derive + one personal_sign per device).
  family8: { id: 'test.family8', path: P("m/44'/60'/0'/8888'/1'/0'/0'/0'"), shape: "m/44'/60'/family'/8888'/chain'/index'/role'/key'" },
  // inside Trezor's strict schema m/44'/60'/[0-100]'/{0,1}/[0-1000000]
  strictShaped: { id: 'test.strict', path: P("m/44'/60'/100'/1/999901"), shape: "m/44'/60'/100'/1/999901" },
};

export function assertSigningPathIsTestOnly(path) {
  const ok = Object.values(TEST_PATHS).some((t) => t.path.length === path.length && t.path.every((v, i) => v === path[i]));
  if (!ok) throw new Error(`refusing to sign with non-test path ${formatPath(path)}`);
}

export function rotationPair(base, i) {
  // test-only helper: "current" and "next" key paths for a rotation simulation
  const cur = base.slice();
  const nxt = base.slice();
  nxt[nxt.length - 1] = (base[base.length - 1] >= H ? H : 0) + ((base[base.length - 1] & 0x7fffffff) + 1 + i);
  return { cur, nxt };
}
