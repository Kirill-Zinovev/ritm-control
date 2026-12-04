import { CloudError } from "./access.js";
import { field, invalid, layoutDb, layoutPair } from "./layout-workflow-store.js";

export const layoutAvailabilitySchema = `CREATE TABLE IF NOT EXISTS ritm_layout_availability (
  article TEXT NOT NULL,
  extension TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0),
  disabled INTEGER NOT NULL CHECK(disabled IN (0, 1)),
  reason TEXT CHECK(disabled = 0 OR length(trim(coalesce(reason, ''))) BETWEEN 1 AND 240),
  changed_at TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  changed_actor_id TEXT NOT NULL,
  PRIMARY KEY(article, extension, revision),
  FOREIGN KEY(article, extension) REFERENCES ritm_layout_workflow(article, extension)
)`;

export const layoutAvailabilityJoin = `LEFT JOIN ritm_layout_availability a
  ON a.article=w.article AND a.extension=w.extension
  AND a.revision=(SELECT max(history.revision) FROM ritm_layout_availability history
    WHERE history.article=w.article AND history.extension=w.extension)`;

export const layoutAvailabilityFields = `a.revision AS availability_revision,
  a.disabled AS availability_disabled, a.reason AS availability_reason,
  a.changed_at AS availability_changed_at, a.changed_by AS availability_changed_by`;

export function layoutAvailabilityFrom(row) {
  const disabled = row.availability_disabled === 1;
  return {
    availabilityRevision: row.availability_revision ?? 0,
    disabled,
    disabledReason: disabled ? row.availability_reason : null,
    availabilityChangedAt: row.availability_changed_at ?? null,
    availabilityChangedBy: row.availability_changed_by ?? null,
  };
}

export async function setLayoutAvailability(bindings, input, actor) {
  const db = layoutDb(bindings);
  const pair = layoutPair(input, true);
  const { expectedAvailabilityRevision: revision, disabled } = input;
  if (typeof input.extension !== "string" || !Number.isSafeInteger(revision) ||
      revision < 0 || revision >= Number.MAX_SAFE_INTEGER || typeof disabled !== "boolean")
    invalid("Повторно откройте карточку макета и проверьте её состояние.");
  const actorId = field(actor?.id, 240, "Сотрудник");
  const changedBy = field(actor?.name || actorId, 240, "Имя сотрудника");
  const optionalReason = input.reason == null || typeof input.reason === "string" && !input.reason.trim();
  const reason = !disabled && optionalReason ? null : field(input.reason, 240, "Причина");
  const changedAt = new Date().toISOString();
  const common = `FROM ritm_layout_workflow w ${layoutAvailabilityJoin}
    WHERE w.article=? AND w.extension=? AND w.status='approved'`;

  // One conditional insert both changes availability and records the audit event.
  const written = await db.prepare(`INSERT INTO ritm_layout_availability
    (article, extension, revision, disabled, reason, changed_at, changed_by, changed_actor_id)
    SELECT w.article, w.extension, coalesce(a.revision,0)+1, ?, ?, ?, ?, ?
    ${common} AND coalesce(a.revision,0)=? AND coalesce(a.disabled,0)<>?
    RETURNING revision AS availability_revision, disabled AS availability_disabled,
      reason AS availability_reason, changed_at AS availability_changed_at, changed_by AS availability_changed_by`)
    .bind(Number(disabled), reason, changedAt, changedBy, actorId, pair.article, pair.extension, revision, Number(disabled))
    .first();
  if (written) return { ...pair, ...layoutAvailabilityFrom(written) };

  const current = await db.prepare(`SELECT ${layoutAvailabilityFields} ${common}`)
    .bind(pair.article, pair.extension).first();
  if (!current) throw new CloudError("layout_catalog_unknown", "Готовый макет не найден. Обновите список.", 404);
  const availability = layoutAvailabilityFrom(current);
  if (availability.availabilityRevision !== revision || availability.disabled !== disabled)
    throw new CloudError("layout_availability_conflict", "Состояние макета изменилось. Обновите карточку.", 409);
  return { ...pair, ...availability };
}
