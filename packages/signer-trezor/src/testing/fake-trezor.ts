// A scripted FAKE Trezor behind a WebUSB-shaped interface. It speaks the real v1 wire framing and
// real protobuf encoding, so it exercises the real @trezor/transport-common + @trezor/protobuf code.
// The firmware behaviour is a MODEL of what we read in trezor-firmware source (safety checks, path
// policy). It is a test double: it proves our code's logic, NOT how a physical Trezor behaves.
import { mnemonicToAccount } from 'viem/accounts';
import { keccak256, concat } from 'viem';
import { loadTrezorProtobuf } from '../protobuf.ts';

const H = 0x80000000;
const MNEMONIC = 'test test test test test test test test test test test junk';

type Range = [number, number];
type Comp = number | Range;
const SCHEMAS: Comp[][] = [
  [44 + H, 60 + H, 0 + H, 0, [0, 100]],
  [44 + H, 60 + H, [H, H + 100], [0, 1], [0, 1_000_000]],
  [44 + H, 60 + H, [H, H + 100]],
  [44 + H, 60 + H, 0 + H, [0, 100]],
];
export function inStrictSchema(path: readonly number[]): boolean {
  return SCHEMAS.some((s) => s.length === path.length && s.every((c, i) => (typeof c === 'number' ? path[i] === c : path[i]! >= c[0] && path[i]! <= c[1])));
}

export interface FakeOptions {
  initialSafety?: 'Strict' | 'PromptAlways' | 'PromptTemporarily';
  /** the user presses "reject" for the next ApplySettings that matches */
  rejectApplySettings?: ('PromptTemporarily' | 'Strict' | 'PromptAlways')[];
  /** disconnect the device when it receives this message name (simulates unplug) */
  disconnectOn?: string;
  model?: string;
}

export interface FakeLog { received: string[]; buttonRequests: string[]; applySettings: string[] }

class FakeUsbDevice {
  vendorId = 0x1209; productId = 0x53c1; deviceVersionMajor = 2; deviceVersionMinor = 0;
  serialNumber = 'FAKE-SERIAL-0001'; productName = 'TREZOR'; manufacturerName = 'SatoshiLabs';
  opened = false;
  configuration: { configurationValue: number; interfaces: { interfaceNumber: number; claimed: boolean }[] } | null = { configurationValue: 1, interfaces: [{ interfaceNumber: 0, claimed: false }, { interfaceNumber: 1, claimed: false }] };
  disconnected = false;
  private inQueue: Uint8Array[] = [];
  private waiters: ((c: Uint8Array) => void)[] = [];
  private rx: { type: number; len: number; buf: number[] } | null = null;
  private hostMessages: { name: string; data: Record<string, any> }[] = [];
  private hostWaiter: (() => void) | null = null;
  private busy = false;
  safetyStored: 'Strict' | 'PromptAlways';
  tempCache = false;
  log: FakeLog = { received: [], buttonRequests: [], applySettings: [] };
  opts: FakeOptions;
  constructor(opts: FakeOptions) { this.opts = opts; this.safetyStored = opts.initialSafety === 'PromptAlways' ? 'PromptAlways' : 'Strict'; this.tempCache = opts.initialSafety === 'PromptTemporarily'; }

  effective(): 'Strict' | 'PromptAlways' | 'PromptTemporarily' { return this.tempCache ? 'PromptTemporarily' : this.safetyStored; }
  /** power cycle: RAM cache is lost, persistent level stays */
  reboot() { this.tempCache = false; }

  async open() { this.assertConnected(); this.opened = true; }
  async close() { this.opened = false; }
  async selectConfiguration() {}
  async claimInterface(n: number) { this.configuration!.interfaces.find((i) => i.interfaceNumber === n)!.claimed = true; }
  async releaseInterface(n: number) { this.configuration!.interfaces.find((i) => i.interfaceNumber === n)!.claimed = false; }
  async reset() {}
  private assertConnected() { if (this.disconnected) throw new Error('The device was disconnected.'); }

  async transferIn(_ep: number, _len: number) {
    this.assertConnected();
    const c = this.inQueue.shift() ?? await new Promise<Uint8Array>((res, rej) => { this.waiters.push(res); (this as any)._rej = rej; });
    this.assertConnected();
    return { status: 'ok', data: { byteLength: c.byteLength, buffer: c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) } };
  }
  async transferOut(_ep: number, data: ArrayBuffer | ArrayBufferView) {
    this.assertConnected();
    const b = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (b[0] !== 0x3f) throw new Error('fake: bad chunk magic');
    if (!this.rx) {
      if (b[1] !== 0x23 || b[2] !== 0x23) throw new Error('fake: bad header');
      const type = (b[3]! << 8) | b[4]!; const len = ((b[5]! << 24) | (b[6]! << 16) | (b[7]! << 8) | b[8]!) >>> 0;
      this.rx = { type, len, buf: Array.from(b.subarray(9)) };
    } else this.rx.buf.push(...b.subarray(1));
    if (this.rx.buf.length >= this.rx.len) {
      const { type, len, buf } = this.rx; this.rx = null;
      const pb = loadTrezorProtobuf();
      const dec = pb.decode(type, Buffer.from(buf.slice(0, len)));
      this.hostMessages.push({ name: dec.type, data: dec.message as Record<string, any> });
      this.hostWaiter?.(); this.hostWaiter = null;
      if (!this.busy) void this.run();
    }
    return { status: 'ok', bytesWritten: b.length };
  }

  // ---- device side -----------------------------------------------------------
  private async nextHost(): Promise<{ name: string; data: Record<string, any> }> {
    while (!this.hostMessages.length) await new Promise<void>((r) => { this.hostWaiter = r; });
    return this.hostMessages.shift()!;
  }
  private sendToHost(name: string, data: Record<string, unknown>) {
    const { messageType, message } = loadTrezorProtobuf().encode(name, data);
    const head = Buffer.alloc(9); head[0] = 0x3f; head[1] = 0x23; head[2] = 0x23; head.writeUInt16BE(messageType, 3); head.writeUInt32BE(message.length, 5);
    const all = Buffer.concat([head, message]);
    const chunks: Uint8Array[] = [];
    const first = Buffer.alloc(64); all.copy(first, 0, 0, Math.min(64, all.length)); chunks.push(first);
    for (let pos = 64; pos < all.length; pos += 63) { const c = Buffer.alloc(64); c[0] = 0x3f; all.copy(c, 1, pos, Math.min(pos + 63, all.length)); chunks.push(c); }
    for (const c of chunks) { const w = this.waiters.shift(); if (w) w(c); else this.inQueue.push(c); }
  }
  private failure(code: string, message: string) { this.sendToHost('Failure', { code, message }); }
  private async confirm(code: string): Promise<boolean> {
    this.log.buttonRequests.push(code);
    this.sendToHost('ButtonRequest', { code });
    const m = await this.nextHost();
    if (m.name === 'Cancel') { this.failure('Failure_ActionCancelled', 'Cancelled'); return false; }
    return m.name === 'ButtonAck';
  }
  /** path policy of the firmware model: Strict forbids, Prompt modes warn */
  private async pathGate(path: number[]): Promise<boolean> {
    if (inStrictSchema(path)) return true;
    if (this.effective() === 'Strict') { this.failure('Failure_DataError', 'Forbidden key path'); return false; }
    return this.confirm('ButtonRequest_UnknownDerivationPath');
  }
  private account(path: number[]) {
    const s = 'm/' + path.map((p) => (p >= H ? `${p - H}'` : `${p}`)).join('/');
    return mnemonicToAccount(MNEMONIC, { path: s as `m/44'/60'/${string}` });
  }
  private features() {
    return { vendor: 'trezor.io', major_version: 2, minor_version: 8, patch_version: 0, internal_model: this.opts.model ?? 'T2T1', model: 'T', initialized: true, unlocked: true, passphrase_protection: false, pin_protection: true, safety_checks: 'Strict' === this.effective() ? 'Strict' : this.effective() };
  }
  private async run() {
    this.busy = true;
    try {
      while (this.hostMessages.length) {
        const { name, data } = this.hostMessages.shift()!;
        this.log.received.push(name);
        if (this.opts.disconnectOn === name) { this.disconnected = true; for (const w of this.waiters) w(new Uint8Array(0)); return; }
        switch (name) {
          case 'Initialize': case 'GetFeatures': this.sendToHost('Features', this.features()); break;
          case 'Cancel': this.failure('Failure_ActionCancelled', 'Cancelled'); break;
          case 'EthereumGetAddress': {
            if (!(await this.pathGate(data.address_n))) break;
            this.sendToHost('EthereumAddress', { address: this.account(data.address_n).address }); break;
          }
          case 'EthereumSignMessage': {
            if (!(await this.pathGate(data.address_n))) break;
            if (!(await this.confirm('ButtonRequest_ProtectCall'))) break;
            const a = this.account(data.address_n);
            const sig = await a.signMessage({ message: { raw: ('0x' + data.message) as `0x${string}` } });
            this.sendToHost('EthereumMessageSignature', { signature: sig.slice(2), address: a.address }); break;
          }
          case 'EthereumSignTypedHash': {
            if (!(await this.pathGate(data.address_n))) break;
            if (!(await this.confirm('ButtonRequest_ProtectCall'))) break;
            const a = this.account(data.address_n);
            const digest = keccak256(concat(['0x1901', ('0x' + data.domain_separator_hash) as `0x${string}`, ('0x' + data.message_hash) as `0x${string}`]));
            const sig = await a.sign({ hash: digest });
            this.sendToHost('EthereumTypedDataSignature', { signature: sig.slice(2), address: a.address }); break;
          }
          case 'ApplySettings': {
            const lvl = data.safety_checks as 'Strict' | 'PromptAlways' | 'PromptTemporarily' | undefined;
            if (!lvl) { this.failure('Failure_ProcessError', 'No setting provided'); break; }
            this.log.applySettings.push(lvl);
            const rej = this.opts.rejectApplySettings?.includes(lvl);
            if (rej) { this.log.buttonRequests.push('ButtonRequest_ProtectCall'); this.sendToHost('ButtonRequest', { code: 'ButtonRequest_ProtectCall' }); await this.nextHost(); this.failure('Failure_ActionCancelled', 'Action cancelled by user'); break; }
            if (!(await this.confirm('ButtonRequest_ProtectCall'))) break;
            // model of apps/common/safety_checks.py: apply_setting()
            if (lvl === 'Strict') { this.tempCache = false; this.safetyStored = 'Strict'; }
            else if (lvl === 'PromptAlways') { this.tempCache = false; this.safetyStored = 'PromptAlways'; }
            else { this.safetyStored = 'Strict'; this.tempCache = true; } // NOTE: overwrites a persisted PromptAlways!
            this.sendToHost('Success', { message: 'Settings applied' }); break;
          }
          default: this.failure('Failure_UnexpectedMessage', `fake does not implement ${name}`);
        }
      }
    } finally { this.busy = false; }
  }
}

export function createFakeTrezor(opts: FakeOptions = {}) {
  const device = new FakeUsbDevice(opts);
  const usbInterface = {
    async getDevices() { return device.disconnected ? [] : [device]; },
    onconnect: null as ((e: unknown) => void) | null,
    ondisconnect: null as ((e: unknown) => void) | null,
  };
  return { usbInterface, device, log: device.log };
}
