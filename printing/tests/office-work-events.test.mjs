import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkEvents } from '../scripts/office-work-events.mjs';

test('layout changes reach production queues but do not invalidate cutting', () => {
  const events = createWorkEvents();
  events.saved('printing','/api/printing-layouts','employee-sign-in');
  assert.equal(events.signals('box').layoutRevision,'0');
  events.saved('printing','/api/printing-layouts');
  assert.equal(events.signals('box').layoutRevision,'1');
  assert.equal(events.signals('roll').layoutRevision,'1');
  assert.deepEqual(events.signals('cutter'),{production:0});
  events.imported({box:{value:{supplies:2}}});
  assert.equal(events.signals('cutter').production,1);
  events.close();
});

test('burst is merged and a later write during sync is delivered once', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let calls = 0;
  const events = createWorkEvents(async () => { calls++; });
  events.saved('printing','/api/printing-write');
  events.saved('printing','/api/printing-write');
  t.mock.timers.tick(750);
  events.saved('printing','/api/printing-cutter/work');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls,1);
  t.mock.timers.tick(3000);
  await events.close();
  assert.equal(calls,2);
  assert.equal(events.signals('roll').production,3);
});
