import { useEffect, useRef, useState } from 'react';
import { useCloudAuth } from './CloudAuth';
import ArkadyLayoutJournal from './ArkadyLayoutJournal';
import { Button, Notice } from './ui';
import './arkadySettings.css';

type HumorLevel = 'off' | 'sometimes' | 'always';
type CutReminderRecipients = { roll: string | null; box: string | null };
type LayoutApprovalRecipients = { roll: string[]; box: string[] };
type LayoutApprovalDraft = { employees: LayoutApprovalRecipients; chats: { roll: string; box: string } };
type BitrixRecipient = { id: string; name: string };
type Settings = { mode?: 'local'; configured: boolean; enabled: boolean; humorLevel: HumorLevel; chatId: string; pending: number; uncertain: number; lastSentAt: string | null; cutReminderRecipients?: CutReminderRecipients; layoutApprovalRecipients?: LayoutApprovalRecipients };
type ConnectionEditor = 'connection' | 'webhook';
type RecipientMatches = { designer: number; reviewer: number };

const noCutReminderRecipients: CutReminderRecipients = { roll: null, box: null };
const noLayoutApprovalRecipients: LayoutApprovalRecipients = { roll: [], box: [] };
const notificationDepartments = [
  { id: 'roll', name: 'Рулонная печать' },
  { id: 'box', name: 'Бокс' },
] as const;
const bitrixChatId = /^chat[1-9]\d{0,14}$/u;
const maxApprovalRecipients = 8;

function chatIds(value: string) {
  return value.split(/[\s,;]+/u).filter(Boolean);
}

function prepareLayoutApprovalRecipients({ employees, chats }: LayoutApprovalDraft): LayoutApprovalRecipients {
  const recipients: LayoutApprovalRecipients = { roll: [], box: [] };
  for (const { id, name } of notificationDepartments) {
    const groups = chatIds(chats[id]);
    if (groups.some(group => !bitrixChatId.test(group)))
      throw new Error(`${name}. Укажите ID чатов в формате chat12345.`);
    recipients[id] = [...new Set([...employees[id], ...groups])];
    if (recipients[id].length > maxApprovalRecipients)
      throw new Error(`${name}. Максимум ${maxApprovalRecipients} получателей.`);
  }
  return recipients;
}

function webhookReplacementMessage(matches?: RecipientMatches | null) {
  const saved = 'Новый вебхук Битрикс24 сохранён.';
  if (!matches) return `${saved} Проверка доступа к списку сотрудников пока недоступна.`;
  if (matches.designer === 1 && matches.reviewer === 1)
    return `${saved} Аркадий нашёл дизайнера и проверяющего.`;
  const unresolved = [
    { name: 'Кирилл Хохлов', count: matches.designer },
    { name: 'Константин Быков', count: matches.reviewer },
  ].filter(({ count }) => count !== 1).map(({ name, count }) =>
    `${name} · ${count === 0 ? 'совпадений нет' : 'несколько совпадений'}`);
  return `${saved} Проверьте получателей в Битрикс24. ${unresolved.join('. ')}.`;
}

export default function ArkadySettings() {
  const auth = useCloudAuth();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [editingConnection, setEditingConnection] = useState<ConnectionEditor | null>(null);
  const [editingChat, setEditingChat] = useState(false);
  const [chatId, setChatId] = useState('');
  const [cutReminderDraft, setCutReminderDraft] = useState<CutReminderRecipients | null>(null);
  const [layoutApprovalDraft, setLayoutApprovalDraft] = useState<LayoutApprovalDraft | null>(null);
  const [layoutApprovalError, setLayoutApprovalError] = useState('');
  const [recipientDirectory, setRecipientDirectory] = useState<BitrixRecipient[] | null>(null);
  const [directoryError, setDirectoryError] = useState('');
  const directoryRequest = useRef<AbortController | null>(null);
  const refreshSequence = useRef(0);
  const canManage = auth.role === 'owner';
  const localMode = settings?.mode === 'local';
  const replacingWebhook = editingConnection === 'webhook';
  async function request(path: string, body?: object, signal?: AbortSignal) {
    const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal, ...(body ? { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(body) } : {}) });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.ok) throw new Error(result?.message || 'Не удалось получить настройки.');
    return result;
  }
  async function refresh() {
    const sequence = ++refreshSequence.current;
    setError('');
    try {
      const current = await request('/api/bitrix-settings', undefined, AbortSignal.timeout(15000));
      if (sequence === refreshSequence.current) setSettings(current);
    }
    catch (cause) { if (sequence === refreshSequence.current) setError(cause instanceof Error ? cause.message : 'Не удалось получить настройки.'); }
  }
  useEffect(() => { if (canManage) void refresh(); }, [canManage]);
  useEffect(() => () => directoryRequest.current?.abort(), [canManage]);

  function openConnectionEditor(editor: ConnectionEditor) {
    setMessage('');
    setError('');
    setEditingConnection(editor);
  }

  async function saveLocalConnection(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const webhook = String(fields.get('webhook') ?? '').trim();
      const current: { recipientMatches?: RecipientMatches | null } = await request('/api/bitrix-setup', replacingWebhook ? { action: 'replace-webhook', webhook } : {
        webhook,
        clientId: String(fields.get('clientId') ?? '').trim(),
        chatId: String(fields.get('chatId') ?? '').trim(),
      }, AbortSignal.timeout(replacingWebhook ? 35000 : 20000));
      form.reset();
      setEditingConnection(null);
      setMessage(replacingWebhook ? webhookReplacementMessage(current.recipientMatches) : 'Подключение Битрикс24 для ZZZ сохранено.');
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Не удалось сохранить подключение.');
    } finally {
      setBusy(false);
    }
  }

  async function loadRecipientDirectory() {
    directoryRequest.current?.abort();
    const controller = new AbortController();
    directoryRequest.current = controller;
    setRecipientDirectory(null);
    setDirectoryError('');
    try {
      const data: { recipients?: BitrixRecipient[] } = await request(
        '/api/production-controls?view=bitrix-recipients', undefined,
        AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      );
      if (!Array.isArray(data.recipients)) throw new Error('Список сотрудников Битрикс24 недоступен.');
      if (!controller.signal.aborted) setRecipientDirectory(data.recipients);
    } catch (cause) {
      if (!controller.signal.aborted) setDirectoryError(cause instanceof Error ? cause.message : 'Не удалось загрузить сотрудников.');
    } finally {
      if (directoryRequest.current === controller) directoryRequest.current = null;
    }
  }
  function openCutReminderSettings() {
    setCutReminderDraft({ ...(settings?.cutReminderRecipients ?? noCutReminderRecipients) });
    setMessage('');
    setError('');
    if (!recipientDirectory && !directoryRequest.current) void loadRecipientDirectory();
  }
  function closeCutReminderSettings() {
    if (!layoutApprovalDraft) directoryRequest.current?.abort();
    setCutReminderDraft(null);
  }
  async function saveCutReminderSettings(event: React.FormEvent) {
    event.preventDefault();
    if (!cutReminderDraft || !recipientDirectory || !settings?.enabled) return;
    refreshSequence.current++;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      setSettings(await request('/api/bitrix-settings', { cutReminderRecipients: cutReminderDraft }));
      closeCutReminderSettings();
      setMessage('Получатели напоминаний о порезке сохранены.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Не удалось сохранить получателей напоминаний.');
    } finally {
      setBusy(false);
    }
  }
  function openLayoutApprovalSettings() {
    const recipients = settings?.layoutApprovalRecipients ?? noLayoutApprovalRecipients;
    setLayoutApprovalDraft({
      employees: { roll: recipients.roll.filter(id => !bitrixChatId.test(id)), box: recipients.box.filter(id => !bitrixChatId.test(id)) },
      chats: { roll: recipients.roll.filter(id => bitrixChatId.test(id)).join(', '), box: recipients.box.filter(id => bitrixChatId.test(id)).join(', ') },
    });
    setLayoutApprovalError('');
    setMessage('');
    setError('');
    if (!recipientDirectory && !directoryRequest.current) void loadRecipientDirectory();
  }
  function closeLayoutApprovalSettings() {
    if (!cutReminderDraft) directoryRequest.current?.abort();
    setLayoutApprovalDraft(null);
    setLayoutApprovalError('');
  }
  async function saveLayoutApprovalSettings(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !layoutApprovalDraft || !localMode || !settings?.configured) return;
    setLayoutApprovalError('');
    setMessage('');
    setError('');
    try {
      const layoutApprovalRecipients = prepareLayoutApprovalRecipients(layoutApprovalDraft);
      refreshSequence.current++;
      setBusy(true);
      setSettings(await request('/api/bitrix-settings', { layoutApprovalRecipients }, AbortSignal.timeout(30000)));
      closeLayoutApprovalSettings();
      setMessage('Получатели уведомлений о готовых макетах сохранены.');
    } catch (cause) {
      setLayoutApprovalError(cause instanceof Error ? cause.message : 'Не удалось сохранить получателей макетов.');
    } finally {
      setBusy(false);
    }
  }
  async function toggle() {
    if (!settings) return;
    refreshSequence.current++;
    setBusy(true); setMessage(''); setError('');
    try { setSettings(await request('/api/bitrix-settings', {enabled: !settings.enabled})); setMessage('Настройка сохранена.'); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Не удалось сохранить настройку.'); }
    finally { setBusy(false); }
  }
  async function sendTest() {
    setBusy(true); setMessage(''); setError('');
    try {
      const result = await request('/api/bitrix-setup/test', {});
      if (result.results?.private === 'sent') setMessage('Тестовое сообщение отправлено Кириллу Зиновьеву.');
      else setError('Доставка не подтверждена. Проверьте личный чат перед повторной отправкой.');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Не удалось отправить тест.'); }
    finally { setBusy(false); }
  }
  async function changeHumor(humorLevel: HumorLevel) {
    refreshSequence.current++;
    setBusy(true); setMessage(''); setError('');
    try { setSettings(await request('/api/bitrix-settings', {humorLevel})); setMessage('Степень юмора сохранена.'); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Не удалось сохранить настройку.'); }
    finally { setBusy(false); }
  }
  async function saveChat(event: React.FormEvent) {
    refreshSequence.current++;
    event.preventDefault(); setBusy(true); setMessage(''); setError('');
    try { setSettings(await request('/api/bitrix-settings', {chatId:chatId.trim()})); setEditingChat(false); setMessage('Чат обновлён.'); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Не удалось обновить чат.'); }
    finally { setBusy(false); }
  }
  if (!canManage) return <section className="panel arkady-panel"><h2>Доступ ограничен</h2><p>Раздел «Аркадий» доступен только владельцу RITM.</p></section>;
  const cutRecipients = settings?.cutReminderRecipients ?? noCutReminderRecipients;
  const cutRemindersAvailable = settings?.configured && settings.enabled;
  const validCutReminderDraft = cutReminderDraft && recipientDirectory && notificationDepartments.every(({ id }) =>
    !cutReminderDraft[id] || recipientDirectory.some(person => person.id === cutReminderDraft[id]),
  );
  const layoutApprovalRecipients = settings?.layoutApprovalRecipients ?? noLayoutApprovalRecipients;
  const recipientLabel = (id: string) => bitrixChatId.test(id)
    ? id : recipientDirectory?.find(person => person.id === id)?.name || `Сотрудник ${id}`;
  return <section className="panel arkady-panel">
    <div className="arkady-heading"><img src="/ritm-chameleon.png" alt="Аркадий" /><div><h2>Аркадий на связи</h2><p>Уведомления о поставках и запасах для печатных участков.</p></div></div>
    {error && <Notice tone="warning">{error}</Notice>}{message && <Notice>{message}</Notice>}
    {!settings ? (
      error ? <Button onClick={() => void refresh()}>Повторить</Button> : <p role="status">Загружаем настройки…</p>
    ) : <>
      <div className="arkady-row">
        <div>
          <h3>Подключение к Битрикс24</h3>
          <p>{settings.configured ? 'Настройки подключения сохранены.' : 'Подключение не настроено или недоступно.'}</p>
          <small>Последняя подтверждённая отправка: {settings.lastSentAt ? new Date(settings.lastSentAt).toLocaleString('ru-RU', {timeZone:'Europe/Moscow'}) : 'пока нет данных'}.</small>
        </div>
        <div className="arkady-chat-actions">
          <span className={`arkady-badge ${settings.configured ? 'ok' : ''}`}>{settings.configured ? 'Настроено' : 'Не настроено'}</span>
          {localMode && settings.configured && !editingConnection && (
            <Button onClick={() => openConnectionEditor('webhook')} disabled={busy}>Заменить вебхук</Button>
          )}
        </div>
      </div>
      {localMode && (!settings.configured || editingConnection) && <div className="arkady-row">
        <div>
          <h3>{replacingWebhook ? 'Замена вебхука на ZZZ' : 'Подключение на ZZZ'}</h3>
          <p id="arkady-webhook-help">{replacingWebhook
            ? 'Вставьте новый адрес прямо в это поле. Код бота и настройки чатов сохранятся.'
            : 'Аркадий проверит своё участие в указанном общем чате и сохранит подключение в зашифрованном виде.'}</p>
          <form className="arkady-chat-form" key={editingConnection ?? 'initial'} onSubmit={saveLocalConnection} autoComplete="off" aria-busy={busy}>
            <label htmlFor="arkady-local-webhook">{replacingWebhook ? 'Новый адрес вебхука Битрикс24' : 'Адрес подключения Битрикс24'}</label>
            <input id="arkady-local-webhook" name="webhook" type="password" autoComplete="off" autoCapitalize="none"
              spellCheck={false} aria-describedby="arkady-webhook-help" disabled={busy} required />
            {!replacingWebhook && <>
              <label htmlFor="arkady-local-token">Код бота CLIENT_ID</label>
              <input id="arkady-local-token" name="clientId" type="password" autoComplete="off" disabled={busy} required />
              <label htmlFor="arkady-local-chat">ID общего чата Битрикс24</label>
              <input id="arkady-local-chat" name="chatId" placeholder="Например, chat12345" pattern="chat[1-9][0-9]{0,14}" maxLength={19} spellCheck={false} disabled={busy} required />
            </>}
            <Button kind="primary" disabled={busy}>{replacingWebhook ? 'Проверить и сохранить' : 'Подключить'}</Button>
            {settings.configured && <Button type="button" onClick={() => setEditingConnection(null)} disabled={busy}>Отмена</Button>}
          </form>
        </div>
      </div>}
      <div className="arkady-row"><div><h3>Общий чат</h3><p>{settings.chatId === 'chat37628' ? 'RITM · Рулонная печать' : 'Чат Битрикс24'} · {settings.chatId || 'не выбран'}</p><small>Сюда приходят задания для рулонной печати и бокса. Добавьте Аркадия в новый чат до изменения ID.</small>{editingChat && <form className="arkady-chat-form" onSubmit={saveChat}><label htmlFor="arkady-chat-id">ID чата</label><input id="arkady-chat-id" value={chatId} onChange={event=>setChatId(event.target.value)} placeholder="Например, chat12345" required pattern="chat[0-9]+" /><Button kind="primary" disabled={busy}>Сохранить чат</Button><Button type="button" onClick={()=>setEditingChat(false)} disabled={busy}>Отмена</Button></form>}</div><div className="arkady-chat-actions"><Button onClick={()=>{setChatId(settings.chatId);setEditingChat(true);}} disabled={busy || !settings.configured}>Изменить чат</Button><a href="https://kaleidoskop.bitrix24.ru/online/" target="_blank" rel="noreferrer">Открыть Битрикс24 ↗</a></div></div>
      <div className="arkady-row"><div><h3>Автоматические уведомления</h3><p>{settings.enabled ? 'Включены' : 'Отключены'}</p><small>{settings.enabled ? 'Аркадий сообщает о новых заданиях и подтверждённой готовности печати и порезки.' : 'Новые сообщения не создаются. Ранее ожидавшие отправки остаются в очереди.'}</small></div><Button onClick={toggle} disabled={busy || !settings.configured}>{settings.enabled ? 'Отключить' : 'Включить'}</Button></div>
      <div className="arkady-row"><div><h3>Степень юмора</h3><p>Как часто Аркадий добавляет шутки к заданиям.</p><small>Важные данные всегда остаются в сообщении. Уже использованные шутки не повторяются.</small></div><label className="arkady-humor"><span>Частота шуток</span><select value={settings.humorLevel || 'always'} onChange={event => void changeHumor(event.target.value as HumorLevel)} disabled={busy}><option value="off">Без шуток</option><option value="sometimes">Иногда — каждое третье сообщение</option><option value="always">Максимум — в каждом сообщении</option></select></label></div>
      <div className="arkady-row"><div><h3>Готовность печати и порезки</h3><p>Личные сообщения Кириллу Зиновьеву и Алексею Соломонову.</p><small>Напоминания о старте срочных заданий приостановлены.</small></div></div>
      {localMode && <div className="arkady-row arkady-cut-reminders">
        <div className="arkady-cut-reminders-info">
          <h3 id="arkady-layout-approval-title">Получатели уведомлений о готовых макетах</h3>
          <p>После проверки макета Аркадий напишет сотрудникам и чатам, выбранным для участка.</p>
          <small>Пустой список отключает отправку уведомлений о макетах для участка.</small>
        </div>
        {!layoutApprovalDraft ? <div className="arkady-cut-reminders-summary">
          {notificationDepartments.map(({ id, name }) => <div key={id}>
            <span>{name}</span>
            <span className={`arkady-badge ${layoutApprovalRecipients[id].length > 0 ? 'ok' : ''}`}>
              {layoutApprovalRecipients[id].length > 0 ? `Получателей: ${layoutApprovalRecipients[id].length}` : 'Выключено'}
            </span>
          </div>)}
          <Button type="button" onClick={openLayoutApprovalSettings} disabled={busy || !settings.configured}>Настроить получателей</Button>
        </div> : <form className="arkady-layout-recipient-form" aria-labelledby="arkady-layout-approval-title" onSubmit={saveLayoutApprovalSettings}>
          {directoryError && <Notice tone="warning">{directoryError}</Notice>}
          {!recipientDirectory && !directoryError && <p role="status">Загружаем сотрудников Битрикс24…</p>}
          <div className="arkady-layout-recipient-departments">
            {notificationDepartments.map(({ id, name }) => <fieldset key={id}>
              <legend>{name}</legend>
              <label className="arkady-humor" htmlFor={`arkady-layout-employee-${id}`}>
                <span>Сотрудник</span>
                <select id={`arkady-layout-employee-${id}`} aria-label={`Добавить сотрудника · ${name}`} value=""
                  disabled={busy || !recipientDirectory || layoutApprovalDraft.employees[id].length >= maxApprovalRecipients}
                  onChange={event => {
                    const selected = event.target.value;
                    if (!selected) return;
                    setLayoutApprovalError('');
                    setLayoutApprovalDraft(draft => draft && { ...draft, employees: { ...draft.employees,
                      [id]: [...new Set([...draft.employees[id], selected])],
                    } });
                  }}>
                  <option value="">Добавить сотрудника</option>
                  {recipientDirectory?.map(person => <option key={person.id} value={person.id}
                    disabled={layoutApprovalDraft.employees[id].includes(person.id)}>{person.name}</option>)}
                </select>
              </label>
              {layoutApprovalDraft.employees[id].length > 0 && <ul className="arkady-layout-recipient-list">
                {layoutApprovalDraft.employees[id].map(person => <li key={person}>
                  <span>{recipientLabel(person)}</span>
                  <Button type="button" disabled={busy} aria-label={`Убрать ${recipientLabel(person)} · ${name}`} onClick={() => {
                    setLayoutApprovalError('');
                    setLayoutApprovalDraft(draft => draft && { ...draft, employees: { ...draft.employees,
                      [id]: draft.employees[id].filter(value => value !== person),
                    } });
                  }}>Убрать</Button>
                </li>)}
              </ul>}
              <label className="arkady-humor" htmlFor={`arkady-layout-chat-${id}`}>
                <span>ID чатов</span>
                <input id={`arkady-layout-chat-${id}`} aria-label={`ID чатов · ${name}`} placeholder="chat12345, chat67890"
                  spellCheck={false} autoComplete="off" disabled={busy} value={layoutApprovalDraft.chats[id]} onChange={event => {
                    const value = event.target.value;
                    setLayoutApprovalError('');
                    setLayoutApprovalDraft(draft => draft && { ...draft, chats: { ...draft.chats, [id]: value } });
                  }}/>
              </label>
            </fieldset>)}
          </div>
          <small>До {maxApprovalRecipients} получателей на участок. ID чатов разделяйте запятыми.</small>
          {layoutApprovalError && <div role="alert"><Notice tone="warning">{layoutApprovalError}</Notice></div>}
          <div className="arkady-chat-actions">
            <Button kind="primary" disabled={busy}>Сохранить получателей</Button>
            {directoryError && <Button type="button" disabled={busy} onClick={() => void loadRecipientDirectory()}>Обновить список сотрудников</Button>}
            <Button type="button" onClick={closeLayoutApprovalSettings} disabled={busy}>Отмена</Button>
          </div>
        </form>}
      </div>}
      <div className="arkady-row arkady-cut-reminders">
        <div className="arkady-cut-reminders-info">
          <h3>Контроль отметок порезки</h3>
          <p>{localMode ? 'Когда печать готова и в РИТМ Сборке начали упаковку, Аркадий проверит отметки в локальной Печати.' : 'Когда печать готова и в РИТМ Сборке начали упаковку, Аркадий проверит отметки порезки в таблицах печати.'}</p>
          <small>Если отметок нет, выбранный резчик получит личное сообщение в Битрикс24. По тому же расхождению Аркадий напишет один раз.</small>
          {!cutRemindersAvailable && <small>Подключите Битрикс24 и включите автоматические уведомления, чтобы выбрать резчиков.</small>}
        </div>
        {!cutReminderDraft ? <div className="arkady-cut-reminders-summary">
          {notificationDepartments.map(({ id, name }) => <div key={id}>
            <span>{name}</span>
            <span className={`arkady-badge ${cutRecipients[id] && cutRemindersAvailable ? 'ok' : ''}`}>
              {!cutRecipients[id] ? 'Выключено' : cutRemindersAvailable ? 'Резчик выбран' : 'На паузе'}
            </span>
          </div>)}
          <Button onClick={openCutReminderSettings} disabled={busy || !cutRemindersAvailable}>Выбрать резчиков</Button>
        </div> : <form className="arkady-cut-reminders-form" onSubmit={saveCutReminderSettings}>
          {directoryError && <Notice tone="warning">{directoryError}</Notice>}
          {!recipientDirectory && !directoryError && <p role="status">Загружаем сотрудников Битрикс24…</p>}
          {recipientDirectory && notificationDepartments.map(({ id, name }) => <label key={id} className="arkady-humor">
            <span>{name}</span>
            <select value={cutReminderDraft[id] || ''} disabled={busy} onChange={event => {
              const selected = event.target.value || null;
              setCutReminderDraft(draft => draft && { ...draft, [id]: selected });
            }}>
              <option value="">Выключено</option>
              {cutReminderDraft[id] && !recipientDirectory.some(person => person.id === cutReminderDraft[id]) &&
                <option value={cutReminderDraft[id]} disabled>Сотрудник недоступен</option>}
              {recipientDirectory.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
            </select>
          </label>)}
          <div className="arkady-chat-actions">
            {directoryError ? <Button type="button" onClick={() => void loadRecipientDirectory()} disabled={busy}>Повторить</Button> :
              <Button kind="primary" disabled={busy || !validCutReminderDraft || !cutRemindersAvailable}>Сохранить получателей</Button>}
            <Button type="button" onClick={closeCutReminderSettings} disabled={busy}>Отмена</Button>
          </div>
        </form>}
      </div>
      <div className="arkady-row"><div><h3>Состояние отправки</h3><p>Ожидают: {settings.pending} · Не подтверждены: {settings.uncertain}</p><small>Неподтверждённые сообщения автоматически не повторяются, чтобы избежать дублей.</small></div><Button onClick={() => void refresh()} disabled={busy}>Обновить</Button></div>
      {localMode && <ArkadyLayoutJournal />}
      <div className="arkady-actions">
        <Button kind="primary" onClick={sendTest} disabled={busy || !settings.configured}>Отправить тест в личку Кириллу</Button>
        {localMode ? (settings.configured && !editingConnection && <Button onClick={() => openConnectionEditor('connection')} disabled={busy}>Изменить подключение</Button>) :
          <a href="/bitrix-setup" target="_blank" rel="noreferrer">Подключение и аватар ↗</a>}
      </div>
    </>}
  </section>;
}
