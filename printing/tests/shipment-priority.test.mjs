import assert from 'node:assert/strict';
import test from 'node:test';
import { prioritizeUrgentSupplies } from '../src/printing-workflow.mjs';

test('prioritizes the existing urgent supply marker and preserves the order within each group', () => {
  const supplies = Object.freeze([
    {id:'regular-1',name:'Первая поставка',printDeadline:'2026-12-07T08:00:00.000Z'},
    {id:'urgent-1',name:'Вторая поставка 🔥'},
    {id:'regular-2',name:'Третья поставка'},
    {id:'urgent-2',name:'Четвёртая поставка 🔥'},
    {id:'stock',kind:'stock',name:'Срочное на 2 этаж 🔥'},
  ]);
  assert.deepEqual(prioritizeUrgentSupplies(supplies).map(supply => supply.id),
    ['urgent-1','urgent-2','regular-1','regular-2','stock']);
});
