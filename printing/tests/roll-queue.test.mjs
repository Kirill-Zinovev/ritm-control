import assert from 'node:assert/strict';
import test from 'node:test';
import { rollQueueCounts, rollQueueStage, rollSearchStage } from '../src/roll-batch-work.mjs';
import { rollDraft, rollDraftDefaults } from '../src/printing-workflow.mjs';
import { buildJobFilterIndex, filterJobRows } from '../src/job-filters.mjs';

const roll = (quantity, printed, other={}) => ({quantity,printed,...other});
const article = (printed, rolls=[], plan=80) => ({plan,printed,rolls});

test('назначение рулона переводит артикул на печать до выполнения всего тиража', () => {
  const waiting = article(0);
  assert.equal(rollQueueStage(waiting),'to-print');
  assert.equal(rollQueueStage({...waiting,rolls:[roll(80,0)]}),'printing');
  assert.equal(rollQueueStage(article(50,[roll(80,50)])),'printing');
  assert.equal(rollQueueStage(article(80,[roll(80,80)])),'completed');
});

test('подтверждённая печать учитывается даже для импортированных артикулов без рулонов', () => {
  assert.equal(rollQueueStage(article(80)),'completed');
  assert.equal(rollQueueStage(article(81,[roll(80,0)])),'completed');
  assert.equal(rollQueueStage(article(0,[roll(80,0,{legacyOnly:true})])),'to-print');
});

test('печатать остаток можно после назначения нового рулона на частично выполненный тираж', () => {
  const partial = article(50,[roll(50,50)]);
  assert.equal(rollQueueStage(partial),'to-print');
  assert.equal(rollQueueStage({...partial,rolls:[...partial.rolls,roll(30,0)]}),'printing');
  assert.equal(rollQueueStage(article(80,[roll(50,50),roll(30,30)])),'completed');
});

test('пустое количество в назначении использует только свободный остаток', () => {
  const partial = article(0,[roll(360,0)],495);
  assert.deepEqual(rollDraft(partial,{name:'д17'}),{name:'д17',quantity:135,count:1});
  assert.deepEqual(rollDraftDefaults(partial,{count:'2'}),{quantity:67,count:2,remaining:135});
  assert.deepEqual(rollDraft(partial,{count:'2'},'д17'),{name:'д17',quantity:67,count:2});
  assert.deepEqual(rollDraft(partial,{name:'д17',quantity:'45',count:'3'}),{name:'д17',quantity:45,count:3});
  assert.match(rollDraft(partial,{name:'д17',quantity:'68',count:'2'}).error,/Доступно 135 шт/);
  assert.match(rollDraft(partial,{name:'д17',count:'136'}).error,/целое количество/);
});

test('исправление завершённой печати возвращает реальный остаток в рабочую очередь', () => {
  const completed = article(80,[roll(80,80)]);
  assert.equal(rollQueueStage(completed),'completed');
  assert.equal(rollQueueStage({...completed,printed:75,rolls:[roll(80,75)]}),'printing');
  assert.equal(rollQueueStage({...completed,printed:0,rolls:[roll(80,0)]}),'printing');
  assert.equal(rollQueueStage({...completed,printed:0,rolls:[]}),'to-print');
});

test('отсутствующие и некорректные факты не подтверждают завершение или назначение', () => {
  assert.equal(rollQueueStage(article(null,undefined,0)),'to-print');
  assert.equal(rollQueueStage(article(0,[],0)),'to-print');
  assert.equal(rollQueueStage(article('80')),'to-print');
  assert.equal(rollQueueStage(article(50,[roll(0,0),roll(-30,0),roll(30,30)])),'to-print');
  assert.equal(rollQueueStage(article(null,[roll(80,0)])),'printing');
});

test('поиск считает совпадения по непересекающимся этапам и находит артикул за пределами текущей вкладки', () => {
  const rows = [
    {...article(0),id:'unassigned'},
    {...article(20,[roll(80,20)]),id:'assigned'},
    {...article(80,[roll(80,80)]),id:'complete'},
  ];
  const stages = new Map(rows.map(row => [row.id,rollQueueStage(row)]));
  assert.deepEqual(rollQueueCounts(stages),{'to-print':1,printing:1,completed:1});

  const matchingPrinting = rollQueueCounts(stages,[rows[1]]);
  assert.deepEqual(matchingPrinting,{'to-print':0,printing:1,completed:0});
  assert.equal(rollSearchStage('to-print',matchingPrinting),'printing');
  const twoStages = rollQueueCounts(stages,rows.slice(1));
  assert.equal(rollSearchStage('completed',twoStages),'completed');
  assert.equal(rollSearchStage('to-print',twoStages),'printing');
  assert.equal(rollSearchStage('completed',rollQueueCounts(stages,[])),'completed');
  assert.equal(rollSearchStage('completed',null),'completed');
});

test('фильтр готовности макета уменьшает счётчики всех этапов, даже без поискового запроса', () => {
  const rows = [
    {...article(0),id:'ready-unassigned',layout:'ready',machine:'2-GO'},
    {...article(0),id:'waiting-unassigned',layout:'waiting',machine:'2-GO'},
    {...article(20,[roll(80,20)]),id:'ready-printing',layout:'ready',machine:'УФ'},
    {...article(20,[roll(80,20)]),id:'waiting-printing',layout:'waiting',machine:'УФ'},
    {...article(80),id:'ready-completed',layout:'ready',machine:'2-GO'},
  ];
  const index = buildJobFilterIndex(rows,[['layout','Макет',row=>row.layout],['machine','Станок',row=>row.machine]]);
  const stages = new Map(rows.map(row=>[row.id,rollQueueStage(row)]));
  const counts = filters => rollQueueCounts(stages,filterJobRows(index,filters,()=>true));
  assert.deepEqual(counts({layout:['ready']}),{'to-print':1,printing:1,completed:1});
  assert.deepEqual(counts({layout:['ready'],machine:['2-GO']}),{'to-print':1,printing:0,completed:1});
  assert.deepEqual(counts({}),{'to-print':2,printing:2,completed:1});
});
