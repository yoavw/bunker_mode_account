import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyDeviceError } from '../src/device-errors.ts';

test('only an explicit on-device refusal proves that no signature was produced', () => {
  assert.equal(classifyDeviceError({ statusCode: 0x6985 }), 'definitely_rejected');
  assert.equal(classifyDeviceError(Object.assign(new Error('x'), { name: 'TrezorError', kind: 'user_cancelled' })), 'definitely_rejected');
  for (const e of [
    Object.assign(new Error('disconnected'), { name: 'TransportError' }), new Error('timeout'), { statusCode: 0x5515 }, { statusCode: 0x6e00 }, { statusCode: 0x6a80 },
    Object.assign(new Error('usb'), { name: 'TrezorError', kind: 'transport' }), Object.assign(new Error('x'), { name: 'TrezorError', kind: 'device_failure' }),
    Object.assign(new Error('x'), { name: 'TrezorError', kind: 'no_device' }), null, undefined, 'string',
  ]) assert.equal(classifyDeviceError(e), 'unknown', JSON.stringify(e));
});
