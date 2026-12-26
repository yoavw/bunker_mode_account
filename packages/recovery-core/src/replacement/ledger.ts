// The in-memory record of verified backups of GENERATED replacement keys. A plan with a generated replacement/addition cannot be signed (sign/flow.ts `gatePlan`) until the address is
// marked verified here, and the ONLY way to mark it is `verifyBackup` (replacement/generated.ts): the saved file is decrypted by the independent importer and its derived address compared.
// Nothing is persisted; closing the page forgets it (then the generated key must be backed up and verified again, or a new plan made).
import type { Address } from 'viem';

export interface BackupRecord { address: Address; keystoreId?: string; weakKdf: boolean }
export class BackupLedger {
  readonly #verified = new Map<string, BackupRecord>();
  isVerified(address: string): boolean { return this.#verified.has(address.toLowerCase()); }
  record(address: string): BackupRecord | undefined { return this.#verified.get(address.toLowerCase()); }
  /** called by `verifyBackup` only */
  markVerified(r: BackupRecord): void { this.#verified.set(r.address.toLowerCase(), r); }
  get size(): number { return this.#verified.size; }
}
