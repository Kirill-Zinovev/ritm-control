import { watchChanges, connected } from "./changeHints";
import { BoxPrintingStats } from "./BoxPrintingStats";
import { BoxFbsFboStats, useBoxFbsFboReport } from "./BoxFbsFboStats";
import { TelegramMiniApp } from "./TelegramMiniApp";
import { Undo2, PanelsTopLeft } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  ArrowsClockwise,
  CalendarBlank,
  ChartBar,
  CheckCircle,
  Cube,
  Factory,
  Database,
  House,
  List,
  Package,
  Plus,
  Printer,
  Scissors,
  Truck,
  Users,
  Warning,
  X,
  ArrowSquareOut,
  DownloadSimple,
  UploadSimple,
  CaretRight,
} from "./icons";
import Papa from "./csv";
import {
  ANCHOR,
  coefficient,
  emptyDataset,
  employeeResult,
  freeStock,
  fullDate,
  inPeriod,
  lineTotals,
  num,
  reserveSupply,
  shortDate,
  stockByArticle,
  validateSupply,
  type Dataset,
  type Employee,
  type Kind,
  type Page,
  type Period,
  type Source,
  type Supply,
} from "./model";
import { demoDataset, sources as sourceSeed } from "./demo";
import {
  useLivePrinting,
  useD1PrintingWork,
  printingDataset,
  printingPeople,
  printingWorkView,
  PRINTING_URL,
  ROLL_PRINTING_URL,
  PRINTERS,
} from "./livePrinting";
import { importFields, importRows } from "./importer";
import { ASSEMBLY_URL, useLiveAssembly, type AssemblyDateRange } from "./liveAssembly";
import { AssemblyAnalytics } from "./AssemblyAnalytics";
import { DesignPreview } from "./DesignPreview";
import { ProductionDashboard } from "./ProductionDashboard";
import { OverviewDashboard } from "./OverviewDashboard";
import { MachineWorkload } from "./MachineWorkload";
import { PageErrorBoundary } from "./PageErrorBoundary";
import { WarehouseDashboard, type WarehouseView } from "./WarehouseDashboard";
import { useLiveWarehouse } from "./liveWarehouse";
import { printingSnapshotTime } from "./printingSnapshotRefresh";
import { RitmBackdrop } from "./RitmBackdrop";
import { MainTheme } from "./MainTheme";
import { useCloudAuth } from "./CloudAuth";
import { localAssemblyUrl, localPrintingDepartmentUrls, localPrintingUrl } from "./localRitmLinks";
import { ManagerAccessPanel } from "./ManagerAccessPanel";
import {
  completeTotal,
  plannedAreaTotal,
  rollCut,
  rollPrinted,
} from "./liveSupplyProgress";
const LiveSuppliesWorkspace = lazy(() =>
  import("./LiveSupplies").then((module) => ({
    default: module.LiveSuppliesWorkspace,
  })),
);
const AICenter = lazy(() => import("./AICenter").then((module) => ({ default: module.AICenter })));
const StockWorkspace = lazy(() => import("./StockWorkspace"));
const PrintingAreaRepair = lazy(() => import("./PrintingAreaRepair"));
const ArkadySettings = lazy(() => import("./ArkadySettings"));
const HelpWorkspace = lazy(() => import("./HelpWorkspace"));
const FirstVisitWelcome = lazy(() => import("./FirstVisitWelcome"));
const ArkadyWhatsNew = lazy(() => import("./ArkadyWhatsNew").then(({ ArkadyWhatsNew }) => ({ default: ArkadyWhatsNew })));
import { PrinterProfilePage, type PrinterRecord } from "./EmployeeProfiles";
import {
  Badge,
  Button,
  Busy,
  DataTable,
  Empty,
  Field,
  Modal,
  Notice,
  Progress,
  Search,
} from "./ui";
const ControlCenter=lazy(()=>import("./ControlCenter"));
const NAV = [
  { id: "overview", label: "Обзор", icon: House },
  { id: "assembly", label: "Сборщики", icon: Users },
  { id: "printing", label: "Печать", icon: Printer },
  { id: "production", label: "Производство", icon: ChartBar },
  { id: "machines", label: "Загрузка станков", icon: Factory },
  { id: "reserves", label: "Запасы", icon: Package },
  { id: "supplies", label: "Поставки", icon: Truck },
  { id: "control", label: "Центр управления", icon: PanelsTopLeft },
  { id: "arkady", label: "Аркадий", icon: Bot },
  { id: "intelligence", label: "AI Center", icon: Bot },
  { id: "sources", label: "Источники данных", icon: Database },
  { id: "help", label: "Помощь и обучение", icon: CheckCircle },
] as const;
const TITLES: Record<Page, string> = {
  help: "Помощь и обучение",
  intelligence: "AI Center",
  overview: "Обзор производства",
  assembly: "Сборщики",
  printing: "Печать",
  "printing-parameters": "Параметры задания печати",
  production: "Производство",
  machines: "Загрузка станков",
  stock: "Склад",
  reserves: "Запасы",
  supplies: "Поставки",
  control: "Центр управления",
  arkady: "Аркадий",
  sources: "Источники данных",
};
const SUBTITLES: Record<Page, string> = {
  help: "Короткие инструкции по работе в RITM",
  intelligence: "RITM Intelligence · контроль источников и системы",
  overview: "Вся смена на одном экране",
  assembly: "Производительность сотрудников · фактические дневные итоги",
  printing: "Фактический выпуск · сезонная и рулонная печать",
  "printing-parameters": "Сверка размеров и площади со справочником товаров",
  production: "План и выполненное по каждому артикулу",
  machines: "Поставки, участки и прогресс по станкам",
  stock: "Готовый товар, ячейки хранения и свободный остаток",
  reserves: "Запасы для склада и срочные задания производства",
  supplies: "Состав, сроки и готовность к отгрузке",
  control: "Проверка активных поставок по участкам",
  arkady: "Уведомления производственных участков в Битрикс24",
  sources: "Подготовка подключения и проверка исходных данных",
};
function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function writeStorage(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
function initialPage(): Page {
  const value = new URLSearchParams(location.search).get("page");
  if (value === "printing-parameters" || value === "stock") return value;
  return NAV.some((n) => n.id === value) ? (value as Page) : "overview";
}
function accessiblePage(page: Page, role: string | null, localProduction: boolean): Page {
  if (page === "control") return localProduction && role === "owner" ? page : "overview";
  if (page === "printing-parameters") return localProduction && (role === "owner" || role === "manager") ? page : "printing";
  if (page !== "intelligence") return page;
  if (localProduction) return "sources";
  return role === "manager" ? "overview" : page;
}
function download(name: string, text: string, type = "text/csv;charset=utf-8") {
  const url = URL.createObjectURL(new Blob(["\ufeff" + text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}
function groupBySheet<T extends { sheetId: number }>(rows: T[]) {
  const groups = new Map<number, T[]>();
  for (const row of rows) {
    const group = groups.get(row.sheetId);
    if (group) group.push(row);
    else groups.set(row.sheetId, [row]);
  }
  return groups;
}
function AppShell() {
  const cloudAuth = useCloudAuth();
  const [layoutPhotoRefresh, setLayoutPhotoRefresh] = useState<{ busy: boolean; message: string }>({ busy: false, message: "" });
  async function refreshLayoutPhotos() {
    setLayoutPhotoRefresh({ busy: true, message: "" });
    try {
      const response = await fetch("/api/machine-layout-photos/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const result = await response.json();
      if (!response.ok || result.ok !== true) throw new Error(result.message || "Обновление фото не подтверждено.");
      const missing = result.missing ? ` Нет карточки для ${num(result.noCard)} строк, нет доступного фото для ${num(result.withoutPhoto)}.` : "";
      setLayoutPhotoRefresh({ busy: false, message: `Фото найдено для ${num(result.matched)} из ${num(result.rows)} строк.${missing}` });
    } catch (error) {
      setLayoutPhotoRefresh({ busy: false, message: error instanceof Error ? error.message : "Обновление фото не подтверждено." });
    }
  }
  const learningIdentity = [cloudAuth.role || "local", cloudAuth.username || cloudAuth.displayName || ""].join(":");
  const firstVisitIdentity = `${cloudAuth.role}:${cloudAuth.username || cloudAuth.displayName || "owner"}`;
  const canSeeArkadyNews = cloudAuth.role === "owner" || cloudAuth.role === "manager";
  const arkadyNewsKey = `ritm-whats-new-arkady-v1:${firstVisitIdentity}`;
  const [dismissedArkadyNews, setDismissedArkadyNews] = useState<string>();
  const [reopenedArkadyNews, setReopenedArkadyNews] = useState(false);
  const [openArkadyWelcome, setOpenArkadyWelcome] = useState(false);
  const clearArkadyWelcome = useCallback(() => setOpenArkadyWelcome(false), []);
  const arkadyNewsOpen = canSeeArkadyNews && (
    reopenedArkadyNews || (dismissedArkadyNews !== arkadyNewsKey && !readStorage(arkadyNewsKey, false))
  );
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === arkadyNewsKey && event.newValue === "true") setDismissedArkadyNews(arkadyNewsKey);
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [arkadyNewsKey]);
  const [page, setPage] = useState<Page>(() => accessiblePage(initialPage(), cloudAuth.role, cloudAuth.localProduction));
  const [date, setDate] = useState(() =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Moscow",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date()),
  );
  const [period, setPeriod] = useState<Period>("day");
  const [query, setQuery] = useState("");
  const [site, setSite] = useState("Все участки");
  const [printingDepartment, setPrintingDepartment] = useState("all");
  const [fbsFboRefresh, setFbsFboRefresh] = useState(0);
  const [overviewRefresh, setOverviewRefresh] = useState(0);
  const [mode, setMode] = useState<"demo" | "imported">("imported");
  const [stockView, setStockView] = useState<WarehouseView>("cartons");
  const warehouse = useLiveWarehouse(page === "stock" && mode === "imported" && stockView !== "stock");
  const [demo, setDemo] = useState(demoDataset);
  const [real, setReal] = useState<Dataset>(() =>
    readStorage("ritm-real-v1", emptyDataset()),
  );
  const live = useLivePrinting(page !== "intelligence" && page !== "help" && page !== "control" && page !== "printing-parameters", {
    refreshOnOpen: !cloudAuth.localProduction && page === "overview" && mode === "imported",
    localReportPage: cloudAuth.localProduction && (page === "overview" || page === "machines" || page === "production" || page === "printing") ? page : undefined,
  });
  const d1PrintingWork = useD1PrintingWork((page === "printing" || page === "overview") && mode === "imported", date, period, {
    overview: page === "overview",
    revision: live.value?.productionRevision,
    refreshVersion: overviewRefresh,
  });
  const fbsFboReport = useBoxFbsFboReport(
    cloudAuth.localProduction && mode === "imported" && (page === "printing" || (page === "overview" && Boolean(live.value))),
    page === "printing", date, period, fbsFboRefresh,
  );
  const printingReport = useMemo(() => printingWorkView(live.value, d1PrintingWork), [live.value, d1PrintingWork]);
  const refreshLivePrinting = useCallback(() => live.reload(true), [live.reload]);
  const assemblyOnly = cloudAuth.mode === "cloud";
  const [assemblyRange, setAssemblyRange] = useState<AssemblyDateRange>();
  const assemblyLive = useLiveAssembly(
    date,
    period,
    page === "assembly" || page === "overview" || page === "sources",
    { assemblyOnly, overview: page === "overview", range: assemblyOnly && page === "assembly" ? assemblyRange : undefined },
  );
  const data = useMemo(() => mode === "demo" ? demo : printingDataset(real, printingReport), [mode, demo, real, printingReport]);
  const [supplyFilter, setSupplyFilter] = useState("all");
  const [sources, setSources] = useState<Source[]>(() =>
    readStorage("ritm-sources-v1", sourceSeed),
  );
  const [employee, setEmployee] = useState("e0");
  const [printer, setPrinter] = useState("all");
  const [printerProfileId, setPrinterProfileId] = useState<string | null>(null);
  const [supplyId, setSupplyId] = useState("П-0124");
  const [productionSelection, setProductionSelection] = useState("all");
  const [market, setMarket] = useState("Все маркетплейсы");
  const [completed, setCompleted] = useState(false);
  const [sidebar, setSidebar] = useState(false);
  const [toast, setToast] = useState("");
  const [busy, setBusy] = useState(false);
  const [create, setCreate] = useState(false);
  const [sourceEdit, setSourceEdit] = useState<Kind | null>(null);
  const [importKind, setImportKind] = useState<Kind | null>(null);
  const [draft, setDraft] = useState({
    name: "",
    market: "Ozon" as "Ozon" | "WB",
    store: "RITM",
    destination: "",
    arrival: "",
    ready: "",
    owner: "Кирилл",
    lines: "",
  });
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [discard, setDiscard] = useState(false);
  const [accessOpen, setAccessOpen] = useState(false);
  const [importRecords, setImportRecords] = useState<Record<string, string>[]>(
    [],
  );
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [importError, setImportError] = useState("");
  const [fileName, setFileName] = useState("");
  const [urlDraft, setUrlDraft] = useState("");
  const draftInitial = useRef("");
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const preview = params.get("designPreview") === "1";
    const view = params.get("view");
    const previewTitle =
      view === "wb"
        ? "Поставка WB"
        : view === "ozon"
          ? "Поставка Ozon"
          : "Обзор";
    document.title = preview
      ? `${previewTitle} · RITM · предпросмотр`
      : `${TITLES[page]} · RITM`;
    const url = new URL(location.href);
    url.searchParams.set("page", page);
    history.replaceState(null, "", url);
  }, [page]);
  useEffect(() => {
    const onPop = () => {
      setPage(accessiblePage(initialPage(), cloudAuth.role, cloudAuth.localProduction));
      setPrinterProfileId(null);
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, [cloudAuth.role, cloudAuth.localProduction]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 5000);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(
    () => () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    },
    [],
  );
  const dirty = create && JSON.stringify(draft) !== draftInitial.current;
  const catalogVersion = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!cloudAuth.localProduction || mode !== "imported" || dirty || busy) return;
    const controller = new AbortController();
    let active: AbortController | null = null;
    async function checkCatalog() {
      if (active || document.hidden) return;
      const read = new AbortController(); active = read;
      try {
        const signal = AbortSignal.any([controller.signal, read.signal, AbortSignal.timeout(10000)]);
        const response = await fetch("/api/catalog-revision", { cache: "no-store", signal });
        if (!response.ok) return;
        const { revision } = await response.json();
        if (signal.aborted || document.hidden || typeof revision !== "string" || revision === catalogVersion.current) return;
        const changed = catalogVersion.current !== undefined;
        catalogVersion.current = revision;
        if (changed) {
          window.dispatchEvent(new Event("ritm:catalog-changed"));
          if (page === "overview" || page === "assembly") void assemblyLive.reload(true);
          if (page === "stock" && stockView !== "stock") void warehouse.reload(true);
          if (page === "printing") setFbsFboRefresh(value => value + 1);
          if (page === "overview" || page === "printing") setOverviewRefresh(value => value + 1);
          // Keep the displayed report. A catalogue change needs a current
          // local snapshot only for pages that consume it. Explicit user
          // refresh and the post-write refresh remain authoritative.
          if (["overview","production","machines","printing","supplies","reserves","sources"].includes(page)
              || (page === "stock" && stockView === "stock")) await live.reload(false);
        }
      } catch { /* Retry without discarding the current page. */ }
      finally { if (active === read) active = null; }
    }
    void checkCatalog();
    const unwatch = watchChanges(["catalog"], checkCatalog);
    let last = Date.now();
    const timer = window.setInterval(() => {
      if (connected() && Date.now() - last < 15000) return;
      last = Date.now();
      void checkCatalog();
    }, 3000);
    const visibility = () => {
      if (document.hidden) { active?.abort(); active = null; }
      else void checkCatalog();
    };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      unwatch();
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [cloudAuth.localProduction, mode, dirty, busy, live.reload, page, stockView, assemblyLive.reload, warehouse.reload]);
  useEffect(() => {
    if (!dirty) return;
    const guard = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    addEventListener("beforeunload", guard);
    return () => removeEventListener("beforeunload", guard);
  }, [dirty]);
  const go = (id: Page, selection?: string) => {
    const next = accessiblePage(id, cloudAuth.role, cloudAuth.localProduction);
    if (next === "production") setProductionSelection(selection || "all");
    if (next === "machines" && selection) {
      const url = new URL(location.href);
      for (const key of [...url.searchParams.keys()]) {
        if (key.startsWith("mw_")) url.searchParams.delete(key);
      }
      if (selection !== "all") url.searchParams.set("mw_machine", selection);
      history.replaceState(null, "", url);
    }
    setPage(next);
    setPrinterProfileId(null);
    setQuery("");
    setSidebar(false);
  };
  const dismissArkadyNews = () => {
    writeStorage(arkadyNewsKey, true);
    setDismissedArkadyNews(arkadyNewsKey);
    setReopenedArkadyNews(false);
  };
  const openArkadyFromNews = () => {
    dismissArkadyNews();
    setMode("imported");
    go("supplies");
    setOpenArkadyWelcome(true);
  };
  const update = (next: Dataset) => {
    if (mode === "demo") setDemo(next);
    else {
      setReal(next);
      if (!writeStorage("ritm-real-v1", next))
        setToast(
          "Изменения доступны в этой сессии. Сохранение в браузере недоступно.",
        );
    }
  };
  const refresh = () => {
    if (page === "stock" && stockView !== "stock" && mode === "imported") {
      void warehouse.reload(true);
      return;
    }
    if (page === "assembly") {
      void assemblyLive.reload(true);
      return;
    }
    if (page === "production" || page === "machines") {
      void live.reload(true);
      return;
    }
    if (mode === "imported") {
      void live.reload(true);
      if (page === "printing") {
        setOverviewRefresh(value => value + 1);
        if (cloudAuth.localProduction) setFbsFboRefresh(value => value + 1);
      }
      if (page === "overview") {
        setOverviewRefresh(value => value + 1);
        void assemblyLive.reload(true);
      }
      return;
    }
    if (busy) return;
    setBusy(true);
    refreshTimer.current = setTimeout(() => {
      setBusy(false);
      setToast(
        mode === "demo"
          ? "Демонстрационные показатели пересчитаны."
          : "Показатели пересчитаны по загруженным файлам. Для свежих данных загрузи новую выгрузку.",
      );
    }, 450);
  };
  const printingJournalPending = cloudAuth.localProduction && mode === "imported" &&
    (!d1PrintingWork || (d1PrintingWork.state !== "disabled" && !d1PrintingWork.checkedAt));
  const printingKnown = mode === "demo" || (!!printingReport && !printingJournalPending);
  const localFbsFbo = page === "printing" && cloudAuth.localProduction && mode === "imported" && printingDepartment !== "roll"
    ? <BoxFbsFboStats date={date} period={period} report={fbsFboReport} /> : null;
  const activeSourceLoading = page === "stock" && stockView !== "stock" ? warehouse.loading : live.loading || (page === "overview" && mode === "imported" && assemblyLive.loading);
  const contains = (value: string) =>
    value.toLocaleLowerCase("ru").includes(query.toLocaleLowerCase("ru"));
  const workPeople = data.employees.filter(
    (e) =>
      data.work.some((w) => w.employee === e.id) ||
      data.shifts.some((s) => s.employee === e.id),
  );
  const scoreRows = workPeople.map((e) => ({
    ...e,
    ...employeeResult(data, e.id, date, period),
  }));
  const achieved = scoreRows.filter(
    (e) => e.value !== null && e.value >= 1,
  ).length;
  const activeEmployee =
    data.employees.find((e) => e.id === employee) || workPeople[0];
  const selectedScore = activeEmployee
    ? employeeResult(data, activeEmployee.id, date, period)
    : null;
  const rolls = useMemo(() => data.rolls.filter(
    (r) =>
      inPeriod(r.date, date, period) &&
      (site === "Все участки" || r.site === site) &&
      (mode === "demo" ||
        supplyFilter === "all" ||
        (r.sourceId && r.sheetId
          ? `${r.sourceId}::${r.sheetId}` === supplyFilter
          : r.source === supplyFilter)),
  ), [data.rolls, date, period, site, mode, supplyFilter]);
  const cuttingEvents = useMemo(() => (printingReport?.cutEvents || []).filter(
    (event) =>
      inPeriod(event.date, date, period) &&
      (site === "Все участки" || event.site === site) &&
      (supplyFilter === "all" ||
        (event.sourceId && event.sheetId
          ? `${event.sourceId}::${event.sheetId}` === supplyFilter
          : event.sheetName === supplyFilter)),
  ), [printingReport, date, period, site, supplyFilter]);
  const cuttingByEmployee = new Map<
    string,
    { quantity: number; area: number; records: number }
  >();
  for (const event of cuttingEvents) {
    const current = cuttingByEmployee.get(event.employee) || {
      quantity: 0,
      area: 0,
      records: 0,
    };
    current.quantity += event.quantity;
    current.area += event.area;
    current.records += 1;
    cuttingByEmployee.set(event.employee, current);
  }
  const area = rolls.reduce((s, r) => s + r.area, 0);
  const printerPeople =
    (mode === "imported"
      ? printingPeople(printingReport)
      : data.employees.filter((e) => rolls.some((r) => r.employee === e.id)))
      .filter((employee) => employee.id !== "printer-pavel");
  const activePrinterProfile = printerProfileId
    ? data.employees.find((person) => person.id === printerProfileId) ||
      PRINTERS.find((person) => person.id === printerProfileId) ||
      null
    : null;
  const printerProfileRecords: PrinterRecord[] = activePrinterProfile
    ? mode === "imported"
      ? (printingReport?.events || [])
          .filter((event) => event.employee === activePrinterProfile.name)
          .map((event) => ({
            id: event.id,
            roll: event.roll || event.id,
            date: event.date,
            article: event.article,
            quantity: event.quantity,
            area: event.area,
            supply: event.sheetName,
          }))
      : data.rolls
          .filter((record) => record.employee === activePrinterProfile.id)
          .map((record) => ({
            id: record.id,
            roll: record.roll || record.id,
            date: record.date,
            article: record.article,
            quantity: record.quantity,
            area: record.area,
            supply: record.source,
          }))
    : [];
  const supplyPrintingRows = useMemo(() => {
    const ordersBySheet = groupBySheet(live.value?.supplies || []);
    const eventsBySheet = groupBySheet(live.value?.events || []);
    return (live.value?.sheets || []).map((sheet) => {
      const orders = (ordersBySheet.get(sheet.sheetId) || []).filter(
        (o) =>
          (!o.sourceId || !sheet.sourceId || o.sourceId === sheet.sourceId),
      );
      const facts = (eventsBySheet.get(sheet.sheetId) || []).filter(
        (e) =>
          (!e.sourceId || !sheet.sourceId || e.sourceId === sheet.sourceId),
      );
      const plannedArea = plannedAreaTotal(orders);
      return {
        ...sheet,
        orders: orders.length,
        plan: orders.reduce((n, o) => n + o.quantity, 0),
        plannedArea: plannedArea.total ?? 0,
        areaKnown: plannedArea.observed > 0 && plannedArea.missing === 0,
        areaObservedOrders: plannedArea.observed,
        areaMissingOrders: plannedArea.missing,
        quantity: facts.reduce((n, e) => n + e.quantity, 0),
        area: facts.reduce((n, e) => n + e.area, 0),
        printed: completeTotal(orders.map(rollPrinted)),
        cut: completeTotal(orders.map(rollCut)),
        packed: completeTotal(
          orders.map((o) => (typeof o.packed === "number" ? o.packed : null)),
        ),
      };
    });
  }, [live.value]);
  const totals = data.supplies.reduce(
    (s, v) => {
      const t = lineTotals(v);
      return { plan: s.plan + t.plan, packed: s.packed + t.packed };
    },
    { plan: 0, packed: 0 },
  );
  const supply =
    data.supplies
      .filter(
        (s) =>
          (market === "Все маркетплейсы" || s.market === market) &&
          (completed
            ? lineTotals(s).shipped >= lineTotals(s).plan
            : lineTotals(s).shipped < lineTotals(s).plan) &&
          contains(s.name + " " + s.id),
      )
      .find((s) => s.id === supplyId) ||
    data.supplies.find(
      (s) =>
        (market === "Все маркетплейсы" || s.market === market) &&
        (completed
          ? lineTotals(s).shipped >= lineTotals(s).plan
          : lineTotals(s).shipped < lineTotals(s).plan) &&
        contains(s.name + " " + s.id),
    );
  const stock = stockByArticle(data);
  const stockRows = [...stock].map(([article, quantity]) => ({
    article,
    quantity,
    free: freeStock(data, article),
    reserved: quantity - freeStock(data, article),
    locations: data.stock.filter((r) => r.article === article),
  }));
  const startCreate = () => {
    const next = {
      name: "",
      market: "Ozon" as "Ozon" | "WB",
      store: "RITM",
      destination: "",
      arrival: "",
      ready: "",
      owner: "Кирилл",
      lines: "",
    };
    setDraft(next);
    draftInitial.current = JSON.stringify(next);
    setFormErrors({});
    setDiscard(false);
    setCreate(true);
  };
  const closeCreate = () => {
    if (dirty) setDiscard(true);
    else setCreate(false);
  };
  const submitSupply = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = validateSupply(
      draft.name,
      draft.arrival,
      draft.ready,
      draft.lines,
    );
    if (!draft.destination.trim())
      parsed.errors.destination = "Укажи склад назначения.";
    setFormErrors(parsed.errors);
    if (Object.keys(parsed.errors).length) {
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      );
      return;
    }
    const id = "П-" + crypto.randomUUID().slice(0, 8).toUpperCase();
    const s: Supply = { ...draft, id, lines: parsed.lines };
    update({ ...data, supplies: [...data.supplies, s] });
    setSupplyId(id);
    setCreate(false);
    setQuery("");
    setCompleted(false);
    go("supplies");
    setToast("Поставка добавлена. Задания в рабочие таблицы не отправлялись.");
  };
  const saveSource = (e: React.FormEvent) => {
    e.preventDefault();
    if (!sourceEdit) return;
    if (urlDraft) {
      try {
        const url = new URL(urlDraft);
        if (
          url.hostname !== "docs.google.com" ||
          !url.pathname.startsWith("/spreadsheets/d/")
        )
          throw new Error();
      } catch {
        setImportError(
          "Нужна ссылка на Google-таблицу: docs.google.com/spreadsheets/d/…",
        );
        return;
      }
    }
    const next = sources.map((s) =>
      s.id === sourceEdit ? { ...s, url: urlDraft } : s,
    );
    setSources(next);
    writeStorage("ritm-sources-v1", next);
    setSourceEdit(null);
    setToast(
      "Ссылка сохранена для подключения. Доступ к таблице ещё не настроен.",
    );
  };
  const openImport = (kind: Kind) => {
    setImportKind(kind);
    setImportRecords([]);
    setImportError("");
    setMapping({});
    setFileName("");
  };
  const readFile = async (file: File) => {
    setImportError("");
    setImportRecords([]);
    if (!/\.csv$/i.test(file.name)) {
      setImportError(
        "Для этой версии нужен CSV UTF-8. В Google Sheets выбери «Файл → Скачать → CSV».",
      );
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setImportError("Файл больше 5 МБ. Раздели выгрузку на отдельные листы.");
      return;
    }
    try {
      const text = await file.text();
      const result = Papa.parse<Record<string, string>>(text, {
        header: true,
        skipEmptyLines: "greedy",
        transformHeader: (h: string) => h.trim().replace(/^\ufeff/, ""),
      });
      if (result.errors.length)
        throw new Error(
          "Не удалось разобрать CSV: проверь заголовки и разделители.",
        );
      if (!result.data.length || result.data.length > 10000)
        throw new Error("Нужно от 1 до 10 000 строк.");
      setImportRecords(result.data);
      setFileName(file.name);
      const headers = result.meta.fields || [];
      const initial: Record<string, string> = {};
      for (const f of importFields[importKind!])
        initial[f.key] =
          headers.find((h) => h === f.label || h === f.key) || "";
      setMapping(initial);
    } catch (err) {
      setImportError((err as Error).message);
    }
  };
  const commitImport = () => {
    if (!importKind) return;
    try {
      const next = importRows(real, importKind, importRecords, mapping);
      setReal(next);
      writeStorage("ritm-real-v1", next);
      const updated = sources.map((s) =>
        s.id === importKind
          ? {
              ...s,
              state: "imported" as const,
              rows: importRecords.length,
              importedAt: new Date().toISOString(),
            }
          : s,
      );
      setSources(updated);
      writeStorage("ritm-sources-v1", updated);
      setMode("imported");
      const importedDates =
        importKind === "assembly"
          ? next.work.map((w) => w.date)
          : importKind === "printing"
            ? next.rolls.map((r) => r.date)
            : next.stock.map((r) => r.date);
      const latest = importedDates.sort().at(-1);
      if (latest) setDate(latest);
      setEmployee(next.employees[0]?.id || "");
      setImportKind(null);
      setToast(
        `Загружено ${num(importRecords.length)} строк. Демонстрационные данные исключены.`,
      );
    } catch (err) {
      setImportError((err as Error).message);
    }
  };
  const sourceLink = (kind: Kind) => {
    if (cloudAuth.localProduction) {
      if (kind === "printing") return (
        <div className="source-actions">
          <a className="button secondary" href={localPrintingDepartmentUrls.roll} target="_blank" rel="noreferrer">
            <ArrowSquareOut size={17} /> Рулонная печать
          </a>
          <a className="button secondary" href={localPrintingDepartmentUrls.box} target="_blank" rel="noreferrer">
            <ArrowSquareOut size={17} /> Бокс
          </a>
          <a className="button secondary" href={localPrintingDepartmentUrls.cutter} target="_blank" rel="noreferrer">
            <ArrowSquareOut size={17} /> Резчик
          </a>
        </div>
      );
      return (
        <a className="button secondary" href={localAssemblyUrl} target="_blank" rel="noreferrer">
          <ArrowSquareOut size={17} /> RITM Сборка
        </a>
      );
    }
    if (kind === "assembly" && assemblyOnly) return (
      <a className="button secondary" href={ASSEMBLY_URL} target="_blank" rel="noreferrer">
        <ArrowSquareOut size={17} />
        Открыть RITM Сборку
      </a>
    );
    if (kind === "printing") {
      const linkedSources = live.value?.sources?.length
        ? live.value.sources
        : [
            {
              id: "seasonal-printing",
              name: "Сезонная печать",
              spreadsheetUrl: PRINTING_URL,
            },
            {
              id: "roll-printing",
              name: "Рулонная печать · OZON",
              spreadsheetUrl: ROLL_PRINTING_URL,
            },
          ];
      return (
        <div className="source-actions">
          {linkedSources.map((source) => (
            <a
              key={source.id}
              className="button secondary"
              href={source.spreadsheetUrl}
              target="_blank"
              rel="noreferrer"
            >
              <ArrowSquareOut size={17} />
              {source.name}
            </a>
          ))}
        </div>
      );
    }
    const url =
      sources.find((s) => s.id === kind)?.url;
    return url ? (
      <a
        className="button secondary"
        href={url}
        target="_blank"
        rel="noreferrer"
      >
        <ArrowSquareOut size={17} />
        Открыть исходную таблицу
      </a>
    ) : (
      <Button onClick={() => go("sources")}>Настроить источник</Button>
    );
  };
  const metric = (
    label: string,
    value: string,
    Icon: typeof Cube,
    note?: string,
  ) => (
    <div className="metric">
      <div className="metric-icon">
        <Icon size={26} />
      </div>
      <div>
        <span>{label}</span>
        <strong>{value}</strong>
        {note && <small>{note}</small>}
      </div>
    </div>
  );
  const staffColumns = [
    {
      id: "name",
      label: "Сотрудник",
      render: (e: (typeof scoreRows)[number]) => <strong>{e.name}</strong>,
      sort: (e: Employee) => e.name,
    },
    {
      id: "score",
      label: period === "day" ? "Коэффициент" : "Средний за рабочий день",
      render: (e: (typeof scoreRows)[number]) => (
        <strong
          className={
            e.value === null ? "muted" : e.value >= 1 ? "green" : "amber"
          }
        >
          {e.value === null ? "—" : num(e.value, 2)}
        </strong>
      ),
      sort: (e: (typeof scoreRows)[number]) => e.value ?? -1,
    },
    {
      id: "left",
      label: "До цели",
      render: (e: (typeof scoreRows)[number]) =>
        e.value === null ? "—" : e.value >= 1 ? "—" : num(1 - e.value, 2),
    },
    {
      id: "state",
      label: "Состояние",
      render: (e: (typeof scoreRows)[number]) => (
        <Badge
          tone={
            e.value === null ? "neutral" : e.value >= 1 ? "success" : "warning"
          }
        >
          {e.value === null
            ? "Нет данных"
            : e.value >= 1
              ? "Цель достигнута"
              : "Текущий результат"}
        </Badge>
      ),
    },
  ];
  const supplyTable = (
    <DataTable
      rows={data.supplies.filter((s) =>
        contains(`${s.name} ${s.id} ${s.market}`),
      )}
      label="Поставки и этапы"
      rowKey={(s) => s.id}
      onSelect={(s) => {
        setSupplyId(s.id);
        go("supplies");
      }}
      columns={[
        {
          id: "name",
          label: "Поставка",
          render: (s) => (
            <div className="supply-title">
              <Badge tone={s.market === "Ozon" ? "ozon" : "wb"}>
                {s.market}
              </Badge>
              <div>
                <strong>{s.name}</strong>
                <small>{s.id}</small>
              </div>
            </div>
          ),
        },
        {
          id: "arrival",
          label: "Прибытие",
          render: (s) => <strong>{shortDate(s.arrival)}</strong>,
          sort: (s) => s.arrival,
        },
        {
          id: "plan",
          label: "План, шт.",
          render: (s) => num(lineTotals(s).plan),
        },
        ...(["printed", "cut", "packed"] as const).map((key, i) => ({
          id: key,
          label: ["Печать", "Резка", "Упаковка"][i],
          render: (s: Supply) => (
            <Progress value={lineTotals(s)[key]} plan={lineTotals(s).plan} />
          ),
        })),
        {
          id: "remaining",
          label: "Осталось упаковать",
          render: (s) =>
            num(Math.max(0, lineTotals(s).plan - lineTotals(s).packed)),
        },
      ]}
    />
  );
  if (new URLSearchParams(location.search).get("designPreview") === "1") {
    const actualPrintingArea = live.value
      ? live.value.events
          .filter((event) => inPeriod(event.date, date, period))
          .reduce((sum, event) => sum + event.area, 0)
      : null;
    return (
      <DesignPreview
        live={live.value}
        loading={live.loading}
        error={live.error}
        supplies={supplyPrintingRows}
        printingArea={actualPrintingArea}
        assemblyPeople={assemblyLive.value?.rows.length ?? null}
        onRefresh={() => {
          void live.reload(true);
          void assemblyLive.reload(true);
        }}
      />
    );
  }
  return (
    <div className="app app--atmosphere">
      <RitmBackdrop />
      <a className="skip-link" href="#main">
        К содержимому
      </a>
      {sidebar && (
        <button
          className="sidebar-scrim"
          aria-label="Закрыть меню"
          onClick={() => setSidebar(false)}
        />
      )}
      <aside className={`sidebar ${sidebar ? "open" : ""}`}>
        <a
          className="wordmark"
          href="?page=overview"
          onClick={(e) => {
            e.preventDefault();
            go("overview");
          }}
        >
          RITM<span>/</span>
        </a>
        <p className="sidebar-subtitle">
          Управление производством
          <br />
          для WB / Ozon
        </p>
      <nav id="primary-navigation" aria-label="Основное меню">
          {NAV.filter((n) => accessiblePage(n.id, cloudAuth.role, cloudAuth.localProduction) === n.id).map((n) => (
            <a
              key={n.id}
              href={`?page=${n.id}`}
              aria-current={page === n.id ? "page" : undefined}
              className={page === n.id ? "nav-link active" : "nav-link"}
              onClick={(e) => {
                e.preventDefault();
                go(n.id);
              }}
            >
              <n.icon size={22} />
              <span>{n.label}</span>
            </a>
          ))}
          {cloudAuth.localProduction && (cloudAuth.role === "owner" || cloudAuth.role === "manager") && (
            <a className="nav-link" href="/returns/"><Undo2 size={22} /><span>Возвраты</span></a>
          )}
        </nav>
        <div className="sidebar-footer">
          <span className="profile-initial">{(cloudAuth.displayName || "КЗ").slice(0, 1).toLocaleUpperCase("ru-RU")}</span>
          <div>
            <strong>{cloudAuth.displayName || "Кирилл"}</strong>
            <small>{cloudAuth.role === "manager" ? `Менеджер · ${cloudAuth.username || ""}` : "Управление"}</small>
          </div>
          {(cloudAuth.role === "owner" || cloudAuth.role === "manager") && <div className="sidebar-account-actions">
            {cloudAuth.role === "owner" && <button className="sidebar-account-button" type="button" onClick={() => setAccessOpen(true)}>Доступы</button>}
            {cloudAuth.role === "manager" && <button className="sidebar-account-button" type="button" onClick={cloudAuth.openPinChange}>Сменить PIN</button>}
            {(cloudAuth.role === "manager" || (cloudAuth.role === "owner" && cloudAuth.username)) && <button className="sidebar-account-button" type="button" onClick={() => void cloudAuth.signOut()}>Выйти</button>}
          </div>}
        </div>
      </aside>
      <main
        id="main"
        data-main-page={page}
        className={
          page === "printing" && printerProfileId
            ? "is-printer-profile"
            : page === "machines" ? "machine-workload-page" : page === "help" ? "learning-page" : undefined
        }
      >
        <header className="page-header">
          <div>
            <div className="title-line">
              <button
                className="button mobile-menu"
                aria-label="Открыть меню"
                aria-expanded={sidebar}
                aria-controls="primary-navigation"
                onClick={() => setSidebar(true)}
              >
                <List size={18} />
                <span>Меню</span>
              </button>
              <h1>{TITLES[page]}</h1>
              {page !== "intelligence" && page !== "arkady" && page !== "help" && page !== "control" && page !== "printing-parameters" && (
                <Badge
                  tone={
                    page === "assembly"
                      ? assemblyLive.error
                        ? "warning"
                        : assemblyLive.value
                          ? "success"
                          : "info"
                      : page === "production" || page === "machines"
                        ? live.error
                          ? "warning"
                          : live.value
                            ? "success"
                            : "info"
                        : mode === "demo"
                          ? "warning"
                          : "info"
                  }
                >
                  {page === "assembly"
                    ? assemblyLive.error
                      ? "Ошибка загрузки"
                      : assemblyLive.value
                        ? "Сборка подключена"
                        : "Подключаю RITM Сборку"
                    : page === "production" || page === "machines"
                      ? live.error
                        ? "Ошибка источника"
                        : live.value
                          ? "Рабочие данные"
                          : "Подключение"
                      : mode === "demo"
                        ? "Демо-данные"
                        : live.value
                          ? "Рабочие данные"
                          : "Подключение"}
                </Badge>
              )}
            </div>
            {page !== "help" && <p>{page === "stock" && stockView !== "stock" ? "Короба «RITM Сборка» и их состав по поставкам" : SUBTITLES[page]}</p>}
          </div>
          <div className="header-controls">
            {page !== "help" && page !== "intelligence" &&
              page !== "assembly" && page !== "production" && page !== "machines" &&
              page !== "stock" && page !== "arkady" && page !== "control" && page !== "printing-parameters" && (
              <>
                <div
                  className="segments"
                  role="group"
                  aria-label="Период показателей"
                >
                  {(["day", "week", "month"] as Period[]).map((p, i) => (
                    <button
                      key={p}
                      aria-pressed={period === p}
                      className={period === p ? "selected" : ""}
                      onClick={() => setPeriod(p)}
                    >
                      {["День", "Неделя", "Месяц"][i]}
                    </button>
                  ))}
                </div>
                <label className="date-control">
                  <CalendarBlank size={18} />
                  <input
                    aria-label="Дата показателей"
                    type="date"
                    value={date}
                    onChange={(e) => {
                      if (e.target.value) setDate(e.target.value);
                    }}
                  />
                </label>
              </>
            )}
            {!(page === "printing" && printerProfileId && activePrinterProfile) && <MainTheme />}
          </div>
        </header>
        {page !== "help" && page !== "intelligence" && page !== "assembly" && page !== "machines" && page !== "arkady" && page !== "control" && page !== "printing-parameters" && (
          <div className="context-bar">
            {page !== "sources" && (
              <span>
                {page === "stock" && stockView !== "stock" ? (
                  mode === "demo" ? "Для просмотра коробов выберите рабочие данные." : warehouse.loading ? "Обновляю данные коробов…" : warehouse.error ? "Не удалось обновить короба." : warehouse.value ? `Короба «RITM Сборка» · обновлено ${new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Moscow" }).format(new Date(warehouse.value.checkedAt))} · автообновление 5 мин при открытой вкладке` : "Подключаю короба «RITM Сборка»…"
                ) : page === "production" ? (
                  live.loading ? (
                    "Обновляю данные поставок и выпуска…"
                  ) : live.error ? (
                    "Не удалось обновить производственные данные."
                  ) : live.value ? (
                    `Рабочие поставки · ${live.value.sheets.length} листов · обновлено ${new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Moscow" }).format(new Date(live.value.snapshotAt || live.value.updatedAt))} · автообновление 5 мин при открытой вкладке`
                  ) : (
                    "Подключаю рабочие данные производства…"
                  )
                ) : mode === "demo" ? (
                  <>Показан демонстрационный пример на {shortDate(date)}.</>
                ) : (
                  <>
                    {live.loading
                      ? live.value ? "Обновляю данные в фоне…" : cloudAuth.localProduction ? "Загружаю данные РИТМ Печати…" : "Читаю рабочую таблицу…"
                      : live.error
                        ? live.value
                          ? "Обновление не удалось · показаны последние полученные данные"
                          : "Таблица недоступна"
                        : live.value
                          ? `Печать подключена · ${live.value.sheets.length} листов · обновлено ${new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Moscow" }).format(new Date(live.value.snapshotAt || live.value.updatedAt))} · ${page === "overview" ? "автообновление включено" : "автообновление 5 мин при открытой вкладке"}`
                          : "Подключаю печать…"}
                  </>
                )}
              </span>
            )}
            <div>
              <Button disabled={busy || activeSourceLoading} onClick={refresh}>
                <ArrowsClockwise size={17} className={busy ? "spin" : ""} />
                {busy || activeSourceLoading ? "Обновление" : "Обновить"}
              </Button>
            </div>
          </div>
        )}
        {page !== "control" && page !== "printing-parameters" && arkadyNewsOpen && (
          <PageErrorBoundary quiet>
            <Suspense fallback={null}>
              <ArkadyWhatsNew open={arkadyNewsOpen} onClose={dismissArkadyNews} onOpenArkady={openArkadyFromNews} />
            </Suspense>
          </PageErrorBoundary>
        )}
        {page !== "control" && page !== "printing-parameters" && canSeeArkadyNews && !arkadyNewsOpen && dismissedArkadyNews !== arkadyNewsKey && (
          <PageErrorBoundary quiet>
            <Suspense fallback={null}>
              <FirstVisitWelcome key={firstVisitIdentity} identity={firstVisitIdentity} onOpen={() => go("help")} />
            </Suspense>
          </PageErrorBoundary>
        )}
        <PageErrorBoundary key={page} autoRecover={!dirty && !busy}>
        {page === "intelligence" && <Suspense fallback={<section className="panel"><Empty title="Открываю AI Center">Загружаю раздел.</Empty></section>}><AICenter /></Suspense>}
        {page === "help" && <Suspense fallback={<section className="panel"><Busy label="Открываю обучение…" /></section>}>
          <HelpWorkspace
            key={learningIdentity}
            identity={learningIdentity}
            isOwner={cloudAuth.role === "owner"}
            go={go}
            onWhatsNew={canSeeArkadyNews ? () => setReopenedArkadyNews(true) : undefined}
          />
        </Suspense>}
        {page === "arkady" && <Suspense fallback={<section className="panel"><Busy label="Открываю настройки…" /></section>}><ArkadySettings /></Suspense>}
        {page === "reserves" && <Suspense fallback={<section className="panel"><Busy label="Загружаю запасы…" /></section>}><StockWorkspace /></Suspense>}
        {page === "control" && cloudAuth.role === "owner" && cloudAuth.localProduction && <Suspense fallback={<Busy label="Открываю центр управления…" />}><ControlCenter /></Suspense>}
        {page === "printing-parameters" && <Suspense fallback={<section className="panel"><Busy label="Загружаю параметры задания…" /></section>}><PrintingAreaRepair /></Suspense>}
        {page === "overview" && mode === "imported" && (
          <OverviewDashboard live={live.value} liveError={live.error}
            printEvents={printingReport?.events} boxPrintEvents={printingReport?.boxPrinting?.events}
            printJournalPending={!d1PrintingWork || (cloudAuth.localProduction
              ? d1PrintingWork.state !== "ready" : ["syncing", "stale"].includes(d1PrintingWork.state))}
            assembly={assemblyLive.value} assemblyError={assemblyLive.error} date={date} period={period} go={go} />
        )}
        {page === "overview" && mode === "demo" && (
          <>
            <div className="metrics four">
              {metric(
                "Поставки в работе",
                num(data.supplies.filter((s) => lineTotals(s).shipped < lineTotals(s).plan).length),
                Truck,
              )}
              {metric(
                "Готовность к отгрузке",
                totals.plan
                  ? num((totals.packed / totals.plan) * 100) + "%"
                  : "—",
                Package,
                "Упаковано / план поставок",
              )}
              {metric(
                "Сборщики достигли цели",
                `${achieved} из ${scoreRows.length}`,
                Users,
                period === "day"
                  ? "Дневная цель ≥ 1"
                  : "По среднему за рабочий день",
              )}
              {metric(
                "Напечатано за период",
                printingKnown ? num(area, 1) + " м²" : "—",
                Printer,
              )}
            </div>
              <section className="panel">
                <div className="panel-heading">
                  <h2>Поставки и этапы</h2>
                  <Button kind="ghost" onClick={() => go("supplies")}>
                    Все поставки
                    <CaretRight size={17} />
                  </Button>
                </div>
                {supplyTable}
              </section>
            <div className="split overview-bottom">
              <section className="panel">
                <div className="panel-heading">
                  <h2>Результаты сотрудников</h2>
                  <Button kind="ghost" onClick={() => go("assembly")}>
                    Подробнее
                    <CaretRight size={17} />
                  </Button>
                </div>
                <DataTable
                  rows={scoreRows.slice(0, 4)}
                  columns={staffColumns}
                  rowKey={(e) => e.id}
                  label="Результаты сотрудников"
                  onSelect={(e) => {
                    setEmployee(e.id);
                    go("assembly");
                  }}
                />
                <p className="panel-note">
                  Результат за текущий день может измениться до конца смены.
                </p>
              </section>
              <section className="panel">
                <div className="panel-heading">
                  <h2>Состояние данных</h2>
                </div>
                <div className="issue-list">
                  {sources
                    .filter((s) => s.id !== "printing")
                    .map((s) => (
                      <button
                        className="issue"
                        key={s.id}
                        onClick={() => go("sources")}
                      >
                        <Database size={23} />
                        <div>
                          <strong>{s.name}</strong>
                          <small>
                            {s.id === "assembly"
                              ? assemblyLive.value
                                ? "Сборка подключена · " +
                                  assemblyLive.value.rows.length +
                                  " сборщиков"
                                : assemblyLive.loading
                                  ? "Загружаю данные сборки…"
                                  : "Отчёт сборки недоступен"
                              : s.state === "imported"
                                ? `Загружено ${s.rows} строк`
                                : s.url
                                  ? "Ссылка подготовлена. Чтение ещё не настроено."
                                  : "Нужна свежая выгрузка остатков."}
                          </small>
                        </div>
                        <CaretRight size={19} />
                      </button>
                    ))}
                </div>
                <Notice>
                  Нет обновлений в таблице — повод проверить данные. Это не
                  подтверждение простоя.
                </Notice>
              </section>
            </div>
          </>
        )}
        {page === "assembly" && (
          <AssemblyAnalytics
            value={assemblyLive.value}
            assemblyOnly={assemblyOnly}
            onRangeChange={setAssemblyRange}
            loading={assemblyLive.loading}
            error={assemblyLive.error}
            onRefresh={() => void assemblyLive.reload(true)}
          />
        )}
        {page === "printing" && printerProfileId && activePrinterProfile ? (
          <PrinterProfilePage
            employee={activePrinterProfile}
            records={printerProfileRecords}
            selectedDate={date}
            demo={mode === "demo"}
            themeControl={<MainTheme />}
            onBack={() => {
              setPrinterProfileId(null);
              setPrinter("all");
            }}
          />
        ) : page === "printing" ? (
          <>
            {printingJournalPending && !d1PrintingWork && <Notice>Загружаю журнал выпуска. Показатели появятся после чтения.</Notice>}
            {d1PrintingWork?.state === "stale" && (
              <Notice tone="warning">Журнал «RITM Печать» временно недоступен. {d1PrintingWork.checkedAt ? "Показана последняя подтверждённая выработка." : "Итоги пока не подтверждены."}</Notice>
            )}
            {d1PrintingWork?.state === "syncing" && (
              <Notice tone="warning">Журнал «RITM Печать» обновляется. Итоги пока частичные.</Notice>
            )}
            {d1PrintingWork?.checkedAt && !live.value && (
              <Notice tone="warning">
                {cloudAuth.localProduction
                  ? "Показана выработка из РИТМ Печати. Данные поставок пока недоступны."
                  : "Пока показана выработка из «RITM Печать». Журналы таблиц загружаются."}
              </Notice>
            )}
            {!cloudAuth.localProduction && d1PrintingWork?.checkedAt && !!live.value && live.value.boxPrinting?.status !== "available" && (
              <Notice tone="warning">Журнал Google Sheets по боксу недоступен. Показаны записи бокса из «RITM Печать».</Notice>
            )}
            {mode === "imported" && live.value?.stale && (
              <Notice tone="warning">
                {live.value.staleReason || "Данные печати устарели. Показан проверенный снимок."}{" "}
                Данные на {printingSnapshotTime(live.value.snapshotAt || live.value.updatedAt)}
              </Notice>
            )}
            {mode === "imported" &&
              live.value?.quality?.status === "partial" && (
                <Notice tone="warning">
                  Источник печати содержит некорректные записи. Показатели
                  неполные; снижение выпуска нельзя считать доказательством
                  ухудшения работы сотрудников.
                </Notice>
              )}
            {mode === "imported" && live.error && (
              <Notice tone="warning">
                {live.error}{" "}
                {live.value && "Показаны данные последнего успешного чтения."}
              </Notice>
            )}
            {mode === "imported" && !printingReport ? (
              <>
              <section className="panel">
                <Empty
                  title={
                    cloudAuth.localProduction
                      ? live.loading ? "Загружаю данные РИТМ Печати" : "Нет данных РИТМ Печати"
                      : live.loading ? "Читаю рабочую таблицу" : "Нет подключения к таблице"
                  }
                >
                  {live.loading
                    ? cloudAuth.localProduction ? "Загружаю поставки и журналы выпуска." : "Загружаю листы заказов и журналы выпуска."
                    : "Повторите обновление. Показатели появятся после успешного чтения."}
                </Empty>
              </section>
              {localFbsFbo && <div className="panel printing-department">{localFbsFbo}</div>}
              </>
            ) : (
              <>
                {mode === "imported" && (
                  <div className="panel-heading">
                    <h2>Все поставки</h2>
                    <a className="button secondary" href={cloudAuth.localProduction
                      ? new URL("?view=catalog", localAssemblyUrl).href
                      : "https://assembly-v2.zinovevkirill234.chatgpt.site/?view=catalog"} target="_blank" rel="noreferrer">
                      Справочник товаров <ArrowSquareOut size={16} />
                    </a>
                    {cloudAuth.localProduction && (
                      <a className="button secondary" href={printingDepartment === "roll" ? localPrintingDepartmentUrls.roll
                        : printingDepartment === "box" ? localPrintingDepartmentUrls.box : localPrintingUrl} target="_blank" rel="noreferrer">
                        РИТМ Печать <ArrowSquareOut size={16} />
                      </a>
                    )}
                    <select
                      aria-label="Поставка печати"
                      value={supplyFilter}
                      onChange={(e) => setSupplyFilter(e.target.value)}
                    >
                      <option value="all">
                        Все поставки ({live.value?.sheets.length || 0})
                      </option>
                      {live.value?.sheets.map((s) => (
                        <option
                          key={`${s.sourceId || "legacy"}:${s.sheetId}`}
                          value={
                            s.sourceId
                              ? `${s.sourceId}::${s.sheetId}`
                              : s.name
                          }
                        >
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="printing-department-tabs" role="group" aria-label="Участок печати">{[["all","Все участки"],["roll","Рулонная печать"],["box","Бокс"]].map(([id,label])=><button key={id} aria-pressed={printingDepartment===id} onClick={()=>setPrintingDepartment(id)}>{label}</button>)}</div>
                <div hidden={printingDepartment==='box'}>
                <h2 className="printing-roll-title"><Printer size={28}/> Рулонная печать</h2>
                <div className="metrics three">
                  {metric(
                    "Учтено за период",
                    printingKnown ? num(area, 2) + " м²" : "—",
                    Printer,
                  )}
                  {metric(
                    "Записей выпуска",
                    printingKnown ? num(rolls.length) : "—",
                    Package,
                  )}
                  {metric(
                    "Сотрудников",
                    printingKnown ? num(printerPeople.length) : "—",
                    Users,
                  )}
                </div>
                <div className="split">
                  <section className="panel">
                    <div className="panel-heading">
                      <h2>Выработка по сотрудникам</h2>
                      <select
                        aria-label="Площадка или источник печати"
                        value={site}
                        onChange={(e) => setSite(e.target.value)}
                      >
                        <option>Все участки</option>
                        {[...new Set(data.rolls.map((r) => r.site))].map(
                          (s) => (
                            <option key={s}>{s}</option>
                          ),
                        )}
                      </select>
                    </div>
                    <div className="printer-rows">
                      {printerPeople.map((e) => {
                        const own = rolls.filter((r) => r.employee === e.id);
                        const value = own.reduce((s, r) => s + r.area, 0);
                        return (
                          <button
                            key={e.id}
                            className={`printer-row ${printer === e.id ? "selected" : ""}`}
                            onClick={() => {
                              setPrinter(e.id);
                              setPrinterProfileId(e.id);
                            }}
                          >
                            <span className="avatar">{e.name[0]}</span>
                            <strong>{e.name}</strong>
                            <div>
                              <b>{printingKnown ? num(value, 2) + " м²" : "—"}</b>
                              <Progress
                                value={value}
                                plan={area}
                                showValue={false}
                              />
                            </div>
                            <small>{printingKnown ? own.length + " записей" : "Загрузка…"}</small>
                            <CaretRight size={18} />
                          </button>
                        );
                      })}
                      {!printerPeople.length && (
                        <Empty title="Нет записей выпуска" />
                      )}
                    </div>
                  </section>
                  <section className="panel">
                    <div className="panel-heading">
                      <h2>По площадкам и источникам</h2>
                    </div>
                    <div className="site-rows">
                      {[...new Set(rolls.map((r) => r.site))].map((s) => {
                        const value = rolls
                          .filter((r) => r.site === s)
                          .reduce((a, r) => a + r.area, 0);
                        return (
                          <div key={s}>
                            <strong>{s}</strong>
                            <b>{printingKnown ? num(value, 2) + " м²" : "—"}</b>
                            <Progress
                              value={value}
                              plan={area}
                              showValue={false}
                            />
                          </div>
                        );
                      })}
                      {!rolls.length && <Empty title={printingKnown ? "Нет данных" : "Загружаю журнал выпуска"} />}
                      <div className="site-total">
                        <strong>Итого</strong>
                        <b>{printingKnown ? num(area, 2) + " м²" : "—"}</b>
                      </div>
                    </div>
                  </section>
                </div>
                </div>
                {printingDepartment !== "roll" && (printingJournalPending
                  ? <section className="panel printing-department">{localFbsFbo}<Notice>Ожидаем подтверждение журнала выпуска Бокса.</Notice></section>
                  : <BoxPrintingStats value={printingReport} date={date} period={period}
                    supplyFilter={supplyFilter} liveSheetReport={mode === "imported" && cloudAuth.mode === "cloud"}
                    localProduction={cloudAuth.localProduction} localFbsFbo={localFbsFbo} />)}
                <div hidden={printingDepartment === "box"}>
                {mode === "imported" && live.value && !printingJournalPending && (
                  <section className="panel">
                    <div className="panel-heading">
                      <h2>Порезка по журналу</h2>
                      <strong>
                        {num(cuttingEvents.reduce((sum, event) => sum + event.quantity, 0))} шт. · {num(cuttingEvents.reduce((sum, event) => sum + event.area, 0), 2)} м²
                      </strong>
                    </div>
                    {cuttingByEmployee.size ? (
                      <div className="site-rows">
                        {[...cuttingByEmployee.entries()].map(
                          ([employee, totals]) => (
                            <div key={employee}>
                              <strong>{employee}</strong>
                              <small>{totals.records} записей</small>
                              <b>
                                {num(totals.quantity)} шт. · {num(totals.area, 2)} м²
                              </b>
                            </div>
                          ),
                        )}
                      </div>
                    ) : (
                      <Empty title="Нет подтверждённых записей порезки за период" />
                    )}
                  </section>
                )}
                <section className="panel">
                  <div className="panel-heading">
                    <h2>Динамика по дням</h2>
                    <small>Последние даты с выполненной печатью</small>
                  </div>
                  <div className="daily-strip">
                    {[
                      ...new Set(
                        data.rolls
                          .filter(
                            (r) =>
                              r.date <= date &&
                              (site === "Все участки" || r.site === site),
                          )
                          .map((r) => r.date),
                      ),
                    ]
                      .sort()
                      .slice(-4)
                      .map((d) => (
                        <button
                          key={d}
                          className={d === date ? "active" : ""}
                          onClick={() => {
                            setDate(d);
                            setPeriod("day");
                          }}
                        >
                          <span>{shortDate(d)}</span>
                          <strong>
                            {num(
                              data.rolls
                                .filter(
                                  (r) =>
                                    r.date === d &&
                                    (site === "Все участки" || r.site === site),
                                )
                                .reduce((s, r) => s + r.area, 0),
                              1,
                            )}{" "}
                            м²
                          </strong>
                        </button>
                      ))}
                  </div>
                </section>
                <section className="panel">
                  <div className="panel-heading">
                    <h2>Выпуск сотрудника</h2>
                    <div className="table-tools">
                      <select
                        aria-label="Печатник"
                        value={printer}
                        onChange={(e) => setPrinter(e.target.value)}
                      >
                        <option value="all">Все сотрудники</option>
                        {printerPeople.map((e) => (
                          <option key={e.id} value={e.id}>
                            {e.name}
                          </option>
                        ))}
                      </select>
                      <Search
                        label="Артикул или номер рулона"
                        value={query}
                        onChange={setQuery}
                      />
                    </div>
                  </div>
                  <DataTable
                    rows={rolls.filter(
                      (r) =>
                        (printer === "all" || r.employee === printer) &&
                        contains(`${r.roll || r.id} ${r.article}`),
                    )}
                    rowKey={(r) => r.id}
                    label="Фактический выпуск"
                    columns={[
                      {
                        id: "id",
                        label: "Рулон",
                        render: (r) => <strong>{r.roll || r.id}</strong>,
                      },
                      {
                        id: "article",
                        label: "Артикул",
                        render: (r) => r.article,
                      },
                      {
                        id: "employee",
                        label: "Сотрудник",
                        render: (r) =>
                          data.employees.find((e) => e.id === r.employee)
                            ?.name || "Не указан",
                      },
                      {
                        id: "qty",
                        label: "Количество, шт.",
                        render: (r) => num(r.quantity),
                      },
                      {
                        id: "area",
                        label: "Площадь, м²",
                        render: (r) => <strong>{num(r.area, 2)}</strong>,
                        sort: (r) => r.area,
                      },
                      {
                        id: "site",
                        label: "Поставка",
                        render: (r) => <small>{r.source}</small>,
                      },
                      {
                        id: "date",
                        label: "Дата выпуска",
                        render: (r) => (
                          <>
                            <span>{shortDate(r.date)}</span>
                            <small>{r.time}</small>
                          </>
                        ),
                        sort: (r) => r.date + r.time,
                      },
                    ]}
                  />
                  <div className="panel-footer">
                    <small>
                      Источник KPI — «Журнал выпуска», операция «Печать».
                    </small>
                    {sourceLink("printing")}
                  </div>
                </section>
                </div>
                {mode === "imported" && printingDepartment !== "box" && (
                  <Notice>
                    Площадь берётся из столбца L журнала, день выпуска — из
                    столбца B. Лист «Выпуск по дням» суммирует эти же записи.
                    Ноль означает отсутствие записей о печати за выбранный
                    период.
                  </Notice>
                )}
                {mode === "imported" && printingDepartment === "box" && (
                  <Notice>Площадь бокса рассчитывается по столбцу K листа поставки пропорционально количеству товаров, записанных сотрудником.</Notice>
                )}
                {mode === "imported" && !!live.value?.issues.length && (
                  <Notice tone="warning">
                    Требуют сверки: {live.value.issues.length} записей.
                    Подробности в «Источниках».
                  </Notice>
                )}
                <Notice tone="warning">
                  Перепечатки: отдельный тип печати пока не учитывается. Для
                  разбивки потребуется соответствующая отметка в источнике.
                </Notice>
              </>
            )}
          </>
        ) : null}
        {page === "machines" && <MachineWorkload live={live.value} loading={live.loading} error={live.error} onRefresh={() => void live.reload(true)} autoRecover={!dirty && !busy} />}
        {page === "production" && (
          <ProductionDashboard
            live={live.value}
            loading={live.loading}
            error={live.error}
            initialSupply={productionSelection}
          />
        )}
        {page === "stock" && (
          <>
            <WarehouseDashboard value={warehouse.value} loading={warehouse.loading} error={mode === "demo" ? "Короба доступны в режиме «Рабочие данные»." : warehouse.error} view={stockView} onViewChange={setStockView} onRefresh={() => warehouse.reload(true)} />
            {stockView === "stock" && <>
            <div className="metrics three">
              {metric("Артикулов на складе", num(stockRows.length), Cube)}
              {metric(
                "Готовый товар",
                num(stockRows.reduce((s, r) => s + r.quantity, 0)) + " шт.",
                Package,
              )}
              {metric(
                "Свободный остаток",
                num(stockRows.reduce((s, r) => s + r.free, 0)) + " шт.",
                CheckCircle,
              )}
            </div>
            <section className="panel">
              <div className="panel-heading">
                <h2>Готовые остатки</h2>
                <Search
                  label="Найти артикул или ячейку"
                  value={query}
                  onChange={setQuery}
                />
                <Button
                  onClick={() => {
                    go("sources");
                    openImport("stock");
                  }}
                >
                  <UploadSimple size={17} />
                  Загрузить остатки
                </Button>
              </div>
              <DataTable
                rows={stockRows.filter((r) =>
                  contains(
                    r.article + " " + r.locations.map((l) => l.cell).join(" "),
                  ),
                )}
                rowKey={(r) => r.article}
                label="Складские остатки"
                columns={[
                  {
                    id: "article",
                    label: "Артикул",
                    render: (r) => <strong>{r.article}</strong>,
                    sort: (r) => r.article,
                  },
                  {
                    id: "stock",
                    label: "Общий остаток",
                    render: (r) => num(r.quantity),
                    sort: (r) => r.quantity,
                  },
                  {
                    id: "reserved",
                    label: "Резерв поставок",
                    render: (r) => num(r.reserved),
                  },
                  {
                    id: "free",
                    label: "Свободно",
                    render: (r) => (
                      <strong className="green">{num(r.free)}</strong>
                    ),
                  },
                  {
                    id: "locations",
                    label: "Ячейки",
                    render: (r) => (
                      <div className="locations">
                        {r.locations.map((l, i) => (
                          <span key={l.cell + i}>
                            {l.cell} <b>{num(l.quantity)}</b>
                          </span>
                        ))}
                      </div>
                    ),
                  },
                  {
                    id: "date",
                    label: "Дата выгрузки",
                    render: (r) => shortDate(r.locations[0].date),
                  },
                ]}
              />
            </section>
            <Notice>
              Остатки — готовый товар. Новый файл заменяет предыдущий снимок, а
              количество по разным ячейкам складывается.
            </Notice>
            </>}
          </>
        )}
        {page === "supplies" && (
          <>
            {mode === "imported" ? (
              <Suspense fallback={<section className="panel"><Empty title="Открываю поставки">Загружаю рабочий экран поставок.</Empty></section>}>
                <LiveSuppliesWorkspace
                  live={live.value}
                  loading={live.loading}
                  error={live.error}
                  onRefresh={refreshLivePrinting}
                  openArkadyWelcome={openArkadyWelcome}
                  onArkadyWelcomeOpened={clearArkadyWelcome}
                />
              </Suspense>
            ) : (
              <>
                <div className="toolbar">
                  <select
                    aria-label="Маркетплейс поставки"
                    value={market}
                    onChange={(e) => setMarket(e.target.value)}
                  >
                    <option>Все маркетплейсы</option>
                    <option>Ozon</option>
                    <option>WB</option>
                  </select>
                  <Button kind="primary" onClick={startCreate}>
                    <Plus size={18} />
                    Добавить поставку
                  </Button>
                </div>
                <div className="supplies-layout">
                  <section className="panel supplies-list">
                    <div
                      className="segments list-tabs"
                      role="group"
                      aria-label="Состояние поставок"
                    >
                      <button
                        aria-pressed={!completed}
                        className={!completed ? "selected" : ""}
                        onClick={() => setCompleted(false)}
                      >
                        В работе
                      </button>
                      <button
                        aria-pressed={completed}
                        className={completed ? "selected" : ""}
                        onClick={() => setCompleted(true)}
                      >
                        Завершённые
                      </button>
                    </div>
                    <Search
                      label="Найти поставку"
                      value={query}
                      onChange={setQuery}
                    />
                    {data.supplies
                      .filter(
                        (s) =>
                          (market === "Все маркетплейсы" ||
                            s.market === market) &&
                          (completed
                            ? lineTotals(s).shipped >= lineTotals(s).plan
                            : lineTotals(s).shipped < lineTotals(s).plan) &&
                          contains(s.name + " " + s.id),
                      )
                      .map((s) => {
                        const t = lineTotals(s);
                        return (
                          <button
                            className={`supply-list-item ${supply?.id === s.id ? "selected" : ""}`}
                            key={s.id}
                            onClick={() => setSupplyId(s.id)}
                          >
                            <Badge tone={s.market === "Ozon" ? "ozon" : "wb"}>
                              {s.market}
                            </Badge>
                            <div>
                              <strong>
                                {s.market} · {s.name}
                              </strong>
                              <small>{s.id}</small>
                              <span>Прибытие {shortDate(s.arrival)}</span>
                              <small>
                                Упаковано{" "}
                                <b>{num((t.packed / t.plan) * 100)}%</b>
                              </small>
                              <Progress
                                value={t.packed}
                                plan={t.plan}
                                showValue={false}
                              />
                            </div>
                            <CaretRight size={17} />
                          </button>
                        );
                      })}
                    {!data.supplies.some(
                      (s) =>
                        (market === "Все маркетплейсы" ||
                          s.market === market) &&
                        (completed
                          ? lineTotals(s).shipped >= lineTotals(s).plan
                          : lineTotals(s).shipped < lineTotals(s).plan) &&
                        contains(s.name + " " + s.id),
                    ) && (
                      <Empty title="Нет поставок">
                        Добавь поставку или измени фильтры.
                      </Empty>
                    )}
                  </section>
                  <div className="supply-detail">
                    {supply ? (
                      <>
                        <section className="panel">
                          <div className="panel-heading">
                            <div className="supply-detail-title">
                              <Badge
                                tone={supply.market === "Ozon" ? "ozon" : "wb"}
                              >
                                {supply.market}
                              </Badge>
                              <div>
                                <h2>
                                  {supply.market} · {supply.name}
                                </h2>
                                <p>Поставка {supply.id}</p>
                              </div>
                            </div>
                            <Badge tone="success">
                              {lineTotals(supply).shipped >=
                              lineTotals(supply).plan
                                ? "Отправлена"
                                : "В работе"}
                            </Badge>
                          </div>
                          <div className="metadata">
                            {[
                              ["Магазин", supply.store],
                              ["Склад назначения", supply.destination],
                              ["Прибытие", shortDate(supply.arrival)],
                              [
                                "Готовность к отправке",
                                shortDate(supply.ready),
                              ],
                              ["Ответственный", supply.owner],
                            ].map(([label, value]) => (
                              <div key={label}>
                                <small>{label}</small>
                                <strong>{value}</strong>
                              </div>
                            ))}
                          </div>
                        </section>
                        <section className="panel">
                          <div className="panel-heading">
                            <h2>Готовность по этапам</h2>
                          </div>
                          <div className="stage-grid">
                            {(
                              ["printed", "cut", "packed", "shipped"] as const
                            ).map((key, i) => {
                              const t = lineTotals(supply);
                              const Icon = [Printer, Scissors, Package, Truck][
                                i
                              ];
                              return (
                                <div className="stage" key={key}>
                                  <Icon size={25} />
                                  <div>
                                    <strong>
                                      {
                                        [
                                          "Печать",
                                          "Резка",
                                          "Упаковка",
                                          "Отправлено",
                                        ][i]
                                      }
                                    </strong>
                                    <Progress value={t[key]} plan={t.plan} />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                          <Notice>
                            Срок готовности задан вручную. Прогноз завершения
                            ещё не рассчитывается.
                          </Notice>
                        </section>
                        <section className="panel">
                          <div className="panel-heading">
                            <h2>Состав поставки</h2>
                            <Button
                              onClick={() =>
                                download(
                                  `${supply.id}.csv`,
                                  "Артикул;План;Напечатано;Порезано;Упаковано;Резерв\n" +
                                    supply.lines
                                      .map((l) =>
                                        [
                                          l.article,
                                          l.plan,
                                          l.printed,
                                          l.cut,
                                          l.packed,
                                          l.reserved,
                                        ].join(";"),
                                      )
                                      .join("\n"),
                                )
                              }
                            >
                              <DownloadSimple size={17} />
                              CSV
                            </Button>
                          </div>
                          <DataTable
                            rows={supply.lines}
                            rowKey={(l) => l.article}
                            label="Артикулы поставки"
                            columns={[
                              {
                                id: "article",
                                label: "Артикул",
                                render: (l) => <strong>{l.article}</strong>,
                              },
                              {
                                id: "plan",
                                label: "План, шт.",
                                render: (l) => num(l.plan),
                              },
                              {
                                id: "stock",
                                label: "Свободно на складе",
                                render: (l) => num(freeStock(data, l.article)),
                              },
                              {
                                id: "reserved",
                                label: "Резерв",
                                render: (l) => num(l.reserved),
                              },
                              {
                                id: "print",
                                label: "Напечатано",
                                render: (l) => num(l.printed),
                              },
                              {
                                id: "cut",
                                label: "Порезано",
                                render: (l) => num(l.cut),
                              },
                              {
                                id: "packed",
                                label: "Упаковано",
                                render: (l) => num(l.packed),
                              },
                              {
                                id: "rest",
                                label: "Осталось упаковать",
                                render: (l) =>
                                  num(Math.max(0, l.plan - l.packed)),
                              },
                            ]}
                          />
                          <div className="panel-footer">
                            <small>
                              Резерв не увеличивает упакованное количество до
                              подтверждения комплектования.
                            </small>
                            <Button
                              onClick={() => {
                                update(reserveSupply(data, supply.id));
                                setToast(
                                  "Свободный товар закреплён за поставкой в приложении. Складская таблица не изменялась.",
                                );
                              }}
                            >
                              Зарезервировать свободный товар
                            </Button>
                          </div>
                        </section>
                        <div className="split">
                          <section className="panel">
                            <div className="panel-heading">
                              <h2>Связь с исходными заданиями</h2>
                            </div>
                            <div className="source-detail">
                              <Database size={24} />
                              <p>
                                {mode === "demo"
                                  ? "Связи показаны на примере."
                                  : "Автоматическая связь ещё не настроена."}
                                <small>
                                  Для реальных поставок нужна привязка к
                                  заданиям печати и сборки.
                                </small>
                              </p>
                            </div>
                            <Button kind="ghost" onClick={() => go("sources")}>
                              Открыть источники
                              <CaretRight size={17} />
                            </Button>
                          </section>
                          <section className="panel">
                            <div className="panel-heading">
                              <h2>Отгрузка и приёмка</h2>
                            </div>
                            <div className="shipment-stages">
                              <span>
                                <Package size={19} />
                                Упаковка
                              </span>
                              <span>
                                <Truck size={19} />
                                Отправка
                              </span>
                              <span>
                                <CheckCircle size={19} />
                                Приёмка
                              </span>
                            </div>
                            <Notice>
                              Отправку и приёмку показываем после получения
                              соответствующих данных.
                            </Notice>
                          </section>
                        </div>
                      </>
                    ) : (
                      <section className="panel">
                        <Empty title="Добавь первую поставку">
                          Укажи артикулы, количество и дату прибытия.
                        </Empty>
                        <Button kind="primary" onClick={startCreate}>
                          <Plus size={18} />
                          Добавить поставку
                        </Button>
                      </section>
                    )}
                  </div>
                </div>
              </>
            )}
          </>
        )}
        {page === "sources" && (
          <>
            <div className="source-grid">
              {cloudAuth.role === "owner" && !cloudAuth.localProduction && (
                <section className="panel source-card">
                  <h2>Фото макетов</h2>
                  <p>Лист «Все макеты» получает фото из справочника RITM Сборка.</p>
                  <div className="source-actions">
                    <Button disabled={layoutPhotoRefresh.busy} onClick={() => void refreshLayoutPhotos()}>
                      {layoutPhotoRefresh.busy ? "Обновляем фото…" : "Обновить фото макетов"}
                    </Button>
                  </div>
                  {layoutPhotoRefresh.message && <p role="status">{layoutPhotoRefresh.message}</p>}
                </section>
              )}
              {sources.map((s) => (
                <section className="panel source-card" key={s.id}>
                  <div className="source-card-title">
                    <span className="metric-icon">
                      <Database size={26} />
                    </span>
                    <Badge
                      tone={
                        s.id === "assembly"
                          ? assemblyLive.value
                            ? assemblyLive.error
                              ? "warning"
                              : "success"
                            : assemblyLive.error
                              ? "warning"
                              : "neutral"
                          : s.id === "printing"
                            ? live.value
                              ? live.error
                                ? "warning"
                                : "success"
                              : live.error
                                ? "warning"
                                : "neutral"
                            : s.state === "imported"
                              ? "success"
                              : "neutral"
                      }
                    >
                      {s.id === "assembly"
                        ? assemblyLive.value
                          ? assemblyLive.error
                            ? "Ошибка обновления"
                            : "Подключено"
                          : assemblyLive.loading
                            ? "Загружаю данные сборки…"
                            : assemblyLive.error
                              ? "Нет связи"
                              : "Ожидает подключения"
                        : s.id === "printing"
                          ? live.value
                            ? live.error
                              ? "Ошибка обновления"
                              : "Подключено"
                            : live.loading
                              ? "Подключаю…"
                              : live.error
                                ? "Нет связи"
                                : "Ожидает подключения"
                          : s.state === "imported"
                            ? "CSV загружен"
                            : "Не подключено"}
                    </Badge>
                  </div>
                  <h2>{s.id === "assembly" && assemblyOnly ? "Сборщики · RITM Сборка" :
                    s.id === "printing" && cloudAuth.localProduction ? "RITM Печать" : s.name}</h2>
                  <p>
                    {s.id === "assembly"
                      ? "Операции, количества и нормы по сотрудникам."
                      : s.id === "printing"
                        ? "Журнал выпуска · площадь и сотрудник по каждой записи о печати."
                        : "Готовый товар с разбивкой по ячейкам."}
                  </p>
                  {s.state === "imported" && s.id !== "printing" && (
                    <div className="source-facts">
                      <b>{num(s.rows || 0)} строк</b>
                      <small>
                        Загружено{" "}
                        {new Intl.DateTimeFormat("ru-RU", {
                          dateStyle: "short",
                          timeStyle: "short",
                          timeZone: "Europe/Moscow",
                        }).format(new Date(s.importedAt!))}
                      </small>
                    </div>
                  )}
                  {s.id === "assembly" && (
                    <div className="source-facts">
                      <b>
                        {assemblyLive.value
                          ? assemblyLive.value.rows.length +
                            " сборщиков · " +
                            num(
                              assemblyLive.value.rows.reduce(
                                (sum, row) => sum + row.total,
                                0,
                              ),
                            ) +
                            " шт."
                          : assemblyLive.loading
                            ? "Загружаю данные сборки…"
                            : "Ожидаю данных сборки"}
                      </b>
                      {assemblyLive.value && (
                        <small>
                          Последнее успешное чтение:{" "}
                          {new Intl.DateTimeFormat("ru-RU", {
                            dateStyle: "short",
                            timeStyle: "short",
                            timeZone: "Europe/Moscow",
                          }).format(
                            new Date(assemblyLive.value.updatedAt),
                          )}{" "}
                          (Москва)
                        </small>
                      )}
                    </div>
                  )}
                  {s.id === "assembly" && assemblyLive.error && (
                    <Notice tone="warning">{assemblyLive.error}</Notice>
                  )}{" "}
                  {s.id === "printing" && (
                    <div className="source-facts">
                      <b>
                        {live.value
                          ? `${live.value.sheets.length} ${cloudAuth.localProduction ? "заданий" : "листов"} · ${live.value.supplies.length} заказов · ${live.value.events.length} записей выпуска`
                          : live.loading
                            ? cloudAuth.localProduction ? "Загружаю задания…" : "Читаю таблицу…"
                            : cloudAuth.localProduction ? "Ожидаю данные Печати" : "Ожидаю чтения таблицы"}
                      </b>
                      {live.value && (
                        <small>
                          Последнее успешное чтение:{" "}
                          {new Intl.DateTimeFormat("ru-RU", {
                            dateStyle: "short",
                            timeStyle: "short",
                            timeZone: "Europe/Moscow",
                          }).format(new Date(live.value.updatedAt))}{" "}
                          (Москва)
                        </small>
                      )}
                    </div>
                  )}
                  {s.id === "printing" && live.error && (
                    <Notice tone="warning">{live.error}</Notice>
                  )}{" "}
                  {!cloudAuth.localProduction && s.id !== "printing" && (
                    <div className="source-url">
                      {s.url ? (
                        <a href={s.url} target="_blank" rel="noreferrer">
                          Открыть Google-таблицу
                          <ArrowSquareOut size={15} />
                        </a>
                      ) : (
                        <span>Ссылка не задана</span>
                      )}
                    </div>
                  )}
                  <div className="source-actions">
                    {s.id === "assembly" ? (
                      <>
                        {sourceLink("assembly")}
                        <Button
                          disabled={assemblyLive.loading}
                          onClick={() => void assemblyLive.reload(true)}
                        >
                          Обновить отчёт сборки
                        </Button>
                      </>
                    ) : s.id === "printing" ? (
                      <>
                        {sourceLink("printing")}
                        <Button
                          disabled={live.loading}
                          onClick={() => void live.reload(true)}
                        >
                          {cloudAuth.localProduction ? "Обновить данные печати" : "Обновить таблицу"}
                        </Button>
                      </>
                    ) : cloudAuth.localProduction ? sourceLink("stock") : (
                      <>
                        <Button
                          onClick={() => {
                            setSourceEdit(s.id);
                            setUrlDraft(s.url);
                            setImportError("");
                          }}
                        >
                          Настроить ссылку
                        </Button>
                        <Button kind="primary" onClick={() => openImport(s.id)}>
                          <UploadSimple size={17} />
                          Загрузить CSV
                        </Button>
                      </>
                    )}
                  </div>
                  {s.id === "printing" && !!live.value?.issues.length && (
                    <DataTable
                      rows={live.value.issues}
                      rowKey={(r) => `${r.source}:${r.row}:${r.message}`}
                      label="Записи для сверки"
                      columns={[
                        {
                          id: "source",
                          label: "Лист",
                          render: (r) => r.source,
                        },
                        { id: "row", label: "Строка", render: (r) => r.row },
                        {
                          id: "message",
                          label: "Причина",
                          render: (r) => r.message,
                        },
                      ]}
                    />
                  )}
                  {s.id !== "printing" && (
                    <button
                      className="text-button"
                      onClick={() => {
                        const fields = importFields[s.id];
                        const examples: Record<Kind, string[]> = {
                          assembly: [
                            "OP-001",
                            "Анна Иванова",
                            ANCHOR,
                            "ST0021.A7447",
                            "Упаковка",
                            "150",
                            "250",
                          ],
                          printing: [
                            "NY-001-Д1",
                            "Дмитрий",
                            ANCHOR,
                            "ST0021.A7447",
                            "200",
                            "18,6",
                            "Красное здание",
                          ],
                          stock: ["ST0021.A7447", "Б-01-03", "200", ANCHOR],
                        };
                        download(
                          `ritm-${s.id}-template.csv`,
                          fields.map((f) => f.label).join(";") +
                            "\n" +
                            examples[s.id].join(";"),
                        );
                      }}
                    >
                      Скачать пример CSV
                    </button>
                  )}
                </section>
              ))}
            </div>
            <section className="panel">
              <div className="panel-heading">
                <h2>Как подключаем реальные данные</h2>
              </div>
              <div className="connection-steps">
                <div>
                  <b>1</b>
                  <h3>Указываем источники</h3>
                  <p>Таблицы, листы и нужные столбцы.</p>
                </div>
                <div>
                  <b>2</b>
                  <h3>Проверяем расчёты</h3>
                  <p>
                    Коэффициент, площадь и количества сверяем с исходными
                    строками.
                  </p>
                </div>
                <div>
                  <b>3</b>
                  <h3>Включаем обновление</h3>
                  <p>Настраиваем чтение на сервере и сохранение истории.</p>
                </div>
              </div>
            </section>
            {!assemblyOnly && <Notice tone="warning">
              Сводные KPI из «FBO итого» и подробные операции нельзя складывать
              между собой. В этой версии CSV сборщиков содержит только исходные
              операции.
            </Notice>}
          </>
        )}
        </PageErrorBoundary>
      </main>
      <div className="toast-region" role="status" aria-live="polite">
        {toast && (
          <div className="toast">
            <CheckCircle size={21} />
            <span>{toast}</span>
            <button
              aria-label="Закрыть уведомление"
              onClick={() => setToast("")}
            >
              <X size={18} />
            </button>
          </div>
        )}
      </div>
      <Modal
        open={create}
        onClose={closeCreate}
        title={discard ? "Сохранить изменения?" : "Добавить поставку"}
        description={
          discard
            ? "В карточке есть несохранённые изменения."
            : "Карточка сохраняется в приложении. Задания в таблицы пока не направляются."
        }
      >
        {discard ? (
          <div className="modal-actions">
            <Button onClick={() => setDiscard(false)}>
              Продолжить заполнение
            </Button>
            <Button
              kind="danger"
              onClick={() => {
                setCreate(false);
                setDiscard(false);
              }}
            >
              Закрыть без сохранения
            </Button>
          </div>
        ) : (
          <form noValidate onSubmit={submitSupply}>
            <div className="form-grid">
              {(["name", "store", "destination", "owner"] as const).map(
                (key, i) => (
                  <Field
                    key={key}
                    label={
                      [
                        "Название",
                        "Магазин",
                        "Склад назначения",
                        "Ответственный",
                      ][i]
                    }
                    error={formErrors[key]}
                  >
                    <input
                      value={draft[key]}
                      aria-invalid={!!formErrors[key]}
                      onChange={(e) =>
                        setDraft({ ...draft, [key]: e.target.value })
                      }
                    />
                  </Field>
                ),
              )}
              <Field label="Маркетплейс">
                <select
                  value={draft.market}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      market: e.target.value as "Ozon" | "WB",
                    })
                  }
                >
                  <option>Ozon</option>
                  <option>WB</option>
                </select>
              </Field>
              <Field label="Дата прибытия" error={formErrors.arrival}>
                <input
                  type="date"
                  value={draft.arrival}
                  aria-invalid={!!formErrors.arrival}
                  onChange={(e) =>
                    setDraft({ ...draft, arrival: e.target.value })
                  }
                />
              </Field>
              <Field
                label="Срок готовности к отправке"
                error={formErrors.ready}
              >
                <input
                  type="date"
                  value={draft.ready}
                  aria-invalid={!!formErrors.ready}
                  onChange={(e) =>
                    setDraft({ ...draft, ready: e.target.value })
                  }
                />
              </Field>
            </div>
            <Field
              label="Артикулы и количества — по одной позиции на строку"
              error={formErrors.lines}
            >
              <textarea
                className="resize-none"
                rows={6}
                style={{ resize: "none" }}
                value={draft.lines}
                aria-invalid={!!formErrors.lines}
                placeholder={"ST0021.A7447; 500\nST0043.A2180; 300"}
                onChange={(e) => setDraft({ ...draft, lines: e.target.value })}
              />
            </Field>
            <div className="modal-actions">
              <Button type="button" onClick={closeCreate}>
                Отмена
              </Button>
              <Button type="submit" kind="primary">
                Добавить поставку
              </Button>
            </div>
          </form>
        )}
      </Modal>
      <Modal
        open={sourceEdit !== null}
        onClose={() => setSourceEdit(null)}
        title="Настроить источник"
        description="Сохраняем адрес для следующего этапа. Сама ссылка не предоставляет приложению доступ к таблице."
      >
        <form noValidate onSubmit={saveSource}>
          <Field label="Ссылка на Google-таблицу" error={importError}>
            <input
              type="url"
              value={urlDraft}
              aria-invalid={!!importError}
              onChange={(e) => setUrlDraft(e.target.value)}
              placeholder="https://docs.google.com/spreadsheets/d/…"
            />
          </Field>
          <div className="modal-actions">
            <Button type="button" onClick={() => setSourceEdit(null)}>
              Отмена
            </Button>
            <Button kind="primary" type="submit">
              Сохранить ссылку
            </Button>
          </div>
        </form>
      </Modal>
      <Modal
        open={importKind !== null}
        onClose={() => setImportKind(null)}
        title="Загрузить CSV"
        description="Проверим столбцы и строки до применения. Новый файл заменяет данные этого источника; демо-данные исключаются."
      >
        <div className="upload-box">
          <UploadSimple size={30} />
          <label className="button secondary">
            Выбрать CSV
            <input
              type="file"
              accept=".csv,text/csv"
              aria-label="Выбрать CSV"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void readFile(file);
              }}
            />
          </label>
          <small>UTF-8 · до 5 МБ · до 10 000 строк</small>
        </div>
        {fileName && (
          <p>
            <strong>{fileName}</strong> · {num(importRecords.length)} строк
          </p>
        )}
        {importKind && importRecords.length > 0 && (
          <>
            <h3>Сопоставление столбцов</h3>
            <div className="mapping-grid">
              {importFields[importKind].map((f) => (
                <Field key={f.key} label={f.label}>
                  <select
                    value={mapping[f.key] || ""}
                    onChange={(e) =>
                      setMapping({ ...mapping, [f.key]: e.target.value })
                    }
                  >
                    <option value="">Выбери столбец</option>
                    {Object.keys(importRecords[0]).map((h) => (
                      <option key={h}>{h}</option>
                    ))}
                  </select>
                </Field>
              ))}
            </div>
            <div className="preview-import">
              <h3>Первые строки</h3>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      {Object.keys(importRecords[0]).map((h) => (
                        <th key={h}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {importRecords.slice(0, 3).map((r, i) => (
                      <tr key={i}>
                        {Object.values(r).map((value, j) => (
                          <td key={j}>{value}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
        {importError && (
          <div className="notice warning" role="alert">
            <Warning size={20} />
            {importError}
          </div>
        )}
        <div className="modal-actions">
          <Button onClick={() => setImportKind(null)}>Отмена</Button>
          <Button
            kind="primary"
            disabled={!importRecords.length}
            onClick={commitImport}
          >
            Проверить и загрузить
          </Button>
        </div>
      </Modal>
      {busy && (
        <div className="busy-indicator">
          <Busy />
        </div>
      )}
      {cloudAuth.role === "owner" && <ManagerAccessPanel open={accessOpen} onClose={() => setAccessOpen(false)} />}
    </div>
  );
}

export function App() {
  const isMiniApp = new URLSearchParams(location.search).get("mini") === "1";
  return isMiniApp ? <TelegramMiniApp /> : <AppShell />;
}
