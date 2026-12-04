import { CloudError } from './access.js';
import { validBitrixRecipient } from './bitrixRecipients.js';

export const cutReminderRecipientsKey = 'arkadyCutReminderRecipients';
export const layoutApprovalRecipientsKey = 'arkadyLayoutApprovalRecipients';
const layoutApprovalDepartments = ['box', 'roll'];
const maxLayoutApprovalRecipients = 8;

export function validBitrixChatId(id) {
  return typeof id === 'string' && /^chat[1-9]\d{0,14}$/.test(id);
}

export function cutReminderRecipients(value) {
  return {
    roll: validBitrixRecipient(value?.roll) ? value.roll : null,
    box: validBitrixRecipient(value?.box) ? value.box : null,
  };
}

export function validateCutReminderRecipients(value) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2 ||
      !['roll', 'box'].every(key => Object.hasOwn(value, key) && (value[key] === null || validBitrixRecipient(value[key]))))
    throw new CloudError('bitrix_setting_invalid', 'Выберите получателей порезки из сотрудников Битрикс24.', 400);
  return cutReminderRecipients(value);
}

function layoutApprovalRecipientIds(value) {
  if (!Array.isArray(value) || !value.every(id => validBitrixRecipient(id) || validBitrixChatId(id))) return null;
  const ids = [...new Set(value)];
  return ids.length <= maxLayoutApprovalRecipients ? ids : null;
}

export function layoutApprovalRecipientState(value) {
  return Object.fromEntries(layoutApprovalDepartments.map(department => {
    const saved = value?.[department];
    const ids = layoutApprovalRecipientIds(saved?.ids);
    const from = saved?.from;
    return [department, ids && Number.isSafeInteger(from) && from > 0 ? { ids, from } : { ids: [], from: 0 }];
  }));
}

export function validateLayoutApprovalRecipients(value) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== layoutApprovalDepartments.length ||
      !layoutApprovalDepartments.every(department => Object.hasOwn(value, department)))
    throw new CloudError('bitrix_setting_invalid', 'Укажите получателей готовых макетов для Бокса и Рулонной печати.', 400);
  const entries = layoutApprovalDepartments.map(department => [department, layoutApprovalRecipientIds(value[department])]);
  if (entries.some(([, ids]) => ids === null))
    throw new CloudError('bitrix_setting_invalid', 'Укажите до 8 сотрудников или чатов Битрикс24 на участок. ID чата вводится в формате chat12345.', 400);
  return Object.fromEntries(entries);
}

const preferences = {
  enabled: {key: 'bitrixNotificationsEnabled', valid: value => typeof value === 'boolean'},
  humorLevel: {key: 'bitrixHumorLevel', valid: value => ['off', 'sometimes', 'always'].includes(value)},
  reminderHumorLevel: {key: 'bitrixReminderHumorLevel', valid: value => ['off', 'sometimes', 'always'].includes(value)},
  cutReminderRecipients: {key: cutReminderRecipientsKey, valid: value => !!validateCutReminderRecipients(value)},
};

// These independent settings are never written by production callbacks. Update
// only their own row atomically, without taking or clearing the production lease.
// Notification IDs, delivery state and phrase cursors still use the shared lease.
export async function saveBitrixPreference(store, field, value, prefix = '') {
  const preference = Object.hasOwn(preferences, field) ? preferences[field] : null;
  if (!preference || !preference.valid(value)) throw new CloudError('bitrix_setting_invalid', 'Проверьте настройку уведомлений.', 400);
  await store.db.prepare('INSERT INTO cloud_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at')
    .bind(prefix + preference.key, JSON.stringify(value), store.now()).run();
}

async function replaceBitrixState(store, key, value, expected, now = store.now()) {
  const result = expected == null
    ? await store.db.prepare('INSERT INTO cloud_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING')
      .bind(key, JSON.stringify(value), now).run()
    : await store.db.prepare('UPDATE cloud_state SET value=?,updated_at=? WHERE key=? AND value=?')
      .bind(JSON.stringify(value), now, key, JSON.stringify(expected)).run();
  return result.meta?.changes === 1;
}

// Membership checks run outside the database lock. Compare the settings read
// before validation, so another owner tab cannot overwrite a concurrent edit.
export async function saveBitrixConfiguration(store, value, expected, prefix = '') {
  if (!await replaceBitrixState(store, prefix + 'bitrixNotificationConfig', value, expected))
    throw new CloudError('bitrix_settings_changed', 'Подключение Аркадия уже изменилось в другом окне. Обновите настройки и повторите сохранение.', 409);
}

export async function saveLayoutApprovalRecipients(store, recipients, expected, prefix = '') {
  const previous = layoutApprovalRecipientState(expected);
  const now = store.now();
  const next = Object.fromEntries(layoutApprovalDepartments.map(department => {
    const ids = recipients[department];
    const prior = previous[department];
    const unchanged = ids.length === prior.ids.length && ids.every(id => prior.ids.includes(id));
    return [department, { ids, from: unchanged ? prior.from : now }];
  }));
  if (!await replaceBitrixState(store, prefix + layoutApprovalRecipientsKey, next, expected, now))
    throw new CloudError('bitrix_settings_changed', 'Получатели готовых макетов уже изменились в другом окне. Обновите настройки и повторите сохранение.', 409);
}
