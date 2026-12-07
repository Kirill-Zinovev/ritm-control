import assert from 'node:assert/strict';
import test from 'node:test';
import { printDeadlineDisplay } from '../src/print-deadline.mjs';

const now = Date.parse('2026-12-07T10:00:00Z');

test('formats a deadline today in Moscow regardless of the user time zone', () => {
  const dateTime = '2026-12-07T15:00:00Z';
  assert.deepEqual(printDeadlineDisplay({printDeadline:dateTime}, now), {
    dateTime, tone:'today', shortLabel:'Сегодня до 18:00', fullLabel:'7 декабря, 18:00 МСК',
  });
  assert.equal(printDeadlineDisplay({printDeadline:'2026-12-07T21:00:00Z'}, now)?.shortLabel, '08.12 до 00:00');
});

test('marks passed print deadlines overdue until printing is complete', () => {
  const supply = {printDeadline:'2026-12-07T09:00:00Z',progress:{total:5,printed:4,cut:2}};
  assert.equal(printDeadlineDisplay(supply, now)?.shortLabel, 'Просрочено · 07.12, 12:00');
  assert.equal(printDeadlineDisplay({...supply, progress:{...supply.progress,printed:5}}, now)?.tone, 'neutral');
  assert.equal(printDeadlineDisplay({...supply, status:'completed'}, now)?.tone, 'neutral');
});

test('omits absent, invalid and stock deadlines', () => {
  assert.equal(printDeadlineDisplay(undefined, now), null);
  assert.equal(printDeadlineDisplay({printDeadline:'2026-12-07T18:00:00'}, now), null);
  assert.equal(printDeadlineDisplay({kind:'stock', printDeadline:'2026-12-07T18:00:00Z'}, now), null);
});
