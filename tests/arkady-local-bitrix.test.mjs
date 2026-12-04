import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import './cloud-env.mjs';
import { saveOwnerPin } from '../worker/cloud/auth.js';
import {
  localBitrixBindings, localBitrixSettings, localBitrixSetup, localBitrixStore,
} from '../worker/cloud/arkadyLocalBitrix.js';
import { ARKADY_COMPLETION_RECIPIENTS, decryptBitrixConfig, drainBitrixNotifications } from '../worker/cloud/bitrixNotifications.js';
import { cloudApi } from '../worker/cloud/runtime.js';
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
  const setup = (opts, fields = {}) => localBitrixSetup(
    request('/api/bitrix-setup', { ...credentials, ...fields }), bindings, store, opts || { fetcher },
  );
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

test('local setup verifies and saves the chosen common chat without using the previous chat IDs', async t => {
  const { local, setup, settings, chatReads } = fixture(t);
  await assert.rejects(setup(undefined, { chatId: 'https://kaleidoskop.bitrix24.ru/online/' }), { code: 'bitrix_chat_invalid' });
  await assert.rejects(setup({ fetcher: async () => Response.json({ result: [123] }) }, { chatId: 'chat45210' }),
    { code: 'bitrix_connection_failed' });
  assert.deepEqual(chatReads, []);
  assert.equal((await settings()).configured, false);
  await setup(undefined, { chatId: 'chat45210' });
  assert.deepEqual(chatReads, [45210]);
  const state = await settings();
  assert.equal(state.chatId, 'chat45210');
  assert.equal(state.enabled, false);
  const saved = await local.readMeta('bitrixNotificationConfig');
  const config = await decryptBitrixConfig(localBitrixBindings(bindings), saved);
  assert.deepEqual([config.RITM_BITRIX_ROLL_CHAT, config.RITM_BITRIX_BOX_CHAT], ['chat45210', 'chat45210']);
  await assert.rejects(setup({ fetcher: () => assert.fail('Existing connection must be preserved') },
    { chatId: 'chat45211', onlyIfUnconfigured: true }), { code: 'bitrix_already_configured' });
  assert.deepEqual(await local.readMeta('bitrixNotificationConfig'), saved);
  assert.doesNotMatch(JSON.stringify(state) + JSON.stringify(saved), /fictional/);
});

test('replacing the local webhook preserves chat, activation and the pending notifications', async t => {
  const { store, local, at, setup, settings } = fixture(t);
  await setup(undefined, { chatId: 'chat45210' });
  await settings({ enabled: true });
  const event = { id: 'layout:fixture', status: 'pending', department: 'roll' };
  await local.withScope(scope => scope.putOperation('bitrix-notification', event));
  const replacement = 'https://kaleidoskop.bitrix24.ru/rest/1/fixtureWebhookToken2/';
  const replace = fetcher => localBitrixSetup(request('/api/bitrix-setup', {
    action: 'replace-webhook', webhook: replacement,
  }), bindings, store, { fetcher });
  const prior = await local.readMeta('bitrixNotificationConfig');
  await assert.rejects(replace(async () => Response.json({ result: [1] })), { code: 'bitrix_connection_failed' });
  assert.deepEqual(await local.readMeta('bitrixNotificationConfig'), prior);
  await assert.rejects(localBitrixSetup(request('/api/bitrix-setup', {
    action: 'replace-webhook', webhook: replacement, chatId: 'chat1',
  }), bindings, store, { fetcher: () => assert.fail('Unexpected provider request') }), { code: 'bitrix_webhook_invalid' });

  const calls = [];
  const result = await replace(async (target, init) => {
    assert.ok(target.startsWith(replacement));
    calls.push(target.slice(replacement.length));
    assert.equal(init.redirect, 'manual');
    if (target.endsWith('chat.user.list')) {
      assert.deepEqual(JSON.parse(init.body), { BOT_ID: 5768, CLIENT_ID: credentials.clientId, CHAT_ID: 45210 });
      return Response.json({ result: [5768] });
    }
    return Response.json({ result: [
      { ID: '11', ACTIVE: true, USER_TYPE: 'employee', NAME: 'Кирилл', LAST_NAME: 'Хохлов' },
      { ID: '12', ACTIVE: true, USER_TYPE: 'employee', NAME: 'Константин', LAST_NAME: 'Быков' },
    ] });
  });
  assert.deepEqual(calls, ['imbot.chat.user.list', 'user.get']);
  assert.deepEqual(result, { ok: true, mode: 'local', configured: true, recipientMatches: { designer: 1, reviewer: 1 } });
  const saved = await local.readMeta('bitrixNotificationConfig');
  assert.deepEqual(await decryptBitrixConfig(localBitrixBindings(bindings), saved), {
    ...await decryptBitrixConfig(localBitrixBindings(bindings), prior), RITM_BITRIX_WEBHOOK_URL: replacement,
  });
  assert.equal(await local.readMeta('bitrixNotificationsEnabled'), true);
  assert.equal(await local.readMeta('bitrixNotificationsEnabledAt'), at);
  assert.equal((await local.scope()).operations.get('bitrix-notification:' + event.id).value.status, 'pending');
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

test('a PIN-authenticated owner can send the local preview only to the existing private recipient', async t => {
  const { store, local, setup, settings } = fixture(t);
  const ownerId = 'local-owner-fixture';
  const origin = 'https://zzz.test';
  const testPath = '/api/bitrix-setup/test';
  const account = { username: 'test-owner', pin: '1469' };
  const env = {
    ...bindings, DB: store.db, RITM_LOCAL_D1_PRODUCTION: 'true', RITM_OWNER_PIN_KEY: 'c'.repeat(64),
    RITM_OWNER_USER_IDS: ownerId, ASSETS: {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        assert.match(path, /^\/images\/(arkady-render-assets-v1\.(json|bin)|arkady-supply-hero-v1\.bin)$/);
        return new Response(await readFile(new URL('../public' + path, import.meta.url)));
      },
    },
  };
  const post = (path, body = {}, cookie = '', pageOrigin = origin) => new Request(origin + path, {
    method: 'POST', headers: { origin: pageOrigin, 'content-type': 'application/json', cookie }, body: JSON.stringify(body),
  });
  const testSend = (cookie, options = {}) => cloudApi(post(testPath, { recipient: 'chat12345' }, cookie, options.origin),
    { ...env, ...options.env }, undefined, { fetcher: options.fetcher || (() => assert.fail('Unexpected outbound request')) });
  const denied = await testSend('');
  assert.equal(denied.status, 401);
  assert.match((await denied.json()).message, /локальный РИТМ по PIN/);
  const hosted = await cloudApi(post(testPath), { ...env, RITM_LOCAL_D1_PRODUCTION: 'false' });
  assert.equal(hosted.status, 401);
  assert.match((await hosted.json()).message, /через ChatGPT/);
  await saveOwnerPin(env, ownerId, account);
  const login = await cloudApi(post('/api/auth/login', account), env);
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const unconfigured = await testSend(cookie);
  assert.equal(unconfigured.status, 409);
  assert.equal((await unconfigured.json()).error, 'bitrix_not_configured');
  await setup();
  assert.equal((await testSend(cookie, { origin: 'https://another.test' })).status, 403);

  const dialogId = ARKADY_COMPLETION_RECIPIENTS[0];
  const caption = '[URL=https://zzz:8673/roll]Рулонная печать ↗[/URL]   ·   [URL=https://zzz:8673/box]Бокс ↗[/URL]';
  const calls = [];
  const sent = await testSend(cookie, { fetcher: async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(url);
    if (url.endsWith('File.upload')) {
      assert.equal(body.dialogId, dialogId);
      assert.equal(body.fields.message, caption);
      assert.equal(Buffer.from(body.fields.content, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      return Response.json({ result: { messageId: 456, dialogId, file: { id: 789 } } });
    }
    assert.deepEqual(body.fields, { message: caption, urlPreview: 'N' });
    assert.equal(body.messageId, 456);
    return Response.json({ result: true });
  } });
  assert.equal(sent.status, 200);
  assert.deepEqual(await sent.json(), { ok: true, results: { private: 'sent' } });
  assert.deepEqual(calls, ['imbot.v2.File.upload', 'imbot.v2.Chat.Message.update'].map(method => credentials.webhook + method));

  const nativeCalls = [];
  const unconfirmed = await testSend(cookie, { env: { ASSETS: undefined }, fetcher: async (url, init) => {
    nativeCalls.push(url);
    const body = JSON.parse(init.body);
    assert.equal(body.DIALOG_ID, dialogId);
    const card = JSON.stringify(body.ATTACH);
    assert.match(card, /ТЕСТОВОЕ УВЕДОМЛЕНИЕ/);
    assert.match(card, /https:\/\/zzz:8673\/roll/);
    assert.match(card, /https:\/\/zzz:8673\/box/);
    assert.doesNotMatch(card, /docs\.google\.com|chatgpt\.site/);
    return Response.json({ result: true });
  } });
  assert.deepEqual(nativeCalls, [credentials.webhook + 'imbot.message.add']);
  assert.equal(unconfirmed.status, 502);
  assert.equal((await unconfirmed.json()).error, 'bitrix_test_unconfirmed');
  assert.equal((await settings()).enabled, false);
  assert.equal((await local.scope()).operations.size, 0);
});
