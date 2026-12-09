import { Chromium, EXT_DIR } from './lib.mjs';
import { join } from 'node:path';
const c = await new Chromium(join(EXT_DIR, 'dist-test')).start();
console.log('extension id', c.extId);
const app = await c.open('app.html');
await app.waitForFunction(() => document.body.dataset.state === 'unconfigured', { timeout: 20000 });
console.log('app state', await app.evaluate(() => document.body.dataset.state), await app.$eval('#state', (e) => e.textContent));
await c.dispose();
