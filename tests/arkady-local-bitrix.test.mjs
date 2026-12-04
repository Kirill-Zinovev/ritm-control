import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import './cloud-env.mjs';
import { saveOwnerPin } from '../worker/cloud/auth.js';
import {
  localBitrixBindings, localBitrixSettings, localBitrixSetup, localBitrixStore, provisionLayoutApprovalRecipients,
} from '../worker/cloud/arkadyLocalBitrix.js';
import { ARKADY_COMPLETION_RECIPIENTS, decryptBitrixConfig, drainBitrixNotifications } from '../worker/cloud/bitrixNotifications.js';
import { layoutApprovalRecipientsKey, layoutApprovalRecipientState } from '../worker/cloud/bitrixSettings.js';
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
  const settings = (input, verify = fetcher) => localBitrixSettings(request('/api/bitrix-settings', input), bindings, store, { fetcher: verify });
  return { store, local, at, advance: () => { now += 1; }, setup, settings, chatReads };
}

const employee = (id, first = 'Анна', last = 'Тестова', middle = '') => ({
  ID: id, ACTIVE: true, USER_TYPE: 'employee', NAME: first, LAST_NAME: last, SECOND_NAME: middle,
});

test('approved layout recipients verify each distinct employee or chat and keep independent activation dates', async t => {
  const { local, store, at, setup, settings, advance } = fixture(t);
  const imported = { box: { ids: ['120'], from: at }, roll: { ids: [], from: 0 } };
  await store.withScope(scope => scope.meta(layoutApprovalRecipientsKey, imported));
  assert.deepEqual((await settings()).layoutApprovalRecipients, { box: [], roll: [] });
  const providers = [];
  const verify = async (target, init) => {
    assert.ok(target.startsWith(credentials.webhook));
    assert.equal(init.redirect, 'manual');
    const body = JSON.parse(init.body);
    if (target.endsWith('chat.user.list')) {
      assert.equal(body.BOT_ID, 5768);
      providers.push('chat' + body.CHAT_ID);
      return Response.json({ result: [body.CHAT_ID === 57 ? 5768 : 99] });
    }
    assert.ok(target.endsWith('user.get'));
    const id = String(body.filter.ID);
    providers.push(id);
    return Response.json({ result: id === '33' ? [employee('999')] : [employee(id)] });
  };
  const change = layoutApprovalRecipients => settings({ layoutApprovalRecipients }, verify);
  await assert.rejects(change({ box: ['11'], roll: [] }), { code: 'bitrix_not_configured' });
  await setup();
  await assert.rejects(change({ box: ['11'] }), { code: 'bitrix_setting_invalid' });
  await assert.rejects(change({ box: ['chat057'], roll: [] }), { code: 'bitrix_setting_invalid' });
  await assert.rejects(change({ box: Array.from({ length: 9 }, (_, i) => String(i + 100)), roll: [] }), { code: 'bitrix_setting_invalid' });
  assert.deepEqual(providers, []);
  assert.deepEqual((await change({ box: ['11', 'chat57', '11'], roll: ['11'] })).layoutApprovalRecipients,
    { box: ['11', 'chat57'], roll: ['11'] });
  assert.deepEqual(providers, ['11', 'chat57']);
  assert.deepEqual(await local.readMeta(layoutApprovalRecipientsKey), {
    box: { ids: ['11', 'chat57'], from: at }, roll: { ids: ['11'], from: at },
  });
  advance();
  await assert.rejects(change({ box: ['33'], roll: ['11'] }), { code: 'bitrix_recipient_unavailable' });
  await assert.rejects(change({ box: ['11'], roll: ['chat58'] }), { code: 'bitrix_chat_unavailable' });
  const unchanged = await local.readMeta(layoutApprovalRecipientsKey);
  assert.deepEqual(unchanged, { box: { ids: ['11', 'chat57'], from: at }, roll: { ids: ['11'], from: at } });
  await change({ box: ['chat57', '11'], roll: ['22'] });
  assert.deepEqual(await local.readMeta(layoutApprovalRecipientsKey), {
    box: { ids: ['chat57', '11'], from: at }, roll: { ids: ['22'], from: at + 1 },
  });
  advance();
  assert.deepEqual((await change({ box: [], roll: [] })).layoutApprovalRecipients, { box: [], roll: [] });
  assert.deepEqual(await store.readMeta(layoutApprovalRecipientsKey), imported);
  assert.deepEqual(layoutApprovalRecipientState({ box: { ids: ['123'], from: -1 }, roll: { ids: ['invalid'], from: at } }),
    { box: { ids: [], from: 0 }, roll: { ids: [], from: 0 } });
});

test('approval recipient validation cannot overwrite an owner save made during the provider check', async t => {
  const { local, setup, settings } = fixture(t);
  await setup();
  const entered = Promise.withResolvers();
  const continueValidation = Promise.withResolvers();
  const first = settings({ layoutApprovalRecipients: { box: ['11'], roll: [] } }, async () => {
    entered.resolve();
    await continueValidation.promise;
    return Response.json({ result: [employee('11')] });
  });
  await entered.promise;
  await settings({ layoutApprovalRecipients: { box: [], roll: [] } });
  continueValidation.resolve();
  await assert.rejects(first, { code: 'bitrix_settings_changed' });
  assert.deepEqual(await local.readMeta(layoutApprovalRecipientsKey), { box: { ids: [], from: 0 }, roll: { ids: [], from: 0 } });
});

test('approval provisioning resolves names exactly, requires all matches and honors the saved owner choice', async t => {
  const { store, local, at, settings } = fixture(t);
  const config = { RITM_BITRIX_WEBHOOK_URL: credentials.webhook };
  const input = { box: ['  ПЁТР  Примеров ', 'Тестова Анна'], roll: ['Орлов Иван Сергеевич'] };
  const people = [employee('11', 'Петр', 'Примеров', 'Алексеевич'), employee('12'), employee('13', 'Иван', 'Орлов', 'Сергеевич')];
  const provision = (input, roster = people) => provisionLayoutApprovalRecipients({
    RITM_LAYOUT_APPROVAL_RECIPIENT_NAMES: JSON.stringify(input),
  }, store, config, async (target, init) => {
    assert.equal(target, credentials.webhook + 'user.get');
    assert.deepEqual(JSON.parse(init.body).filter, { ACTIVE: true, USER_TYPE: 'employee' });
    return Response.json({ result: roster });
  });
  assert.deepEqual(await provision({ box: ['Тестова'] }), { state: 'invalid' });
  assert.deepEqual(await provision(input, [...people, employee('14', 'Анна', 'Тестова', 'Сергеевна')]), {
    state: 'unresolved', counts: { box: { requested: 2, confirmed: 1 }, roll: { requested: 1, confirmed: 1 } },
  });
  assert.equal(await local.readMeta(layoutApprovalRecipientsKey), null);
  assert.deepEqual(await provision(input), {
    state: 'saved', counts: { box: { requested: 2, confirmed: 2 }, roll: { requested: 1, confirmed: 1 } },
  });
  assert.deepEqual(await local.readMeta(layoutApprovalRecipientsKey), {
    box: { ids: ['11', '12'], from: at }, roll: { ids: ['13'], from: at },
  });
  await settings({ layoutApprovalRecipients: { box: [], roll: [] } });
  assert.deepEqual(await provisionLayoutApprovalRecipients({ RITM_LAYOUT_APPROVAL_RECIPIENT_NAMES: JSON.stringify(input) },
    store, config, () => assert.fail('Provisioning must preserve an existing choice without reaching Bitrix')), { state: 'configured' });
  assert.deepEqual((await settings()).layoutApprovalRecipients, { box: [], roll: [] });
});

test('signed layout initialization provisions verified approval recipients once without sending messages', async t => {
  const { local, store, setup } = fixture(t);
  const key = 'z'.repeat(64);
  const env = {
    ...bindings, DB: store.db, RITM_LOCAL_D1_PRODUCTION: 'true', RITM_LOCAL_LAYOUTS: 'true', RITM_LOCAL_LAYOUT_KEY: key,
    RITM_LAYOUT_APPROVAL_RECIPIENT_NAMES: JSON.stringify({ box: ['Анна Тестова'], roll: ['Иван Орлов'] }),
  };
  let directoryReads = 0;
  const initialize = token => cloudApi(new Request('https://zzz.test/api/layout-workflow-internal?action=initialize', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify({ capturedAt: '2026-12-04T06:24:00Z', rows: [{ article: 'PT0001.A0277', extension: 'CBI', rollMultiple: 5 }] }),
  }), env, undefined, { fetcher: async (target, init) => {
    directoryReads++;
    assert.equal(target, credentials.webhook + 'user.get');
    assert.deepEqual(JSON.parse(init.body).filter, { ACTIVE: true, USER_TYPE: 'employee' });
    return Response.json({ result: [employee('15'), employee('16', 'Иван', 'Орлов', 'Сергеевич')] });
  } });
  await setup();
  assert.equal((await initialize()).status, 403);
  assert.equal((await initialize('x'.repeat(64))).status, 403);
  assert.equal(await local.readMeta(layoutApprovalRecipientsKey), null);
  const ready = await initialize(key);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), {
    ok: true, designerPinConfigured: false,
    approvalRecipients: { state: 'saved', counts: { box: { requested: 1, confirmed: 1 }, roll: { requested: 1, confirmed: 1 } } },
  });
  const saved = await local.readMeta(layoutApprovalRecipientsKey);
  assert.deepEqual(saved, { box: { ids: ['15'], from: saved.box.from }, roll: { ids: ['16'], from: saved.box.from } });
  assert.ok(saved.box.from > 0);
  const second = await initialize(key);
  assert.equal(second.status, 200);
  assert.deepEqual((await second.json()).approvalRecipients, { state: 'configured' });
  assert.equal(directoryReads, 1);
  assert.equal((await local.scope()).operations.size, 0);
});

test('only an authenticated local owner can read and change approval recipients through the settings API', async t => {
  const { store, setup } = fixture(t);
  const ownerId = 'layout-approval-owner-fixture';
  const env = { ...bindings, DB: store.db, RITM_LOCAL_D1_PRODUCTION: 'true', RITM_OWNER_PIN_KEY: 'c'.repeat(64), RITM_OWNER_USER_IDS: ownerId };
  const account = { username: 'approval-owner', pin: '1469' };
  const api = (path, body, cookie = '', origin = 'https://zzz.test') => cloudApi(new Request('https://zzz.test' + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { origin, 'content-type': 'application/json', cookie },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }), env, undefined, { fetcher: async url => {
    assert.equal(url, credentials.webhook + 'user.get');
    return Response.json({ result: [employee('15')] });
  } });
  await setup();
  const path = '/api/bitrix-settings';
  const input = { layoutApprovalRecipients: { box: [], roll: ['15'] } };
  assert.equal((await api(path)).status, 401);
  assert.equal((await api(path, input)).status, 401);
  await saveOwnerPin(env, ownerId, account);
  const signedIn = await api('/api/auth/login', account);
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers.get('set-cookie').split(';', 1)[0];
  assert.equal((await api(path, input, cookie, 'https://other.test')).status, 403);
  const saved = await api(path, input, cookie);
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).layoutApprovalRecipients, input.layoutApprovalRecipients);
  assert.deepEqual((await (await api(path, undefined, cookie)).json()).layoutApprovalRecipients, input.layoutApprovalRecipients);
});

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
