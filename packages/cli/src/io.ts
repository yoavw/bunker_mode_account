import { createInterface } from 'node:readline';
import { stdin, stdout, stderr } from 'node:process';

export const say = (s = ''): void => { stdout.write(`${s}\n`); };
export const warn = (s: string): void => { stderr.write(`${s}\n`); };

export async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  return new Promise((res) => rl.question(question, (a) => { rl.close(); res(a.trim()); }));
}
/** Hidden entry for passphrases (TTY); falls back to a plain line when not a TTY. */
export async function askHidden(question: string): Promise<string> {
  if (!stdin.isTTY) return ask(question);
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
