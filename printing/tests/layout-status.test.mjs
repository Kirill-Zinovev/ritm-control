import assert from 'node:assert/strict';
import test from 'node:test';
import {
  exactLayoutIndex, layoutBlockReason, layoutLabel, layoutMoscowDay, layoutRegistryDates, layoutSourceNames, sortLayoutRegistryRows,
  standaloneLayoutIndex, submitLayoutBatch, visibleBoxRow, withQueueLayout,
} from '../src/layout-status.mjs';

test('registry shows only recorded dates for the visible workflow stages', () => {
  const createdAt = '2026-12-17T06:52:00.000Z';
  const handedOffAt = '2026-12-17T10:20:00.000Z';
  const approvedAt = '2026-12-18T07:15:00.000Z';
  const row = {createdAt,handedOffAt,approvedAt};
  const labels = status => layoutRegistryDates({...row,status}).map(({label,value}) => [label,value]);
  assert.deepEqual(labels('designer'), [['Поступило',createdAt]]);
  assert.deepEqual(labels('review'), [['Поступило',createdAt],['На проверку',handedOffAt]]);
  assert.deepEqual(labels('approved'), [['Поступило',createdAt],['На проверку',handedOffAt],['Готово',approvedAt]]);
  assert.deepEqual(layoutRegistryDates({status:'approved',registeredApproved:true,approvedAt}).map(({label}) => label), ['Готово']);
  assert.deepEqual(layoutRegistryDates({status:'approved',source:'import',createdAt:null,handedOffAt:'unknown',
    updatedAt:approvedAt}), []);
});

test('supply layouts lead each task queue even with mixed sources and manual date sorting', () => {
  const item = (day,...kinds) => {
    const date = '2026-12-0' + day;
    return {day,status:'approved',createdAt:date,handedOffAt:date,approvedAt:date,sources:kinds.map(kind => ({kind}))};
  };
  const rows = [item(4,'stock'),item(2,'stock','supply'),item(1,'standalone'),item(3,'supply')];
  const days = (tab,order) => sortLayoutRegistryRows(rows,tab,order).map(row => row.day);
  for (const tab of ['designer','review','approved']) {
    assert.deepEqual(days(tab,''), [2,3,4,1]);
    assert.deepEqual(days(tab,'newest'), [3,2,4,1]);
    assert.deepEqual(days(tab,'oldest'), [2,3,1,4]);
  }
  assert.deepEqual(days('catalog',''), [4,2,1,3]);
  assert.deepEqual(days('catalog','oldest'), [1,2,3,4]);
});

test('registry sorting uses the date of the current stage and leaves undated rows last', () => {
  const first = '2026-12-17T08:00:00.000Z';
  const second = '2026-12-17T09:00:00.000Z';
  const third = '2026-12-17T10:00:00.000Z';
  const fourth = '2026-12-17T11:00:00.000Z';
  const rows = [
    {key:'missing',status:'approved',updatedAt:fourth},
    {key:'a',status:'approved',createdAt:first,handedOffAt:third,approvedAt:fourth},
    {key:'b',status:'approved',createdAt:second,handedOffAt:second,approvedAt:third},
    {key:'c',status:'approved',createdAt:second,approvedAt:third},
    {key:'d',status:'approved',createdAt:first},
  ];
  const keys = (tab,order) => sortLayoutRegistryRows(rows,tab,order).map(row => row.key);
  assert.equal(sortLayoutRegistryRows(rows,'approved',''), rows);
  assert.deepEqual(keys('designer','oldest'), ['a','d','b','c','missing']);
  assert.deepEqual(keys('review','newest'), ['a','b','missing','c','d']);
  assert.deepEqual(keys('approved','oldest'), ['b','c','a','missing','d']);
  assert.deepEqual(keys('approved','newest'), ['a','b','c','missing','d']);
  assert.deepEqual(keys('catalog','oldest'), ['d','b','c','a','missing']);
  assert.deepEqual(keys('catalog','newest'), ['a','b','c','d','missing']);
});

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

test('a shared Ozon approval unblocks WB for the same extension, but not a different code', () => {
  const article = 'CS0003.A6029';
  const row = { article,extension:'X',layout:'missing',layoutCheckPending:true };
  const tasks = [{article,extension:'X',status:'designer'}, {article:article+'(OZ)',extension:'X',status:'approved',xeroxMultiple:4}];
  const config = {index:exactLayoutIndex(tasks,'box'), requiredExtensions:new Set(['X','CBI'])};
  assert.equal(layoutLabel(withQueueLayout(row,config)), 'Макет готов');
  assert.equal(layoutBlockReason(withQueueLayout(row,config)), '');
  assert.notEqual(layoutLabel(withQueueLayout({...row,extension:'CBI'},config)), 'Макет готов');
  assert.equal(layoutLabel(withQueueLayout({...row,article:article+' (OZ)'},config)), 'Макет готов');
  const disabled = exactLayoutIndex([{article,extension:'X',status:'disabled'},tasks[1]],'box');
  assert.ok(layoutBlockReason(withQueueLayout(row,{...config,index:disabled})));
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

test('transferred layouts show one supply caption without losing source links or other stores', () => {
  const name = 'WB МОСКВА (1 магазин)';
  const row = {article:'RT0001.A0049', sources:[
    {kind:'supply', id:'a', department:'roll', name},
    {kind:'supply', id:'a', department:'box', name},
    {kind:'supply', id:'b', name:' WB  Москва (1 магазин) '},
    {kind:'supply', id:'c', name:'WB МОСКВА (2 магазин)'},
    {kind:'stock', id:'d', name:'Запасы'},
  ]};
  const before = structuredClone(row);
  assert.equal(layoutSourceNames(row), 'WB МОСКВА (1 магазин) · WB МОСКВА (2 магазин) · Запасы');
  assert.deepEqual(row, before);
  assert.equal(layoutSourceNames({}), '');
});
