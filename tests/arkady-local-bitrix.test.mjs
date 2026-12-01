import assert from 'node:assert/strict';
import test from 'node:test';
import {
  localBitrixBindings, localBitrixSettings, localBitrixSetup, localBitrixStore,
} from '../worker/cloud/arkadyLocalBitrix.js';
import { decryptBitrixConfig, drainBitrixNotifications } from '../worker/cloud/bitrixNotifications.js';
import { CloudStore } from '../worker/cloud/store.js';
import { cloudSchemaStatements } from './helpers/cloud-schema.mjs';
import { LocalD1 } from './helpers/d1-sqlite.mjs';

const credentials = { webhook: 'https://kaleidoskop.bitrix24.ru/rest/1/fixtureWebhookToken1/', clientId: 'fictional-client-key' };
const bindings = { RITM_LOCAL_ARKADY_KEY: 'a'.repeat(64), RITM_ASSEMBLY_SYNC_SECRET: 'b'.repeat(64) };
const request = (route, input) => new Request('https://zzz.test' + route, {
  method: input ? 'POST' : 'GET',
  ...(input && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }),
});

function fixture(t) {
  const db = new LocalD1();
  t.after(() => db.close());
  db.db.exec(cloudSchemaStatements().join(';\n'));
  const at = Date.now();
  let now = at;
  const store = new CloudStore(db, { now: () => now });
  const local = localBitrixStore(store);
  const chatReads = [];
  const fetcher = async (url, init) => {
    assert.equal(url, credentials.webhook + 'imbot.chat.user.list');
    assert.equal(init.redirect, 'manual');
    const body = JSON.parse(init.body);
    assert.equal(body.BOT_ID, 5768);
    chatReads.push(body.CHAT_ID);
    return Response.json({ result: [5768] });
  };
  const setup = opts => localBitrixSetup(request('/api/bitrix-setup', credentials), bindings, store, opts || { fetcher });
  const settings = input => localBitrixSettings(request('/api/bitrix-settings', input), bindings, store, { fetcher });
  return { store, local, at, advance: () => { now += 1; }, setup, settings, chatReads };
}

test('local connection starts disabled and ignores imported cloud configuration and pending messages', async t => {
  const { store, local, at, advance, setup, settings, chatReads } = fixture(t);
  await store.withScope(scope => {
    scope.meta('bitrixNotificationsEnabled', true);
    scope.meta('bitrixNotificationConfig', { imported: true });
    scope.putOperation('bitrix-notification', { id: 'production:import:shared', status: 'pending' });
  });
  const before = await settings();
  assert.equal(before.mode, 'local');
  assert.equal(before.configured, false);
  assert.equal(before.enabled, false);
  assert.equal(before.pending, 0);
  await assert.rejects(settings({ enabled: true }), { code: 'bitrix_not_configured' });
  await assert.rejects(setup({ fetcher: async () => Response.json({ error: 'NO_ACCESS' }) }), { code: 'bitrix_connection_failed' });
  await assert.rejects(setup({ fetcher: async () => Response.json({ result: [123] }) }), { code: 'bitrix_connection_failed' });
  assert.equal(await local.readMeta('bitrixNotificationConfig'), null);
  await setup();
  assert.deepEqual(chatReads, [37626, 37628]);
  const ready = await settings();
  assert.equal(ready.configured, true);
  assert.equal(ready.enabled, false);
  assert.doesNotMatch(JSON.stringify(ready), /fictional/);
  const saved = await local.readMeta('bitrixNotificationConfig');
  assert.ok(saved.ciphertext);
  assert.doesNotMatch(JSON.stringify(saved), /fictional/);
  await assert.rejects(decryptBitrixConfig(bindings, saved));
  assert.equal((await decryptBitrixConfig(localBitrixBindings(bindings), saved)).RITM_BITRIX_BOT_ID, '5768');
  assert.equal((await settings({ enabled: true })).enabled, true);
  assert.equal(await local.readMeta('bitrixNotificationsEnabledAt'), at);
  advance();
  await settings({ enabled: true });
  assert.equal(await local.readMeta('bitrixNotificationsEnabledAt'), at);
  await settings({ enabled: false });
  await settings({ enabled: true });
  assert.equal(await local.readMeta('bitrixNotificationsEnabledAt'), at + 1);
  assert.equal((await settings({ chatId: 'chat12345' })).chatId, 'chat12345');
  assert.equal((await settings({ humorLevel: 'off' })).humorLevel, 'off');
  assert.equal(await store.readMeta('bitrixHumorLevel'), null);
  assert.deepEqual(await store.readMeta('bitrixNotificationConfig'), { imported: true });
});

test('existing delivery claims and checkpoints only the isolated local outbox', async t => {
  const { store, local, setup, settings } = fixture(t);
  const id = 'production:local:shared', cloudId = 'production:cloud:shared';
  await store.withScope(scope => scope.putOperation('bitrix-notification', { id: cloudId, status: 'pending' }));
  await local.withScope(scope => {
    scope.putOperation('bitrix-notification', { id, status: 'pending', department: 'roll', message: 'Fixture' });
    assert.equal(scope.operations.get('bitrix-notification:' + id)?.value.status, 'pending');
  });
  await setup();
  const key = localBitrixBindings(bindings);
  await drainBitrixNotifications(key, local, () => assert.fail('Delivery is disabled'));
  await settings({ enabled: true });
  let calls = 0;
  const fakeDelivery = async (url, init) => {
    calls++;
    assert.equal(url, credentials.webhook + 'imbot.message.add');
    assert.equal(JSON.parse(init.body).DIALOG_ID, 'chat37628');
    const state = await store.scope();
    assert.equal(state.operations.get('local-arkady-notification:' + id)?.value.status, 'sending');
    assert.equal(state.operations.get('bitrix-notification:' + cloudId)?.value.status, 'pending');
    return Response.json({ result: 123 });
  };
  await drainBitrixNotifications(key, local, fakeDelivery);
  await drainBitrixNotifications(key, local, fakeDelivery);
  assert.equal(calls, 1);
  assert.equal((await settings()).pending, 0);
  assert.ok((await settings()).lastSentAt);
});
