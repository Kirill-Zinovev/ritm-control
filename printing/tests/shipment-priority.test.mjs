import assert from 'node:assert/strict';
import test from 'node:test';
import { hasUrgentStockRows, prioritizeUrgentStockRows, prioritizeUrgentSupplies, stockRowIsUrgent } from '../src/printing-workflow.mjs';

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

test('prioritizes stock lists with urgent work and only the marked rows of a mixed list', () => {
  const rows = [
    {id:'regular', plan:10, printed:0},
    {id:'urgent-1', urgent:true, plan:10, printed:3},
    {id:'explicit-regular', urgent:false, plan:10, printed:0},
    {id:'urgent-2', urgent:true, plan:5, printed:0},
  ];
  assert.deepEqual(prioritizeUrgentStockRows(rows).map(row=>row.id),
    ['urgent-1','urgent-2','regular','explicit-regular']);
  assert.equal(stockRowIsUrgent(rows[0],'urgent'),true);
  assert.equal(stockRowIsUrgent(rows[2],'urgent'),false);
  assert.equal(hasUrgentStockRows(rows,'warehouse'),true);
  const printed = rows.map(row=>({...row,printed:row.urgent ? row.plan : row.printed}));
  assert.equal(hasUrgentStockRows(printed,'warehouse'),false);
  const supplies = [
    {kind:'stock',id:'regular-1',stockDestination:'warehouse'},
    {kind:'stock',id:'marked',stockDestination:'warehouse',hasUrgentStockRows:true},
    {kind:'stock',id:'regular-2',stockDestination:'warehouse'},
    {kind:'stock',id:'legacy',stockDestination:'urgent'},
  ];
  assert.deepEqual(prioritizeUrgentSupplies(supplies).map(supply=>supply.id),
    ['marked','legacy','regular-1','regular-2']);
});
