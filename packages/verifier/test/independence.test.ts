// The verifier must not depend on the wallet's operation construction or digest code (docs/OFFCHAIN_ARCHITECTURE.md §6, decision U9).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const scan = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => [f, readFileSync(join(dir, f), 'utf8')] as const);

test('the verifier sources and tests import nothing from @bunker/* and no relative path into other packages', () => {
  for (const d of ['src', 'test']) for (const [f, text] of scan(join(root, d))) {
    for (const m of text.matchAll(/from\s+'([^']+)'/g)) {
      const spec = m[1]!;
      assert.ok(!/^@bunker\//.test(spec), `${d}/${f} imports ${spec}`);
      assert.ok(!/\.\.\/\.\.\//.test(spec), `${d}/${f} imports ${spec}`);
    }
  }
});
test('the verifier declares no @bunker dependency', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.ok(!Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).some((d) => d.startsWith('@bunker/')));
});
