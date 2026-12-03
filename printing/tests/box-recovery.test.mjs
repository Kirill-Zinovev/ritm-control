import assert from 'node:assert/strict';
import test from 'node:test';
import { printingBoxRecovery } from '../worker/box-recovery.mjs';

const capturedAt = '2026-12-03T14:54:05.000Z';
const first = { supplyId: 'original-print-workbook:107', rowId: '107::some-uid:5', article: 'SKU-É(OZ)' };
const payload = (rows, extra) => JSON.stringify({ version: 1, capturedAt, rows, ...extra });

test('passes only the flat list of exact Box row identities to the database', () => {
  const second = { ...first, supplyId: 'different-print-workbook:107', article: 'Sku-B' };
  assert.equal(printingBoxRecovery(payload([first, second])), JSON.stringify([first, second]));
  assert.equal(printingBoxRecovery(undefined), undefined);
});

test('unusable Box recovery bindings do not grant any access', () => {
  const invalid = [
    '{', payload([]), payload([first], { version: 2 }), payload([first], { extra: true }),
    payload([first], { capturedAt: '2026-12-03T14:54:05Z' }), payload([first], { capturedAt: 'invalid' }),
    payload([first, first]), payload([first, { ...first, article: 'SKU-B' }]),
    payload([{ ...first, article: ' #OTHER ' }]), payload([{ ...first, article: 'SKU#B' }]),
    payload([{ ...first, article: 'SKU-E\u0301' }]), payload([{ ...first, article: 'SKU\u0000B' }]),
    payload([{ ...first, article: 'Я'.repeat(241) }]), payload([{ ...first, extension: 'U3' }]),
    payload([{ ...first, supplyId: 'short:107' }]), payload([{ ...first, rowId: '108::some-uid:5' }]),
    payload([{ ...first, rowId: '107::' }]), payload([{ ...first, rowId: '107::some-uid:5 ' }]),
    payload(Array.from({ length: 1_001 }, (_, index) => ({ ...first, rowId: `107::uid-${index}:5` }))),
    payload(Array.from({ length: 1_000 }, (_, index) => ({ ...first, rowId: `107::uid-${index}:5`, article: 'Я'.repeat(240) }))),
  ];
  for (const binding of invalid) assert.equal(printingBoxRecovery(binding), undefined);
});
