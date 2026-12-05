import assert from "node:assert/strict";
import test from "node:test";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";
import { ackLayoutEvent, applyLayoutAction, createLayoutRequests, deleteLayoutEntry, importLayoutRegistry, installLayoutWorkflow,
  lookupApprovedLayouts, readLayoutEvents, readLayoutWorkflow, registerApprovedLayout, takeLayoutTask } from "../worker/cloud/layout-workflow.js";
import { setLayoutAvailability } from "../worker/cloud/layoutCatalogAvailability.js";

const source = { kind: "supply", id: "shipment:01", name: "ОЗОН Москва" };
const pair = { article: "AB0001.A0179", extension: "CBI" };
const roll = { ...pair, department: "roll" };
const manager = { actor: { id: "manager", name: "Менеджер", role: "manager" } };
const designer = { actor: { id: "kh", name: "Кирилл Хохлов", role: "designer" } };
const reviewer = { actor: { id: "kb", name: "Константин Быков", role: "reviewer" } };
const file = String.raw`\\ZZZ\Макеты\AB0001.A0179 CBI.cdr`;
async function setup(t) {
  const db = new LocalD1();
  t.after(() => db.close());
  await installLayoutWorkflow(db);
  return { RITM_LOCAL_D1_PRODUCTION: "true", DB: db };
}
const request = (env, id, rows = [roll], origin = source) =>
  createLayoutRequests(env, { requestId: id, rows, source: origin }, manager);

test("Дизайнер один раз берёт новое задание в работу и сохраняет дату при смене кода", async t => {
  const env = await setup(t);
  await request(env, "new");
  const [unclaimed] = (await readLayoutWorkflow(env, { tasksOnly: true })).tasks;
  assert.equal(unclaimed.designerStartedAt, null);
  const take = { ...pair, action: "take", requestId: "take-1", expectedRevision: unclaimed.revision };
  await assert.rejects(takeLayoutTask(env, take, reviewer), { status: 403 });
  await assert.rejects(takeLayoutTask(env, take, manager), { status: 403 });
  const batch = env.DB.batch.bind(env.DB);
  let pending = Promise.resolve();
  env.DB.batch = statements => {
    const queued = pending.then(() => batch(statements));
    pending = queued.catch(() => {});
    return queued;
  };
  const [taken, replay] = await Promise.all([takeLayoutTask(env, take, designer), takeLayoutTask(env, take, designer)]);
  assert.deepEqual(taken, replay);
  assert.equal(taken.task.revision, 2);
  assert.equal(taken.task.status, "designer");
  assert.match(taken.task.designerStartedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(taken.eventId, null);
  assert.deepEqual((await readLayoutEvents(env)).map(event => event.kind), ["request"]);
  await assert.rejects(takeLayoutTask(env, { ...take, requestId: "stale-take" }, designer), { status: 409 });
  const retryWithLatest = await takeLayoutTask(env, { ...take, requestId: "already-taken", expectedRevision: 2 }, designer);
  assert.equal(retryWithLatest.reused, true);
  assert.equal(retryWithLatest.task.designerStartedAt, taken.task.designerStartedAt);

  const [newest] = (await readLayoutWorkflow(env, { tasksOnly: true })).tasks;
  assert.equal(newest.designerStartedAt, taken.task.designerStartedAt);
  const { task } = await applyLayoutAction(env, { ...pair, requestId: "review-new-code", action: "handoff", expectedRevision: 2 }, {
    ...designer, catalogExtension: "X",
    findFile: async () => ({ found: true, path: String.raw`\\ZZZ\Макеты\AB0001.A0179(X).cdr` }),
  });
  assert.deepEqual([task.extension, task.status, task.designerStartedAt], ["X", "review", taken.task.designerStartedAt]);
  const [recoded] = (await readLayoutWorkflow(env, { tasksOnly: true })).tasks;
  assert.equal(recoded.designerStartedAt, taken.task.designerStartedAt);
  assert.equal(await env.DB.prepare("SELECT count(*) FROM ritm_layout_designer_starts").first("count(*)"), 1);
});

test("Один макет на точную пару, источники и одно уведомление на новую партию", async t => {
  const env = await setup(t);
  const sample = [roll, { ...roll, article: pair.article.toLowerCase() }, { ...roll, extension: "U3", department: "box" }];
  const first = await request(env, "new", sample);
  assert.deepEqual(first, { created: 2, linked: 2, eventId: "new" });
  assert.deepEqual(await request(env, "new", sample.toReversed()), first);
  await assert.rejects(request(env, "new", [roll]), { status: 409 });
  assert.deepEqual(await request(env, "repeat", sample), { created: 0, linked: 0, eventId: null });
  const stock = { kind: "stock", id: "sk:1", name: "Запасы Рулон" };
  assert.deepEqual(await request(env, "another", [roll], stock), { created: 0, linked: 1, eventId: null });
  const dashboard = await readLayoutWorkflow(env, { source: stock, search: "ab0001" });
  assert.equal(dashboard.tasks.length, 1);
  assert.equal(dashboard.tasks[0].status, "designer");
  assert.equal(dashboard.tasks[0].revision, 1);
  assert.deepEqual(dashboard.tasks[0].sources, [{ ...stock, department: "roll" }, { ...source, department: "roll" }]);
  const [event] = await readLayoutEvents(env);
  assert.deepEqual(event.articles, [pair, { ...pair, extension: "U3" }]);
  assert.deepEqual(event.source, source);
  const acknowledgement = await ackLayoutEvent(env, event.id);
  assert.deepEqual(await ackLayoutEvent(env, event.id), acknowledgement);
  assert.deepEqual(await readLayoutEvents(env), []);
  await installLayoutWorkflow(env.DB);
  assert.equal((await readLayoutWorkflow(env)).tasks.length, 2);
});

test("Дизайнер подтверждает .cdr, проверяющий возвращает с причиной и утверждает отдельные кратности", async t => {
  const env = await setup(t);
  await request(env, "new");
  const handoff = { ...pair, requestId: "handoff", action: "handoff", expectedRevision: 1 };
  await assert.rejects(applyLayoutAction(env, handoff, manager), { status: 403 });
  for (const result of [null, {found: true, path: file + ".exe"}, {found: true, path: String.raw`\\ZZZ\Макеты\..\sample.cdr`}]) {
    await assert.rejects(applyLayoutAction(env, handoff, {...designer, findFile: async () => result}), { status: 409 });
  }
  const files = { ...designer, findFile: async wanted => {
    assert.deepEqual(wanted, pair);
    return { found: true, filePath: file };
  }};
  const { task } = await applyLayoutAction(env, handoff, files);
  assert.equal(task.status, "review");
  assert.equal(task.filePath, file);
  assert.equal(task.fileName, "AB0001.A0179 CBI.cdr");
  assert.equal(task.revision, 2);
  assert.equal((await applyLayoutAction(env, handoff, designer)).task.revision, 2);
  const sendBack = { ...pair, requestId: "back", action: "return", expectedRevision: 2 };
  await assert.rejects(applyLayoutAction(env, sendBack, reviewer), {status: 400});
  const back = await applyLayoutAction(env, {...sendBack, comment: "Увеличить отступ у края"}, reviewer);
  assert.equal(back.task.commentBy, reviewer.actor.name);
  assert.equal(back.task.status, "designer");
  assert.equal(back.task.designerStartedAt, task.handedOffAt);
  await applyLayoutAction(env, {...handoff, requestId: "resubmit", expectedRevision: 3, rollMultiple: 5}, files);
  const stock = { kind: "stock", id: "stock:approval", name: "Запасы склад" };
  await request(env, "link-before-approve", [roll], stock);
  const approval = {...pair, action: "approve", expectedRevision: 4, requestId: "approve", xeroxMultiple: 8};
  await assert.rejects(applyLayoutAction(env, {...approval, xeroxMultiple: 0}, reviewer), {status: 400});
  const done = await applyLayoutAction(env, approval, reviewer);
  assert.equal(done.eventId, "approve");
  assert.deepEqual([done.task.status,done.task.rollMultiple,done.task.xeroxMultiple], ["approved",5,8]);
  const [found, other] = await lookupApprovedLayouts(env, [pair, {...pair, extension: "U3"}]);
  assert.equal(found.approved.filePath, file);
  assert.equal(other.approved, null);
  const outbox = await readLayoutEvents(env);
  assert.equal(outbox.length, 5);
  const note = outbox.find(e => e.id === "back");
  assert.equal(note.comment, "Увеличить отступ у края");
  assert.equal(note.filePath, file);
  assert.deepEqual(note.sources, [{...source, department: "roll"}]);
  assert.deepEqual(outbox.find(event => event.kind === "approved"), {
    id: done.eventId, kind: "approved", createdAt: done.task.approvedAt,
    ...pair, articles: [pair], sources: [{ ...stock, department: "roll" }, { ...source, department: "roll" }],
    rollMultiple: 5, xeroxMultiple: 8,
  });
  await ackLayoutEvent(env, done.eventId);
  assert.deepEqual(await applyLayoutAction(env, approval, reviewer), done);
  assert.equal((await readLayoutEvents(env)).some(event => event.id === done.eventId), false);
  assert.equal(await env.DB.prepare("SELECT count(*) AS total FROM ritm_layout_events WHERE kind='approved'").first("total"), 1);
});

test("Сбой записи уведомления оставляет макет на проверке и не сохраняет подтверждение", async t => {
  const env = await setup(t);
  await request(env, "new");
  await applyLayoutAction(env, { ...pair, requestId: "handoff", action: "handoff", expectedRevision: 1 },
    { ...designer, findFile: async () => ({ found: true, path: file }) });
  const approval = { ...pair, requestId: "approval", action: "approve", expectedRevision: 2, rollMultiple: 5 };
  env.DB.db.exec(`CREATE TRIGGER reject_approved_event BEFORE INSERT ON ritm_layout_events
    WHEN NEW.kind='approved' BEGIN SELECT raise(ABORT,'fixture approval outbox offline'); END`);
  await assert.rejects(applyLayoutAction(env, approval, reviewer), /fixture approval outbox offline/);
  const [before] = await lookupApprovedLayouts(env, [pair]);
  assert.deepEqual([before.task.status, before.task.revision, before.task.rollMultiple], ["review", 2, null]);
  assert.equal(await env.DB.prepare("SELECT 1 FROM ritm_layout_commands WHERE id='approval'").first(), null);
  assert.deepEqual((await readLayoutEvents(env)).map(event => event.kind), ["request", "review"]);
  env.DB.db.exec("DROP TRIGGER reject_approved_event");
  const accepted = await applyLayoutAction(env, approval, reviewer);
  assert.equal(accepted.eventId, "approval");
  assert.equal((await readLayoutEvents(env)).filter(event => event.kind === "approved").length, 1);
});

test("Проверяющий удаляет только точную пару и сохраняет историю, источники и остальные уведомления", async t => {
  const env = await setup(t);
  const neighbor = { ...pair, extension: "D" };
  await request(env, "mixed-request", [roll, { ...neighbor, department: "box" }]);
  await importLayoutRegistry(env, { rows: [{ article: pair.article, rollMultiple: 10 }] }, manager);
  await applyLayoutAction(env, { ...pair, action: "handoff", expectedRevision: 1, requestId: "before-delete-review" },
    { ...designer, findFile: async () => ({ found: true, path: file }) });
  await applyLayoutAction(env, { ...pair, action: "approve", expectedRevision: 2, requestId: "before-delete-approval", rollMultiple: 5 }, reviewer);
  await setLayoutAvailability(env, { ...pair, expectedAvailabilityRevision: 0, disabled: true, reason: "QA причина" }, reviewer.actor);
  const remove = { ...pair, requestId: "delete-one", expectedRevision: 3 };
  await assert.rejects(deleteLayoutEntry(env, remove, manager), { status: 403 });
  await assert.rejects(deleteLayoutEntry(env, { ...remove, extension: undefined }, reviewer), { status: 400 });
  await assert.rejects(deleteLayoutEntry(env, { ...remove, expectedRevision: 2 }, reviewer), { status: 409 });
  const eventHistory = (await env.DB.prepare("SELECT id,payload,acknowledged_at FROM ritm_layout_events ORDER BY id").all()).results;
  const deleted = { ...pair, deleted: true };
  assert.deepEqual(await Promise.all([deleteLayoutEntry(env, remove, reviewer), deleteLayoutEntry(env, remove, reviewer)]), [deleted, deleted]);
  const archived = await env.DB.prepare("SELECT snapshot,deleted_by FROM ritm_layout_deletions WHERE command_id=?").bind(remove.requestId).first();
  assert.equal(archived.deleted_by, reviewer.actor.name);
  const history = JSON.parse(archived.snapshot);
  assert.equal(history.filePath, file);
  assert.equal(history.rollMultiple, 5);
  assert.deepEqual(history.sources, [{ ...source, department: "roll" }]);
  assert.deepEqual(history.availability.map(row => [row.revision, row.disabled, row.reason]), [[1, 1, "QA причина"]]);
  assert.deepEqual((await env.DB.prepare("SELECT id,payload,acknowledged_at FROM ritm_layout_events ORDER BY id").all()).results, eventHistory);
  assert.deepEqual((await readLayoutEvents(env)).map(event => [event.id, event.articles]), [["mixed-request", [neighbor]]]);
  assert.deepEqual((await readLayoutWorkflow(env)).tasks.map(row => row.extension), [neighbor.extension]);
  const [removed, legacy] = await lookupApprovedLayouts(env, [pair, { ...pair, extension: "" }]);
  assert.deepEqual([removed.task, removed.approved, removed.deletedRevision], [null, null, 3]);
  assert.equal(legacy.approved.rollMultiple, 10);
  assert.equal((await importLayoutRegistry(env, { rows: [{ ...pair, rollMultiple: 17 }] }, manager)).changed, 0);

  const { task } = await registerApprovedLayout(env, { ...pair, rollMultiple: 8 }, reviewer);
  assert.equal(task.revision, 4);
  assert.equal(task.filePath, null);
  assert.equal(task.registeredApproved, true);
  assert.deepEqual(await deleteLayoutEntry(env, remove, reviewer), deleted);
  await assert.rejects(deleteLayoutEntry(env, { ...remove, requestId: "stale-delete" }, reviewer), { status: 409 });
  assert.equal((await lookupApprovedLayouts(env, [pair]))[0].approved.revision, 4);
  assert.deepEqual((await readLayoutEvents(env)).map(event => event.articles), [[neighbor]]);
});

test("Ошибка удаления откатывает архив, квитанцию и очередь, а старый автоматический запрос макет не воскрешает", async t => {
  const env = await setup(t);
  await request(env, "original-request");
  const removal = { ...pair, requestId: "delete-after-fault", expectedRevision: 1 };
  env.DB.db.exec(`CREATE TRIGGER reject_layout_delete BEFORE DELETE ON ritm_layout_workflow
    BEGIN SELECT raise(ABORT,'fixture delete unavailable'); END`);
  await assert.rejects(deleteLayoutEntry(env, removal, reviewer), /fixture delete unavailable/);
  assert.equal((await readLayoutWorkflow(env)).tasks.length, 1);
  assert.equal((await readLayoutEvents(env)).length, 1);
  assert.equal(await env.DB.prepare("SELECT 1 FROM ritm_layout_deletions").first(), null);
  assert.equal(await env.DB.prepare("SELECT 1 FROM ritm_layout_commands WHERE id=?").bind(removal.requestId).first(), null);
  env.DB.db.exec("DROP TRIGGER reject_layout_delete");
  await deleteLayoutEntry(env, removal, reviewer);
  const old = await createLayoutRequests(env, { requestId: "automatic-retry", source, rows: [roll] },
    { ...manager, queuedAt: "2000-01-01T00:00:00.000Z" });
  assert.deepEqual(old, { created: 0, linked: 0, eventId: null });
  assert.equal((await readLayoutWorkflow(env)).tasks.length, 0);
  await request(env, "new-after-delete");
  const [created] = (await readLayoutWorkflow(env)).tasks;
  assert.deepEqual([created.revision, created.handedOffAt, created.approvedAt], [2, null, null]);
  assert.deepEqual((await readLayoutEvents(env)).map(event => event.id), ["new-after-delete"]);
});

test("Поздний импорт не замещает вручную заведённый вариант и возвращает точные или исторические данные", async t => {
  const env = await setup(t);
  await request(env, "new");
  const legacy = { article: pair.article, rollMultiple: 10 };
  const exact = { ...pair, rollMultiple: 100, xeroxMultiple: 6 };
  const imported = rows => importLayoutRegistry(env, { rows }, manager);
  assert.equal((await imported([legacy, exact])).changed, 1);
  assert.equal((await imported([legacy])).changed, 0);
  assert.equal((await imported([{...legacy, rollMultiple: 24, xeroxMultiple: 7}])).changed, 1);
  assert.equal((await imported([{...legacy, rollMultiple: 24, xeroxMultiple: 7}])).changed, 0);
  const [manual, wildcard, empty] = await lookupApprovedLayouts(env, [pair, {...pair, extension: "U3"}, { article: pair.article }]);
  assert.equal(manual.approved, null);
  assert.equal(manual.task.status, "designer");
  assert.equal(wildcard.approved.extension, "");
  assert.equal(empty.approved.id, wildcard.approved.id);
  assert.deepEqual([wildcard.approved.rollMultiple,wildcard.approved.xeroxMultiple], [10,7]);
  assert.deepEqual(await request(env, "legacy-covered", [{...pair,extension: "U3"}]), {created:0,linked:0,eventId:null});
  const dash = await readLayoutWorkflow(env);
  assert.equal(dash.catalog.length, 1);
  assert.equal(dash.tasks.length, 1);
});

test("Проверка файла вне транзакции не затирает более свежую задачу", async t => {
  const env = await setup(t);
  await request(env, "new");
  const handoff = { ...pair, action: "handoff", expectedRevision: 1 };
  const action = (id, findFile) => applyLayoutAction(env, {...handoff, requestId:id}, {...designer, findFile});
  await assert.rejects(action("slow", async () => {
    await action("winner", async () => ({found:true, path:file}));
    return {found:true, path:file};
  }), {status:409});
  assert.deepEqual((await readLayoutEvents(env)).map(e => e.id).sort(), ["new","winner"]);
  assert.deepEqual((await readLayoutWorkflow(env)).tasks.map(x=>[x.status,x.revision]), [["review",2]]);
});

test("Передача после смены кода ищет новый CDR и сохраняет задание, ссылки и повтор команды", async t => {
  const env = await setup(t);
  const currentPair = { ...pair, extension: "X" };
  const currentFile = String.raw`\\ZZZ\Макеты\AB0001.A0179(X).cdr`;
  const stock = { kind: "stock", id: "stock:recode", name: "Запасы склад" };
  const neighbor = { ...pair, extension: "D" };
  await request(env, "initial", [roll, { ...neighbor, department: "box" }]);
  const [before] = await lookupApprovedLayouts(env, [pair]);
  const input = { ...pair, action: "handoff", expectedRevision: 1, requestId: "recoded", fileExtension: "G" };
  const transfer = findFile => applyLayoutAction(env, input, { ...designer, catalogExtension: "X", findFile });
  await assert.rejects(transfer(async wanted => {
    assert.deepEqual(wanted, currentPair);
    return { found: false };
  }), { code: "layout_file_unconfirmed", message: /AB0001\.A0179\(X\)\.cdr/ });
  await assert.rejects(transfer(async () => ({ found: true, path: file })), { code: "layout_file_unconfirmed" });

  const result = await transfer(async wanted => {
    assert.deepEqual(wanted, currentPair);
    await request(env, "linked-during-probe", [{ ...pair, department: "box" }], stock);
    return { found: true, path: currentFile };
  });
  assert.equal(result.task.createdAt, before.task.createdAt);
  assert.equal(result.task.filePath, currentFile);
  assert.deepEqual([result.task.extension, result.task.status, result.task.revision], ["X", "review", 2]);
  const [former, recoded] = await lookupApprovedLayouts(env, [pair, currentPair]);
  assert.deepEqual([former.task, former.deletedRevision], [null, 1]);
  assert.deepEqual(result.task.sources, recoded.task.sources);
  assert.deepEqual(recoded.task.sources.map(({ id, department }) => [id, department]), [[stock.id, "box"], [source.id, "roll"]]);
  const history = await env.DB.prepare("SELECT snapshot FROM ritm_layout_deletions WHERE command_id=?").bind(input.requestId).first("snapshot");
  assert.equal(JSON.parse(history).movedToExtension, "X");
  assert.deepEqual((await readLayoutEvents(env)).map(event => [event.id, event.articles]), [
    ["initial", [neighbor]], ["recoded", [currentPair]],
  ]);
  assert.deepEqual(await applyLayoutAction(env, input, { ...designer, catalogExtension: "D" }), result);

  await request(env, "stale-intake", [roll], stock);
  const [recreated] = await lookupApprovedLayouts(env, [pair]);
  assert.equal(recreated.task.revision, 2);
  await assert.rejects(applyLayoutAction(env, { ...input, requestId: "stale-handoff" }, designer), { code: "layout_conflict" });
  const approved = await applyLayoutAction(env, { ...currentPair, action: "approve", expectedRevision: 2,
    requestId: "approve-xerox", xeroxMultiple: 8 }, reviewer);
  assert.deepEqual([approved.task.extension, approved.task.status, approved.task.xeroxMultiple], ["X", "approved", 8]);
});

test("Смена кода не перезаписывает отдельный макет и откатывается целиком при ошибке", async t => {
  const env = await setup(t);
  const currentPair = { ...pair, extension: "X" };
  const currentFile = String.raw`\\ZZZ\Макеты\AB0001.A0179(X).cdr`;
  await request(env, "initial");
  await request(env, "separate", [currentPair]);
  const input = { ...pair, action: "handoff", expectedRevision: 1, requestId: "recoded" };
  const transfer = () => applyLayoutAction(env, input, { ...designer, catalogExtension: "X",
    findFile: async () => ({ found: true, path: currentFile }) });
  await assert.rejects(transfer(), { code: "layout_target_exists" });
  assert.equal((await readLayoutWorkflow(env)).tasks.length, 2);
  await deleteLayoutEntry(env, { ...currentPair, requestId: "remove-separate", expectedRevision: 1 }, reviewer);
  env.DB.db.exec("CREATE TRIGGER reject_review BEFORE INSERT ON ritm_layout_events WHEN NEW.kind='review' BEGIN SELECT raise(ABORT,'fixture outbox offline'); END");
  await assert.rejects(transfer(), /fixture outbox offline/);
  const [former, current] = await lookupApprovedLayouts(env, [pair, currentPair]);
  assert.deepEqual([former.task.status, former.task.revision, former.deletedRevision, current.task], ["designer", 1, undefined, null]);
  assert.deepEqual((await readLayoutEvents(env)).map(event => event.id), ["initial"]);
  env.DB.db.exec("DROP TRIGGER reject_review");
  let winner;
  const replay = await applyLayoutAction(env, input, { ...designer, catalogExtension: "X", findFile: async () => {
    winner = await transfer();
    return { found: true, path: currentFile };
  } });
  assert.deepEqual(replay, winner);
  assert.deepEqual((await readLayoutEvents(env)).map(event => event.id), ["recoded"]);
});

test("Вне локальной базы не создаются таблицы участка", async t => {
  const db = new LocalD1();
  t.after(() => db.close());
  await assert.rejects(readLayoutWorkflow({ DB: db }), {status:404});
  assert.equal(db.db.prepare("select count(*) n from sqlite_master where name like 'ritm_layout_%'").get().n, 0);
});

test("Сбой записи уведомления откатывает весь пакет, после повтора создаётся ровно одна задача", async t => {
  const env = await setup(t);
  env.DB.db.exec("CREATE TRIGGER reject_notice BEFORE INSERT ON ritm_layout_events BEGIN SELECT raise(ABORT,'fixture outbox offline'); END");
  await assert.rejects(request(env, "retry"), /fixture outbox offline/);
  assert.deepEqual(await readLayoutWorkflow(env), { tasks: [], catalog: [] });
  assert.equal(env.DB.db.prepare("SELECT count(*) n FROM ritm_layout_sources").get().n, 0);
  assert.equal(env.DB.db.prepare("SELECT count(*) n FROM ritm_layout_commands").get().n, 0);
  env.DB.db.exec("DROP TRIGGER reject_notice");
  assert.deepEqual(await request(env, "retry"), { created: 1, linked: 1, eventId: "retry" });
  assert.equal((await readLayoutEvents(env)).length, 1);
});
