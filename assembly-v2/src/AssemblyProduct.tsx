import { displayKind } from "../shared/product-groups";
import { useEffect, useState } from "react";
import { Box, ChevronDown, History, Printer } from "lucide-react";
import type { Operation, Position, Supply, Work } from "../shared/model";
import { dateTime, number, operationLabels } from "../shared/model";
import { availableOperations, boxingBlockedReason, workBlockedReason } from "../shared/assembly";
import { Button, Pagination } from "./ui";
import { request, type Workspace } from "./useWorkspace";
import { CancelWorkDialog } from "./WorkHistory";
import { ProductPhoto } from "./ProductPhoto";
import { CatalogArticleLink } from "./CatalogArticleLink";
import { useAccess } from "./Access";
import { cartonStoreNumber } from "../shared/carton-number";

export function AssemblyProduct({
  product: p,
  supply,
  workspace: w,
  expanded,
  highlighted,
  onExpand,
  onWork,
  onBox,
  onLabel,
  labelSelected,
  labelSelectionDisabled,
  onSelectLabel,
}: {
  product: Position;
  supply: Supply;
  workspace: Workspace;
  expanded: boolean;
  highlighted: boolean;
  onExpand(): void;
  onWork(): void;
  onBox(): void;
  onLabel(): void;
  labelSelected: boolean;
  labelSelectionDisabled: boolean;
  onSelectLabel(selected: boolean): void;
}) {
  const workBlock = workBlockedReason(p, supply);
  const lockLabel = supply.sourceLocked ? `Закрыта в РИТМ · ${supply.title}` : "";
  return (
    <article id={`position-${p.id}`} className={`article${expanded ? " expanded" : ""}${highlighted ? " is-search-target" : ""}`}>
      <button
        type="button"
        className="article-main"
        aria-label={[p.sku, `${expanded ? "свернуть" : "развернуть"} подробности`, lockLabel].filter(Boolean).join(" · ")}
        aria-expanded={expanded}
        onClick={onExpand}
      >
        <div className="product-cell">
          <ProductPhoto
            importId={p.photoCatalogImportId ?? p.catalogImportId ?? ""}
            id={p.catalog?.photoId ?? null}
            sourceUrl={p.photoUrl}
            sku={p.sku}
            className="photo"
          />
          <div className="product-copy">
            <div className="sku-line">
              <span className="sku">{p.sku}{p.urgent?" 🔥":""}</span>
              <span className="store-badge">{supply.store}</span>
            </div>
            <div className="product-name">{p.name}</div>
            <div className="product-type mobile-product-type">
              {displayKind(p.catalog) || "Вид не указан"}
            </div>
            <span className="item-source-label">{p.department}</span>
            {lockLabel && <span className="item-source-label is-locked">{lockLabel}</span>}
          </div>
        </div>
        <div className="type-cell">{displayKind(p.catalog) || "—"}</div>
        <div className="box-type-cell">{p.catalog?.boxType || "—"}</div>
        <div className="plan-cell">
          <span>{number(p.plan)}</span>
          <span className="plan-unit">шт.</span>
        </div>
        {(["cut", "assembly", "packing"] as const).map((op) => (
          <Stage key={op} position={p} operation={op} />
        ))}
        <div className="remaining-cell" title="Осталось упаковать">
          {p.plan<=p.packing ? <span className="desk-done">✓</span> : <>{number(p.plan - p.packing)} <small>шт.</small></>}
        </div>
        <span className="expand-button">
          <ChevronDown size={18} aria-hidden="true" />
        </span>
      </button>
      <Button
        className="quick-work"
        aria-label={`Записать работу · ${p.sku}`}
        disabled={w.busy || w.loading || w.selectionPending || !!workBlock}
        title={workBlock || undefined}
        aria-describedby={expanded && workBlock ? `boxing-help-${p.id}` : undefined}
        onClick={onWork}
      >
        Записать работу
      </Button>
      {expanded ? (
        <ProductDetails product={p} supply={supply} workspace={w} onBox={onBox} onLabel={onLabel}
          labelSelected={labelSelected} labelSelectionDisabled={labelSelectionDisabled} onSelectLabel={onSelectLabel} />
      ) : null}
    </article>
  );
}
function Stage({
  position: p,
  operation: op,
}: {
  position: Position;
  operation: Operation;
}) {
  const available = availableOperations(p).includes(op);
  const plan = op === "packing" || op === "assembly" || p.cutOperation === op ? p.plan : 0;
  const ratio = plan > 0 ? p[op] / plan : 0;
  const progress = plan > 0 ? `${number(p[op])} из ${number(plan)}` : `${number(p[op])} шт.`;
  return (
    <div
      className={`stage stage-${op} ${available ? "" : "stage-na"}`}
      data-stage={operationLabels[op]}
      aria-label={`${operationLabels[op]}: ${available ? progress : "не требуется"}`}
    >
      {available && plan > 0 ? (
        <>
          <div className="stage-top">
            <div className="stage-number">
              {number(p[op])} <span>/ {number(plan)}</span>
            </div>
            <div className="stage-percent">{Math.round(ratio * 100)}%</div>
          </div>
          <div className="track">
            <div
              className="track-fill"
              style={{ width: `${Math.min(100, Math.max(0, ratio * 100))}%` }}
            />
          </div>
          {p[op] > plan && plan > 0 ? (
            <div className="stage-over">
              +{number(p[op] - plan)} сверх плана
            </div>
          ) : null}
        </>
      ) : available ? (
        <div className="stage-number">{number(p[op])} <span>шт.</span></div>
      ) : (
        "—"
      )}
    </div>
  );
}
export function ProductDetails({
  showHistory=false,
  product: p,
  supply,
  workspace: w,
  onBox,
  onLabel,
  labelSelected,
  labelSelectionDisabled,
  onSelectLabel,
}: {
  showHistory?:boolean;
  product: Position;
  supply: Supply;
  workspace: Workspace;
  onBox(): void;
  onLabel(): void;
  labelSelected: boolean;
  labelSelectionDisabled: boolean;
  onSelectLabel(selected: boolean): void;
}) {
  const role = useAccess();
  const boxBlock = boxingBlockedReason(p, supply);
  const storeMissing = cartonStoreNumber(supply.store) === null;
  const catalogStore = p.catalog?.store;
  const catalogNeedsReview = storeMissing ? !catalogStore || !p.catalog?.unitsPerBox : !p.unitsPerBox;
  const shipmentId = supply.originShipmentId;
  const canConfirmStore = (role === "owner" || role === "manager") && !!shipmentId && supply.store === "Не подтверждён" &&
    !supply.sourceLocked && supply.sourceActive !== false && (p.sourceActive !== false || p.storeNeedsReview) &&
    !!catalogStore && /^[1-9]\d*$/.test(catalogStore) && !catalogNeedsReview;
  const helpId = `boxing-help-${p.id}`;
  const [storeError, setStoreError] = useState("");
  const [historyOpen, setHistoryOpen] = useState(showHistory);
  const [cancelId, setCancelId] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [retry, setRetry] = useState(0);
  const [journal, setJournal] = useState<{items: Work[]; total: number; page: number}>();
  const [failed, setFailed] = useState(false);
  const revision = w.state?.revision;
  useEffect(() => {
    if (!historyOpen) return;
    const controller = new AbortController();
    const params = new URLSearchParams({supply: p.supplyId, position: p.id, page: String(page)});
    setFailed(false);
    void request<{items: (Work & {supplyId: string})[]; total: number; page: number}>(
      `/api/work-history?${params}`, {signal: controller.signal, cache: "no-store"}
    ).then(result => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(result.items) || result.page !== page ||
          result.items.some(item => item.positionId !== p.id || item.supplyId !== p.supplyId))
        throw new Error("История не соответствует выбранной позиции");
      setJournal(result);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [historyOpen, p.id, p.supplyId, page, retry, revision]);
  const records = journal?.page === page ? journal.items : [];
  const boxes = w.state!.cartons.filter((c) =>
    c.items.some((i) => i.positionId === p.id),
  );
  const cancel = records.find((x) => x.id === cancelId);
  async function confirmStore() {
    if (!canConfirmStore) return;
    setStoreError("");
    try {
      await w.command("quality.confirmPositionStore",
        { positionId: p.id, shipmentId, sku: p.sku, expectedStore: catalogStore, reason: "Подтверждено в карточке позиции" },
        `Для ${p.sku} подтверждён магазин ${catalogStore}.`);
    } catch (error) {
      setStoreError(error instanceof Error ? error.message : "Не удалось подтвердить магазин.");
    }
  }
  return (
    <div className="details compact-details">
      {showHistory && <div className="journal-scope"><strong>{supply.title}</strong>
        <span>Упаковано {number(p.packing)} из {number(p.plan)} шт.</span>
        {p.packing > p.plan && <b>+{number(p.packing - p.plan)} сверх плана</b>}
      </div>}
      <div className="compact-actions">
        {!showHistory && <Button
          className="button-quiet history-toggle"
          aria-expanded={historyOpen}
          onClick={() => setHistoryOpen((v) => !v)}
        >
          <History size={15} aria-hidden="true" />
          История работы
        </Button>}
        <Button className="button-quiet label-action" disabled={w.loading || w.selectionPending}
          aria-label={`Печать этикетки ${p.sku}`} onClick={onLabel}>
          <Printer size={15} aria-hidden="true" />Этикетка
        </Button>
        <Button
          className="button-quiet compact-add-box"
          disabled={w.busy || w.loading || w.selectionPending || !!boxBlock}
          aria-describedby={boxBlock ? helpId : undefined}
          title={boxBlock || undefined}
          onClick={onBox}
        >
          <Box size={15} aria-hidden="true" />
          Добавить в короб
        </Button>
        <label className="label-select-row">
          <input type="checkbox" checked={labelSelected} disabled={labelSelectionDisabled || w.loading || w.selectionPending}
            aria-label={`Выбрать этикетку ${p.sku} для общей печати`}
            onChange={e => onSelectLabel(e.target.checked)} />В печать
        </label>
      </div>
      {boxBlock && (
        <div className="box-guidance is-error" id={helpId} role="status">
          <strong>Добавление в короб недоступно.</strong> {boxBlock}
          {canConfirmStore ? (
            <div className="store-confirm-action">
              <Button className="details-action" disabled={w.busy || w.loading || w.selectionPending}
                onClick={() => void confirmStore()}>Подтвердить магазин {catalogStore}</Button>
              {storeError && <p role="alert">{storeError}</p>}
            </div>
          ) : null}
          {role !== "collector" && (p.sourceActive !== false || p.storeNeedsReview) && supply.sourceActive !== false &&
            !supply.sourceLocked && catalogNeedsReview ? (
            <> <CatalogArticleLink sku={p.sku} scope={{ market: supply.market, store: p.catalog?.store || (/^\d+$/.test(supply.store) ? supply.store : "") }}
              label="Открыть справочник" /></>
          ) : null}
        </div>
      )}
      <div className="compact-source-note">
        {p.department} ·{" "}
        {p.unitsPerBox
          ? `${number(p.unitsPerBox)} шт. / короб`
          : p.catalog?.unitsPerBox && boxBlock ? "Вместимость указана в справочнике" : "Норма короба не задана"}{" "}
        · Упаковано без короба: {number(p.packing - p.boxed)} шт.
      </div>
      {w.state?.deskDetails === "positions" && p.boxed > 0 ? (
        <p className="readonly-note" role="status">{w.error || "Загружаем короба по артикулу…"}</p>
      ) : boxes.length ? (
        <details className="compact-carton-summary">
          <summary>Короба по артикулу · {boxes.length}</summary>
          <div className="inline-box-list">
            {boxes.map((c) => (
              <div className="inline-box-card" key={c.id}>
                <strong className="inline-box-number">{c.label}</strong>
                <span>
                  {number(
                    c.items
                      .filter((i) => i.positionId === p.id)
                      .reduce((n, i) => n + i.qty, 0),
                  )}{" "}
                  шт. · {c.state === "open" ? "Открыт" : "Закрыт"}
                </span>
              </div>
            ))}
          </div>
        </details>
      ) : null}
      {historyOpen ? (
        <section
          className="compact-history"
          aria-label={`История работы ${p.sku}`}
        >
          <div className="journal-head"><h3>История работы</h3>
            {journal && <span>{journal.total}</span>}
          </div>
          {failed ? <div role="alert">Не удалось обновить журнал. <Button onClick={() => setRetry(n => n + 1)}>Повторить</Button></div>
          : journal?.page !== page ? <p role="status">Загружаем записи…</p>
          : records.length === 0 ? <p>По этой позиции в журнале нет записей.</p>
          : <div className="journal-entries">
            {records.map(x => <article className="journal-entry" key={x.id}>
              <div><strong>{operationLabels[x.operation]}</strong><b>{number(x.qty)} шт.</b></div>
              <span>{x.employee}</span>
              <div><time dateTime={x.createdAt}>{dateTime(x.createdAt)} МСК</time>
                {!x.canceled && <Button disabled={w.busy || w.selectionPending} onClick={() => setCancelId(x.id)}>Отменить запись</Button>}
              </div>
              {x.canceled && <small>Отменено · {x.cancelReason}</small>}
            </article>)}
            {journal.total > 20 && <Pagination page={page} total={journal.total} size={20} onChange={setPage}/>}
          </div>}
          {!!p.team.length && <details className="journal-totals"><summary>Итоги по сотрудникам · {p.team.length}</summary>
          <div className="worker-card-list">
            {p.team.map((t) => (
              <article className="worker-card" key={t.employeeId}>
                <div className="worker-card-head">
                  <span className="worker-card-person">
                    <span className="avatar">{t.name[0]}</span>
                    <strong className="worker-card-name">{t.name}</strong>
                  </span>
                </div>
                <div className="worker-operation-list">
                  {availableOperations(p).map((op) => (
                    <div
                      className={`worker-operation worker-operation-${op}`}
                      key={op}
                    >
                      <span className="worker-operation-label">
                        {operationLabels[op]}
                      </span>
                      <strong className="worker-operation-value">
                        {number(t[op])} шт.
                      </strong>
                    </div>
                  ))}
                </div>
              </article>
            ))}
          </div>
          </details>}
        </section>
      ) : null}
      {cancel ? (
        <CancelWorkDialog
          work={cancel}
          supplyTitle={supply.title}
          workspace={w}
          onClose={() => {setCancelId(null); setRetry(n => n + 1);}}
        />
      ) : null}
    </div>
  );
}
