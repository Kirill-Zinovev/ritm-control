import { displayKind } from "../shared/product-groups";
import { mediaPath } from "../shared/catalog-editor";
import { DeskMenu } from "./DeskMenu";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowDownUp, Box, Check, Printer, RefreshCw } from "lucide-react";
import { number, type Position, type Supply } from "../shared/model";
import { isFinished, positionStatus, readiness } from "../shared/assembly";
import { Button, Empty, Status } from "./ui";
import { useDraftNavigation } from "./DraftGuard";
import { useAccess } from "./Access";
import type { Workspace } from "./useWorkspace";
import { WorkDialog } from "./WorkDialog";
import { BoxDrawer } from "./BoxDrawer";
import { AssemblyProduct } from "./AssemblyProduct";
import { LabelDialog, warmPositionLabel } from "./LabelDialog";
import { LabelPreflight } from "./LabelPreflight";
import { labelBatchLimit } from "../shared/labels";
import { isSearchablePosition, matchesPositionQuery } from "../shared/position-search";
import { AssemblySearch, type SearchDestination } from "./AssemblySearch";
import { ProductionTasks } from "./ProductionTasks";
import { deadlineClock, compareShippingDates, compareSupplyPriority, deadlineCaption, supplyDeadlines } from "../shared/supply-deadlines";
import { collectorDirectionTitle, directionLockState, workingDirectionSources } from "../shared/directions";
import { deadlineTone, shipmentDate, ShipmentSchedule, UpcomingDeadlines } from "./AssemblyDeadlines";
import "./legacy.css";
import "./legacy-adapter.css";
import "./desk.css";
import { DeskProductHeader } from "./DeskProductHeader";
import { ProductDetails } from "./AssemblyProduct";
import { workBlockedReason } from "../shared/assembly";
import { StockDesk, useStockDesk } from "./StockDesk";
import { useFeedback } from "./Feedback";
import { History, ClipboardList, Truck, Layers, Scissors, Package, ChevronRight, ChevronDown, ListFilter, Pencil } from "lucide-react";

const tabs = [
  ["active", "В работе"],
  ["ready", "Готовые"],
  ["all", "Все"],
] as const;
const shipmentTabs = [
  ["active", "В работе"],
  ["completed", "Завершённые"],
] as const;
type ShipmentTab = (typeof shipmentTabs)[number][0];
const noActivePositions: Position[] = [];
const shipmentTitle = (title: string) => title.replace(/^(?:OZON|ОЗОН|WB|ВБ|WILDBERRIES)\s+/iu, "");
const shipmentStore = (store: string) => /^[1-9]\d*$/.test(store) ? `Магазин ${store}` : "Магазин не подтверждён";
type CollectorShellProps = { workspace: Workspace; sidebarNavigation: ReactNode };

export function CollectorLoading({ workspace: w, sidebarNavigation }: CollectorShellProps) {
  return (
    <div className="legacy-assembly">
      <div className="app-shell">
        <aside className="sidebar" aria-label="Поставки">
          <div className="brand">
            <span className="brand-mark">R</span>
            <span className="brand-word">
              RITM <span>Сборка</span>
            </span>
          </div>
          <p className="readonly-note">
            {w.loading ? "Загрузка поставок…" : "Поставки не загружены"}
          </p>
          <div className="sidebar-bottom">{sidebarNavigation}</div>
        </aside>
        <main className="legacy-main">
          <h1>
            {w.loading
              ? "Загружаем поставки…"
              : "Не удалось загрузить RITM Сборка"}
          </h1>
          <Status error={w.error} notice="" retry={() => void w.refresh()} />
        </main>
      </div>
    </div>
  );
}
export function Collector({
  workspace: w,
  navigate,
  sidebarNavigation,
}: CollectorShellProps & {
  navigate(view: string): void;
}) {
  const role = useAccess();
  const state = w.state!;
  const direction = state.supplies.find((s) => s.id === state.selectedSupplyId);
  const sourceSupplies = useMemo(() => state.sourceSupplies ??
    state.supplies.flatMap(source => source.sources ?? [source]), [state.sourceSupplies, state.supplies]);
  const sourcesById = useMemo(() => new Map(sourceSupplies.map(source => [source.id, source])), [sourceSupplies]);
  const selectedSource = sourcesById.get(state.selectedSupplyId ?? "") ?? direction;
  const pendingSource = w.pendingSupplyId && (w.coldSelection || w.pendingSupplyId !== state.selectedSupplyId)
    ? sourcesById.get(w.pendingSupplyId) : undefined;
  const workingDirection = selectedSource?.sourceActive !== false && !selectedSource?.packingComplete ? direction : undefined;
  const supply = workingDirection ?? selectedSource;
  const viewSources = useMemo(() => workingDirection ? workingDirectionSources(workingDirection)
    : selectedSource ? [selectedSource] : [], [workingDirection, selectedSource]);
  const positions = useMemo(() => {
    const sourceIds = new Set(viewSources.map(source => source.id));
    return state.positions.filter(position => sourceIds.has(position.supplyId));
  }, [state.positions, viewSources]);
  const safely = useDraftNavigation();
  const params = new URLSearchParams(location.search);
  const [query, setQuery] = useState(params.get("q") ?? "");
  const [filter, setFilter] = useState(params.get("filter") ?? (selectedSource?.packingComplete ? "all" : "active"));
  const [status, setStatus] = useState(params.get("status") ?? "");
  const [department, setDepartment] = useState(params.get("department") ?? "");
  const [kind, setKind] = useState(params.get("kind") ?? "");
  const [limit, setLimit] = useState(60);
  const [supplyQuery, setSupplyQuery] = useState("");
  const [shipmentTab, setShipmentTab] = useState<ShipmentTab | null>(null);
  const workDraft=useRef(false);
  const [stockMode,mode]=useState(false);
  const stock=useStockDesk(stockMode);
  const [historyOpen,showHistory]=useState(false);
  const fx=useFeedback();
  const [workId, setWorkId] = useState<string | null>(null);
  const [boxesFor, setBoxesFor] = useState<string | null | false>(false);
  const [labelSelection, setLabelSelection] = useState<Set<string>>(new Set());
  const pressedLabel = useRef<ReturnType<typeof warmPositionLabel> | undefined>(undefined);
  const [warmLabel,setWarmLabel] = useState<ReturnType<typeof warmPositionLabel>>();
  useEffect(() => { pressedLabel.current = undefined; setWarmLabel(undefined); }, [state.revision, role]);
  const [labelIds, setLabelIds] = useState<string[] | null>(null);
  const [labelPreflightRevision,setLabelPreflightRevision]=useState(0);
  const [searchTarget, setSearchTarget] = useState<SearchDestination | null>(null);
  const [jumpUnavailable, setJumpUnavailable] = useState(false);
  useEffect(() => {
    w.requestDeskDetails(boxesFor !== false || historyOpen);
  }, [boxesFor,historyOpen,w.requestDeskDetails,w.selectionPending,state.deskDetails]);
  const [now, setNow] = useState(Date.now);
  const previousJump = useRef<SearchDestination | null>(null);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    const check = () => setNow(Date.now());
    window.addEventListener("focus", check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, []);
  useEffect(() => {
    const available = new Set(positions.map(p => p.id));
    setLabelSelection(old => [...old].every(id => available.has(id)) ? old : new Set([...old].filter(id => available.has(id))));
  }, [positions]);
  const supplyLock = directionLockState(viewSources);
  const shipments = useMemo(() => sourceSupplies.filter(supply => supply.sourceActive !== false)
    .map(supply => ({ supply, deadlines: supplyDeadlines(supply, now), title: supply.title })), [sourceSupplies, now]);
  const workingCards = useMemo(() => {
    const deadlinesById = new Map(shipments.map(entry => [entry.supply.id, entry.deadlines]));
    return state.supplies.flatMap(supply => {
      const sources = workingDirectionSources(supply);
      if (!sources.length) return [];
      const ranked = sources.map(source => ({ id: source.id, deadlines: deadlinesById.get(source.id) ?? supplyDeadlines(source, now) }))
        .sort((a, b) => compareSupplyPriority(a.deadlines, b.deadlines));
      const selected = sources.some(source => source.id === state.selectedSupplyId);
      return [{ supply, sources, deadlines: ranked[0].deadlines, selectId: selected ? supply.id : ranked[0].id,
        selected, locked: directionLockState(sources), packed: false }];
    }).sort((a, b) => compareSupplyPriority(a.deadlines, b.deadlines));
  }, [state.supplies, state.selectedSupplyId, shipments, now]);
  const upcoming = useMemo(() => shipments
    .filter(({supply, deadlines}) => !supply.packingComplete && (deadlines.next || deadlines.urgent))
    .sort((first, second) => compareShippingDates(first.deadlines, second.deadlines))
    .slice(0, 3), [shipments]);
  const completed = positions.filter(isFinished).length;
  const counts = {
    active: positions.length - completed,
    ready: completed,
    all: positions.length,
  };
  const percent = readiness(positions);
  const plan = positions.reduce((total, position) => total + position.plan, 0);
  const matches = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase("ru");
    return positions.filter(
      (p) =>
        (filter === "all" ||
          (filter === "ready" ? isFinished(p) : !isFinished(p))) &&
        (!status || positionStatus(p) === status) &&
        (!department || p.department === department) &&
        (!kind || displayKind(p.catalog) === kind) &&
        matchesPositionQuery(p, needle),
    );
  }, [positions, filter, status, department, query, kind]);
  const targetIndex = searchTarget && searchTarget.supplyId === state.selectedSupplyId
    ? matches.findIndex(p => p.id === searchTarget.id && isSearchablePosition(p)) : -1;
  const visibleLimit = Math.max(limit, targetIndex + 1);
  useEffect(() => {
    if (!searchTarget || w.loading || w.selectionPending || previousJump.current === searchTarget) return;
    previousJump.current = searchTarget;
    const row = targetIndex < 0 || supply?.sourceActive === false ? null : document.getElementById(`position-${searchTarget.id}`);
    if (!row) {
      setJumpUnavailable(true);
      return;
    }
    setWorkId(searchTarget.id);
    row.scrollIntoView({ block: "center", inline: "nearest" });
    row.querySelector<HTMLButtonElement>(".article-main")?.focus({ preventScroll: true });
  }, [searchTarget, supply?.sourceActive, targetIndex, w.loading, w.selectionPending]);
  const shipmentQuery = supplyQuery.trim().toLocaleLowerCase("ru");
  const visibleShipmentTab = shipmentTab ?? (selectedSource?.packingComplete ? "completed" : "active");
  const packedCards = shipments.filter(({supply}) => supply.packingComplete)
    .sort((a, b) => compareSupplyPriority(a.deadlines, b.deadlines))
    .map(({supply, deadlines}) => ({
      supply, sources: [supply], deadlines, selectId: supply.id, selected: supply.id === state.selectedSupplyId,
      locked: supply.sourceLocked ? "locked" : "open", packed: true,
    }));
  const shipmentCounts = { active: shipments.length - packedCards.length, completed: packedCards.length };
  const matchesShipment = (source: Supply) =>
    `${source.title} ${source.destination} Магазин ${source.store}`.toLocaleLowerCase("ru").includes(shipmentQuery);
  const cards = (visibleShipmentTab === "active" ? workingCards : packedCards)
    .filter(card => matchesShipment(card.supply) || card.sources.some(matchesShipment));
  const activeWork = positions.find(p=>p.id===workId) ?? matches[0];
  useEffect(()=>{
    if(activeWork && !w.selectionPending && !searchTarget && workId !== activeWork.id) setWorkId(activeWork.id);
  },[activeWork,workId,w.selectionPending,searchTarget]);
  const workSupply=activeWork && (sourcesById.get(activeWork.supplyId)??supply);
  const blocked=activeWork && workSupply && workBlockedReason(activeWork,workSupply);
  function openPanel(id:string|null,tab="Работа"){
    if(w.busy||w.selectionPending)return;
    if(id===activeWork?.id && tab===(boxesFor!==false?"Короба":historyOpen?"История":"Работа")){
      if(window.innerWidth<1240) document.querySelector(".inspector")?.scrollIntoView();
      return;
    }
    safely(()=>{
      setWorkId(id);
      setBoxesFor(tab==="Короба"?id:false);
      showHistory(tab==="История");
      if(window.innerWidth<1240) requestAnimationFrame(()=>document.querySelector(".inspector")?.scrollIntoView());
    });
  }
  const schedule=selectedSource && supplyDeadlines(selectedSource,now);
  const shipping=schedule?.stages[3].at;
  const drawerTarget = typeof boxesFor === "string" ? state.positions.find(p => p.id === boxesFor) : undefined;
  const drawerPositions = drawerTarget && !positions.some(p => p.id === drawerTarget.id) ? [...positions, drawerTarget] : positions;
  const labelRow = labelIds?.length === 1 ? state.positions.find(p => p.id === labelIds[0]) : undefined;
  const labelSupply = labelRow && sourcesById.get(labelRow.supplyId);
  // Warm only the selected product. The dialog still checks the current
  // position and original file with the server before enabling print.
  const labelHash = activeWork?.catalog?.labelSha;
  useEffect(() => {
    if (!activeWork?.id || w.selectionPending || labelIds || stockMode || document.hidden) return;
    const timer = window.setTimeout(() => {
      if (document.hidden) return;
      if (labelHash && /^[a-f0-9]{64}$/.test(labelHash)) {
        const image = new Image();
        image.fetchPriority = "low";
        image.src = mediaPath(labelHash);
      } else {
        void import("./generate-product-label").catch(() => undefined);
      }
    }, 500);
    return () => window.clearTimeout(timer);
  }, [activeWork?.id, labelHash, w.selectionPending, stockMode, labelIds]);
  const labelVersion = labelIds?.map(id => state.positions.find(p => p.id === id)?.catalog?.labelSha ?? "").join(":");
  function changeFilters(
    q: string,
    f: string,
    st = status,
    dep = department,
    productKind = kind,
  ) {
    if(boxesFor===false && !w.busy && !workDraft.current)setWorkId(null);
    setSearchTarget(null);
    setJumpUnavailable(false);
    setQuery(q);
    setFilter(f);
    setStatus(st);
    setDepartment(dep);
    setKind(productKind);
    setLimit(60);
    const url = new URL(location.href);
    for (const [key, value] of Object.entries({
      q,
      filter: f,
      status: st,
      department: dep,
      kind: productKind,
    })) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    history.replaceState(null, "", url);
  }
  function resetPositionActions() {
    setWorkId(null);
    setBoxesFor(false);
    setLabelIds(null);
    setLabelSelection(new Set());
    showHistory(false);
  }
  function selectSupply(id: string) {
    if (w.busy) return;
    if (id === state.selectedSupplyId && !w.selectionPending) {
      setSupplyQuery("");
      return;
    }
    safely(() => {
      const completed = sourceSupplies.find(source => source.id === id)?.packingComplete;
      resetPositionActions();
      setSupplyQuery("");
      setShipmentTab(completed ? "completed" : "active");
      changeFilters("", completed ? "all" : "active", "", "", "");
      w.selectSupply(id);
    });
  }
  function selectSearchResult(hit: SearchDestination) {
    if (w.busy) return;
    safely(() => {
      resetPositionActions();
      changeFilters(hit.sku, "all", "", "", "");
      setSearchTarget(hit);
      setShipmentTab(sourceSupplies.find(source => source.id === hit.supplyId)?.packingComplete ? "completed" : "active");
      if (hit.supplyId !== state.selectedSupplyId || w.selectionPending) {
        setSupplyQuery("");
        w.selectSupply(hit.supplyId);
      }
    });
  }
  function arrowTab(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? 2
          : (index + (e.key === "ArrowRight" ? 1 : 2)) % 3;
    changeFilters(query, tabs[next][0]);
    document.getElementById(`completion-${tabs[next][0]}`)?.focus();
  }
  function shipmentTabKey(e: KeyboardEvent<HTMLButtonElement>, current: ShipmentTab) {
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const next = e.key === "Home" ? "active" : e.key === "End" ? "completed" : current === "active" ? "completed" : "active";
    setShipmentTab(next);
    document.getElementById(`shipment-tab-${next}`)?.focus();
  }
  return (
    <div className="legacy-assembly desk">
      <header className="desk-banner"><a
            className="brand"
            href="?view=assembly"
            aria-label="RITM Сборка"
            onClick={(e) => {
              e.preventDefault();
              navigate("assembly");
            }}
          >
            <span className="brand-mark">R</span>
            <span className="brand-word">
              RITM <span>Сборка</span>
            </span>
          </a>
          <div className="desk-head-tools">
          <UpcomingDeadlines now={now} items={upcoming} selected={state.selectedSupplyId}
            disabled={w.busy} onSelect={id => stockMode ? safely(() => { mode(false); selectSupply(id); }) : selectSupply(id)} />
            <div className="head-tools">
              {labelSelection.size ? <Button className="button-quiet" disabled={w.loading || w.selectionPending}
                onClick={() => setLabelIds([...labelSelection])}>
                <Printer size={16} aria-hidden="true" />Этикетки для выбранных · {labelSelection.size}
              </Button> : null}
              <Button
                className="button-quiet"
                aria-label="Обновить данные"
                title="Обновить данные"
                disabled={w.busy || w.loading}
                onClick={() => void w.refresh()}
              >
                <RefreshCw size={18} aria-hidden="true" />
              </Button>
            </div></div></header>
      <div className="app-shell">
        <aside className="sidebar" aria-label="Поставки">
          <div className="desk-modes">
          <button aria-pressed={!stockMode} disabled={w.busy} onClick={()=>safely(()=>mode(false))}><Truck size={19}/>Поставки <b>{shipmentCounts.active}</b></button>
          <button aria-pressed={stockMode} disabled={w.busy} onClick={()=>safely(()=>mode(true))}><Box size={19}/>Запасы склада <b>{stock.count}</b></button></div>
          {stockMode ? stock.sidebar : <nav className="shipments-navigation" aria-label="Выбор поставки">
            <div className="nav-heading">
              Поставки{" "}
              <span>
                {shipments.length}
              </span>
            </div>
            <input
              className="shipment-search"
              type="search"
              value={supplyQuery}
              onChange={(e) => setSupplyQuery(e.target.value)}
              placeholder="Название, город или магазин"
              aria-label="Поиск поставки"
            />
            <div className="direction-tabs" role="tablist" aria-label="Статус поставок">
              {shipmentTabs.map(([id, label]) => (
                <button key={id} id={`shipment-tab-${id}`} type="button" role="tab"
                  aria-selected={visibleShipmentTab === id} aria-controls="assembly-shipment-list"
                  tabIndex={visibleShipmentTab === id ? 0 : -1}
                  onKeyDown={(e) => shipmentTabKey(e, id)} onClick={() => setShipmentTab(id)}>
                  <>{id==="active"?<Layers size={16}/>:<Check size={16}/>}</><span>{label}</span><small>{shipmentCounts[id]}</small>
                </button>
              ))}
            </div>
            {visibleShipmentTab === "active" && <div className="assembly-deadline-order"><ArrowDownUp size={13} aria-hidden="true" />Сначала срочные</div>}
            <div className="shipment-list" id="assembly-shipment-list" role="tabpanel" aria-labelledby={`shipment-tab-${visibleShipmentTab}`}>
              {cards.map(({ supply: s, sources, deadlines, selectId, selected, locked, packed }) => (
                <button
                  className="shipment-button direction-button assembly-deadline-direction"
                  data-tone={packed ? "planned" : deadlineTone(deadlines)}
                  type="button"
                  key={s.id}
                  aria-current={selected ? "true" : undefined}
                  aria-busy={sources.some(source => source.id === pendingSource?.id) || undefined}
                  disabled={w.busy}
                  onPointerEnter={() => void w.prefetchSupply(selectId)}
                  onFocus={() => void w.prefetchSupply(selectId)}
                  onClick={() => selectSupply(selectId)}
                >
                  <span
                    className={`shipment-icon supplier-logo supplier-logo-${s.market.toLowerCase()}`}
                  >
                    {s.market}
                  </span>
                  <ChevronRight className="desk-next" size={15}/>
                  <span className="shipment-copy">
                    <strong className="shipment-name" title={s.title}>{packed ? shipmentTitle(s.title) : collectorDirectionTitle(s)}</strong>
                    {packed && <span className="shipment-meta">{shipmentStore(s.store)}</span>}
                    {!packed && sources.length===1 && sources[0].title!==collectorDirectionTitle(s) && <span className="shipment-meta">{sources[0].title}</span>}
                    {!packed && sources.length > 1 && <span className="shipment-meta">Поставок в работе · {sources.length}</span>}
                    {locked !== "open" ? (
                      <span className="shipment-meta shipment-lock-label">
                        {locked === "locked" ? "Закрыта в РИТМ" : "Часть поставок закрыта"}
                      </span>
                    ) : null}
                    {packed ? <span className="shipment-packed-label"><Check size={12} aria-hidden="true" />Упаковано</span>
                      : <span className="assembly-deadline-badge" data-tone={deadlineTone(deadlines)}>
                      {deadlines.rank<2?deadlineCaption(deadlines):"По плану"}
                    </span>}
                    <span className="shipment-meta">{shipmentDate(deadlines)}</span>
                    {sources.some(source => source.id === pendingSource?.id) && <span className="shipment-meta">Открываем…</span>}
                    {selected ? (
                      <><span className="shipment-meta">{packed
                        ? counts.active ? `Осталось в короба · ${counts.active} поз.` : `В коробах · ${counts.ready} поз.`
                        : `${counts.active} в работе · ${counts.ready} готово`}</span><span className="shipment-readiness-track">
                        <span
                          className="shipment-readiness-fill"
                          style={{ width: `${Math.min(100, percent)}%` }}
                        />
                      </span></>
                    ) : null}
                  </span>
                </button>
              ))}
              {!cards.length ? (
                <p className="shipment-search-empty">{shipmentQuery ? "Поставки не найдены"
                  : visibleShipmentTab === "completed" ? "Завершённых поставок пока нет" : "Поставок в работе нет"}</p>
              ) : null}
            </div>
          </nav>}
          <div className="sidebar-bottom">
            {sidebarNavigation}
            <div className="sidebar-foot">
              <span className="test-dot" />
              RITM Сборка · рабочая версия
            </div>
          </div>
        </aside>
        {stockMode ? <StockDesk key={stock.rows[0] ? `${stock.rows[0].batch}:${stock.rows[0].legacy}` : ""} desk={stock} w={w}/> : <>
        <main className="legacy-main" aria-busy={w.loading}>
          {pendingSource && <p className="direction-read-status" role="status">Открываем {collectorDirectionTitle(pendingSource)}…</p>}
          <div className="page-head">
            <div className="shipment-title-block">
              <div className="eyebrow">{workingDirection ? "Сборка по направлениям" : "Сборка поставки"}</div>
              <div className="shipment-heading">
                {supply ? (
                  <span
                    className={`shipment-market ${supply.market === "WB" ? "is-wb" : ""}`}
                  >
                    {supply.market}
                  </span>
                ) : null}
                <h1>{workingDirection ? collectorDirectionTitle(workingDirection)
                  : supply ? shipmentTitle(supply.title) : "Нет активных поставок"}</h1>
              </div>
              {schedule && <DeskMenu className="ship-timing" label={<>{shipmentDate(schedule)}{shipping&&" · "+deadlineClock(shipping)+" МСК"} <span className="assembly-deadline-badge" data-tone={deadlineTone(schedule)}>{schedule.rank<2?deadlineCaption(schedule):"По плану"}</span><ChevronDown size={14}/></>}>
                {() => <ShipmentSchedule deadlines={schedule} title={selectedSource?.title}/>}
              </DeskMenu>}
              {!w.coldSelection && <div className="shipment-overview" aria-label="Сводка поставки">
                {supply && !workingDirection && <span>{shipmentStore(supply.store)}</span>}
                <span>
                  <strong>{number(positions.length)}</strong> артикулов
                </span>
                <span>
                  План: <strong>{number(plan)} шт.</strong>
                </span>
                <span className="shipment-overview-progress">
                  Готовность: <strong>{percent}%</strong>
                  <span className="shipment-overview-track">
                    <span
                      className="shipment-overview-fill"
                      style={{ width: `${Math.min(100, percent)}%` }}
                    />
                  </span>
                </span>
              </div>}
            </div>
          </div>
          <div className="desk-actions">
          <div className="desk-stages"><Printer size={16}/>Печать <Scissors size={16}/>Резка <Package size={16}/>Упаковка</div>
          <div className="desk-jobs" title="Задания производства">
                {supply ? (
                  <ProductionTasks sources={viewSources} selectedId={state.selectedSupplyId}
                    departments={[...new Set(positions.map(p => p.department).filter(Boolean))]}
                    disabled={w.busy} onSelect={selectSupply} />
                ) : null}
</div>
          <button type="button" className="desk-start" disabled={!activeWork||w.busy||w.selectionPending||!!blocked} title={blocked||undefined} onClick={()=>{openPanel(activeWork?.id??null);requestAnimationFrame(()=>document.getElementById("quantityInput")?.focus())}}><Pencil size={15}/>Записать работу</button>
          <button disabled={!activeWork || w.selectionPending} onPointerDown={event => {
            if (event.button === 0 && activeWork && !w.selectionPending)
              pressedLabel.current = warmPositionLabel(activeWork.id, activeWork.catalog?.labelSha ?? "");
          }} onClick={()=>{
            setWarmLabel(pressedLabel.current);
            pressedLabel.current = undefined;
            if (activeWork) setLabelIds([activeWork.id]);
          }}><Printer size={16}/>Этикетка</button>
          </div>
          {supply && <LabelPreflight refreshKey={labelPreflightRevision} onLabel={id=>{setWarmLabel(undefined);setLabelIds([id]);}}/>}
          {jumpUnavailable && <p className="direction-read-status" role="status">Позиция больше недоступна. Повторите поиск по артикулу.</p>}
          {supply ? (
            <>
              <div className="list-toolbar">
                <div className="list-toolbar-main">
                  <div
                    className="completion-tabs"
                    role="tablist"
                    aria-label="Готовность товаров"
                  >
                    {tabs.map(([key, label], i) => (
                      <button
                        type="button"
                        id={`completion-${key}`}
                        key={key}
                        role="tab"
                        aria-controls="assembly-products"
                        aria-selected={filter === key}
                        tabIndex={filter === key ? 0 : -1}
                        className={filter === key ? "is-active" : ""}
                        onKeyDown={(e) => arrowTab(e, i)}
                        onClick={() => changeFilters(query, key)}
                      >
                        {label} · {counts[key]}
                      </button>
                    ))}
                  </div>
              <AssemblySearch
                query={query}
                currentId={state.selectedSupplyId}
                positions={supply?.sourceActive === false ? noActivePositions : positions}
                disabled={w.busy}
                onQuery={q => changeFilters(q, filter)}
                onSelect={selectSearchResult}
              />
                  <label className="type-filter">
                    <span>Вид товара</span>
                    <select
                      aria-label="Фильтр по виду товара"
                      title={kind || "Все виды"}
                      value={kind}
                      onChange={(e) =>
                        changeFilters(
                          query,
                          filter,
                          status,
                          department,
                          e.target.value,
                        )
                      }
                      disabled={!positions.some((p) => displayKind(p.catalog))}
                    >
                      <option value="">Все виды</option>
                      {[
                        ...new Set(
                          positions
                            .map((p) => displayKind(p.catalog))
                            .filter(Boolean),
                        ),
                      ].map((k) => (
                        <option key={k} value={k}>
                          {k}
                        </option>
                      ))}
                    </select>
                  </label>
                  <DeskMenu className="advanced-filters" label={<><ListFilter size={16}/> Фильтры{status||department?" •":""}</>}>
                    {() => <div className="desk-filter-fields">
                      <label>
                        Участок
                        <select
                          value={department}
                          onChange={(e) =>
                            changeFilters(query, filter, status, e.target.value)
                          }
                        >
                          <option value="">Все участки</option>
                          {[
                            ...new Set(
                              positions.map((p) => p.department),
                            ),
                          ].map((d) => (
                            <option key={d}>{d}</option>
                          ))}
                        </select>
                      </label>
                  <label className="status-toolbar-filter">
                    <span>Статус</span>
                    <select
                      aria-label="Фильтр по статусу"
                      value={status}
                      onChange={(e) =>
                        changeFilters(query, filter, e.target.value)
                      }
                    >
                      <option value="">Все статусы</option>
                      {[...new Set(positions.map(positionStatus))].map(
                        (s) => (
                          <option key={s}>{s}</option>
                        ),
                      )}
                    </select>
                  </label>
                      <p className="readonly-note">Магазин: {supply.store}</p>
                    </div>}
                  </DeskMenu>
                </div>
                <span className="shipment-sync">
                  {w.loading || w.selectionPending ? "Обновляем данные…" : "Автообновление"}
                </span>
              </div>
              <p hidden={supplyLock==="open"} className={`direction-read-status${supplyLock === "open" ? "" : " is-restricted"}`}>
                {supplyLock === "locked"
                  ? "Поставка закрыта для сборки. Чтобы записывать работу, откройте её в главном РИТМе. История доступна."
                  : supplyLock === "partial" ? "Часть поставок закрыта. Название закрытой поставки указано под артикулом."
                  : "Готовые товары и вся история остаются доступны"}
              </p>
              <section className="list-shell" aria-label="Позиции поставки">
                <div className="list-scroll">
                  <div className="column-head" aria-hidden="true">
                    <div>Товар</div>
                    <div>Вид товара</div>
                    <div>Тип короба</div>
                    <div>План</div>
                    <div className="cut-label">Резка на станке</div>
                    <div className="assembly-label">Ручная резка</div>
                    <div className="packing-label">Упаковка</div>
                    <div>Остаток</div>
                    <div>Короба</div>
                    <div>Статус</div>
                    <div />
                  </div>
                  <div
                    id="assembly-products"
                    role="tabpanel"
                    aria-labelledby={`completion-${filter}`}
                  >
                    {matches.slice(0, visibleLimit).map((p) => (
                      <AssemblyProduct
                        key={p.id}
                        product={p}
                        supply={sourcesById.get(p.supplyId) ?? supply}
                        workspace={w}
                        highlighted={activeWork?.id===p.id}
                        expanded={false}
                        onExpand={()=>openPanel(p.id)}
                        onWork={()=>openPanel(p.id)}
                        onBox={()=>openPanel(p.id,"Короба")}
                        onLabel={() => setLabelIds([p.id])}
                        labelSelected={labelSelection.has(p.id)}
                        labelSelectionDisabled={!labelSelection.has(p.id) && labelSelection.size >= labelBatchLimit}
                        onSelectLabel={selected => setLabelSelection(old => {
                          const next = new Set(old);
                          if (selected && next.size < labelBatchLimit) next.add(p.id);
                          else if (!selected) next.delete(p.id);
                          return next;
                        })}
                      />
                    ))}
                    {w.coldSelection ? <div className="desk-loading-rows" role="status" aria-label="Загружаем товары">
                      {Array.from({length:5},(_,i)=><div key={i}><span/><span/><span/><span/></div>)}
                    </div> : !matches.length ? (
                      <Empty title="По выбранным фильтрам ничего не найдено">
                        <Button
                          onClick={() => changeFilters("", "all", "", "", "")}
                        >
                          Показать все товары
                        </Button>
                      </Empty>
                    ) : null}
                    {matches.length > visibleLimit ? (
                      <Button
                        className="load-more button-ghost"
                          onClick={() => setLimit(visibleLimit + 60)}
                      >
                          Показать ещё · осталось {matches.length - visibleLimit}
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div className="list-foot">
                  <span>
                    Позиций {matches.length} из {positions.length} · План {number(plan)} шт.
                  </span>
                  <span title={w.ritm?.message}>
                    {w.ritm?.configured
                      ? w.ritm.status === "synced"
                        ? "Поставки из РИТМ"
                        : w.ritm.status === "syncing"
                          ? "Обновляем поставки…"
                          : w.ritm.status === "partial"
                            ? "Поставки из РИТМ · есть замечания"
                            : w.ritm.status === "retrying" || (w.ritm.sourceAt && w.ritm.status === "waiting")
                              ? "Ожидаем обновления РИТМ"
                              : "Связь с РИТМ · проверьте подключение"
                      : "Отдельный учёт"}
                  </span>
                </div>
              </section>
            </>
          ) : (
            <Empty title="Поставок пока нет">
              {role === "owner" && (
                <Button primary onClick={() => navigate("setup")}>
                  Добавить сотрудников и поставку
                </Button>
              )}
            </Empty>
          )}
          <div className="legacy-status">
            <Status
              error={w.error}
              notice={w.notice}
              retry={() => void w.refresh()}
            />
          </div>
        </main>
        <aside className="inspector">{fx.effect}<div className="desk-scroll">
        {activeWork && <DeskProductHeader key={activeWork.id} sku={activeWork.sku} name={activeWork.name}
          details={[activeWork.department, displayKind(activeWork.catalog)].filter(Boolean).join(" · ")}
          importId={activeWork.photoCatalogImportId??activeWork.catalogImportId??""}
          photoId={activeWork.catalog?.photoId??null} sourceUrl={activeWork.photoUrl}/>}
        <div className="desk-tabs">
        {["Работа","Короба","История"].map((tab,i)=>{const Icon=[ClipboardList,Box,History][i];return <button key={tab} disabled={w.busy}
        aria-pressed={tab===(boxesFor!==false?"Короба":historyOpen?"История":"Работа")}
        onClick={()=>openPanel(activeWork?.id??null,tab)}><Icon size={17}/>{tab}</button>})}</div>
        {activeWork && workSupply && boxesFor===false ? <>
        {historyOpen?<ProductDetails key={activeWork.id} showHistory product={activeWork} supply={workSupply} workspace={w} onBox={()=>openPanel(activeWork.id,"Короба")} onLabel={()=>setLabelIds([activeWork.id])}
          labelSelected={labelSelection.has(activeWork.id)} labelSelectionDisabled={!labelSelection.has(activeWork.id)&&labelSelection.size>=labelBatchLimit}
          onSelectLabel={yes=>setLabelSelection(old=>{const next=new Set(old); if(yes&&next.size<labelBatchLimit)next.add(activeWork.id);else next.delete(activeWork.id);return next})}/>
          :blocked?<p>{blocked}</p>:
        <WorkDialog inline draft={workDraft} onSaved={fx.show}
          key={activeWork.id}
          product={activeWork}
          supply={workSupply}
          workspace={w}
          onClose={() => setWorkId(null)}
          onSavedPacking={(positionId) => {
            setWorkId(positionId);
            setBoxesFor(positionId);
          }}
        />
        }</> : boxesFor===false?<p>Выберите товар</p>:null}
      {boxesFor !== false && supply && state.deskDetails === "positions" ? (
        <div className="readonly-note" role="status">{w.error || "Загружаем короба направления…"}
          {w.error && <Button onClick={()=>void w.refresh()}>Повторить</Button>}
        </div>
      ) : boxesFor !== false && supply ? (
        <BoxDrawer inline
          key={String(state.selectedSupplyId)+boxesFor}
          initialPositionId={boxesFor}
          onPositionChange={setWorkId}
          supply={supply}
          positions={drawerPositions}
          workspace={w}
          onClose={() => setBoxesFor(false)}
          onWork={(positionId) => {
            setBoxesFor(false);
            setWorkId(positionId);
          }}
        />
      ) : null}
        </div></aside></>}
      </div>
      {labelIds ? <LabelDialog positionIds={labelIds}
        shipment={labelRow && labelSupply ? { store: labelSupply.store, market: labelSupply.market, barcode: labelRow.barcode, sku: labelRow.sku } : undefined}
        labelVersion={labelVersion} warmLabel={warmLabel} onPackagingSaved={()=>setLabelPreflightRevision(n=>n+1)} onClose={() => {setWarmLabel(undefined);setLabelIds(null);}} /> : null}
    </div>
  );
}
