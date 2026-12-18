import assert from 'node:assert/strict';
import test from 'node:test';
import { exactLayoutIndex, layoutBlockReason, layoutLabel, layoutMoscowDay, standaloneLayoutIndex, submitLayoutBatch, visibleBoxRow, withQueueLayout } from '../src/layout-status.mjs';

test('X in Box needs an approved layout even for an old row with no pending flag', () => {
  const article = 'WT0022.A6851';
  const row = {article,extension:' x ',layout:'available',layoutCheckPending:false,taken:10,printed:3};
  const show = tasks => withQueueLayout(row,{
    index:exactLayoutIndex(tasks,'stock'),requiredExtensions:new Set(['X','XPA']),
    standaloneVariants:standaloneLayoutIndex(tasks),
  });
  const task = {article,extension:'X',sources:[{kind:'standalone',printingIds:[]}]};
  for (const tasks of [[],[{...task,extension:'XPA',status:'approved'}]]) {
    assert.equal(layoutLabel(show(tasks)),'Нужен макет');
    assert.match(layoutBlockReason(show(tasks)),/Нужен макет/);
  }
  for (const status of ['designer','review','disabled']) {
    const queued = show([{...task,status}]);
    assert.equal(queued.layoutTask.status,status);
    assert.ok(layoutBlockReason(queued));
  }
  const ready = show([{...task,status:'approved'}]);
  assert.equal(layoutLabel(ready),'Макет готов');
  assert.equal(layoutBlockReason(ready),'');
});

test('Box shows a row waiting for a layout in intake, without including it in printing', () => {
  const row = { article:'WT0022.A6851', extension:'X', plan:10, taken:0, printed:0, cut:0 };
  const requiredExtensions = new Set(['X']);
  const waiting = withQueueLayout(row,{ index:new Map(), requiredExtensions });
  const available = { quantity:10 };
  assert.equal(visibleBoxRow(waiting,'take',available),true);
  assert.equal(visibleBoxRow(waiting,'print',available),false);
  assert.equal(visibleBoxRow(waiting,'cut',{ error:'Нет напечатанного остатка для порезки' }),false);
  assert.equal(visibleBoxRow({...waiting,printed:3},'cut',{ quantity:3 }),true);
  assert.equal(visibleBoxRow({...waiting,stockArchived:true},'take',available),false);

  const index = exactLayoutIndex([{article:row.article, extension:'X', status:'approved'}],'box');
  assert.equal(visibleBoxRow(withQueueLayout(row,{index,requiredExtensions}),'print',available),true);
});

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

test('changes the approval day at midnight in Moscow', () => {
  assert.equal(layoutMoscowDay('2026-12-07T20:59:59.999Z'),'2026-12-07');
  assert.equal(layoutMoscowDay('2026-12-07T21:00:00.000Z'),'2026-12-08');
  assert.equal(layoutMoscowDay('2026-12-08T00:00:00+03:00'),'2026-12-08');
  assert.equal(layoutMoscowDay(null),null);
  assert.equal(layoutMoscowDay(undefined),null);
  assert.equal(layoutMoscowDay('invalid'),null);
});

test('submits the entire selection through the existing layout availability limit', async () => {
  const rows = Array.from({length:2630},(_,index) => ({
    article:`TEST.${index}`, extension:'X', expectedAvailabilityRevision:0,
  }));
  const sizes = [];
  const {answers} = await submitLayoutBatch({
    action:'set-availability-batch', disabled:true, reason:'Тест', rows,
  },async ({body}) => {
    assert.equal(body.disabled,true);
    assert.equal(body.reason,'Тест');
    sizes.push(body.rows.length);
    return {results:body.rows.map(row => ({...row,ok:true}))};
  });
  assert.deepEqual(sizes,[...Array(43).fill(60),50]);
  assert.deepEqual(answers,rows.map(row => ({...row,ok:true})));
});

test('keeps confirmed layout results if a later request fails', async () => {
  const rows = Array.from({length:125},(_,index) => ({article:`TEST.${index}`,extension:'X'}));
  const failure = new Error('Временно недоступно');
  let requests = 0;
  const result = await submitLayoutBatch({action:'set-availability-batch',rows},async ({body}) => {
    requests++;
    if (requests === 2) throw failure;
    return {results:body.rows.map(row => ({...row,ok:true}))};
  });
  assert.equal(requests,2);
  assert.equal(result.failure,failure);
  assert.deepEqual(result.answers,rows.slice(0,60).map(row => ({...row,ok:true})));
});
