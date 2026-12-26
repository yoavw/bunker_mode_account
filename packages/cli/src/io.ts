import { createInterface, type Interface } from 'node:readline';
import { stdin, stdout, stderr } from 'node:process';

export const say = (s = ''): void => { stdout.write(`${s}\n`); };
export const warn = (s: string): void => { stderr.write(`${s}\n`); };

// Piped (non-TTY) input is read through ONE reader for the whole process: a fresh readline per question would drop the lines that were already buffered, which breaks every command that asks twice
// (a password and its confirmation, a typed warning and then a typed confirmation).
let queue: { rl: Interface; lines: string[]; waiters: Array<(l: string | null) => void>; ended: boolean } | undefined;
function pipedLine(): Promise<string | null> {
  if (!queue) {
    const rl = createInterface({ input: stdin, terminal: false }); const q = { rl, lines: [] as string[], waiters: [] as Array<(l: string | null) => void>, ended: false };
    rl.on('line', (l) => { const w = q.waiters.shift(); if (w) w(l); else q.lines.push(l); if (!q.waiters.length) stdin.pause(); /* an idle pipe must not keep the process alive */ });
    rl.on('close', () => { q.ended = true; for (const w of q.waiters.splice(0)) w(null); });
    queue = q;
  }
  const q = queue; const l = q.lines.shift(); if (l !== undefined) return Promise.resolve(l); if (q.ended) return Promise.resolve(null);
  stdin.resume();
  return new Promise((res) => q.waiters.push(res));
}
export async function ask(question: string): Promise<string> {
  if (!stdin.isTTY) { stdout.write(question); const l = await pipedLine(); stdout.write('\n'); return (l ?? '').trim(); }
  const rl = createInterface({ input: stdin, output: stdout });
  return new Promise((res) => rl.question(question, (a) => { rl.close(); res(a.trim()); }));
}
/** Hidden entry for passphrases (TTY); falls back to a plain line when not a TTY. The value is NOT trimmed (a password may contain spaces). */
export async function askHidden(question: string): Promise<string> {
  if (!stdin.isTTY) { stdout.write(question); const l = await pipedLine(); stdout.write('\n'); return l ?? ''; }
  stdout.write(question);
  return new Promise((res) => {
    let buf = '';
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    const on = (ch: string) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') { stdin.setRawMode(false); stdin.pause(); stdin.off('data', on); stdout.write('\n'); res(buf); return; }
        if (c === '\u0003') { stdin.setRawMode(false); process.exit(130); }
        if (c === '\u007f') buf = buf.slice(0, -1); else buf += c;
      }
    };
    stdin.on('data', on);
  });
}
/** A confirmation the user must TYPE (not just press enter). */
export async function confirmTyped(prompt: string, word = 'yes'): Promise<boolean> { return (await ask(`${prompt} (type "${word}"): `)) === word; }
