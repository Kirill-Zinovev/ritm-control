import assert from 'node:assert/strict';
import test from 'node:test';
import { exactLayoutIndex, layoutBlockReason, layoutLabel, standaloneLayoutIndex, withQueueLayout } from '../src/layout-status.mjs';

test('shows an approved Xerox layout even when design review is optional', () => {
  const requiredExtensions = new Set(['CBI']);
  const article = 'PT0003.A0007';
  const row = { article, extension:'X', layout:'unknown' };
  const index = exactLayoutIndex([{ article, extension:'X', status:'approved' }], 'stock');
  assert.equal(layoutLabel(withQueueLayout(row,{ index,requiredExtensions })),'Макет готов');
  assert.equal(layoutLabel(withQueueLayout(row,{ index:new Map(),requiredExtensions })),'Макет не требуется');
  assert.equal(layoutLabel(withQueueLayout({ ...row,extension:'XP' },{ index,requiredExtensions })),'Макет не требуется');
});

test('shows a standalone XPA task beside an X position without changing its code or print permissions', () => {
  const article = 'TEST35.A0350';
  const task = {article,extension:'XPA',status:'designer',sources:[{kind:'standalone',printingIds:[]}]};
  const config = {
    index:exactLayoutIndex([task],'stock'), requiredExtensions:new Set(['XPA']), standaloneVariants:standaloneLayoutIndex([task]),
  };
  const row = {article,extension:'X',layout:'unknown'};
  const different = withQueueLayout(row,config);
  assert.equal(different.extension,'X');
  assert.equal(layoutLabel(different),'Макет XPA · у дизайнера');
  assert.equal(layoutBlockReason(different),'');
  const exact = withQueueLayout({...row,extension:'XPA'},config);
  assert.equal(layoutLabel(exact),'Макет XPA · у дизайнера');
  assert.equal(layoutBlockReason(exact),'');
  const ambiguous = standaloneLayoutIndex([task,{...task,extension:'CBI'}]);
  assert.equal(layoutLabel(withQueueLayout(row,{...config,standaloneVariants:ambiguous})),'Макет не требуется');
});
