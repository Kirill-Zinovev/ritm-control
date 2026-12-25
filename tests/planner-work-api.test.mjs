import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { authorizePlannerWork } from '../worker/cloud/plannerWork.js';
import { cloudApi } from '../worker/cloud/runtime.js';

const token = 'A'.repeat(43), hash = createHash('sha256').update(token).digest('hex');
const url = 'https://zzz:8671/api/ozon-planner-work';
const request = (value, method = 'GET', query = '') => new Request(url + query, {
  method, headers: value ? { Authorization: `Bearer ${value}` } : {},
});

test('planner requires a dedicated read credential', async () => {
  await authorizePlannerWork(request(token), hash);
  for (const bad of [request(), request('B'.repeat(43)), request(token, 'POST'), request(token, 'GET', '?store=3')])
    await assert.rejects(authorizePlannerWork(bad, hash), { status: 403 });
  await assert.rejects(authorizePlannerWork(request(token), ''), { status: 403 });
});

test('disabled planner route and cloud deployment cannot access work data', async () => {
  const noData = new Proxy({}, {get() { throw new Error('database must not be used'); }});
  const result = await cloudApi(request(token), { RITM_LOCAL_D1_PRODUCTION: 'true', DB: noData });
  assert.equal(result.status, 403);
  assert.equal((await cloudApi(request(token), { DB: noData })).status, 503);
});
