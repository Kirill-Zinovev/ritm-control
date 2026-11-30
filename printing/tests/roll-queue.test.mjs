import assert from 'node:assert/strict';
import test from 'node:test';
import { rollQueueStage } from '../src/roll-batch-work.mjs';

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
