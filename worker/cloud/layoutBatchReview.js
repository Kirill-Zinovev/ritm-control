import { CloudError } from "./access.js";
import { layoutPair } from "./layout-workflow-store.js";

const canonical = value => value.trim().normalize("NFC").toUpperCase();
const pairKey = ({ article, extension }) => JSON.stringify([article, extension]);

export async function handoffLayoutBatch(input, actor, { findFiles, commit, catalogCodes }) {
  if (actor.role !== "designer")
    throw new CloudError("layout_role", "Это действие доступно сотруднику соответствующего участка.", 403);
  if (!Array.isArray(input.rows) || input.rows.length < 1 || input.rows.length > 60)
    throw new CloudError("layout_invalid", "Выберите от 1 до 60 заданий для передачи на проверку.", 400);

  const rows = new Array(input.rows.length);
  const jobs = new Map();
  const fail = (pair, error) => ({ ...pair, ok: false, message: error instanceof CloudError ? error.message :
    "Не удалось передать макет на проверку. Повторите попытку." });
  for (const [index, raw] of input.rows.entries()) {
    const identity = { article: typeof raw?.article === "string" ? canonical(raw.article).slice(0, 240) : "",
      extension: typeof raw?.extension === "string" ? canonical(raw.extension).slice(0, 48) : "" };
    try {
      const pair = layoutPair(raw, true);
      const expectedRevision = raw.expectedRevision;
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
        throw new CloudError("layout_invalid", "Проверьте версию задания.", 400);
      const fileExtension = !pair.extension && raw.fileExtension ? layoutPair({ article: pair.article,
        extension: raw.fileExtension }).extension : "";
      const key = pairKey(pair);
      const action = { ...pair, action: "handoff", expectedRevision, ...(fileExtension && { fileExtension }) };
      const existing = jobs.get(key);
      if (existing) {
        existing.indexes.push(index);
        if (existing.action.expectedRevision !== expectedRevision || (existing.action.fileExtension || "") !== fileExtension)
          existing.conflicting = true;
      } else jobs.set(key, { pair, action, indexes: [index] });
    } catch (error) { rows[index] = fail(identity, error); }
  }

  const currentCodes = await catalogCodes([...jobs.values()].filter(job => !job.conflicting).map(job => job.pair.article));
  const targets = new Map();
  for (const job of jobs.values()) {
    if (job.conflicting) continue;
    const { pair, action } = job;
    job.catalogExtension = currentCodes.get(pair.article);
    const target = { article: pair.article, extension: action.fileExtension || job.catalogExtension || pair.extension };
    targets.set(pairKey(target), target);
  }
  let files;
  const findFile = async pair => {
    // The existing handoff checks its receipt and revision before asking for a
    // file. An entirely repeated or stale batch needs no filesystem traversal.
    files ??= findFiles(targets);
    return (await files).get(pairKey(pair));
  };
  // An article-only task can merge into another selected task with an exact
  // extension. Commit the exact task first so the merge reuses its review.
  const ordered = [...jobs.values()].sort((a, b) => Number(!a.pair.extension) - Number(!b.pair.extension));
  for (const { pair, action, indexes, conflicting, catalogExtension } of ordered) {
    let result;
    try {
      if (conflicting) throw new CloudError("layout_conflict", "Для этого задания указаны разные версии или расширения файла.", 409);
      const { task, reused } = await commit(action, findFile, catalogExtension);
      result = { ...pair, ok: true, task, ...(reused && { reused }) };
    } catch (error) { result = fail(pair, error); }
    for (const index of indexes) rows[index] = result;
  }
  return { ok: true, rows };
}
