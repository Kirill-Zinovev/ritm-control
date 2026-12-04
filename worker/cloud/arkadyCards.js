// Presentation only. Readiness, routing, delivery IDs and phrase cursors remain
// owned by the existing notification producers and durable outbox.
import { stockCompletionSections } from './arkadyStockWatch.js';
const text = (value, limit = 500) => String(value || '').replace(/[\r\n\[\]]/g, ' ').trim().slice(0, limit);
const number = value => new Intl.NumberFormat('ru-RU').format(value);
const articles = value => `${number(value)} ${value % 100 >= 11 && value % 100 <= 14 ? 'артикулов' : value % 10 === 1 ? 'артикул' : value % 10 >= 2 && value % 10 <= 4 ? 'артикула' : 'артикулов'}`;
const sheetUrl = value => /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[A-Za-z0-9_-]+\/edit#gid=\d+$/.test(value || '') ? value : '';
const validQuantity = value => Number.isSafeInteger(value) && value > 0;
const labels = {roll: 'Рулонная печать', box: 'Бокс'};
const banner = 'https://ritm-erp.zinovevkirill234.chatgpt.site/images/arkady-notification-v2.png';
const suppliesUrl = 'https://ritm-erp.zinovevkirill234.chatgpt.site/?page=supplies';
const localSuppliesUrl = 'https://zzz:8671/?page=supplies';
const localDepartmentUrls = {roll: 'https://zzz:8673/roll', box: 'https://zzz:8673/box'};
const localLayoutUrl = 'https://zzz:8673/layouts';
const layoutSourceLabels = {supply: 'Поставки', stock: 'Запасы'};
export const approvedLayoutSourceLimit = 3;
const maxApprovedCaptionBytes = 3200;
const isLayoutUrl = value => /^https:\/\/zzz:8673\/layouts(?:\?[^#\[\]\s]+)?$/u.test(value || '');
const isLayoutWorkplaceUrl = value => /^https:\/\/zzz:8673\/(?:box|roll)(?:\?stock=1)?$/u.test(value || '');
const suppliesLinkTitle = 'Открыть поставки в RITM';
const taskCheckLabels = {
  production: 'Печать и порезка ещё не завершены.',
  packing: 'Упаковка ещё не завершена.',
  'catalog-exists': 'Артикул ещё не найден в справочнике.',
};
const delimiter = () => ({DELIMITER: {COLOR: '#e3eaf2', SIZE: 1}});
const grid = (name, value, display = 'ROW', extra = {}) => ({NAME: name, VALUE: value, DISPLAY: display, ...extra});
const suppliesLink = (url, title = suppliesLinkTitle) => ({GRID: [grid('', title, 'BLOCK', {LINK: url, COLOR: '#2563eb'})]});
const suppliesCaption = (url, title = suppliesLinkTitle) => '[URL=' + url + ']' + title + ' ↗[/URL]';
const bannerBlocks = local => local ? [] : [{IMAGE: [{NAME: 'Аркадий · RITM', LINK: banner, PREVIEW: banner, WIDTH: 642, HEIGHT: 214}]}];

function localAssignmentLinks(card) {
  if (card.type !== 'assignment') return [];
  return Object.entries(localDepartmentUrls)
    .filter(([department]) => card.sections.some(section => section.department === department && validQuantity(section.quantity)))
    .map(([department, url]) => ({url, label: labels[department]}));
}

export function assignmentPresentation({kind, action, title, urgent, sections, manager, joke = '', sample = false}) {
  return {
    version: 1, type: 'assignment', kind, action: action === 'append' ? 'append' : 'create', urgent: Boolean(urgent), title: text(title, 180),
    sections: sections.filter(row => labels[row.department] && validQuantity(row.quantity)).map(row => ({
      department: row.department, articles: row.articles, quantity: row.quantity, url: sheetUrl(row.url),
      entries: kind === 'stock' ? (row.entries || []).filter(entry => text(entry.article, 120) && validQuantity(entry.quantity)).map(entry => ({article: text(entry.article, 120), quantity: entry.quantity})) : [],
    })),
    manager: text(manager, 180) || 'RITM', joke: text(joke), ...(sample === true && {sample}),
  };
}

export function stockCompletionPresentation(event, {documentId, documentIds = {}, joke = ''} = {}) {
  const sections = stockCompletionSections(event).map(section => {
    const doc = documentIds[section.department] || documentId;
    const url = /^[A-Za-z0-9_-]+$/.test(doc || '') && Number.isSafeInteger(section.sheetId) && section.sheetId >= 0
      ? `https://docs.google.com/spreadsheets/d/${doc}/edit#gid=${section.sheetId}` : '';
    const entries = section.entries.map(entry => ({article:text(entry.article,120),quantity:entry.quantity}));
    return {department:section.department,url,entries,quantity:entries.reduce((sum,entry) => sum + entry.quantity,0)};
  });
  return {
    version: 1, type: 'completion', kind: 'stock',
    title: text(event.batchName, 180) || (event.destination === 'urgent' ? 'Срочные 2 этаж' : 'Запасы склад'),
    department: sections.length === 1 ? sections[0].department : null, quantity: event.quantity,
    entries: sections.flatMap(section => section.entries), sections,
    url: sections.length === 1 ? sections[0].url : '', manager:text(event.manager,180), joke: text(joke),
  };
}

export function supplyWatchPresentation(event, joke = '') {
  return {
    version: 1, type: event.kind === 'reminder' ? 'reminder' : 'completion', kind: 'production',
    title: text(event.name, 180), department: event.department, articles:event.articles, quantity: event.quantity,
    entries: [], url: sheetUrl(event.url), joke: text(joke),
  };
}

export function taskReminderPresentation(schedule, controls) {
  const task = controls[0];
  const selected = [...new Set(controls.map(row => text(row.article, 80)).filter(Boolean))];
  const shown = selected.slice(0, 5).join(', ');
  return {
    version: 1, type: 'task-reminder', urgent: task.priority === 'urgent',
    title: text(task.shipmentName, 100), task: text(task.title, 90), note: text(task.note, 320),
    selection: selected.length > 5 ? shown + ' · ещё ' + number(selected.length - 5) : shown,
    result: schedule.checkStatus === 'unconfirmed'
      ? 'Текущую готовность подтвердить не удалось.'
      : taskCheckLabels[schedule.check] || '',
  };
}

const cutMarkTask = 'Проверить отметки порезки';
const cutMarkReason = 'По этим артикулам печать готова и упаковка уже началась.';

export function cutMarkReminderPresentation({name, department, articleCount, articles: skus, url}) {
  const selected = [...new Set((Array.isArray(skus) ? skus : []).map(sku => text(sku, 80)).filter(Boolean))];
  const count = validQuantity(articleCount) ? Math.max(articleCount, selected.length) : selected.length;
  return {
    version: 1, type: 'cut-mark-reminder', title: text(name, 180), department,
    articleCount: count, articles: selected.slice(0, 3), url: sheetUrl(url),
  };
}

function approvedLayoutContext(event) {
  const [row] = event.articles || [];
  const safePart = (value, limit) => typeof value === 'string' && value.length <= limit &&
    !/[\\\[\]\p{Cc}]|\/\//u.test(value) ? value.trim() : '';
  const article = safePart(row?.article, 240);
  const extension = safePart(row?.extension, 48);
  const departments = [...new Set((event.departments || []).filter(department => Object.hasOwn(labels, department)))];
  const sources = (event.sources || []).filter(source => source && ['supply', 'stock', 'standalone'].includes(source.kind) &&
    (!departments.length || !source.department || departments.includes(source.department)));
  return { article, extension, departments, sources };
}

function approvedLayoutLink({article, extension, departments, sources}) {
  if (departments.length === 1) {
    const [department] = departments;
    const linked = sources.filter(source => Object.hasOwn(layoutSourceLabels, source.kind));
    const stock = linked.length > 0 && linked.every(source => source.kind === 'stock');
    const url = new URL(localDepartmentUrls[department]);
    if (stock) url.searchParams.set('stock', '1');
    return { url: url.href, linkLabel: stock ? `Открыть запасы · ${labels[department]}` : `Открыть участок · ${labels[department]}` };
  }
  const url = new URL(localLayoutUrl);
  url.searchParams.set('view', 'catalog');
  if (article) {
    url.searchParams.set('article', article);
    url.searchParams.set('task', JSON.stringify([article, extension]));
  }
  return { url: url.href, linkLabel: 'Открыть макет в Печати' };
}

function approvedLayoutPresentation(event) {
  const context = approvedLayoutContext(event);
  const {article, extension, departments, sources} = context;
  if (!article || event.articles.length !== 1) return null;
  const subject = extension ? `${article}(${extension})` : article;
  const groups = {supply: new Map(), stock: new Map()};
  for (const {kind, id, name} of sources) {
    if (!Object.hasOwn(groups, kind) || typeof id !== 'string' || !id || groups[kind].has(id)) continue;
    const safeName = text(name, 300);
    if (safeName && !/\\\\|\/\//u.test(safeName)) groups[kind].set(id, safeName);
  }
  const sourceGroups = Object.entries(groups).filter(([, names]) => names.size > 0).map(([kind, names]) => ({
    kind, label: layoutSourceLabels[kind], count: names.size, names: [...names.values()],
    url: approvedLayoutLink({ ...context, sources: [{ kind }] }).url,
  }));
  const sourceNote = sourceGroups.length ? '' : sources.some(source => source.kind === 'standalone')
    ? 'Отдельное задание' : 'Источник не указан';
  const locations = sourceNote ? [sourceNote] : sourceGroups.flatMap(group => [
    `${group.label} · ${number(group.count)}`, ...group.names.slice(0, approvedLayoutSourceLimit),
    ...(group.count > approvedLayoutSourceLimit ? [`Ещё ${number(group.count - approvedLayoutSourceLimit)} в Печати`] : []),
  ]);
  const description = departments.length
    ? `${departments.length === 1 ? 'Участок' : 'Участки'} · ${departments.map(department => labels[department]).join(' · ')}`
    : 'Готовый макет доступен в РИТМ Печать.';
  return {
    version: 1, type: 'layout', kind: 'approved', heading: 'Макет готов к печати', subject, description,
    articles: [subject], articleCount: 1, sourceGroups, sourceNote, locations, ...approvedLayoutLink(context),
  };
}

export function layoutNoticeLink(event) {
  if (event.kind === 'approved') return approvedLayoutLink(approvedLayoutContext(event));
  const url = new URL(localLayoutUrl);
  if (event.articles.length === 1) {
    const [{ article, extension }] = event.articles;
    url.searchParams.set('article', article);
    url.searchParams.set('task', JSON.stringify([article, extension]));
  } else if (event.source?.id && ['supply', 'stock', 'standalone'].includes(event.source.kind)) {
    url.searchParams.set('sourceKind', event.source.kind);
    url.searchParams.set('sourceId', event.source.id);
  }
  const linkLabel = event.kind === 'review' ? 'Открыть проверку'
    : event.kind === 'return' ? 'Открыть замечание' : 'Открыть задачи';
  return { url: url.href, linkLabel };
}

export function layoutNoticePresentation(event) {
  if (event.kind === 'approved') return approvedLayoutPresentation(event);
  if (!['request', 'review'].includes(event.kind) || !event.articles.length) return null;
  const review = event.kind === 'review';
  const standalone = event.source?.kind === 'standalone';
  const skus = event.articles.map(({ article, extension }) => text(article, 240) +
    (extension ? `(${text(extension, 48)})` : ''));
  const name = review && typeof event.filePath === 'string' && event.filePath.startsWith('\\\\')
    ? event.filePath.split('\\').at(-1) : '';
  const [{ article, extension }] = event.articles;
  const expected = extension ? `${article}(${extension}).cdr` : `${article}.cdr`;
  const canonicalFileName = value => value.normalize('NFC').toLocaleUpperCase('ru-RU');
  const fileName = name && canonicalFileName(name) === canonicalFileName(expected) ? name : '';
  const requestDescription = {
    standalone: skus.length === 1 ? 'Кирилл, подготовь макет для этого артикула.' : 'Кирилл, подготовь макеты для этих артикулов.',
    stock: 'Кирилл, подготовь макеты для заявки на запасы.',
  };
  return {
    version: 1, type: 'layout', kind: event.kind,
    heading: review ? 'Макет на проверке' : 'Нужны макеты',
    subject: review ? skus[0] : standalone ? 'Отдельное задание' : text(event.source?.name, 300),
    description: review ? 'Кирилл передал макет на проверку.'
      : requestDescription[event.source?.kind] || 'Кирилл, подготовь макеты для поставки.',
    articles: skus, articleCount: skus.length, fileName: fileName || null,
    ...layoutNoticeLink(event),
  };
}

// Shared readable content for the PNG and its clickable source links.
// The durable event owns readiness and membership; rendering never re-queries
// production data or consumes another joke/praise sequence.
export function arkadyCardContent(event) {
  const card=event.presentation;
  const local = event.local === true;
  const delivery = local ? { local } : {};
  if (card?.version === 1 && card.type === 'layout' && ['request', 'review', 'approved'].includes(card.kind) &&
      card.subject && validQuantity(card.articleCount) && Array.isArray(card.articles) &&
      (isLayoutUrl(card.url) || (card.kind === 'approved' && isLayoutWorkplaceUrl(card.url)))) {
    return { ...card, ...delivery };
  }
  if (card?.version === 1 && card.type === 'cut-mark-reminder' && labels[card.department] &&
      validQuantity(card.articleCount) && Array.isArray(card.articles)) {
    const remaining = card.articleCount - card.articles.length;
    return {
      type: card.type, heading: cutMarkTask, subtitle: cutMarkReason, subject: card.title,
      department: labels[card.department], status: `Не хватает отметок · ${articles(card.articleCount)}`,
      selection: [...card.articles, ...(remaining > 0 ? [`ещё ${number(remaining)}`] : [])].join(' · '),
      url: local ? '' : sheetUrl(card.url), ...delivery,
    };
  }
  if (card?.version === 1 && card.type === 'task-reminder') return {
    type: card.type, urgent: card.urgent, heading: 'Напоминание о задаче',
    subject: card.title, task: card.task, note: card.note, selection: card.selection,
    subtitle: card.result, sections: [], ...delivery,
  };
  if(card?.version!==1||!['assignment','completion','reminder'].includes(card.type))return null;
  const stock=card.kind==='stock',done=card.type==='completion',reminder=card.type==='reminder';
  const source=Array.isArray(card.sections)?card.sections:[{department:card.department,articles:card.articles,quantity:card.quantity,entries:card.entries,url:card.url}];
  const sections=source.filter(row=>labels[row.department]&&validQuantity(row.quantity)).map(row=>({
    department:row.department,label:labels[row.department],quantity:row.quantity,
    articles:validQuantity(row.articles)?row.articles:stock?(row.entries||[]).length:null,
    entries:stock?(row.entries||[]).filter(row=>validQuantity(row.quantity)).map(row=>({article:text(row.article,120),quantity:row.quantity})):[],
    url:local?'':sheetUrl(row.url),
  }));
  if(!sections.length)return null;
  const heading=done?'Печать и порезка готовы':reminder?'Задание ждёт старта':card.action==='append'?'Товары добавлены в поставку':card.urgent?'Срочное задание':stock?'Задание на запасы':'Новая поставка';
  const count=sections.every(row=>validQuantity(row.articles))?sections.reduce((sum,row)=>sum+row.articles,0):null;
  return {
    type:card.type,kind:card.kind,stock,done,urgent:!!card.urgent||reminder,heading,
    subtitle:done?(stock?'Весь список выполнен':'Готовность участка подтверждена'):reminder?'Срочная поставка ещё не взята в работу':'Задание распределено по участкам',
    // A prominent subject panel replaces the former tiny destination pill.
    subject:`${stock?'Запасы · ':''}${text(card.title,180)}`,
    sections,count,quantity:sections.reduce((sum,row)=>sum+row.quantity,0),manager:text(card.manager,180),joke:text(card.joke,500),
    totalLabel:card.type==='assignment'&&card.action==='append'?'Добавлено':'Всего', ...delivery,
    ...(local && card.sample === true && {sample: true}),
  };
}

function approvedLayoutCaption(model, truncated) {
  const encoder = new TextEncoder();
  const primary = suppliesCaption(model.url, model.linkLabel);
  let remainingBytes = maxApprovedCaptionBytes - 120 - encoder.encode(primary).length;
  const groups = (model.sourceGroups || []).map(group => {
    const names = [
      ...truncated.filter(row => row.kind === group.kind).map(row => row.name),
      ...group.names.slice(approvedLayoutSourceLimit),
    ];
    const link = isLayoutWorkplaceUrl(group.url) || isLayoutUrl(group.url) ? group.url : model.url;
    return { names, link, heading: `\n${group.label} · ${number(group.count)}`, lines: [] };
  });
  let omitted = 0;
  const longestGroup = Math.max(0, ...groups.map(group => group.names.length));
  for (let index = 0; index < longestGroup; index++) {
    for (const group of groups) {
      const name = group.names[index];
      if (!name) continue;
      const line = suppliesCaption(group.link, text(name, 300));
      const addition = group.lines.length ? `\n${line}` : `\n${group.heading}\n${line}`;
      const bytes = encoder.encode(addition).length;
      if (bytes > remainingBytes) {
        omitted++;
        continue;
      }
      group.lines.push(line);
      remainingBytes -= bytes;
    }
  }
  const caption = [primary];
  for (const group of groups) {
    if (group.lines.length) caption.push(group.heading, ...group.lines);
  }
  if (omitted) caption.push(`\nЕщё ${number(omitted)} в Печати`);
  return caption.join('\n');
}

export function arkadyCardCaption(model, truncated = []) {
  if (model.type === 'layout') return model.kind === 'approved'
    ? approvedLayoutCaption(model, truncated) : suppliesCaption(model.url, model.linkLabel);
  if (model.local === true) {
    const links = localAssignmentLinks(model);
    return links.length
      ? links.map(({url, label}) => suppliesCaption(url, label)).join('   ·   ')
      : suppliesCaption(localSuppliesUrl);
  }
  if (model.type === 'cut-mark-reminder' && model.url) return '[URL=' + model.url + ']Открыть лист печати ↗[/URL]';
  if (['task-reminder', 'cut-mark-reminder'].includes(model.type))
    return suppliesCaption(suppliesUrl);
  // Every raster scenario has the same boundary: content in the card, only
  // verified source links below it. Large lists never become a text appendix.
  return model.sections
    .filter(section => section.url)
    .map(section => `[URL=${section.url}]${section.label} ↗[/URL]`)
    .join('   ·   ');
}

// Use native Bitrix ATTACH blocks: text remains selectable and sheet links
// remain clickable on desktop and mobile. No HTML or embedded script is sent.
export function arkadyMessageFields(event) {
  const card = event.presentation;
  const local = event.local === true;
  if (card?.type === 'layout' && card.kind === 'approved') {
    const model = arkadyCardContent(event);
    if (!model) return fallbackFields(event);
    const blocks = [{GRID: [grid(model.heading, model.subject, 'BLOCK', {WIDTH: 560})]}, {MESSAGE: model.description}];
    if (Array.isArray(model.sourceGroups)) {
      blocks.push(delimiter(), {MESSAGE: '[B]Откуда макет[/B]'});
      if (model.sourceNote) blocks.push({MESSAGE: model.sourceNote});
      for (const group of model.sourceGroups) {
        const names = group.names.slice(0, 8);
        blocks.push({GRID: names.map((name, index) => grid(index === 0 ? `${group.label} · ${number(group.count)}` : '', name, 'BLOCK'))});
        if (group.count > names.length) blocks.push({MESSAGE: `Ещё ${number(group.count - names.length)} в Печати`});
      }
    } else for (const location of model.locations || []) blocks.push({MESSAGE: location});
    blocks.push(suppliesLink(model.url, model.linkLabel + ' ↗'));
    return {MESSAGE: model.heading, ATTACH: {ID: 1, COLOR: '#16a34a', BLOCKS: blocks}};
  }
  if (card?.type === 'cut-mark-reminder') {
    const model = arkadyCardContent(event);
    if (!model) return fallbackFields(event);
    const blocks = [
      {GRID: [grid(model.heading, model.subject, 'BLOCK', {WIDTH: 560}), grid('Участок', model.department)]},
      {MESSAGE: model.subtitle},
      {GRID: [grid(model.status, model.selection)]},
      model.url ? {GRID: [grid('', 'Открыть лист печати', 'BLOCK', {LINK: model.url, COLOR: '#2563eb'})]}
        : suppliesLink(local ? localSuppliesUrl : suppliesUrl),
    ];
    return {MESSAGE: 'Аркадий · RITM', ATTACH: {ID: 1, COLOR: '#c66b10', BLOCKS: blocks}};
  }
  if (card?.version === 1 && card.type === 'task-reminder') {
    const blocks = bannerBlocks(local);
    blocks.push({GRID: [grid('Напоминание о задаче', card.title, 'BLOCK', {WIDTH: 560}), grid('Задача', card.task)]});
    if (card.note) blocks.push({MESSAGE: card.note});
    if (card.selection) blocks.push({GRID: [grid('Артикулы', card.selection)]});
    if (card.result) blocks.push({MESSAGE: card.result});
    blocks.push(suppliesLink(local ? localSuppliesUrl : suppliesUrl));
    return {MESSAGE: '🦎 Аркадий', ATTACH: {ID: 1, COLOR: card.urgent ? '#c66b10' : '#2563eb', BLOCKS: blocks}};
  }
  if (card?.version !== 1 || !['assignment', 'completion', 'reminder'].includes(card.type)) return fallbackFields(event);
  // Keep the fallback as one bounded card too, even for long article names.
  // The complete membership remains in the presentation and linked source.
  for (const articleLimit of [40, 20, 10, 0]) {
    const fields = nativeCardFields(card, articleLimit, local);
    if (new TextEncoder().encode(JSON.stringify(fields.ATTACH)).length <= 28000) return fields;
  }
  return fallbackFields(event);
}

function fallbackFields(event) {
  if (event.local !== true) return {MESSAGE: event.message};
  const message = String(event.message || '')
    .replace(/\[\/?URL(?:=[^\]\r\n]*)?\]/giu, '')
    .replace(/https?:\/\/(?:docs\.google\.com|(?:[a-z0-9-]+\.)+chatgpt\.site)(?=[:/#?\s\]]|$)[^\s\[\]]*/giu, '')
    .trim();
  return {MESSAGE: [message, suppliesCaption(localSuppliesUrl)].filter(Boolean).join('\n\n')};
}

function nativeCardFields(card, articleLimit, local) {
  const color = card.type === 'completion' ? '#16a34a' : card.urgent || card.type === 'reminder' ? '#c66b10' : '#2563eb';
  const blocks = bannerBlocks(local);
  let heading;
  if (card.type === 'assignment') {
    heading = card.urgent ? 'СРОЧНОЕ ЗАДАНИЕ' : card.kind === 'stock' ? 'НОВОЕ ЗАДАНИЕ · ЗАПАСЫ' : card.action === 'append' ? 'ТОВАРЫ ДОБАВЛЕНЫ В ПОСТАВКУ' : 'НОВАЯ ПОСТАВКА';
    const sample = local && card.kind === 'production' && card.sample === true;
    if (sample) heading = 'ТЕСТОВОЕ УВЕДОМЛЕНИЕ';
    else if (local && card.kind === 'production' && card.urgent) heading = 'СРОЧНАЯ ПОСТАВКА';
    blocks.push({GRID: [grid(heading, card.title, 'BLOCK', {WIDTH: 560})]});
    blocks.push({MESSAGE: sample ? 'Пример поставки с ZZZ' : 'Задания распределены по участкам'});
    for (const section of card.sections) {
      blocks.push(delimiter());
      blocks.push({GRID: [grid(labels[section.department], `${articles(section.articles)} · ${number(section.quantity)} шт.`, 'BLOCK', {WIDTH: 560})]});
      if (card.kind === 'stock') appendArticles(blocks, section.entries, articleLimit, local);
    }
    blocks.push(delimiter());
    const count = card.sections.reduce((sum, row) => sum + row.articles, 0), quantity = card.sections.reduce((sum, row) => sum + row.quantity, 0);
    blocks.push({GRID: [grid(card.kind === 'production' && card.action === 'append' ? 'Добавлено' : 'Всего', `${articles(count)} · ${number(quantity)} шт.`), grid('Добавил(а)', card.manager)]});
  } else {
    heading = card.type === 'reminder' ? 'Срочное задание ещё не взято в работу' : '✅ Печать и порезка готовы';
    blocks.push({GRID: [grid(card.kind === 'stock' ? `ЗАПАСЫ · ${card.title}` : card.title, heading, 'BLOCK', {WIDTH: 560})]});
    if (card.kind === 'stock' && card.sections?.length) {
      blocks.push({GRID:[grid('Весь список готов',`${articles(card.entries.length)} · ${number(card.quantity)} шт.`)]});
      for (const section of card.sections) {
        blocks.push(delimiter());
        blocks.push({GRID:[grid(labels[section.department],`${number(section.quantity)} шт.`)]});
        appendArticles(blocks, section.entries, articleLimit, local);
      }
      if (card.manager) blocks.push({GRID:[grid('Добавил(а)',card.manager)]});
    } else {
      const quantity = validQuantity(card.articles) ? `${articles(card.articles)} · ${number(card.quantity)} шт.` : `${number(card.quantity)} шт.`;
      blocks.push({GRID: [grid('Участок', labels[card.department] || ''), grid('Количество', quantity)]});
      if (card.kind === 'stock') {blocks.push(delimiter()); appendArticles(blocks, card.entries, articleLimit, local);}
    }
  }
  if (card.joke) {blocks.push(delimiter()); blocks.push({MESSAGE: card.joke});}
  if (local) {
    const links = localAssignmentLinks(card);
    if (links.length) {
      for (const {url, label} of links) blocks.push(suppliesLink(url, label + ' ↗'));
    } else blocks.push(suppliesLink(localSuppliesUrl));
  } else {
    const sections = Array.isArray(card.sections) ? card.sections : [{department: card.department, url: card.url}];
    for (const section of sections) appendLink(blocks, section.department, section.url);
  }
  const attach = {ID: 1, COLOR: color, BLOCKS: blocks};
  return {MESSAGE: '🦎 Аркадий', ATTACH: attach};
}

function appendArticles(blocks, entries, limit, local) {
  const shown = entries.slice(0, limit);
  if (shown.length) blocks.push({GRID: shown.map(row => grid(row.article, `${number(row.quantity)} шт.`))});
  if (entries.length > shown.length) {
    const source = local ? 'в РИТМ' : 'в таблице участка';
    blocks.push({MESSAGE: `Ещё ${number(entries.length - shown.length)} артикулов — полный список ${source}.`});
  }
}

function appendLink(blocks, department, url) {
  if (!url) return;
  blocks.push({GRID: [grid('', department === 'roll' ? 'Открыть рулонную печать в таблице' : 'Открыть бокс в таблице', 'BLOCK', {LINK: url, COLOR: '#2563eb'})]});
}
