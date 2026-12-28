import test from 'node:test';
import assert from 'node:assert/strict';
import { saveShipmentAmendment } from '../src/shipmentAmendmentRequest.ts';

const payload = { action: 'amendShipment', shipmentId: 'fixture', stamp: 'original', operationId: 'original-id', changes: [{ quantity: 10 }] };
const blocked = code => Response.json({ ok: false, error: code, message: 'Запись занята' }, { status: 409 });
function clock() { let at = 0; return { now: () => at, wait: async ms => { at += ms; } }; }

test('shipment change waits for both old and new admission conflicts and reuses the same body', async () => {
  const requests = []; let waiting = 0;
  const result = await saveShipmentAmendment(payload, {
    ...clock(), onWaiting: () => { waiting++; },
    fetcher: async (url, init) => {
      assert.equal(url, '/api/roll-supplies'); requests.push(init.body);
      return requests.length === 1 ? blocked('cloud_operation_busy') : requests.length === 2
        ? blocked('supply_writer_occupied') : Response.json({ ok: true, summary: ['saved'] });
    },
  });
  assert.deepEqual(result.summary, ['saved']);
  assert.equal(waiting, 2);
  assert.deepEqual(requests, Array(3).fill(JSON.stringify(payload)));
});

test('a stale shipment or other validation failure is not retried', async () => {
  let count = 0;
  await assert.rejects(saveShipmentAmendment(payload, {
    ...clock(), fetcher: async () => { count++; return blocked('shipment_amendment'); },
  }), /Запись занята/);
  assert.equal(count, 1);
});

test('bounded wait keeps the editable form instead of retrying indefinitely', async () => {
  let count = 0;
  await assert.rejects(saveShipmentAmendment(payload, {
    ...clock(), timeoutMs: 1800, fetcher: async () => { count++; return blocked('supply_writer_occupied'); },
  }), /Изменения остались в форме/);
  assert.equal(count, 2);
});
