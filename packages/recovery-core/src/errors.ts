// Error types shared by the modules. Messages never contain secrets (keys, passwords, mnemonics) or full RPC endpoint URLs (they may embed API keys).
export class RecoveryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = new.target.name; this.code = code; }
}
export class ParseError extends RecoveryError {}
