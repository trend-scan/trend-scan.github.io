import test from 'node:test';
import assert from 'node:assert/strict';
test('deliberate R2 acceptance failure (temporary)', () => {
  assert.equal(1, 2, 'intentionally red — R2 acceptance');
});
