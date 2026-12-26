// Bounded JSON input handling shared by every document parser: size, nesting depth, string length and node count are enforced BEFORE deep processing.
import { ParseError } from './errors.ts';

export interface JsonLimits { maxBytes: number; maxDepth: number; maxString: number; maxNodes: number }
/** reject over-deep nesting and over-long strings with a single linear pass, before JSON.parse allocates anything */
export function prescan(text: string, l: JsonLimits): void {
  let depth = 0, inStr = false, esc = false, strLen = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      if (esc) { esc = false; strLen++; } else if (c === '\\') { esc = true; strLen++; } else if (c === '"') inStr = false; else strLen++;
      if (strLen > l.maxString * 6) throw new ParseError('string-too-long', 'a string in the document is too long');
      continue;
    }
    if (c === '"') { inStr = true; strLen = 0; } else if (c === '{' || c === '[') { if (++depth > l.maxDepth) throw new ParseError('too-deep', `JSON nesting exceeds ${l.maxDepth}`); } else if (c === '}' || c === ']') depth--;
  }
}
export function decodeInput(input: string | Uint8Array, maxBytes: number): string {
  if (typeof input === 'string') {
    if (input.length > maxBytes) throw new ParseError('too-large', `document exceeds ${maxBytes} bytes`);
    if (new TextEncoder().encode(input).length > maxBytes) throw new ParseError('too-large', `document exceeds ${maxBytes} bytes`);
    return input;
  }
  if (!(input instanceof Uint8Array)) throw new ParseError('bad-input', 'input must be a string or bytes');
  if (input.byteLength > maxBytes) throw new ParseError('too-large', `document exceeds ${maxBytes} bytes`);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(input); } catch { throw new ParseError('bad-encoding', 'document is not valid UTF-8'); }
}
export function checkNodes(v: unknown, l: JsonLimits, state = { n: 0 }): void {
  if (++state.n > l.maxNodes) throw new ParseError('too-many-nodes', 'document has too many values');
  if (typeof v === 'string') { if (v.length > l.maxString) throw new ParseError('string-too-long', `a string exceeds ${l.maxString} characters`); }
  else if (Array.isArray(v)) for (const x of v) checkNodes(x, l, state);
  else if (typeof v === 'object' && v !== null) for (const [k, x] of Object.entries(v)) { if (k.length > l.maxString) throw new ParseError('string-too-long', 'a key is too long'); checkNodes(x, l, state); }
}
