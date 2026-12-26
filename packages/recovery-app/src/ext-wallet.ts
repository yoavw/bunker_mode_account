// R5b: the third submission option, "Pay with my existing wallet": the selected account of the user's own EIP-1193 wallet pays the outer gas for one EntryPoint.handleOps transaction that carries the signed operation.
// The mechanics (preflight, verified request, final guard, honest outcomes, reconciliation) live in recovery-core `submit/external.ts` and are wired through `src/submission.ts`; this module only carries the
// option's static facts for the pickers.
export interface ExternalWalletMode { readonly available: boolean; readonly summary: string; readonly unavailableReason: string }
export const EXT_WALLET: ExternalWalletMode = {
  available: true,
  summary: 'A wallet you already use (for example MetaMask) pays the gas: it sends one transaction that carries your signed operation. The wallet\'s account is an ordinary gas payer, never a recovery key. Your wallet must be on this account\'s network.',
  unavailableReason: '',
};
