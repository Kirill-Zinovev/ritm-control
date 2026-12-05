import assert from 'node:assert/strict';
import test from 'node:test';
import { exactLayoutIndex, layoutLabel, withQueueLayout } from '../src/layout-status.mjs';

test('shows an approved Xerox layout even when design review is optional', () => {
  const requiredExtensions = new Set(['CBI']);
  const article = 'PT0003.A0007';
  const row = { article, extension:'X', layout:'unknown' };
  const index = exactLayoutIndex([{ article, extension:'X', status:'approved' }], 'stock');
  assert.equal(layoutLabel(withQueueLayout(row,{ index,requiredExtensions })),'Макет готов');
  assert.equal(layoutLabel(withQueueLayout(row,{ index:new Map(),requiredExtensions })),'Макет не требуется');
  assert.equal(layoutLabel(withQueueLayout({ ...row,extension:'XP' },{ index,requiredExtensions })),'Макет не требуется');
});
