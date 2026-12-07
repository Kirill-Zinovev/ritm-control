import { CloudError, readJson } from './access.js';
import { assignmentPresentation } from './arkadyCards.js';
import {
  ARKADY_COMPLETION_RECIPIENTS, bitrixConfigured, decryptBitrixConfig, encryptBitrixConfig, sendBitrixNotification,
} from './bitrixNotifications.js';
import { listBitrixRecipients, readBitrixRecipient } from './bitrixRecipients.js';
import { designPeople, isDesignPerson, layoutWorkflowEnabled } from './localLayoutWorkflow.js';
import { readLayoutDeliveryJournal } from './layoutDeliveryJournal.js';
import {
  cutReminderRecipients, cutReminderRecipientsKey, layoutApprovalRecipientsKey, layoutApprovalRecipientState,
  saveBitrixConfiguration, saveBitrixPreference, saveLayoutApprovalRecipients,
  validBitrixChatId, validateCutReminderRecipients, validateLayoutApprovalRecipients,
} from './bitrixSettings.js';

const prefix = 'local-arkady:';
const notificationKind = 'bitrix-notification';
const storedKind = 'local-arkady-notification';
const configKey = 'bitrixNotificationConfig';
const enabledKey = 'bitrixNotificationsEnabled';
const activatedAtKey = 'bitrixNotificationsEnabledAt';

export function localBitrixBindings(bindings) {
  return { RITM_ASSEMBLY_SYNC_SECRET: bindings.RITM_LOCAL_ARKADY_KEY };
}

function localScope(scope) {
  const operations = new Map([...scope.operations]
    .filter(([, row]) => row.kind === storedKind)
    .map(([key, row]) => [notificationKind + key.slice(storedKind.length), { ...row, kind: notificationKind }]));
  return {
    meta(key, ...value) {
      const local = scope.meta(prefix + key, ...value);
      return !value.length && key === enabledKey ? local === true : local;
    },
    operations,
    putOperation(kind, operation) {
      if (kind !== notificationKind) throw new TypeError('Invalid local Arkady operation kind');
      const saved = scope.putOperation(storedKind, operation);
      const key = notificationKind + ':' + operation.id;
      operations.delete(key);
      operations.set(key, { ...scope.operations.get(storedKind + ':' + operation.id), kind });
      return saved;
    },
    checkpoint: () => scope.checkpoint(),
  };
}

// The imported database can contain hosted messages and encrypted settings.
// Present only locally created state to the existing watcher and outbox code.
export function localBitrixStore(store) {
  return {
    now: () => store.now(),
    async readMeta(key) {
      const value = await store.readMeta(prefix + key);
      return key === enabledKey ? value === true : value;
    },
    scope: async () => localScope(await store.scope()),
    withScope: (callback, options) => store.withScope(scope => callback(localScope(scope)), {
      ...options, leaseName: 'local-arkady',
    }),
  };
}

function requireLocalKey(bindings) {
  if (typeof bindings.RITM_LOCAL_ARKADY_KEY !== 'string' || bindings.RITM_LOCAL_ARKADY_KEY.length < 32)
    throw new CloudError('local_arkady_key_unavailable', 'На ZZZ ещё не настроено защищённое хранение подключения Аркадия.', 503);
  return localBitrixBindings(bindings);
}

async function savedConfig(bindings, saved) {
  if (!saved) return null;
  try { return await decryptBitrixConfig(requireLocalKey(bindings), saved); }
  catch { return null; }
}

function requireConfig(config) {
  if (!config) throw new CloudError('bitrix_not_configured', 'Сначала настройте подключение Аркадия к Битрикс24 на ZZZ.', 409);
  return config;
}

export async function localBitrixConfig(bindings, store) {
  return requireConfig(await savedConfig(bindings, await localBitrixStore(store).readMeta(configKey)));
}

export async function localBitrixTestNotification(bindings, store, manager, { fetcher = fetch } = {}) {
  const config = await localBitrixConfig(bindings, store);
  const notice = {
    department: 'roll',
    presentation: assignmentPresentation({
      kind: 'production', title: 'OZON ТЕСТ', sample: true, manager,
      sections: [
        { department: 'roll', articles: 35, quantity: 2700 },
        { department: 'box', articles: 9, quantity: 668 },
      ],
    }),
  };
  const result = await sendBitrixNotification({
    ...config, ASSETS: bindings.ASSETS, RITM_BITRIX_LOCAL_MODE: true,
  }, notice, fetcher, ARKADY_COMPLETION_RECIPIENTS[0], { requireReceipt: true });
  if (result.status === 'not_configured')
    throw new CloudError('bitrix_not_configured', 'Проверьте подключение Аркадия к Битрикс24 на ZZZ.', 409);
  if (result.status !== 'sent')
    throw new CloudError('bitrix_test_unconfirmed', 'Битрикс24 не подтвердил доставку. Проверьте личный чат перед повторной отправкой.', 502);
  return { ok: true, results: { private: result.status } };
}

async function chatHasBot(config, chatId, fetcher) {
  const botId = Number(config.RITM_BITRIX_BOT_ID);
  const response = await fetcher(config.RITM_BITRIX_WEBHOOK_URL + 'imbot.chat.user.list', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      BOT_ID: botId, CLIENT_ID: config.RITM_BITRIX_BOT_TOKEN, CHAT_ID: Number(chatId.slice(4)),
    }),
  });
  const body = await response.json();
  if (!response.ok || body?.error || !body?.result || typeof body.result !== 'object') return false;
  return Object.values(body.result).some(member =>
    Number(typeof member === 'object' ? member?.id ?? member?.ID ?? member?.userId : member) === botId);
}

async function requireBitrixChat(config, chatId, fetcher) {
  let hasBot;
  try { hasBot = await chatHasBot(config, chatId, fetcher); }
  catch {
    throw new CloudError('bitrix_chat_check_failed', 'Не удалось проверить чат в Битрикс24. Повторите сохранение.', 502);
  }
  if (!hasBot)
    throw new CloudError('bitrix_chat_unavailable', 'Битрикс24 не подтвердил участие Аркадия в этом чате. Проверьте ID и участие бота.', 409);
}

async function verifyLayoutApprovalRecipient(config, id, fetcher) {
  if (validBitrixChatId(id)) return requireBitrixChat(config, id, fetcher);
  const person = await readBitrixRecipient(config, id, fetcher);
  if (person?.id !== id)
    throw new CloudError('bitrix_recipient_unavailable', 'Выбранный сотрудник недоступен в Битрикс24. Проверьте получателей.', 409);
}

function normalizedEmployeeName(name) {
  return name.normalize('NFC').trim().toLocaleLowerCase('ru').replace(/ё/g, 'е').replace(/\s+/gu, ' ');
}

function initialLayoutApprovalNames(raw) {
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      Object.keys(parsed).some(department => department !== 'box' && department !== 'roll')) return null;
  const names = { box: [], roll: [] };
  for (const department of Object.keys(names)) {
    if (!Object.hasOwn(parsed, department)) continue;
    const values = parsed[department];
    if (!Array.isArray(values) || values.length > 8) return null;
    for (const value of values) {
      if (typeof value !== 'string' || value.length > 120) return null;
      const name = normalizedEmployeeName(value);
      if (!/^[\p{L}\p{M}'’-]+(?: [\p{L}\p{M}'’-]+){1,2}$/u.test(name) || names[department].includes(name)) return null;
      names[department].push(name);
    }
  }
  return names.box.length || names.roll.length ? names : null;
}

function directoryEmployeeNames(name) {
  const normalized = normalizedEmployeeName(name);
  const [last, first, middle, extra] = normalized.split(' ');
  if (!first || extra) return [normalized];
  const names = [normalized, `${last} ${first}`, `${first} ${last}`];
  if (middle) names.push(`${first} ${middle} ${last}`, `${first} ${last} ${middle}`);
  return names;
}

export async function provisionLayoutApprovalRecipients(bindings, store, config, fetcher = fetch) {
  const raw = bindings.RITM_LAYOUT_APPROVAL_RECIPIENT_NAMES;
  if (raw === undefined || raw === '') return { state: 'absent' };
  const local = localBitrixStore(store);
  if ((await local.readMeta(layoutApprovalRecipientsKey)) !== null) return { state: 'configured' };
  const names = initialLayoutApprovalNames(raw);
  if (!names) return { state: 'invalid' };
  let directory;
  try { directory = await listBitrixRecipients(config, fetcher); }
  catch { return { state: 'directory-unavailable' }; }
  const index = new Map();
  for (const person of directory) {
    for (const name of new Set(directoryEmployeeNames(person.name))) {
      if (!index.has(name)) index.set(name, []);
      index.get(name).push(person.id);
    }
  }
  const ids = { box: [], roll: [] };
  const counts = {};
  for (const department of Object.keys(names)) {
    for (const name of names[department]) {
      const matches = index.get(name);
      if (matches?.length === 1 && !ids[department].includes(matches[0])) ids[department].push(matches[0]);
    }
    counts[department] = { requested: names[department].length, confirmed: ids[department].length };
  }
  if (Object.values(counts).some(({ requested, confirmed }) => requested !== confirmed)) return { state: 'unresolved', counts };
  try { await saveLayoutApprovalRecipients(store, ids, null, prefix); }
  catch (error) {
    if (error.code === 'bitrix_settings_changed') return { state: 'configured' };
    throw error;
  }
  return { state: 'saved', counts };
}

async function readSettings(bindings, local) {
  const scope = await local.scope();
  const config = await savedConfig(bindings, scope.meta(configKey));
  const events = [...scope.operations.values()].map(({value}) => value);
  const lastSentAt = events.reduce((last, event) =>
    event.status === 'sent' && typeof event.updatedAt === 'string' && (!last || event.updatedAt > last)
      ? event.updatedAt : last, null);
  const approvalRecipients = layoutApprovalRecipientState(scope.meta(layoutApprovalRecipientsKey));
  return {
    ok: true, mode: 'local', configured: Boolean(config), enabled: Boolean(config) && scope.meta(enabledKey),
    humorLevel: scope.meta('bitrixHumorLevel') || 'always',
    reminderHumorLevel: scope.meta('bitrixReminderHumorLevel') || 'off',
    cutReminderRecipients: cutReminderRecipients(scope.meta(cutReminderRecipientsKey)),
    layoutApprovalRecipients: { box: approvalRecipients.box.ids, roll: approvalRecipients.roll.ids },
    chatId: config?.RITM_BITRIX_ROLL_CHAT || '',
    pending: events.filter(event => event.status === 'pending').length,
    uncertain: events.filter(event => ['sending', 'uncertain'].includes(event.status)).length,
    lastSentAt,
  };
}

export async function localBitrixSettings(request, bindings, store, { fetcher = fetch } = {}) {
  const local = localBitrixStore(store);
  if (new URL(request.url).searchParams.get('view') === 'layout-journal') {
    if (request.method !== 'GET')
      throw new CloudError('method_not_allowed', 'Метод запроса не поддерживается.', 405);
    if (!layoutWorkflowEnabled(bindings))
      throw new CloudError('layouts_unavailable', 'Журнал макетов пока недоступен.', 503);
    return readLayoutDeliveryJournal(bindings, store);
  }
  if (request.method === 'GET') return readSettings(bindings, local);
  if (request.method !== 'POST') throw new CloudError('method_not_allowed', 'Метод запроса не поддерживается.', 405);
  const input = await readJson(request, 1024);
  const fields = Object.keys(input || {});
  if (fields.length !== 1) throw new CloudError('bitrix_setting_invalid', 'Проверьте настройку уведомлений.', 400);
  const [field] = fields;
  if (field === 'enabled' && typeof input.enabled === 'boolean') {
    await local.withScope(async scope => {
      if (input.enabled) {
        requireConfig(await savedConfig(bindings, scope.meta(configKey)));
        if (!scope.meta(enabledKey)) scope.meta(activatedAtKey, local.now());
      }
      scope.meta(enabledKey, input.enabled);
    });
  } else if (field === 'cutReminderRecipients') {
    const recipients = validateCutReminderRecipients(input.cutReminderRecipients);
    const ids = [...new Set(Object.values(recipients).filter(Boolean))];
    if (ids.length) {
      const config = await localBitrixConfig(bindings, store);
      const employees = await Promise.all(ids.map(id => readBitrixRecipient(config, id, fetcher)));
      if (employees.some((person, index) => person?.id !== ids[index]))
        throw new CloudError('bitrix_recipient_unavailable', 'Выбранный сотрудник недоступен в Битрикс24. Проверьте получателей.', 409);
    }
    await saveBitrixPreference(store, field, recipients, prefix);
  } else if (field === 'layoutApprovalRecipients') {
    const recipients = validateLayoutApprovalRecipients(input.layoutApprovalRecipients);
    const previous = await local.readMeta(layoutApprovalRecipientsKey);
    const ids = [...new Set([...recipients.box, ...recipients.roll])];
    if (ids.length) {
      const config = await localBitrixConfig(bindings, store);
      await Promise.all(ids.map(id => verifyLayoutApprovalRecipient(config, id, fetcher)));
    }
    await saveLayoutApprovalRecipients(store, recipients, previous, prefix);
  } else if (field === 'chatId' && validBitrixChatId(input.chatId)) {
    const previous = await local.readMeta(configKey);
    const config = requireConfig(await savedConfig(bindings, previous));
    await requireBitrixChat(config, input.chatId, fetcher);
    if (config.RITM_BITRIX_BOX_CHAT === config.RITM_BITRIX_ROLL_CHAT) config.RITM_BITRIX_BOX_CHAT = input.chatId;
    config.RITM_BITRIX_ROLL_CHAT = input.chatId;
    await saveBitrixConfiguration(store, await encryptBitrixConfig(requireLocalKey(bindings), config), previous, prefix);
  } else if (field === 'humorLevel' || field === 'reminderHumorLevel') {
    await saveBitrixPreference(store, field, input[field], prefix);
  } else {
    throw new CloudError('bitrix_setting_invalid', 'Проверьте настройку уведомлений.', 400);
  }
  return readSettings(bindings, local);
}

export async function localBitrixSetup(request, bindings, store, { fetcher = fetch } = {}) {
  if (request.method !== 'POST') throw new CloudError('method_not_allowed', 'Метод запроса не поддерживается.', 405);
  const cryptoBindings = requireLocalKey(bindings);
  const input = await readJson(request, 4096);
  const previous = await localBitrixStore(store).readMeta(configKey);
  const replaceWebhook = input?.action === 'replace-webhook';
  if (replaceWebhook && (Object.keys(input).some(key => key !== 'action' && key !== 'webhook') || typeof input.webhook !== 'string'))
    throw new CloudError('bitrix_webhook_invalid', 'Укажите новый адрес входящего вебхука.', 400);
  if (input?.onlyIfUnconfigured === true && previous != null)
    throw new CloudError('bitrix_already_configured', 'На ZZZ уже сохранено подключение Аркадия.', 409);
  const commonChat = typeof input?.chatId === 'string' ? input.chatId.trim() : '';
  if (input?.chatId !== undefined && !validBitrixChatId(commonChat))
    throw new CloudError('bitrix_chat_invalid', 'Укажите ID общего чата в формате chat12345.', 400);
  const saved = replaceWebhook ? requireConfig(await savedConfig(bindings, previous)) : null;
  const webhook = typeof input?.webhook === 'string' ? input.webhook.trim() : '';
  const value = saved ? { ...saved, RITM_BITRIX_WEBHOOK_URL: webhook } : {
    RITM_BITRIX_WEBHOOK_URL: webhook,
    RITM_BITRIX_BOT_TOKEN: typeof input?.clientId === 'string' ? input.clientId.trim() : '',
    RITM_BITRIX_BOT_ID: '5768',
    RITM_BITRIX_BOX_CHAT: commonChat || 'chat37626',
    RITM_BITRIX_ROLL_CHAT: commonChat || 'chat37628',
  };
  if (!bitrixConfigured(value) || new URL(webhook).port)
    throw new CloudError('bitrix_config_invalid', replaceWebhook ? 'Проверьте адрес входящего вебхука.' : 'Проверьте адрес подключения и код бота.', 400);
  try {
    for (const chat of new Set([value.RITM_BITRIX_BOX_CHAT, value.RITM_BITRIX_ROLL_CHAT])) {
      if (!await chatHasBot(value, chat, fetcher)) throw new Error('Rejected');
    }
  } catch {
    const message = commonChat
      ? 'Битрикс24 не подтвердил участие Аркадия в общем чате. Проверьте ID чата и подключение бота.'
      : 'Битрикс24 не подтвердил доступ бота к обоим чатам. Проверьте данные подключения.';
    throw new CloudError('bitrix_connection_failed', message, 409);
  }
  const directory = replaceWebhook ? await listBitrixRecipients(value, fetcher).catch(() => null) : null;
  await saveBitrixConfiguration(store, await encryptBitrixConfig(cryptoBindings, value), previous, prefix);
  const recipientMatches = directory && Object.fromEntries(Object.keys(designPeople).map(role =>
    [role, directory.filter(person => isDesignPerson(person.name, role)).length]));
  return { ok: true, mode: 'local', configured: true, ...(replaceWebhook && { recipientMatches }) };
}
