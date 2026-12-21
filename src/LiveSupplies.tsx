import {ProductionDeadlineFields} from './ProductionDeadlineFields';
import {inputInstant, moscowInput} from './productionForecastModel';
import {validateDeadlines} from '../shared/productionPlanning';
import { supplyPlanArea } from "../shared/supplyPlanArea.js";
import { SupplyAreaCards, SupplyPlans, type SupplyPlan, type SupplyPlanDetail } from "./SupplyPlans";
import { ShipmentBrowser } from "./ShipmentBrowser";
import { SupplyDirections } from './SupplyDirections';
import { combineDirectionJobs, resolveShipment, type DirectionJob } from './supplyDirectionData';
import {DepartmentMove} from "./DepartmentMove";
import {DepartmentMoveBatch} from './DepartmentMoveBatch';
import {type DepartmentMoveOperation,type DepartmentMoveRequest} from './departmentMoveRequest';
import { AssemblyOnlyItems } from "./AssemblyOnlyItems";
import { boxPositionKey, useBoxPositionRemoval } from "./BoxPositionRemoval";
import { startWriterStatusPolling } from "./writerStatusPolling";
import { recoverableSupply } from "./supplyAutoRecovery";
import { ArkadyAssistant, type ArkadyOperationReport, type ArkadyStart } from "./ArkadyAssistant";
import { ArkadyEntrance, preloadArkadyEntrance } from "./ArkadyEntrance";
import type { ArkadySupplyDraftInput } from "./ArkadySupplyDraft";
import type { ArkadyAttentionItem } from "./arkadyAttentionData";
import { checkArkadyDistribution, lookupArkadyCatalog, saveArkadyCatalog } from "./arkadyCatalogClient";
import { buildProductionGroups, productionStoreName } from "./productionData";
import { useCloudAuth } from "./CloudAuth";
import { localAssemblyUrl, localPrintingDepartmentUrls, localPrintingUrl } from "./localRitmLinks";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileSpreadsheet } from "lucide-react";
import { SupplyRoutingReview, needsSupplyRounding, type RoutingPreview, type RoundingDirection, type SupplyReviewFilter } from "./SupplyRoutingReview";
import { catalogRoutes, type CatalogRouteChange } from "./MissingCatalogRoute";
import { LayoutWorkflowCard } from "./LayoutWorkflow";
import "./supplyCreation.css";
import {
  ArrowLeft,
  ArrowSquareOut,
  CheckCircle,
  DownloadSimple,
  Package,
  Pencil,
  Plus,
  Printer,
  Scissors,
  Trash,
  Truck,
  UploadSimple,
  Warning,
} from "./icons";
import { num } from "./model";
import {
  ROLL_PRINTING_URL,
  type LiveOrder,
  type LivePrinting,
} from "./livePrinting";
import { supplyMarketplace } from "./liveSupplyMarketplace";
import { isUrgentSupplyName, urgentSuppliesFirst } from "./supplyPriority";
import { ShipmentHero } from "./ShipmentHero";
import { AssemblyTransfer } from "./AssemblyTransfer";
import { ProductionControls } from "./ProductionControls";
import type { BitrixTaskReminderDraft } from "./ProductionTaskReminder";
import { LockKeyhole, Clock3, Layers3, ChevronDown, Eye, EyeOff, MessageCircle } from "lucide-react";
import { supplyLockState, type SupplyLockRecord } from "./supplyLockState";
import {
  assemblyAreaTotal,
  assemblyPackingTotal,
  completeTotal,
  linkedAssemblyBoxSummary,
  observedTotal,
  plannedAreaTotal,
  formatPrintQuantity,
  rollCut,
  rollPrinted,
  supplyPrinted,
  supplyPrintRemaining,
  type AssemblyBoxLink,
} from "./liveSupplyProgress";
import { Button, DataTable, Empty, Field, Modal, Search } from "./ui";

type RecoverableMove = DepartmentMoveOperation & {shipmentName?: string};
function PendingMoveRecovery({onDone}:{onDone:(moves:DepartmentMoveRequest[])=>Promise<void>}) {
  const [moves,setMoves]=useState<RecoverableMove[]>([]);
  const [busy,setBusy]=useState('');
  const [message,setMessage]=useState('');
  const refresh=useCallback(async(signal?:AbortSignal)=>{
    const response=await fetch('/api/roll-supplies/operations?departmentMoves=1',{cache:'no-store',signal});
    const data=await response.json();
    if(!response.ok||!Array.isArray(data.moves))throw Error(data.message||'Не удалось загрузить незавершённые переносы.');
    setMoves(data.moves);
  },[]);
  useEffect(()=>{
    const controller=new AbortController();
    const load=()=>{void refresh(controller.signal).catch(e=>{if(!controller.signal.aborted)setMessage(e.message);});};
    load();
    window.addEventListener('focus',load);
    window.addEventListener('ritm:move-changed',load);
    window.addEventListener('ritm:catalog-changed',load);
    return ()=>{controller.abort();window.removeEventListener('focus',load);window.removeEventListener('ritm:move-changed',load);window.removeEventListener('ritm:catalog-changed',load);};
  },[refresh]);
  async function recover(move:RecoverableMove,action:'resume'|'cancel'){
    setBusy(move.id);setMessage('');
    try {
      const response=await fetch('/api/production-moves',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action,operationId:move.id})});
      const data=await response.json();
      if(!response.ok||!data.ok)throw Error(data.message||'Проверьте состояние переноса.');
      const op=data.operation;
      if(['verified','cancelled'].includes(op.status)){
        if(sessionStorage.getItem('ritm:pending-department-move')===move.id)sessionStorage.removeItem('ritm:pending-department-move');
        setMoves(current=>current.filter(item=>item.id!==move.id));
        setMessage(op.status==='cancelled'?'Перенос отменён. Артикул остался на исходном участке.':'Перенос подтверждён.');
        await onDone(op.status === 'verified' && Array.isArray(op.input?.items) ? op.input.items :
          op.status === 'verified' && op.input ? [op.input] : []);
      }else setMessage(op.message||'Сверка ещё не завершена.');
    }catch(e){setMessage(e instanceof Error?e.message:'Проверьте состояние переноса.');}
    finally{try{await refresh();}catch{/* Keep the last confirmed result. */}setBusy('');}
  }
  if(!moves.length&&!message)return null;
  return <div className="supply-write-confirmation" role="status">{moves.map(move=><div key={move.id}>
    <strong>{move.shipmentName} · {move.input?.article} · {move.input?.quantity} шт.</strong>
    <p>{move.message||'Перенос ожидает сверки.'}</p>
    <Button disabled={!!busy} onClick={()=>void recover(move,'resume')}>Продолжить перенос</Button>{' '}
    {move.steps?.destination==='pending'&&<Button disabled={!!busy} onClick={()=>void recover(move,'cancel')}>Отменить перенос</Button>}
  </div>)}{message&&<p>{message}</p>}</div>;
}
import {
  createSupplyWorkbook,
  createSupplyTemplate,
  formatSupplyLines,
  parseSupplyText,
  readSupplyFile,
  saveSupplyWorkbook,
  saveSupplyTemplate,
  type SupplyImportLine,
} from "./supplySpreadsheet";

type SupplySheet = LivePrinting["sheets"][number];
const arkadyPositionId = (order: LiveOrder) =>
  `arkady-position-${order.sourceId || "roll-printing"}-${order.sheetId}-${order.row}`;

type SheetSummary = {
  sheet: SupplySheet;
  orders: LiveOrder[];
  planned: number;
  plannedArea: number;
  areaKnown: boolean;
  areaObservedOrders: number;
  areaMissingOrders: number;
  printed: number | null;
  cut: number | null;
  cutObservedOrders: number;
  cutMissingOrders: number;
  remainingPrint: number | null;
};
type SupplyForRetirement = {
  planning?: import("../shared/productionPlanning").Deadlines;
  id: string;
  name: string;
  parts: { department: string; sheetId: number; documentId?: string }[];
};
type WriterState = {
  mode?: "cloud" | "local";
  assemblyV2Sync?:{pending:number;failed:number;lastDeliveredAt:number|null};
  available: boolean;
  reason: string | null;
  busy?: boolean;
  template?: { sheetId: number; name: string };
  registeredSheets?: { gid: number; name: string }[];
  sheetSync?: {
    status: string;
    checkedAt?: string | null;
    removed?: string[];
    renamed?: { from: string; to: string; gid: number }[];
    error?: string;
    refreshError?: string;
  };
  operations?: Operation[];
  production?: {
    available: boolean;
    busy: boolean;
    canDeleteSupply?: boolean;
    canRemoveItem?: boolean;
    operations: Operation[];
    supplies?: SupplyForRetirement[];
    importedSupplies?: SupplyForRetirement[];
    plans?: SupplyPlan[];
  } | null;
};
type Operation = {
  updatedAt?: string;
  mode?: "local";
  id: string;
  action:
    | "create"
    | "append"
    | "updateItem"
    | "removeItem"
    | "delete"
    | "deleteSupply"
    | "deletePart";
  status: string;
  name: string;
  shipmentId?: string;
  sheetId: number | null;
  rows: number;
  message: string | null;
  calculations?: { cell: string; error: string }[];
  spreadsheetUrl: string;
  steps?: {
    department: string;
    name: string;
    status: string;
    rows: number;
    message?: string | null;
    spreadsheetUrl: string;
  }[];
  skippedLines?: {
    article: string;
    quantity: number;
    machine: string;
    issue: string | null;
  }[];
  canCancelSkipped?: boolean;
  retryTarget?: { department: "roll" | "box"; sheetId: number } | null;
  department?: "roll" | "box" | null;
};
type SkippedCancellationLine = Pick<NonNullable<Operation["skippedLines"]>[number], "article" | "quantity">;
const supplyPositionKey = (order: LiveOrder) => `${order.sourceId}:${order.spreadsheetId}:${boxPositionKey(order)}`;
type Props = {
  live: LivePrinting | null;
  loading: boolean;
  error: string;
  onRefresh: () => Promise<void>;
  openArkadyWelcome?: boolean;
  onArkadyWelcomeOpened?: () => void;
};

const supplySheetKey = (sheet: SupplySheet) =>
  sheet.spreadsheetId ? `${sheet.sourceId}:${sheet.spreadsheetId}:${sheet.sheetId}` : `${sheet.sourceId}:${sheet.sheetId}`;

function buildSummaries(live: LivePrinting | null): SheetSummary[] {
  if (!live) return [];
  return live.sheets
    .filter((sheet) =>
      ["roll-printing", "box-printing"].includes(sheet.sourceId || ""),
    )
    .map((sheet) => {
      const orders = live.supplies.filter(
        (order) =>
          order.sheetId === sheet.sheetId &&
          (!order.sourceId || order.sourceId === sheet.sourceId) &&
          (!order.spreadsheetId || !sheet.spreadsheetId || order.spreadsheetId === sheet.spreadsheetId),
      );
      const cut = observedTotal(orders.map(rollCut));
      const area = plannedAreaTotal(orders);
      return {
        sheet,
        orders,
        planned: orders.reduce((sum, order) => sum + order.quantity, 0),
        plannedArea: area.total ?? 0,
        areaKnown: area.observed > 0 && area.missing === 0,
        areaObservedOrders: area.observed,
        areaMissingOrders: area.missing,
        printed: completeTotal(orders.map(supplyPrinted)),
        cut: cut.total,
        cutObservedOrders: cut.observed,
        cutMissingOrders: cut.missing,
        remainingPrint: completeTotal(orders.map(supplyPrintRemaining)),
      };
    });
}

function controlIdsForSummary(summary: SheetSummary, summaries: SheetSummary[], links: AssemblyBoxLink[], sheets: SupplySheet[]) {
  const box = linkedAssemblyBoxSummary(summary, summaries, links);
  const linkedIds = links.filter((link) => link.name === summary.sheet.name && (link.targetRollSheetId == null || link.targetRollSheetId === summary.sheet.sheetId)).map((link) => link.boxSheetId);
  const linkedSheets = sheets.filter((sheet) => sheet.sourceId === "box-printing" && linkedIds.includes(sheet.sheetId));
  return [...new Set([
    summary.sheet.assemblyShipmentId || (summary.sheet.sourceId === "roll-printing" ? `RITM-ROLL-${summary.sheet.sheetId}` : summary.sheet.sourceId === "box-printing" ? `RITM-BOX-${summary.sheet.sheetId}` : ""),
    ...summary.orders.map((order) => order.assemblyShipmentId || ""),
    ...(box?.orders || []).map((order) => order.assemblyShipmentId || ""),
    ...linkedSheets.map((sheet) => sheet.assemblyShipmentId || `RITM-BOX-${sheet.sheetId}`),
  ].filter(Boolean))];
}

function stagePercent(value: number | null | undefined, plan: number | null | undefined) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    typeof plan !== "number" ||
    !Number.isFinite(plan) ||
    plan <= 0
  )
    return null;
  return Math.max(0, (value / plan) * 100);
}

function stagePercentLabel(value: number | null, partial = false) {
  if (value === null) return "—";
  return partial ? `≥ ${num(Math.floor(value))}%` : `${num(Math.round(value))}%`;
}

function observedStageText(
  metric: { total: number | null; observed: number; missing: number },
  plan: number | null,
  positions: number,
) {
  const amount =
    metric.total === null
      ? "нет данных"
      : `${formatPrintQuantity(metric.total)}${plan === null ? "" : ` / ${num(plan)}`} шт.`;
  return metric.missing > 0
    ? `${amount} · данные по ${num(metric.observed)} из ${num(positions)} позиций`
    : amount;
}

function stageCheckedAt(value: string | null | undefined) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function StageMeter({
  value,
  plan,
  label,
  tone,
}: {
  value: number;
  plan: number;
  label: string;
  tone: "blue" | "orange" | "violet";
}) {
  const percent = stagePercent(value, plan);
  if (percent === null) return null;
  const overrunWidth =
    percent > 100
      ? Math.min(12, Math.max(4, (percent - 100) * 0.25))
      : 0;
  return (
    <div
      className={`live-supply-meter tone-${tone}${percent > 100 ? " is-over" : ""}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={plan}
      aria-valuenow={Math.min(value, plan)}
      aria-valuetext={`${formatPrintQuantity(percent)}% · ${formatPrintQuantity(value)} из ${num(plan)} шт.`}
    >
      <span style={{ width: `${Math.min(100, percent)}%` }} />
      {percent > 100 && (
        <i aria-hidden="true" style={{ width: `${overrunWidth}px` }} />
      )}
    </div>
  );
}

function LinkedBoxStageProgress({
  column,
  metric,
  plan,
  positions,
  tone,
  localProduction = false,
}: {
  column: "R" | "S";
  metric: { total: number | null; observed: number; missing: number };
  plan: number | null;
  positions: number;
  tone: "blue" | "orange";
  localProduction?: boolean;
}) {
  const percent = stagePercent(metric.total, plan);
  const stageName = column === "R" ? "Печать" : "Резка";
  return (
    <div className={`live-supply-linked-stage tone-${tone}`}>
      <div className="live-supply-linked-stage-head">
        <span className="live-supply-linked-stage-icon" aria-hidden="true">
          <Package size={13} />
        </span>
        <span className="live-supply-linked-stage-title">
          <strong>Бокс</strong>
          <small>{stageName}</small>
        </span>
        {localProduction ? column === "R" && (
          <a className="live-supply-source-pill" href={localPrintingDepartmentUrls.box} target="_blank" rel="noreferrer">
            Бокс <ArrowSquareOut size={13} />
          </a>
        ) : column === "S" && (
          <span className="live-supply-linked-stage-column" aria-label={`Столбец ${column}`}>
            {column}
          </span>
        )}
        {percent !== null && (
          <b className="live-supply-linked-stage-percent">
            {stagePercentLabel(percent, metric.missing > 0)}
          </b>
        )}
      </div>
      <div className="live-supply-linked-stage-quantity">
        <strong>
          {metric.total === null
            ? "Нет данных"
            : `${formatPrintQuantity(metric.total)}${plan === null ? "" : ` / ${num(plan)}`} шт.`}
        </strong>
        {metric.missing > 0 && (
          <small>
            Данные по {num(metric.observed)} из {num(positions)} позиций
          </small>
        )}
      </div>
      {metric.total !== null && plan !== null && percent !== null && (
        <StageMeter
          value={metric.total}
          plan={plan}
          label={`Готовность бокса · ${stageName.toLocaleLowerCase("ru-RU")}`}
          tone={tone}
        />
      )}
    </div>
  );
}

function StageRing({
  percent,
  partial = false,
}: {
  percent: number | null;
  partial?: boolean;
}) {
  return (
    <span className="sb-ring">
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <circle cx="32" cy="32" r="29" />
        <circle
          cx="32"
          cy="32"
          r="29"
          pathLength="100"
          strokeDasharray="100"
          strokeDashoffset={100 - Math.min(100, percent ?? 0)}
        />
      </svg>
      {stagePercentLabel(percent, partial)}
    </span>
  );
}

function SupplyOverviewStage({
  due,
  label,
  value,
  plan,
  partial = false,
  tone,
}: {
  due?: string | null;
  label: string;
  value: number | null;
  plan: number | null;
  partial?: boolean;
  tone: "blue" | "orange" | "violet";
}) {
  const percent = stagePercent(value, plan);
  const formatValue = tone === "blue" ? formatPrintQuantity : num;
  return (
    <div className={`supply-overview-stage tone-${tone}`}>
      <StageRing percent={percent} partial={partial} />
      {due &&
        Date.parse(due) < Date.now() &&
        !partial &&
        percent !== null &&
        percent < 100 && <span className="sb-delay">Срок прошёл</span>}
      <div className="supply-overview-stage-label">
        {tone === "blue" ? (
          <Printer size={17} />
        ) : tone === "orange" ? (
          <Scissors size={17} />
        ) : (
          <Package size={17} />
        )}
        <span>{label}</span>
      </div>
      <strong>
        {value === null
          ? "Нет данных"
          : `${partial ? "≥ " : ""}${formatValue(value)}${plan === null ? "" : ` / ${num(plan)}`} шт.`}
      </strong>
      {percent === null ? (
        <small>Нет подтверждённых данных</small>
      ) : (
        partial && <small>Данные неполные</small>
      )}
    </div>
  );
}

function supplyOperationStatus(operation: Operation, localProduction = false) {
  const isLocal = localProduction || operation.mode === "local";
  if (operation.status === "partial")
    return "Загрузка не завершена — требуется сверка или продолжение";
  if (operation.action === "updateItem" || operation.action === "removeItem") {
    const removing = operation.action === "removeItem";
    if (operation.status === "writing")
      return removing
        ? "Удаляю артикул из поставки"
        : "Обновляю количество артикула";
    if (operation.status === "checking") return "Проверяю изменение артикула";
    if (operation.status === "verified")
      return removing
        ? "Артикул удалён и проверен"
        : "Количество обновлено и проверено";
    if (operation.status === "uncertain")
      return "Результат изменения неизвестен — повтор запрещён";
    if (operation.status === "written_unverified")
      return "Изменение отправлено, проверка не завершена";
    if (operation.status === "failed")
      return removing ? "Артикул не удалён" : "Количество не изменено";
  }
  if (["delete", "deletePart", "deleteSupply"].includes(operation.action)) {
    if (isLocal) {
      if (operation.status === "writing") return "Переношу поставку в архив";
      if (operation.status === "verified") return "Поставка перенесена в архив";
    }
    if (operation.status === "writing")
      return operation.action === "deletePart"
        ? "Удаляю участок из поставки"
        : "Удаляю лист поставки";
    if (operation.status === "checking")
      return operation.action === "deletePart"
        ? "Проверяю удаление участка"
        : "Проверяю удаление листа";
    if (operation.status === "verified")
      return operation.action === "deletePart"
        ? "Участок удалён и проверен"
        : "Поставка и лист удалены";
    if (operation.status === "uncertain")
      return "Результат удаления неизвестен — повтор запрещён";
    if (operation.status === "written_unverified")
      return "Удаление отправлено, проверка не завершена";
    if (operation.status === "failed") return "Удаление не выполнено";
  }
  if (operation.status === "writing")
    return operation.action === "append"
      ? "Добавляю товары в начало списка"
      : isLocal ? "Создаю поставку" : "Создаю лист и записываю состав";
  if (operation.status === "verified")
    return operation.action === "append"
      ? "Товары добавлены в начало списка и проверены"
      : isLocal ? "Поставка создана" : "Лист создан и проверен";
  if (operation.status === "verified_with_calculation_errors")
    return "Состав записан; формулы требуют проверки";
  if (operation.status === "written_unverified")
    return "Записано, проверка не завершена";
  if (operation.status === "uncertain")
    return "Результат записи неизвестен — повтор запрещён";
  if (operation.status === "failed") return "Операция отклонена";
  if (operation.status === "checking") return "Проверяю запись и формулы";
  return isLocal ? "Сохраняю поставку в РИТМ" : "Записываю в Google Sheets";
}

async function readRollSupplyResponse(response: Response) {
  const isJson = response.headers
    .get("content-type")
    ?.toLocaleLowerCase("en-US")
    .includes("application/json");
  if (!isJson)
    throw new Error(
      "Этот экземпляр агента пока не подключён к управлению поставками. Данные доступны для просмотра; таблица не изменена.",
    );
  const value = await response.json();
  if (!response.ok || !value.ok)
    throw Object.assign(new Error(
      response.status === 401
        ? "Войдите в AI Center как владелец, чтобы управлять поставками."
        : value.reason ||
            value.message ||
            "Основной агент отклонил операцию с поставкой.",
    ), {code: value.error});
  return value;
}

function ExcelItemsField({
  value,
  onChange,
  error,
  fileName,
  onFile,
  importing,
  onTemplate,
  downloading,
  onExport,
  exporting,
  canExport,
  readOnly,
  split = false,
}: {
  value: string;
  onChange: (value: string) => void;
  error?: string;
  fileName: string;
  onFile: (file: File | null) => void;
  importing: boolean;
  onTemplate: () => void;
  downloading: boolean;
  onExport: () => void;
  exporting: boolean;
  canExport: boolean;
  readOnly: boolean;
  split?: boolean;
}) {
  const fileDisabled = importing || exporting || downloading || readOnly;
  const upload = (
    <label className={`button secondary supply-file-picker${fileDisabled ? " disabled" : ""}`}>
      <UploadSimple size={17} aria-hidden="true" />
      {importing ? "Читаю Excel…" : "Загрузить Excel"}
      <input
        aria-label="Загрузить Excel со списком товаров"
        type="file"
        accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        disabled={fileDisabled}
        onChange={(event) => {
          onFile(event.currentTarget.files?.[0] || null);
          event.currentTarget.value = "";
        }}
      />
    </label>
  );
  const download = (
    <Button type="button" kind={split ? "ghost" : "secondary"} disabled={fileDisabled} onClick={onTemplate}>
      <DownloadSimple size={16} aria-hidden="true" />
      {downloading ? "Готовлю шаблон…" : "Скачать шаблон"}
    </Button>
  );
  const exportList = (
    <Button type="button" kind={split ? "ghost" : "secondary"} disabled={fileDisabled || !canExport} onClick={onExport}>
      <DownloadSimple size={16} aria-hidden="true" />
      {exporting ? "Готовлю Excel…" : "Выгрузить список"}
    </Button>
  );
  const fileHelp = <small className="supply-file-help">.xlsx · до 2 МБ · до 500 товаров</small>;
  const loadedFile = fileName && (
    <div className="supply-file-name" role="status">
      {split ? <FileSpreadsheet size={17} aria-hidden="true" /> : <CheckCircle size={16} aria-hidden="true" />}
      <span>{fileName}</span>
    </div>
  );
  const editor = (
    <textarea
      id="supply-items"
      className="resize-none"
      rows={5}
      style={{ resize: "none" }}
      value={value}
      aria-invalid={!!error}
      aria-describedby={error ? "supply-items-note supply-items-error" : "supply-items-note"}
      readOnly={readOnly}
      placeholder={"ST0021.A7447; 500\nST0043.A2180; 300"}
      onChange={(event) => onChange(event.target.value)}
    />
  );
  const errorMessage = error && (
    <small id="supply-items-error" className="error-text" role="alert">{error}</small>
  );

  if (split) return (
    <section className="supply-create-composition" aria-label="Состав поставки">
      <h3>Состав поставки</h3>
      <div className="supply-create-items">
        <div className="supply-create-upload">
          {upload}
          {loadedFile}
          {fileHelp}
          {download}
        </div>
        <div className="supply-create-editor">
          <div className="supply-create-editor-heading">
            <label htmlFor="supply-items">Артикулы и количество</label>
            {exportList}
          </div>
          {editor}
          <small id="supply-items-note" className="supply-items-note">Один товар на строку в формате «артикул; количество».</small>
          {errorMessage}
        </div>
      </div>
    </section>
  );

  return (
    <div className="field">
      <label htmlFor="supply-items">Артикулы и количество · одна строка на товар</label>
      <div className="supply-items-editor">
        <div className="supply-items-tools">{upload}{exportList}{download}{fileHelp}</div>
        {loadedFile}
        {editor}
        <small id="supply-items-note" className="supply-items-note">
          Можно загрузить Excel или вставить строки в поле. Перед записью проверьте состав.
        </small>
      </div>
      {errorMessage}
    </div>
  );
}

export function LiveSuppliesWorkspace({
  live,
  loading,
  error,
  onRefresh,
  openArkadyWelcome,
  onArkadyWelcomeOpened,
}: Props) {
  const auth = useCloudAuth();
  const canReviewAttention = auth.role === "owner" || auth.role === "manager";
  const [supplyView, setSupplyView] = useState<"directions" | "jobs" | "plan">("directions");
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null);
  const [editingPlan, setEditingPlan] = useState<SupplyPlanDetail | null>(null);
  const [planNotice, setPlanNotice] = useState("");
  const [launchReceipt, setLaunchReceipt] = useState<{ id: string; name: string; delivered: boolean } | null>(null);
  const [arkadyStart, setArkadyStart] = useState<ArkadyStart | null>(null);
  const [arkadyLaunch, setArkadyLaunch] = useState<{ start: ArkadyStart; jobId?: string } | null>(null);
  const arkadyOpen = arkadyStart !== null;
  useEffect(() => {
    if (canReviewAttention) preloadArkadyEntrance();
  }, [canReviewAttention]);
  useEffect(() => {
    if (!openArkadyWelcome || !canReviewAttention) return;
    setArkadyLaunch({ start: { panel: "welcome" } });
    onArkadyWelcomeOpened?.();
  }, [openArkadyWelcome, canReviewAttention, onArkadyWelcomeOpened]);
  const [arkadyTaskDraft, setArkadyTaskDraft] = useState<{
    sheetKey: string; note: string; article?: string; title?: string;
    startReminder?: boolean; reminderCheck?: BitrixTaskReminderDraft["check"];
  } | null>(null);
  const [arkadyPosition, setArkadyPosition] = useState<LiveOrder | null>(null);
  const [writer, setWriter] = useState<WriterState | null>(null);
  const writerRequest = useRef(0);
  const isLocal = auth.localProduction || writer?.mode === "local";
  const describeSupplyOperation = useCallback((operation: Operation) => supplyOperationStatus(operation, isLocal), [isLocal]);
  const assemblyControlsAvailable = !!writer && !isLocal;
  const [browserKey,setBrowserKey]=useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(() => new URLSearchParams(location.search).get("supplySheet"));
  const [search, setSearch] = useState("");
  const [onlyMissingArea, setOnlyMissingArea] = useState(false);
  const [articleSearch, setArticleSearch] = useState("");
  const [boxSearch, setBoxSearch] = useState("");
  const [verifiedSourceChanges, setVerifiedSourceChanges] = useState<Set<string>>(() => new Set());
  const [boxRemovalNotice, setBoxRemovalNotice] = useState("");
  const [dialog, setDialog] = useState<"create" | "append" | null>(null);
  const [appendTarget, setAppendTarget] = useState<{
    name: string;
    sheetId: number;
    department: "roll" | "box";
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{
    name: string;
    sheetId: number;
    department: "roll" | "box";
    linked: boolean;
    wholeShipmentId?: string;
    departments?: string[];
  } | null>(null);
  const [tabVisibility, setTabVisibility] = useState<{ key: string; hidden: boolean; available: boolean } | null>(null);
  const [visibilityDialog, setVisibilityDialog] = useState(false);
  const [visibilityBusy, setVisibilityBusy] = useState(false);
  const [visibilityError, setVisibilityError] = useState("");
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const [itemTarget, setItemTarget] = useState<{
    action: "updateItem" | "removeItem";
    order: LiveOrder;
  } | null>(null);
  const [itemQuantity, setItemQuantity] = useState("");
  const [itemFormError, setItemFormError] = useState("");
  const [name, setName] = useState("");
  const [productionReadyAt,setProductionReadyAt] = useState("");
  const [packingAt,setPackingAt] = useState("");
  const [shippingAt,setShippingAt] = useState("");
  const [lockAfterCreate, setLockAfterCreate] = useState(false);
  const lockNewSupply = assemblyControlsAvailable && lockAfterCreate;
  const [supplyPriority, setSupplyPriority] = useState<"normal" | "urgent">("normal");
  const [itemsText, setItemsText] = useState("");
  const [fileName, setFileName] = useState("");
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [assemblyBoxLinks, setAssemblyBoxLinks] = useState<AssemblyBoxLink[]>(
    [],
  );
  const [listLocks, setListLocks] = useState<SupplyLockRecord[] | null>(null);
  const listLocksRef = useRef<SupplyLockRecord[] | null>(null);
  const lockReadSequence = useRef(0);
  const refreshListLocks = useCallback(async () => {
    if (isLocal) return;
    const sequence = ++lockReadSequence.current;
    try {
      const response = await fetch("/api/shipment-locks", {cache: "no-store", credentials: "same-origin"});
      const result = await response.json();
      if (!response.ok || !result.ok || !Array.isArray(result.locks) || result.locks.some((item: SupplyLockRecord) => !item || typeof item.shipmentId !== "string" || typeof item.locked !== "boolean" || typeof item.pending !== "boolean" || !["locking", "locked", "unlocking", "unlocked"].includes(item.status))) throw new Error("Статус сборки недоступен");
      if (sequence === lockReadSequence.current) { listLocksRef.current = result.locks; setListLocks(result.locks); }
    } catch {
      if (sequence === lockReadSequence.current) { listLocksRef.current = null; setListLocks(null); }
    }
  }, [isLocal]);
  const updateListLocks = useCallback((locks: SupplyLockRecord[]) => {
    if (!listLocksRef.current) return;
    ++lockReadSequence.current;
    const merged = [...listLocksRef.current.filter((item) => !locks.some((lock) => lock.shipmentId === item.shipmentId)), ...locks];
    listLocksRef.current = merged;
    setListLocks(merged);
  }, []);
  useEffect(() => {
    if (isLocal) return;
    void refreshListLocks();
    const onFocus = () => { if (document.visibilityState === "visible") void refreshListLocks(); };
    const timer = window.setInterval(onFocus, 60000);
    window.addEventListener("focus", onFocus);
    return () => { ++lockReadSequence.current; window.clearInterval(timer); window.removeEventListener("focus", onFocus); };
  }, [isLocal, refreshListLocks]);
  const [routingPreview, setRoutingPreview] = useState<RoutingPreview | null>(
    null,
  );
  const [reviewSelection, setReviewSelection] = useState<{ previewId: string; filter: SupplyReviewFilter }>();
  const supplyDialogBody = useRef<HTMLDivElement>(null);
  const [recoveryError, setRecoveryError] = useState("");
  const [skippedCancellation, setSkippedCancellation] = useState<{
    operationId: string;
    name: string;
    lines: SkippedCancellationLine[];
  } | null>(null);
  const [skippedCancellationError, setSkippedCancellationError] = useState("");
  const [skippedCancellationNotice, setSkippedCancellationNotice] = useState("");
  const operationId = useRef("");
  const autoRecovery = useRef(new Map<string, number>());
  const autoRecovering = useRef(false);
  const routingInputKey = JSON.stringify([dialog, name, itemsText, appendTarget, dialog === "create" && productionReadyAt, dialog === "create" && packingAt, dialog === "create" && shippingAt, dialog === "create" && lockNewSupply, dialog === "create" && supplyPriority]);
  const summaries = useMemo(() => buildSummaries(live && verifiedSourceChanges.size ? {
    ...live, supplies: live.supplies.filter(order => !verifiedSourceChanges.has(supplyPositionKey(order))),
  } : live), [live, verifiedSourceChanges]);
  useEffect(() => {
    if (!live || live.stale || live.refreshFailed || live.refreshInProgress) return;
    setVerifiedSourceChanges(previous => {
      if (!previous.size) return previous;
      const existing = new Set(live.supplies.map(supplyPositionKey));
      const retained = new Set([...previous].filter(key => existing.has(key)));
      return retained.size === previous.size ? previous : retained;
    });
  }, [live]);
  const effectiveBoxLinks = useMemo(() => {
    const links = [...assemblyBoxLinks];
    for (const supply of writer?.production?.supplies || []) {
      const rolls = supply.parts.filter((part) => part.department === "roll");
      const boxes = supply.parts.filter((part) => part.department === "box");
      if (rolls.length !== 1 || boxes.length !== 1) continue;
      const roll = summaries.find((item) => item.sheet.sourceId === "roll-printing" && item.sheet.sheetId === rolls[0].sheetId);
      const box = summaries.find((item) => item.sheet.sourceId === "box-printing" && item.sheet.sheetId === boxes[0].sheetId);
      if (!roll || !box) continue;
      const existing = links.findIndex((link) => link.boxSheetId === box.sheet.sheetId && link.name === roll.sheet.name && (link.targetRollSheetId === null || link.targetRollSheetId === roll.sheet.sheetId));
      if (existing >= 0) {
        if (supply.id.startsWith('RITM-ROLL-')) {
          links[existing] = {...links[existing],targetRollSheetId:roll.sheet.sheetId,boxRows:box.orders.length,boxQuantity:box.orders.reduce((sum,order)=>sum+order.quantity,0),positionKeys:undefined};
        }
        if (links[existing].targetRollSheetId === null) links[existing] = { ...links[existing], targetRollSheetId: roll.sheet.sheetId };
        continue;
      }
      links.push({ name: roll.sheet.name, boxSheetId: box.sheet.sheetId, targetRollSheetId: roll.sheet.sheetId, boxRows: box.orders.length, boxQuantity: box.orders.reduce((sum, order) => sum + order.quantity, 0) });
    }
    return links;
  }, [assemblyBoxLinks, summaries, writer?.production?.supplies]);
  const refreshAssemblyBoxLinks = useCallback(async () => {
    if (isLocal) return;
    try {
      const response = await fetch("/api/assembly-transfers/links", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!response.ok) return;
      const value = await response.json();
      if (value.ok && Array.isArray(value.links))
        setAssemblyBoxLinks(value.links);
    } catch {
      // Assembly transfer status is optional and does not block supply data.
    }
  }, [isLocal]);
  const refreshSupplyData = useCallback(async () => {
    await Promise.all([onRefresh(), refreshAssemblyBoxLinks(), refreshListLocks()]);
  }, [onRefresh, refreshAssemblyBoxLinks, refreshListLocks]);
  const confirmMoves = async (moves: DepartmentMoveRequest[]) => {
    if (moves.length) {
      const keys = (live?.supplies || []).filter(order => moves.some(move =>
        order.uid === move.uid && order.article === move.article && order.quantity === move.quantity &&
        order.sourceId === `${move.sourceDepartment || "box"}-printing`)).map(supplyPositionKey);
      setVerifiedSourceChanges(previous => new Set([...previous, ...keys]));
      setBoxRemovalNotice("Перенос подтверждён. Состав «RITM Сборка» обновляется.");
    }
    void refreshSupplyData().catch(() => {});
  };
  const boxRemoval = useBoxPositionRemoval(key => {
    setVerifiedSourceChanges(previous => new Set([...previous, `box-printing:${key}`]));
    setBoxRemovalNotice("Артикул удалён из таблицы бокса. Состав «RITM Сборка» обновляется.");
    void Promise.all([onRefresh(), refreshAssemblyBoxLinks()]).catch(() => {});
  });
  useEffect(() => {
    void refreshAssemblyBoxLinks();
  }, [refreshAssemblyBoxLinks]);
  const productionNotices = (writer?.production?.operations || []).filter(
    (item) =>
      item.status !== "verified" ||
      (!!item.skippedLines?.length &&
        !!writer?.production?.supplies?.some(
          (supply) =>
            supply.name.trim().toLocaleLowerCase("ru-RU") ===
            item.name.trim().toLocaleLowerCase("ru-RU"),
        )),
  );
  const linkedBoxSheetIds = new Set(
    effectiveBoxLinks
      .filter((link) => link.targetRollSheetId !== null)
      .map((link) => link.boxSheetId),
  );
  const directionJobs = useMemo<DirectionJob[]>(() => {
    const linked = new Set(
      effectiveBoxLinks
        .filter((link) => link.targetRollSheetId !== null)
        .map((link) => link.boxSheetId),
    );
    return summaries
      .filter(
        (summary) =>
          summary.sheet.sourceId !== "box-printing" ||
          !linked.has(summary.sheet.sheetId),
      )
      .map((summary) => {
        const box = linkedAssemblyBoxSummary(
          summary,
          summaries,
          effectiveBoxLinks,
        );
        return {
          id: isLocal ? supplySheetKey(summary.sheet) : `${summary.sheet.sourceId}:${summary.sheet.sheetId}`,
          name: summary.sheet.name,
          orders: [...summary.orders, ...(box?.orders || [])],
          missingPositions: box?.missingPositions || 0,
          lock: supplyLockState(
            controlIdsForSummary(
              summary,
              summaries,
              effectiveBoxLinks,
              live?.sheets || [],
            ),
            listLocks,
          ),
        };
      });
  }, [summaries, effectiveBoxLinks, listLocks, live?.sheets, isLocal]);
  const unifiedJobs = useMemo(() => isLocal ? combineDirectionJobs(directionJobs) : directionJobs,[directionJobs,isLocal]);
  // Direct links can point to either half of a joined shipment. Never fall back to another card.
  const selectedJob = useMemo(
    () => isLocal ? resolveShipment(unifiedJobs, selectedId) : undefined,
    [selectedId, unifiedJobs, isLocal],
  );
  const visible = urgentSuppliesFirst(summaries.filter((summary) => {
    if (
      summary.sheet.sourceId === "box-printing" &&
      linkedBoxSheetIds.has(summary.sheet.sheetId)
    )
      return false;
    const box = linkedAssemblyBoxSummary(summary, summaries, effectiveBoxLinks);
    return (
      summary.sheet.name +
      " " +
      summary.orders.map((line) => line.article).join(" ") +
      " " +
      (box?.orders || []).map((line) => line.article).join(" ")
    )
      .toLocaleLowerCase("ru-RU")
      .includes(search.trim().toLocaleLowerCase("ru-RU"));
  }), summary => isUrgentSupplyName(summary.sheet.name));
  const selected = isLocal && selectedId
    ? summaries.find(summary=>supplySheetKey(summary.sheet)===selectedJob?.id) ?? null
    : visible.find(summary => supplySheetKey(summary.sheet) === selectedId) ||
    visible.find(
      (summary) =>
        `${summary.sheet.sourceId}:${summary.sheet.sheetId}` === selectedId,
    ) ||
    visible[0] ||
    null;
  const pairedOrders = selected?.sheet.sourceId === "roll-printing"
    ? selectedJob?.orders.filter(o=>o.sourceId==="box-printing") : undefined;
  const selectedBox = selected
    ? linkedAssemblyBoxSummary(selected, summaries, effectiveBoxLinks) ??
      (pairedOrders?.length ? {orders:pairedOrders,positions:pairedOrders.length,missingPositions:0,
        quantity:pairedOrders.reduce((sum,o)=>sum+o.quantity,0)} : null)
    : null;
  const selectedBoxPrintedProgress = selectedBox
    ? observedTotal([
        ...selectedBox.orders.map(supplyPrinted),
        ...Array.from({ length: selectedBox.missingPositions }, () => null),
      ])
    : null;
  const selectedBoxCutProgress = selectedBox
    ? observedTotal([
        ...selectedBox.orders.map(rollCut),
        ...Array.from({ length: selectedBox.missingPositions }, () => null),
      ])
    : null;
  const selectedAssemblyPositions = selected
    ? selected.orders.length + (selectedBox?.positions || 0)
    : 0;
  const selectedAssemblyPlan = selected
    ? selectedBox
      ? selectedBox.quantity === null
        ? null
        : selected.planned + selectedBox.quantity
      : selected.planned
    : null;
  const selectedAssemblyOrders = selected
    ? [...selected.orders, ...(selectedBox?.orders || [])]
    : [];
  const selectedControlShipmentIds = selected ? controlIdsForSummary(selected, summaries, effectiveBoxLinks, live?.sheets || []) : [];
  const selectedAssemblyArea = selectedBox
    ? assemblyAreaTotal(selectedAssemblyOrders, selectedBox.missingPositions)
    : selected
      ? {
          total: selected.areaObservedOrders ? selected.plannedArea : null,
          observed: selected.areaObservedOrders,
          missing: selected.areaMissingOrders,
        }
      : { total: null, observed: 0, missing: 0 };
  const selectedAssemblyPacking = assemblyPackingTotal(
    selectedAssemblyOrders,
    selectedBox?.missingPositions,
  );
  const packingTotal = live?.packing?.status === "unavailable" ? null : selectedAssemblyPacking.total;
  const packingPartial = selectedAssemblyPacking.missing > 0 ||
    selectedAssemblyPacking.known < selectedAssemblyPacking.observed;
  const packingRecorded = selectedAssemblyPacking.recorded;
  const packedOverPlan = packingTotal !== null && packingRecorded !== null ? packingRecorded - packingTotal : 0;
  const printPercent = selected
    ? stagePercent(selected.printed, selected.planned)
    : null;
  const cutPercent = selected ? stagePercent(selected.cut, selected.planned) : null;
  const packingPercent = stagePercent(packingTotal, selectedAssemblyPlan);
  const packingCheckedAt = stageCheckedAt(live?.packing?.checkedAt);
  useEffect(() => {
    setOnlyMissingArea(false);
    setArticleSearch("");
    setBoxSearch("");
    setArkadyPosition(null);
  }, [selected?.sheet.sourceId, selected?.sheet.sheetId]);
  const activeBoxOrders = useMemo(() => selectedBox?.orders || [], [selectedBox]);
  const boxOrders = useMemo(() => activeBoxOrders.filter(
    order => order.article.toUpperCase().includes(boxSearch.trim().toUpperCase()),
  ), [activeBoxOrders, boxSearch]);
  const selectedOrders = useMemo(
    () => (selected?.orders || []).filter(order =>
      !onlyMissingArea || order.areaKnown === false),
    [selected, onlyMissingArea],
  );
  const visibleOrders = useMemo(() => selectedOrders.filter(
    order => order.article.toUpperCase().includes(articleSearch.trim().toUpperCase()),
  ), [selectedOrders, articleSearch]);
  useEffect(() => {
    if (arkadyOpen || !arkadyPosition || supplyView !== "jobs" && !isLocal) return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(arkadyPositionId(arkadyPosition));
      if (!target) return;
      for(let details=target.closest("details");details;details=details.parentElement?.closest("details")??null)details.open=true;
      target.scrollIntoView({ block: "center", behavior: "instant" });
      target.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [arkadyOpen, arkadyPosition, supplyView, isLocal, visibleOrders.length, boxOrders.length]);

  function revealArkadyOrder(order: LiveOrder) {
    setOnlyMissingArea(false);
    const inBoxSection = activeBoxOrders.some(line => arkadyPositionId(line) === arkadyPositionId(order));
    if (inBoxSection) setBoxSearch(order.article);
    else setArticleSearch(order.article);
    setArkadyPosition(order);
    setArkadyStart(null);
  }
  const snapshotAtMs = live ? Date.parse(live.snapshotAt || live.updatedAt) : NaN;
  const hasFreshSnapshot =
    Number.isFinite(snapshotAtMs) &&
    Date.now() - snapshotAtMs < 5 * 60 * 1000;
  const pendingProduction = writer?.production?.operations?.find(
    item => !["verified", "cancelled"].includes(item.status),
  );
  async function readArkadyOperation(id?: string) {
    if (!id && !selected) return null;
    const response = await fetch("/api/roll-supplies/status", {cache: "no-store", signal: AbortSignal.timeout(15000)});
    const current: WriterState = await readRollSupplyResponse(response);
    setWriter(current);
    const names = new Set([selected?.sheet.name, ...selectedAssemblyOrders.map(order => order.sheetName)]);
    const scoped = current.production?.operations || [];
    const operations = [...(current.production?.operations || []), ...(current.operations || [])]
      .filter(item => names.has(item.name) || item.steps?.some(step => names.has(step.name)))
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    const item = id ? scoped.find(entry => entry.id === id)
      : operations.find(entry => !["verified", "verified_with_calculation_errors", "cancelled", "failed"].includes(entry.status)) || operations[0];
    if (!item) return null;
    return {
      id: item.id,
      title: item.name,
      status: describeSupplyOperation(item),
      detail: item.message || undefined,
      canResume: !!current.production?.available && scoped.some(entry => entry.id === item.id) && !busy && !autoRecovering.current &&
        recoverableSupply(item, current.busy, autoRecovery.current.get(item.id) || 0),
    } satisfies ArkadyOperationReport;
  }

  async function resumeArkadyOperation(id: string): Promise<ArkadyOperationReport> {
    const current = await readArkadyOperation(id);
    if (current?.id !== id || !current.canResume)
      throw new Error("Состояние операции изменилось. Проверьте его ещё раз.");
    setBusy(true);
    try {
      const response = await fetch("/api/roll-supplies", {
        method: "POST", credentials: "same-origin", headers: {"content-type": "application/json"},
        body: JSON.stringify({action: "resume", operationId: id, explicitWriteApproval: true}),
        signal: AbortSignal.timeout(240000),
      });
      const result: Operation = (await readRollSupplyResponse(response)).operation;
      if (result?.id !== id) throw new Error("Сверьте сохранённый запрос через проверку состояния.");
      if (result.status === "verified") void onRefresh();
      return {id, title: result.name, status: describeSupplyOperation(result), detail: result.message || undefined};
    } finally {
      setBusy(false);
      void reloadWriter();
    }
  }

  async function checkArkadyAssemblySync(signal: AbortSignal) {
    const response = await fetch("/api/roll-supplies/status", {
      cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    const current: WriterState = await readRollSupplyResponse(response);
    if (!current.assemblyV2Sync) throw new Error("Состояние доставки в РИТМ Сборку не подтверждено.");
    setWriter(current);
    return current.assemblyV2Sync.pending
      ? `Статус обновлён. В очереди: ${num(current.assemblyV2Sync.pending)}.`
      : "Очередь доставки в РИТМ Сборку пуста.";
  }
  const canWrite =
    // Allow writes against a recently verified snapshot while its background
    // refresh is running. Supply creation still performs its own fresh catalog,
    // template, ID and readback preflights on the server.
    hasFreshSnapshot &&
    !!writer?.available &&
    !!live &&
    !live.stale &&
    live.quality?.status !== "partial" &&
    !error &&
    (!loading || hasFreshSnapshot) &&
    !busy &&
    !writer.busy &&
    !pendingProduction &&
    !boxRemoval.pending;
  const canCancelSkipped = canReviewAttention && !!writer?.production &&
    !busy && !writer.busy && !writer.production.busy;
  const skippedCancellationCurrent = skippedCancellation &&
    writer?.production?.operations.some(item =>
      item.id === skippedCancellation.operationId && item.status === "verified" && item.canCancelSkipped === true &&
      skippedCancellation.lines.every(target => item.skippedLines?.some(line =>
        line.article === target.article && line.quantity === target.quantity)),
    );
  const writeBlockedReason = !writer?.available
    ? writer?.reason || "Проверьте доступ к управлению поставками"
    : boxRemoval.pending
      ? "Сначала завершите проверку удаления артикула"
      : !live || live.stale || !hasFreshSnapshot
      ? "Сначала дождитесь свежей загрузки источника"
      : live.quality?.status === "partial"
        ? "В обновлённых данных есть строки с ошибками; проверьте журнал"
        : busy
          ? "Проверяем и сохраняем поставку"
          : writer.busy
          ? "Другая операция завершается. Проверяем готовность записи…"
          : pendingProduction
          ? "Предыдущая операция требует проверки. Откройте её состояние ниже."
          : error || (loading && !hasFreshSnapshot)
          ? "Дождитесь завершения обновления"
          : undefined;
  // Transfer validates both sheets, quantities and work against live sources
  // under the server lease; a refreshing dashboard must not block it.
  const canMove = !!writer?.available && !!live && !busy && !pendingProduction;
  const moveBlockedReason = !writer?.available ? writer?.reason || 'Нет доступа к управлению поставками' : !live ? 'Дождитесь загрузки поставки' : busy ? 'Сохраняем операцию' : pendingProduction ? 'Предыдущая операция поставки требует проверки' : undefined;
  const selectedDepartment =
    selected?.sheet.sourceId === "box-printing" ? "box" : "roll";
  const selectedManagedSupply =
    selected &&
    writer?.production?.supplies?.find((s) =>
      s.parts.some(
        (p) =>
          p.department === selectedDepartment &&
          p.sheetId === selected.sheet.sheetId && (!isLocal || p.documentId === selected.sheet.spreadsheetId),
      ),
    );
  const selectedProductionPart = !!selectedManagedSupply;
  const selectedRetirableSupply = isLocal && selected
    ? [...(writer?.production?.supplies || []), ...(writer?.production?.importedSupplies || [])].find(supply =>
      supply.parts.some(part => part.department === selectedDepartment && part.sheetId === selected.sheet.sheetId &&
        part.documentId === selected.sheet.spreadsheetId))
    : selectedManagedSupply;
  const tabName = selected?.sheet.name;
  const tabId = selected?.sheet.sheetId;
  const tabSource = selected?.sheet.sourceId;
  const visibilityKey = JSON.stringify([tabSource, tabId, tabName]);
  useEffect(() => {
    setVisibilityDialog(false);
    setVisibilityError("");
    if (isLocal || !tabName || tabId === undefined || !["roll-printing", "box-printing"].includes(tabSource || "") ||
        tabId === writer?.template?.sheetId) return;
    const abort = new AbortController();
    const query = new URLSearchParams({ department: selectedDepartment, sheetId: String(tabId), name: tabName });
    void fetch("/api/production-tabs?" + query, {cache:"no-store",signal:abort.signal})
      .then(response => readRollSupplyResponse(response))
      .then(data => setTabVisibility({ key: visibilityKey, hidden: data.hidden === true, available: data.available === true }))
      .catch(() => {});
    return () => abort.abort();
  }, [isLocal, visibilityKey, tabName, tabId, tabSource, selectedDepartment, writer?.template?.sheetId]);
  const visibility = tabVisibility?.key === visibilityKey ? tabVisibility : null;
  const changeTabVisibility = async () => {
    if (!visibility || tabId === undefined || !tabName || visibilityBusy) return;
    setVisibilityBusy(true);
    setVisibilityError("");
    try {
      const result = await readRollSupplyResponse(await fetch("/api/production-tabs", {
        method:"POST", credentials:"same-origin", headers:{"content-type":"application/json"},
        body:JSON.stringify({department:selectedDepartment,sheetId:tabId,name:tabName,hidden:!visibility.hidden}),
        signal:AbortSignal.timeout(45000),
      }));
      setTabVisibility({ key: visibilityKey, hidden: result.hidden === true, available: true });
      setVisibilityDialog(false);
      setNotice(result.hidden ? `Вкладка «${tabName}» скрыта в Google Таблицах.` : `Вкладка «${tabName}» снова видна в Google Таблицах.`);
    } catch (error) {
      setVisibilityError(error instanceof Error ? error.message : "Видимость листа пока не подтверждена.");
    } finally {
      setVisibilityBusy(false);
    }
  };
  const moveShipmentIdForBox = (sheetId:number) => writer?.production?.supplies?.find(s=>s.parts.some(p=>p.department==='box'&&p.sheetId===sheetId))?.id || (()=>{const links=assemblyBoxLinks.filter(l=>l.boxSheetId===sheetId&&Number.isSafeInteger(l.targetRollSheetId));return links.length===1?`RITM-ROLL-${links[0].targetRollSheetId}`:'';})();
  const selectedMoveShipmentId = selected ? writer?.production?.supplies?.find(s=>s.parts.some(p=>p.department===selectedDepartment&&p.sheetId===selected.sheet.sheetId))?.id || (selectedDepartment==='box'?moveShipmentIdForBox(selected.sheet.sheetId):assemblyBoxLinks.filter(l=>l.targetRollSheetId===selected.sheet.sheetId).length===1?`RITM-ROLL-${selected.sheet.sheetId}`:'') : '';
  const canDeleteSelected =
    !!writer?.available &&
    !writer.busy &&
    !busy &&
    !!selected &&
    !(
      selectedDepartment === "roll" &&
      selected.sheet.sheetId === writer?.template?.sheetId
    ) &&
    (selectedProductionPart ||
      (selectedDepartment === "roll" &&
        selected.sheet.sourceId === "roll-printing"));
  const canDeleteWholeSupply = isLocal
    ? canReviewAttention && !!writer?.production?.canDeleteSupply && !!selectedRetirableSupply && !writer.busy && !busy
    : canDeleteSelected;
  const canSubmitDelete = deleteTarget?.wholeShipmentId ? canDeleteWholeSupply : canDeleteSelected;
  const removalSource = boxRemoval.pending && writer?.production?.supplies?.filter(s =>
    s.parts.some(p => p.department === 'box' && p.sheetId === boxRemoval.pending?.sheetId));
  const removalTarget = selected && writer?.production?.supplies?.filter(s =>
    s.parts.some(p => p.department === 'roll' && p.sheetId === selected.sheet.sheetId));
  const independentRemoval = selectedDepartment === 'roll' && removalSource?.length === 1 &&
    removalTarget?.length === 1 && removalSource[0].id !== removalTarget[0].id;
  // Single-position writes verify the selected sheet and work journals on
  // the server, so an older reporting snapshot can still supply a request.
  const canWriteItem = !!writer?.available && !!selected && !busy && !writer.busy &&
    !pendingProduction && (!boxRemoval.pending || !!independentRemoval);
  const canRemoveLocalItem = isLocal && canReviewAttention && writer?.production?.canRemoveItem === true &&
    !writer.busy && !busy;
  const localRemoval = isLocal && itemTarget?.action === "removeItem";
  const canSubmitItem = localRemoval ? canRemoveLocalItem : canWriteItem;
  const canRemoveOrder = (order: LiveOrder) =>
    (order.packed ?? 0) === 0 &&
    (order.packingRecords ?? 0) === 0 &&
    (rollPrinted(order) ?? 0) === 0 &&
    (rollCut(order) ?? 0) === 0;
  const boxRemovalReason = (order: LiveOrder) => {
    if (!(writer?.production?.available ?? writer?.available)) return writer?.reason || "Нет доступа к изменению поставки";
    if (boxRemoval.pending) return "Завершите проверку предыдущего удаления";
    if (busy || boxRemoval.busy) return "Дождитесь завершения текущей операции";
    if ((rollPrinted(order) ?? 0) > 0 || (rollCut(order) ?? 0) > 0 || (order.packed ?? 0) > 0 || (order.packingRecords ?? 0) > 0)
      return "По артикулу уже есть работа";
    return undefined;
  };
  const removalAction = (order: LiveOrder, reason: string | undefined, onClick: () => void) => (
    <span title={reason}>
      <Button className="supply-item-remove" disabled={!!reason} onClick={onClick}
        aria-label={isLocal ? `Снять ${order.article} с плана` : `Удалить ${order.article} из поставки`}>
        <Trash size={15} /> {isLocal ? "Снять с плана" : "Удалить"}
      </Button>
    </span>
  );
  const openItemRemoval = (order: LiveOrder) => {
    setItemTarget({ action: "removeItem", order });
    setItemQuantity("");
    setItemFormError("");
    setOperation(null);
  };
  const removeLocalAction = (order: LiveOrder) => removalAction(order,
    canRemoveLocalItem && order.spreadsheetId && order.uid ? undefined : "Снятие с плана доступно руководителю по подтверждённой позиции",
    () => openItemRemoval(order));
  const removeBoxAction = (order: LiveOrder) => isLocal ? removeLocalAction(order)
    : removalAction(order, boxRemovalReason(order), () => boxRemoval.open(order));

  const checkOperation = async (id: string) => {
    try {
      const response = await fetch("/api/roll-supplies/status", {
        cache: "no-store",
      });
      const value = await readRollSupplyResponse(response);
      setWriter(value);
      if (
        value.sheetSync?.status === "updated" ||
        value.sheetSync?.removed?.length ||
        value.sheetSync?.renamed?.length
      )
        await onRefresh();
      const current = [
        ...(value.production?.operations || []),
        ...(value.operations || []),
      ].find((item: Operation) => item.id === id);
      if (current) {
        setOperation(current);
        setNotice(describeSupplyOperation(current));
        setFormError("");
      } else if (value.busy) {
        setNotice(
          "Подготовка ещё выполняется. Повторная отправка заблокирована.",
        );
      } else {
        setOperation(null);
        setRoutingPreview(null);
        setNotice(
          "Сервер пока не подтвердил запись операции. Текущий ID запроса сохранён для безопасной сверки; не запускайте создание с новым ID.",
        );
      }
    } catch (cause) {
      setFormError(
        cause instanceof Error
          ? cause.message
          : "Не удалось проверить состояние операции.",
      );
    }
  };

  const reloadWriter = useCallback(async () => {
    const request = ++writerRequest.current;
    try {
      const response = await fetch("/api/roll-supplies/status", {
        cache: "no-store",
      });
      const value = await readRollSupplyResponse(response);
      if (request !== writerRequest.current) return;
      setWriter(value);
      if (
        value.sheetSync?.status === "updated" ||
        value.sheetSync?.removed?.length ||
        value.sheetSync?.renamed?.length
      )
        void onRefresh();
    } catch (cause) {
      if (request !== writerRequest.current) return;
      const unavailable = {
        available: false,
        reason:
          cause instanceof Error
            ? cause.message
            : "Не удалось проверить разрешение на запись.",
      };
      setWriter(unavailable);
    }
  }, [onRefresh]);

  const launchId = launchReceipt?.id;
  const launchDelivered = launchReceipt?.delivered;
  useEffect(() => {
    if (!launchId || launchDelivered) return;
    const id = launchId;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function checkReceipt() {
      try {
        const response = await fetch("/api/roll-supplies/operations?launchId=" + encodeURIComponent(id), {
          cache: "no-store", signal: request.signal,
        });
        const { launch } = await readRollSupplyResponse(response);
        if (request.signal.aborted) return;
        if (launch.delivered === true) {
          setLaunchReceipt(current => current?.id === id ? { ...current, delivered: true } : current);
          void onRefresh().catch(() => {});
          return;
        }
      } catch {
        // The persisted launch receipt remains valid while the feeds retry.
      }
      if (!request.signal.aborted) timer = setTimeout(() => { void checkReceipt(); }, 2500);
    }
    void checkReceipt();
    return () => { request.abort(); clearTimeout(timer); };
  }, [launchId, launchDelivered, onRefresh]);

  function confirmSkippedCancellation(item: Operation, lines: SkippedCancellationLine[]) {
    if (!canCancelSkipped || item.status !== "verified" || item.canCancelSkipped !== true || !lines.length) return;
    setSkippedCancellationError("");
    setSkippedCancellationNotice("");
    setSkippedCancellation({
      operationId: item.id,
      name: item.name,
      lines: lines.map(({ article, quantity }) => ({ article, quantity })),
    });
  }

  async function cancelSkippedLines(event: React.FormEvent) {
    event.preventDefault();
    if (!canCancelSkipped || !skippedCancellation || !skippedCancellationCurrent) return;
    const target = skippedCancellation;
    setBusy(true);
    setSkippedCancellationError("");
    try {
      const response = await fetch("/api/roll-supplies", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "cancelSkipped",
          operationId: target.operationId,
          lines: target.lines,
          explicitWriteApproval: true,
        }),
        signal: AbortSignal.timeout(240000),
      });
      const data = await readRollSupplyResponse(response);
      const result = data.operation as Operation | undefined;
      if (result?.id !== target.operationId || result.status !== "verified" || !Array.isArray(result.skippedLines) ||
          result.skippedLines.some(line => target.lines.some(cancelled =>
            cancelled.article === line.article && cancelled.quantity === line.quantity)))
        throw new Error("Сервер пока не подтвердил отмену дозагрузки.");
      setWriter(current => current?.production ? { ...current, production: {
        ...current.production,
        operations: current.production.operations.map(item => item.id === result.id ? result : item),
      } } : current);
      setSkippedCancellation(null);
      setSkippedCancellationNotice(target.lines.length === 1
        ? `Артикул «${target.lines[0].article}» снят с дозагрузки.`
        : `С дозагрузки снято ${num(target.lines.length)} поз.`);
    } catch (cause) {
      setSkippedCancellationError(cause instanceof Error ? cause.message : "Не удалось отменить дозагрузку.");
    } finally {
      await reloadWriter();
      setBusy(false);
    }
  }

  const confirmRollRemoval = useCallback((order: LiveOrder) => {
    setVerifiedSourceChanges(previous => new Set([...previous, supplyPositionKey(order)]));
    setItemTarget(null);
    setItemFormError("");
    setNotice(isLocal
      ? `Артикул «${order.article}» снят с плана. Печать и Сборка обновляют очереди.`
      : `Артикул «${order.article}» удалён. Состав «RITM Сборка» обновляется.`);
    void Promise.all([reloadWriter(), onRefresh()]).catch(() => {});
  }, [isLocal, reloadWriter, onRefresh]);

  useEffect(() => {
    if (busy || itemTarget?.action !== "removeItem" || operation?.action !== "removeItem" ||
        !["writing", "checking", "uncertain", "written_unverified"].includes(operation.status)) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const response = await fetch(`/api/roll-supplies/operations?removalId=${operation.id}`, {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
        const { operation: receipt } = await readRollSupplyResponse(response);
        if (controller.signal.aborted) return;
        if (receipt?.status === "verified" || receipt?.status === "verified_with_calculation_errors") {
          setOperation({ ...operation, ...receipt });
          confirmRollRemoval(itemTarget.order);
          return;
        }
        if (receipt?.status === "failed" || !receipt) {
          const result = { ...operation, ...receipt, status: receipt?.status || "retry_same_request" };
          setOperation(result);
          setNotice(receipt ? describeSupplyOperation(result) : "Запрос пока не найден. Можно проверить запись повторно.");
          return;
        }
        const result = { ...operation, ...receipt };
        setOperation(result);
        setNotice(describeSupplyOperation(result));
      } catch { /* The operation keeps its original ID across retries. */ }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, 4000);
    };
    timer = window.setTimeout(poll, 1200);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [busy, itemTarget, operation?.id, operation?.action, operation?.status, confirmRollRemoval, describeSupplyOperation]);

  useEffect(() => {
    void reloadWriter();
    const update = () => { if(document.visibilityState === "visible") void reloadWriter(); };
    const timer = window.setInterval(update, 10000);
    window.addEventListener("ritm:catalog-changed", update);
    return () => { window.clearInterval(timer); window.removeEventListener("ritm:catalog-changed", update); };
  }, [reloadWriter]);

  useEffect(() => {
    if (busy || !(writer?.busy || ["writing", "checking"].includes(pendingProduction?.status || ""))) return;
    return startWriterStatusPolling(reloadWriter);
  }, [writer?.busy, pendingProduction?.status, busy, reloadWriter]);

  useEffect(() => {
    if (!operation || operation.status === "verified") return;
    const confirmed = writer?.production?.operations?.find(item => item.id === operation.id && item.status === "verified");
    if (!confirmed) return;
    setOperation(confirmed);
    setFormError("");
    setBusy(false);
    if (operationId.current === confirmed.id) setDialog(null);
    setNotice(describeSupplyOperation(confirmed));
    void onRefresh();
  },[writer?.production?.operations,operation?.id,operation?.status,onRefresh,describeSupplyOperation]);

  useEffect(() => {
    const item = pendingProduction;
    const attempts = item ? autoRecovery.current.get(item.id) || 0 : 0;
    if (busy || autoRecovering.current || !recoverableSupply(item,writer?.busy,attempts)) return;
    const timer = window.setTimeout(async () => {
      if (!item || autoRecovering.current || document.visibilityState !== "visible") return;
      autoRecovering.current = true;
      autoRecovery.current.set(item.id,attempts+1);
      setNotice("Автоматически сверяем сохранённую поставку и завершаем загрузку…");
      try {
        const response = await fetch("/api/roll-supplies", {method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({action:"resume",operationId:item.id,explicitWriteApproval:true}),signal:AbortSignal.timeout(240000)});
        const data = await readRollSupplyResponse(response), result = data.operation as Operation;
        setOperation(current => current?.id === result.id ? result : current);
        setNotice(describeSupplyOperation(result));
        if (result.status === "verified") {
          autoRecovery.current.delete(item.id);
          if (operationId.current === item.id) {
            setFormError("");
            setDialog(null);
          }
          void onRefresh();
        }
      } catch (cause) {
        setRecoveryError(cause instanceof Error?cause.message:"Автоматическая сверка пока не подтверждена. Сохранённый запрос остаётся в истории.");
      } finally {
        autoRecovering.current = false;
        void reloadWriter();
      }
    },Math.min(60000,2500*2**attempts));
    return () => window.clearTimeout(timer);
  },[pendingProduction?.id,pendingProduction?.status,pendingProduction?.updatedAt,writer?.busy,busy,onRefresh,reloadWriter,describeSupplyOperation]);

  const openDialog = (mode: "create" | "append", draft?: ArkadySupplyDraftInput) => {
    setEditingPlan(null);
    setPlanNotice("");
    setDialog(mode);
    setAppendTarget(
      mode === "append" && selected
        ? {
            name: selected.sheet.name,
            sheetId: selected.sheet.sheetId,
            department:
              selected.sheet.sourceId === "box-printing" ? "box" : "roll",
          }
        : null,
    );
    setName(mode === "append" ? selected?.sheet.name || "" : "");
    setProductionReadyAt("");
    setPackingAt("");
    setShippingAt("");
    setLockAfterCreate(false);
    setSupplyPriority("normal");
    setItemsText(draft?.text ?? "");
    setFileName(draft?.fileName ?? "");
    setFormError("");
    setNotice("");
    setOperation(null);
    setRoutingPreview(null);
    operationId.current = crypto.randomUUID();
  };

  const loadSupplyPlan = useCallback(async (id: string, signal: AbortSignal): Promise<SupplyPlanDetail> => {
    const response = await fetch("/api/roll-supplies/operations?planId=" + encodeURIComponent(id), {
      cache: "no-store", signal,
    });
    return (await readRollSupplyResponse(response)).plan;
  }, []);

  function editSupplyPlan(plan: SupplyPlanDetail) {
    openDialog("create");
    operationId.current = plan.id;
    setEditingPlan(plan);
    setName(plan.priority === "urgent" ? plan.name.replace(/\s*🔥$/u, "") : plan.name);
    setSupplyPriority(plan.priority);
    setItemsText(formatSupplyLines(plan.input.lines));
    setProductionReadyAt(moscowInput(plan.input.planning?.readyAt));
    setPackingAt(moscowInput(plan.input.planning?.packingAt));
    setShippingAt(moscowInput(plan.input.planning?.shipAt));
  }

  async function launchSupplyPlan(plan: SupplyPlanDetail) {
    if (busy) return;
    setBusy(true);
    setPlanNotice("");
    try {
      const response = await fetch("/api/roll-supplies", {
        method: "POST", credentials: "same-origin", signal: AbortSignal.timeout(45000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "startPlan", operationId: plan.id, planRevision: plan.revision, explicitWriteApproval: true }),
      });
      const { operation } = await readRollSupplyResponse(response);
      setLaunchReceipt({ id: plan.id, name: operation.name, delivered: false });
      setSelectedId(operation.sheetId ? `roll-printing:${operation.sheetId}` : operation.shipmentId || null);
      setSupplyView(isLocal ? "directions" : "jobs");
      void onRefresh().catch(() => {});
    } finally {
      void reloadWriter();
      setBusy(false);
    }
  }

  const onFile = async (file: File | null) => {
    if (!file) return;
    setImporting(true);
    setFormError("");
    try {
      const lines = await readSupplyFile(file);
      setItemsText(formatSupplyLines(lines));
      setFileName(file.name);
    } catch (cause) {
      setFormError(
        cause instanceof Error ? cause.message : "Не удалось прочитать файл.",
      );
    } finally {
      setImporting(false);
    }
  };

  const onTemplate = async () => {
    setDownloading(true);
    setFormError("");
    try {
      saveSupplyTemplate(await createSupplyTemplate());
    } catch {
      setFormError("Не удалось подготовить Excel-шаблон. Повторите попытку.");
    } finally {
      setDownloading(false);
    }
  };

  const onExport = async () => {
    setExporting(true);
    setFormError("");
    try {
      const lines = parseSupplyText(itemsText);
      const bytes = await createSupplyWorkbook(lines);
      const filename =
        dialog === "append" ? appendTarget?.name || "Состав_поставки" : name;
      saveSupplyWorkbook(bytes, filename);
    } catch (cause) {
      setFormError(
        cause instanceof Error
          ? cause.message
          : "Не удалось выгрузить состав в Excel.",
      );
    } finally {
      setExporting(false);
    }
  };

  const routingAvailable = writer?.production?.available ?? writer?.available;
  const needsPreview = !routingPreview || routingPreview.input !== routingInputKey;
  const previewLines = needsPreview ? [] : routingPreview.lines;
  const roundedLines = previewLines.map(line => {
    const choice = line.rounding?.choices.find(option => option.direction === line.roundingDirection);
    return { ...line, plannedQuantity: choice?.quantity ?? line.quantity };
  });
  const pendingRoundingCount = previewLines.filter(needsSupplyRounding).length;
  const pendingRounding = pendingRoundingCount > 0;
  const pendingCatalogRouting = previewLines.some(line => line.catalogMissing && !line.department);
  const selectedFilter = reviewSelection?.previewId === routingPreview?.id ? reviewSelection?.filter : undefined;
  const reviewFilter = selectedFilter && (selectedFilter !== "rounding" || pendingRounding) &&
      (selectedFilter !== "routing" || pendingCatalogRouting)
    ? selectedFilter : pendingCatalogRouting ? "routing" : pendingRounding ? "rounding" : "all";
  const plannedRows = roundedLines.filter(line => line.department && line.plannedQuantity > 0);
  const createReview = dialog === "create" && !needsPreview;
  const dialogReadOnly = busy || (!!operation && operation.status !== "failed");
  // Routing reads the catalog. Creating a shipment allocates fresh sheets and
  // validates them on the server independently of the reporting snapshot.
  const formAvailable = dialog === "create" || needsPreview ? routingAvailable : canWrite;
  const formDisabled = dialogReadOnly || importing || downloading || exporting;
  const checkingRouting = busy && !operation;
  useEffect(() => {
    supplyDialogBody.current?.scrollTo({ top: 0 });
  }, [createReview, dialog, formError]);

  const editSupplyDraft = () => {
    setFormError("");
    setNotice("");
    setRoutingPreview(null);
  };
  const chooseReviewFilter = (filter: SupplyReviewFilter) => {
    if (routingPreview) setReviewSelection({ previewId: routingPreview.id, filter });
  };
  const chooseSupplyRounding = (article: string, roundingDirection: RoundingDirection) => {
    setRoutingPreview(current => current?.input === routingInputKey ? {
      ...current,
      lines: current.lines.map(line => line.article === article && line.rounding?.choices.some(choice => choice.direction === roundingDirection)
        ? { ...line, roundingDirection }
        : line),
    } : current);
  };
  const submit = async (recheck = false, catalogRoute?: CatalogRouteChange) => {
    if (!dialog || formDisabled || (!appendTarget && dialog === "append")) return;
    if (!formAvailable) {
      setFormError(
        writer?.reason || "Запись недоступна до проверки источника.",
      );
      return;
    }
    if (operation?.status === "failed") {
      operationId.current = crypto.randomUUID();
      setOperation(null);
    }
    if (dialog === "create" && !name.trim()) {
      setFormError("Укажите название новой поставки.");
      return;
    }
    if (dialog === "create" && /[:\\/?*\[\]]/.test(name.trim())) {
      setFormError(isLocal ? "В названии поставки нельзя использовать символы : / ? * [ ]." : "В названии листа нельзя использовать символы : / ? * [ ].");
      return;
    }
    let lines: SupplyImportLine[];
    try {
      lines = parseSupplyText(itemsText);
      if (dialog === "create") validateDeadlines({readyAt:inputInstant(productionReadyAt),packingAt:inputInstant(packingAt),shipAt:inputInstant(shippingAt)});
    } catch (cause) {
      setFormError(
        cause instanceof Error ? cause.message : "Проверьте список товаров.",
      );
      return;
    }
    setBusy(true);
    setFormError("");
    setNotice("");
    const inputKey = routingInputKey;
    if (recheck || !routingPreview || routingPreview.input !== inputKey) {
      try {
        const remaining = new Set(lines.map(line => line.article.trim().toUpperCase()));
        const manualRoutes = editingPlan?.input.manualRoutes?.filter(route => remaining.has(route.article.toUpperCase()))
          .map(route => ({ ...route, catalogMissing: true })) ?? [];
        const response = await fetch("/api/roll-supplies/preview", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: dialog,
            explicitWriteApproval: true,
            operationId: operationId.current,
            name: dialog === "append" ? appendTarget!.name : name.trim(),
            lines,
            ...(isLocal && catalogRoutes(needsPreview ? manualRoutes : previewLines, catalogRoute)),
            ...(dialog === "create" ? { lockAfterCreate: lockNewSupply, planning:{readyAt:inputInstant(productionReadyAt),packingAt:inputInstant(packingAt),shipAt:inputInstant(shippingAt)}, priority: supplyPriority } : {}),
            ...(dialog === "append"
              ? {
                  sheetId: appendTarget!.sheetId,
                  department: appendTarget!.department,
                }
              : {}),
          }),
        });
        const value = await readRollSupplyResponse(response);
        const next = value.preview as Omit<RoutingPreview, "input">;
        setRoutingPreview(current => {
          const previous = new Map((recheck && current?.input === inputKey ? current.lines : editingPlan?.lines ?? [])
            .map(line => [line.article, line]));
          const savedChoices = new Map([...(editingPlan?.input.rounding.roll ?? []), ...(editingPlan?.input.rounding.xerox ?? [])]);
          const lines = next.lines.map(line => {
            const prior = previous.get(line.article);
            const direction = prior && "roundingDirection" in prior ? prior.roundingDirection : savedChoices.get(line.article.trim().toUpperCase());
            const sameOptions = direction && prior && prior.machine === line.machine && prior.department === line.department && prior.store === line.store
              && JSON.stringify(prior.rounding?.choices) === JSON.stringify(line.rounding?.choices);
            return sameOptions ? { ...line, roundingDirection: direction } : line;
          });
          return { ...next, lines, input: inputKey };
        });
      } catch (cause) {
        if (recheck && !catalogRoute) setRoutingPreview(null);
        if ((cause as { code?: string })?.code === "production_routing_changed")
          setEditingPlan(plan => plan && ({ ...plan, input: { ...plan.input, manualRoutes: undefined } }));
        setFormError(
          cause instanceof Error
            ? cause.message
            : "Не удалось проверить станки в базе.",
        );
      } finally {
        setBusy(false);
      }
      return;
    }
    if (routingPreview.blocked || pendingCatalogRouting || pendingRounding || plannedRows.length === 0) {
      setFormError(
        pendingCatalogRouting
          ? "Укажите участок, станок и расширение печати для товаров без карточки."
          : pendingRounding
          ? "Выберите округление для каждой отмеченной позиции."
          : "Добавьте хотя бы одну распознанную позицию с количеством больше нуля.",
      );
      setBusy(false);
      return;
    }
    const pendingOperation: Operation = {
      id: operationId.current,
      status: "writing",
      action: dialog,
      name: dialog === "append" ? appendTarget!.name : name.trim(),
      sheetId: dialog === "append" ? appendTarget!.sheetId : null,
      rows: plannedRows.length,
      message: null,
      spreadsheetUrl: "",
    };
    setOperation(pendingOperation);
    setNotice(describeSupplyOperation(pendingOperation));
    const requestOperationId = operationId.current;
    try {
      const choicesFor = (department: "roll" | "box") => previewLines.flatMap(line =>
        line.department === department && line.roundingDirection
        ? [{article: line.article, direction: line.roundingDirection}]
        : []);
      const xeroxRounding = choicesFor("box");
      const rollRounding = choicesFor("roll");
      const payload = {
        action: dialog,
        explicitWriteApproval: true,
        operationId: requestOperationId,
        name: dialog === "append" ? appendTarget!.name : name.trim(),
        lines,
        ...(isLocal && catalogRoutes(previewLines)),
        ...(isLocal && dialog === "create" && editingPlan && { expectedPlanRevision: editingPlan.revision }),
        previewId: routingPreview.id,
        ...(xeroxRounding.length ? { xeroxRounding } : {}),
        ...(rollRounding.length ? { rollRounding } : {}),
        ...(dialog === "create" ? { lockAfterCreate: lockNewSupply, planning:{readyAt:inputInstant(productionReadyAt),packingAt:inputInstant(packingAt),shipAt:inputInstant(shippingAt)}, priority: supplyPriority } : {}),
        ...(dialog === "append"
          ? {
              sheetId: appendTarget!.sheetId,
              department: appendTarget!.department,
            }
          : {}),
      };
      const send = () => fetch("/api/roll-supplies", {
        method: "POST", credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(240000),
      });
      let response = await send();
      for (let retry = 0; response.status === 409; retry++) {
        const reason = await response.clone().json().catch(() => null);
        if (reason?.error !== "supply_writer_occupied") break;
        if (retry >= 3) {
          setOperation(null);
          setNotice("");
          setFormError("Сервер всё ещё занят. Список и распределение сохранены в форме. Повторите подтверждение.");
          return;
        }
        setNotice("Ожидаем свободную запись. Продолжим автоматически…");
        await new Promise(resolve => window.setTimeout(resolve, 1000 * (retry + 1)));
        response = await send();
      }
      const data = await readRollSupplyResponse(response);
      if (isLocal && dialog === "create") {
        const plan = data.plan as SupplyPlan;
        setWriter(current => current?.production ? { ...current, production: {
          ...current.production, plans: [plan, ...(current.production.plans ?? []).filter(item => item.id !== plan.id)],
        } } : current);
        setSelectedPlanId(plan.id);
        setSupplyView("plan");
        setPlanNotice(`«${plan.name}» сохранена в плане.`);
        setOperation(null);
        setNotice("");
        setDialog(null);
        void reloadWriter();
        return;
      }
      const result = data.operation as Operation;
      setOperation(result);
      setNotice(describeSupplyOperation(result));
      if (
        result.status === "verified" ||
        result.status === "verified_with_calculation_errors"
      ) {
        void reloadWriter();
        void onRefresh();
        if (result.sheetId) setSelectedId(`roll-printing:${result.sheetId}`);
        if (result.status === "verified") {
          setDialog(null);
          setNotice("");
        }
      }
    } catch (cause) {
      setFormError(
        cause instanceof Error
          ? cause.message
          : isLocal ? "Результат операции пока неизвестен. Проверьте историю поставки." : "Результат операции неизвестен. Проверьте историю и лист перед повтором.",
      );
      const code = (cause as {code?: string})?.code;
      if (isLocal && dialog === "create") {
        setOperation(null);
        setNotice("");
        if (code === "production_routing_changed" || code === "production_preview_required") setRoutingPreview(null);
        void reloadWriter();
        return;
      }
      if (code === "production_routing_changed" || code === "production_preview_required" || code?.startsWith("production_xerox_") || code?.startsWith("missing_catalog_route_")) {
        setOperation(null);
        setNotice("");
        if (code === "production_routing_changed" || code === "production_preview_required") setRoutingPreview(null);
        return;
      }
      await checkOperation(requestOperationId);
    } finally {
      setBusy(false);
    }
  };

  const submitDelete = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!deleteTarget) return;
    if (!canSubmitDelete) {
      setFormError(
        isLocal ? "Дождитесь обновления статуса поставки и повторите." : writer?.reason || "Удаление временно недоступно до проверки таблицы.",
      );
      return;
    }
    if (deleteConfirmation !== deleteTarget.name) {
      setFormError(isLocal ? "Введите точное название поставки." : "Введите точное название листа для подтверждения удаления.");
      return;
    }
    setBusy(true);
    setFormError("");
    const id = crypto.randomUUID();
    operationId.current = id;
    const action = deleteTarget.wholeShipmentId ? "deleteSupply" : deleteTarget.linked ? "deletePart" : "delete";
    const pendingOperation: Operation = {
      id,
      action,
      ...(isLocal ? { mode: "local" } : {}),
      status: "writing",
      name: deleteTarget.name,
      sheetId: deleteTarget.sheetId,
      department: deleteTarget.department,
      rows: 0,
      message: null,
      spreadsheetUrl: "",
    };
    setOperation(pendingOperation);
    setNotice(describeSupplyOperation(pendingOperation));
    let polling = true;
    const pollTask = (async () => {
      while (polling) {
        await new Promise((resolve) => window.setTimeout(resolve, 1200));
        if (!polling) break;
        await checkOperation(id);
      }
    })();
    try {
      const response = await fetch("/api/roll-supplies", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          explicitWriteApproval: true,
          operationId: id,
          name: deleteTarget.name,
          ...(deleteTarget.wholeShipmentId ? { shipmentId: deleteTarget.wholeShipmentId } : {
            sheetId: deleteTarget.sheetId,
            ...(deleteTarget.linked ? { department: deleteTarget.department } : {}),
          }),
        }),
        signal: AbortSignal.timeout(240000),
      });
      const data = await readRollSupplyResponse(response);
      const result = data.operation as Operation;
      setOperation(result);
      setNotice(describeSupplyOperation(result));
      if (result.status === "verified") {
        await reloadWriter();
        await onRefresh();
        setSelectedId(null);
        setDeleteTarget(null);
        setDeleteConfirmation("");
        setNotice(
          result.message ||
            (isLocal ? `Поставка «${result.name}» перенесена в архив.` : `Поставка «${result.name}» удалена из таблицы и списка.`),
        );
      }
    } catch (cause) {
      setFormError(
        cause instanceof Error
          ? cause.message
          : isLocal ? "Результат удаления пока неизвестен. Обновите список поставок." : "Не удалось подтвердить результат удаления. Проверьте состояние листа.",
      );
      await checkOperation(id);
    } finally {
      polling = false;
      await pollTask;
      setBusy(false);
    }
  };

  const submitItemChange = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!itemTarget || !selected) return;
    if (!canSubmitItem) {
      setItemFormError(
        writer?.reason || "Запись недоступна до проверки источника.",
      );
      return;
    }
    const { action, order } = itemTarget;
    const quantity = Number(itemQuantity);
    if (
      action === "updateItem" &&
      (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 1_000_000)
    ) {
      setItemFormError("Укажите целое количество от 1 до 1 000 000.");
      return;
    }
    const id = action === "removeItem" && operation?.status === "retry_same_request"
      ? operation.id : crypto.randomUUID();
    operationId.current = id;
    setBusy(true);
    setItemFormError("");
    const pendingOperation: Operation = {
      id,
      action,
      status: "writing",
      name: localRemoval ? order.sheetName : selected.sheet.name,
      sheetId: localRemoval ? order.sheetId : selected.sheet.sheetId,
      rows: 1,
      message: null,
      spreadsheetUrl: "",
    };
    setOperation(pendingOperation);
    setNotice(describeSupplyOperation(pendingOperation));
    try {
      const response = await fetch("/api/roll-supplies", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          explicitWriteApproval: true,
          operationId: id,
          name: pendingOperation.name,
          sheetId: pendingOperation.sheetId,
          uid: order.uid,
          article: order.article,
          expectedQuantity: order.quantity,
          ...(localRemoval && { sourceId: order.sourceId, spreadsheetId: order.spreadsheetId }),
          ...(action === "updateItem" ? { quantity } : {}),
        }),
        signal: AbortSignal.timeout(240000),
      });
      const data = await readRollSupplyResponse(response);
      const result = data.operation as Operation;
      setOperation(result);
      setNotice(describeSupplyOperation(result));
      if (
        result.status === "verified" ||
        result.status === "verified_with_calculation_errors"
      ) {
        if (action === "removeItem") confirmRollRemoval(order);
        else {
          void Promise.all([reloadWriter(), onRefresh()]).catch(() => {});
        }
        if (action === "updateItem" && result.status === "verified") {
          setItemTarget(null);
          setItemQuantity("");
          setNotice(`Количество «${order.article}» обновлено.`);
        }
      }
    } catch (cause) {
      setItemFormError(
        cause instanceof Error
          ? cause.message
          : "Не удалось подтвердить изменение артикула.",
      );
      if (action === "removeItem") setOperation({ ...pendingOperation, status: "checking" });
      else await checkOperation(id);
    } finally {
      setBusy(false);
    }
  };

  const openArkadyAfterJump = useCallback((fromPortal: boolean) => {
    if (!arkadyLaunch) return;
    if (arkadyLaunch.jobId) {
      setSearch("");
      setSelectedId(arkadyLaunch.jobId);
      setSupplyView(isLocal ? "directions" : "jobs");
    }
    setArkadyStart({ ...arkadyLaunch.start, fromPortal });
  }, [arkadyLaunch,isLocal]);
  const finishArkadyLaunch = useCallback(() => setArkadyLaunch(null), []);

  function launchArkady(start: ArkadyStart, jobId?: string) {
    setArkadyLaunch(current => current ?? { start, jobId });
  }

  const canIdentifyWhole = !isLocal || (!!selectedRetirableSupply && selectedAssemblyOrders.every(order =>
    selectedRetirableSupply.parts.some(part => part.department+"-printing" === order.sourceId &&
      part.sheetId===order.sheetId && !!part.documentId && part.documentId===order.spreadsheetId)));
  const deleteAction = selected && canIdentifyWhole && (<>
                    {selectedRetirableSupply && (!isLocal || canReviewAttention) && <Button kind="danger" disabled={!canDeleteWholeSupply}
                      onClick={() => {
                        setDeleteTarget({
                          name: selectedRetirableSupply.name,
                          sheetId: selected.sheet.sheetId,
                          department: selectedDepartment,
                          linked: true,
                          wholeShipmentId: selectedRetirableSupply.id,
                          departments: selectedRetirableSupply.parts.map(part => part.department),
                        });
                        setDeleteConfirmation("");
                        setFormError("");
                      }}>
                      <Trash size={16}/> Удалить поставку целиком
                    </Button>}
  </>);
  const overview = selected && (!isLocal || selectedJob) ? (<>
              {isLocal && selectedManagedSupply && <LayoutWorkflowCard key={selectedManagedSupply.id} sourceKind="supply" sourceId={selectedManagedSupply.id} />}

              <section className="supply-overview-stages" aria-label="Готовность поставки">
                {selected.sheet.sourceId !== "box-printing" && <>
                  <SupplyOverviewStage due={selectedManagedSupply?.planning?.readyAt} label="Печать · рулон" value={selected.printed} plan={selected.planned} tone="blue" />
                  <SupplyOverviewStage due={selectedManagedSupply?.planning?.readyAt} label="Порезка · рулон" value={selected.cut} plan={selected.planned} partial={selected.cutMissingOrders > 0} tone="orange" />
                </>}
                {selectedBox && selectedBoxPrintedProgress && selectedBoxCutProgress && <>
                  <SupplyOverviewStage due={selectedManagedSupply?.planning?.readyAt} label="Печать · бокс" value={selectedBoxPrintedProgress.total} plan={selectedBox.quantity} partial={selectedBoxPrintedProgress.missing > 0} tone="blue" />
                  <SupplyOverviewStage due={selectedManagedSupply?.planning?.readyAt} label="Порезка · бокс" value={selectedBoxCutProgress.total} plan={selectedBox.quantity} partial={selectedBoxCutProgress.missing > 0} tone="orange" />
                </>}
                {selected.sheet.sourceId === "box-printing" && <>
                  <SupplyOverviewStage due={selectedManagedSupply?.planning?.readyAt} label="Печать · бокс" value={selected.printed} plan={selected.planned} tone="blue" />
                  <SupplyOverviewStage due={selectedManagedSupply?.planning?.readyAt} label="Порезка · бокс" value={selected.cut} plan={selected.planned} partial={selected.cutMissingOrders > 0} tone="orange" />
                </>}
                <SupplyOverviewStage due={selectedManagedSupply?.planning?.packingAt} label="Сборка · упаковка" value={packingTotal} plan={selectedAssemblyPlan} partial={packingPartial} tone="violet" />
                <div className="supply-overview-stage"><StageRing percent={null}/><div className="supply-overview-stage-label"><Truck size={17}/>Отправка</div><small>Нет подтверждения</small></div>
              </section>

  </>) : null;
  const journal = selected && (!isLocal || selectedJob) ? (<>
              <details className="panel sb-details">
                <summary>Подробности по участкам и журнал упаковки</summary>
                <div className="panel-heading">
                  <h2>
                    {selectedBox
                      ? "Готовность участков · рулон и бокс"
                      : `Готовность участка · ${selected.sheet.sourceId === "box-printing" ? "бокс" : "рулонная печать"}`}
                  </h2>
                  {!isLocal && <small>
                    {selectedBox
                      ? "Рулон: печать T/X, резка U · Бокс: печать по выпуску и готовности, резка S · упаковка: WorkLog RITM"
                      : selected.sheet.sourceId === "box-printing"
                        ? "Печать по выпуску и готовности · Резка по отметкам · Упаковка из WorkLog RITM"
                        : "Печать — T/X; резка — U; упаковка — WorkLog RITM"}
                  </small>}
                </div>
                <div className="live-supply-stage-grid">
                  <div
                    className={`live-supply-stage-card tone-blue ${selected.printed !== null && selected.printed > selected.planned ? "is-over" : ""}`}
                  >
                    <div className="live-supply-stage-card-head">
                      <span className="live-supply-stage-icon">
                        <Printer size={23} />
                      </span>
                      <strong>{selectedBox ? "Печать · рулон" : "Печать"}</strong>
                    </div>
                    <strong className="live-supply-stage-percent">
                      {stagePercentLabel(printPercent)}
                    </strong>
                    {printPercent !== null ? (
                      <StageMeter
                        value={selected.printed!}
                        plan={selected.planned}
                        label="Готовность печати"
                        tone="blue"
                      />
                    ) : (
                      <p className="live-supply-stage-empty">
                        {selected.planned > 0
                          ? "Нет подтверждённых данных по печати"
                          : "Нет активных строк заказа"}
                      </p>
                    )}
                    <div className="live-supply-stage-details">
                      <span>
                        {selected.printed === null
                          ? `План: ${num(selected.planned)} шт.`
                          : `${formatPrintQuantity(selected.printed)} из ${num(selected.planned)} шт.`}
                      </span>
                      <span>
                        Осталось напечатать:{" "}
                        {selected.remainingPrint === null
                          ? "нет данных"
                          : `${formatPrintQuantity(selected.remainingPrint)} шт.`}
                      </span>
                      {selected.printed !== null &&
                        selected.printed > selected.planned && (
                          <span className="live-supply-stage-overrun">
                            +{num(selected.printed - selected.planned)} шт. сверх плана
                          </span>
                        )}
                    </div>
                    {selectedBox && selectedBoxPrintedProgress && (
                      <LinkedBoxStageProgress
                        column="R"
                        localProduction={isLocal}
                        metric={selectedBoxPrintedProgress}
                        plan={selectedBox.quantity}
                        positions={selectedBox.positions}
                        tone="blue"
                      />
                    )}
                  </div>
                  <div
                    className={`live-supply-stage-card tone-orange ${selected.cut !== null && selected.cut > selected.planned ? "is-over" : ""}`}
                  >
                    <div className="live-supply-stage-card-head">
                      <span className="live-supply-stage-icon">
                        <Scissors size={23} />
                      </span>
                      <strong>{selectedBox ? "Резка · рулон" : "Резка"}</strong>
                    </div>
                    <strong className="live-supply-stage-percent">
                      {stagePercentLabel(cutPercent)}
                    </strong>
                    {cutPercent !== null ? (
                      <StageMeter
                        value={selected.cut!}
                        plan={selected.planned}
                        label="Готовность резки"
                        tone="orange"
                      />
                    ) : (
                      <p className="live-supply-stage-empty">
                        {selected.planned > 0
                          ? isLocal || selected.sheet.sourceId === "box-printing"
                            ? "Готовность резки не указана"
                            : "Нет показаний в U"
                          : "Нет активных строк заказа"}
                      </p>
                    )}
                    <div className="live-supply-stage-details">
                      <span>
                        {selected.cut === null
                          ? `План: ${num(selected.planned)} шт.`
                          : `${num(selected.cut)} из ${num(selected.planned)} шт.`}
                      </span>
                      {selected.cut !== null && selected.cutMissingOrders > 0 && (
                        <span>
                          Данные по {num(selected.cutObservedOrders)} из{" "}
                          {num(selected.orders.length)} артикулов
                        </span>
                      )}
                      {selected.cut !== null &&
                        selected.cut > selected.planned && (
                          <span className="live-supply-stage-overrun">
                            +{num(selected.cut - selected.planned)} шт. сверх плана
                          </span>
                        )}
                    </div>
                    {selectedBox && selectedBoxCutProgress && (
                      <LinkedBoxStageProgress
                        column="S"
                        localProduction={isLocal}
                        metric={selectedBoxCutProgress}
                        plan={selectedBox.quantity}
                        positions={selectedBox.positions}
                        tone="orange"
                      />
                    )}
                  </div>
                  <div
                    className={`live-supply-stage-card live-supply-stage-packing tone-violet${live?.packing?.status === "unavailable" ? " is-unavailable" : ""}${packingPartial ? " is-partial" : ""}`}
                  >
                    <div className="live-supply-stage-card-head">
                      <span className="live-supply-stage-icon">
                        <Package size={23} />
                      </span>
                      <strong>Упаковка · «RITM Сборка»</strong>
                      {(isLocal || live?.packing?.sourceUrl) && (
                        <a
                          className="live-supply-source-pill"
                          href={isLocal ? localAssemblyUrl : live?.packing?.sourceUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {isLocal ? "RITM Сборка" : "WorkLog"} <ArrowSquareOut size={13} />
                        </a>
                      )}
                    </div>
                    <div className="live-supply-packing-main">
                      <strong className="live-supply-stage-percent">
                        {stagePercentLabel(packingPercent, packingPartial)}
                      </strong>
                      <div className="live-supply-packing-quantity">
                        <strong>
                          {packingTotal === null
                            ? "Нет данных"
                            : `${packingPartial ? "≥ " : ""}${num(packingTotal)}`}
                          {selectedAssemblyPlan !== null && (
                            <span> из {num(selectedAssemblyPlan)}</span>
                          )}
                        </strong>
                        <small>Упаковано по плану, шт.</small>
                      </div>
                    </div>
                    {packingTotal !== null && selectedAssemblyPlan !== null && packingPercent !== null ? (
                      <StageMeter
                        value={packingTotal}
                        plan={selectedAssemblyPlan}
                        label="Готовность упаковки по журналу «RITM Сборка»"
                        tone="violet"
                      />
                    ) : (
                      <p className="live-supply-stage-empty">
                        {live?.packing?.status === "unavailable"
                          ? live.packing.reason || "WorkLog сейчас недоступен."
                          : selectedAssemblyPlan === null
                            ? "План «RITM Сборка» не подтверждён"
                            : "Нет подтверждённых данных по артикулам."}
                      </p>
                    )}
                    <div className="live-supply-stage-details live-supply-packing-details">
                      <span>
                        {packingTotal === null
                          ? `Нет подтверждённых количеств по ${num(selectedAssemblyPositions)} позициям.`
                          : `Учтены данные по ${num(selectedAssemblyPacking.observed)} из ${num(selectedAssemblyPositions)} позиций.`}
                      </span>
                      {packingCheckedAt && (
                        <span>{isLocal ? "Журнал проверен" : "WorkLog проверен"} · {packingCheckedAt}</span>
                      )}
                      {packingPartial && live?.packing?.status === "partial" &&
                        live.packing.reason && (
                          <span className="live-supply-stage-warning">
                            {live.packing.reason}
                          </span>
                        )}
                      {packingRecorded !== null && packedOverPlan > 0 && (
                          <span className="live-supply-stage-overrun">
                            В WorkLog {packingPartial ? "≥ " : ""}{num(packingRecorded)} шт., сверх плана по позициям {packingPartial ? "≥ " : ""}{num(packedOverPlan)} шт.
                          </span>
                        )}
                    </div>
                  </div>
                  <div className="live-supply-stage-card tone-green is-unavailable">
                    <div className="live-supply-stage-card-head">
                      <span className="live-supply-stage-icon">
                        <Truck size={23} />
                      </span>
                      <strong>Отправка</strong>
                    </div>
                    <strong className="live-supply-stage-percent">—</strong>
                    <p className="live-supply-stage-empty">
                      В источнике нет подтверждённых данных об отправке.
                    </p>
                  </div>
                </div>
              </details>

  </>) : null;
  const compositionTools = selected && (!isLocal || selectedJob) ? (<>
              <section className="panel supply-composition">
                <div className="panel-heading">
                  <div>
                    <h2>
                      {selected.sheet.sourceId === "box-printing"
                        ? "Состав бокса"
                        : "Состав рулонной печати"}
                    </h2>
                    <small>
                      {num(selectedOrders.length)} поз. · План и выполнение по артикулам
                    </small>
                  </div>
                  <div className="live-supply-table-actions">
                    <DepartmentMoveBatch sourceDepartment={selectedDepartment} positions={selectedOrders.map(order => ({shipmentId:selectedMoveShipmentId,uid:order.uid,article:order.article,quantity:order.quantity,printed:rollPrinted(order),cut:rollCut(order)}))} disabled={!canMove || !selectedMoveShipmentId} disabledReason={moveBlockedReason} onDone={confirmMoves}/>
                    {selected.areaMissingOrders > 0 && (
                      <Button
                        kind={onlyMissingArea ? "primary" : "secondary"}
                        aria-pressed={onlyMissingArea}
                        onClick={() => setOnlyMissingArea((value) => !value)}
                      >
                        <Warning size={17} />
                        Без площади ({num(selected.areaMissingOrders)})
                      </Button>
                    )}
                    <Button
                      onClick={() => {
                        const text =
                          "Артикул;План, шт.;Напечатано, шт.;Порезано, шт.;Упаковано, шт. · WorkLog;Осталось напечатать, шт.;План, м²\n" +
                          selectedOrders
                            .map((order) =>
                              [
                                order.article,
                                order.quantity,
                                supplyPrinted(order),
                                rollCut(order),
                                order.packed ?? "",
                                supplyPrintRemaining(order),
                                order.areaKnown === false
                                  ? ""
                                  : order.plannedArea,
                              ].join(";"),
                            )
                            .join("\n");
                        const blob = new Blob(["\ufeff" + text], {
                          type: "text/csv;charset=utf-8",
                        });
                        const url = URL.createObjectURL(blob);
                        const anchor = document.createElement("a");
                        anchor.href = url;
                        anchor.download = `${selected.sheet.name}${onlyMissingArea ? "-без-площади" : ""}.csv`;
                        anchor.click();
                        window.setTimeout(() => URL.revokeObjectURL(url), 0);
                      }}
                    >
                      <DownloadSimple size={17} />
                      Скачать CSV
                    </Button>
                  </div>
                </div>
                <div className="supply-composition-toolbar">
                  <Search value={articleSearch} onChange={value => { setArticleSearch(value); setArkadyPosition(null); }} label="Найти артикул в составе" />
                  {articleSearch.trim() && <span role="status">Найдено {num(visibleOrders.length)} из {num(selectedOrders.length)}</span>}
                </div>
                {visibleOrders.length === 0 ? <p className="supply-composition-empty">Артикулы не найдены</p> : <DataTable
                  rows={visibleOrders}
                  rowKey={(order) => order.uid}
                  label={`Состав поставки ${selected.sheet.name}`}
                  selected={arkadyPosition ? visibleOrders.find(order => arkadyPositionId(order) === arkadyPositionId(arkadyPosition))?.uid : undefined}
                  pageSize={20}
                  columns={[
                    {
                      id: "article",
                      label: "Артикул",
                      sort: (order) => order.article,
                      render: (order) => <strong id={arkadyPositionId(order)} tabIndex={-1}>{order.article}</strong>,
                    },
                    {
                      id: "plan",
                      label: "План, шт.",
                      sort: (order) => order.quantity,
                      render: (order) => num(order.quantity),
                    },
                    {
                      id: "area",
                      label: "План, м²",
                      render: (order) =>
                        order.areaKnown === false ? (
                          <span
                            title={
                              order.areaIssue ||
                              `Нет подтверждённой площади в J${order.row}`
                            }
                          >
                            —
                          </span>
                        ) : (
                          num(order.plannedArea, 2)
                        ),
                    },
                    {
                      id: "printed",
                      label: "Напечатано",
                      render: (order) => {
                        const printed = supplyPrinted(order);
                        return printed === null ? "—" : formatPrintQuantity(printed);
                      },
                    },
                    {
                      id: "cut",
                      label: "Порезано",
                      render: (order) =>
                        rollCut(order) === null ? "—" : num(rollCut(order)!),
                    },
                    {
                      id: "packed",
                      label: "Упаковано",
                      render: (order) =>
                        order.packed === null || order.packed === undefined
                          ? "—"
                          : num(order.packed),
                    },
                    {
                      id: "rest",
                      label: "Осталось напечатать",
                      render: (order) => {
                        const remaining = supplyPrintRemaining(order);
                        return remaining === null ? "—" : formatPrintQuantity(remaining);
                      },
                    },
                    {
                      id: "actions",
                      label: "Действия",
                      render: (order) => (
                        <div className="live-supply-row-actions">
                          {<DepartmentMove sourceDepartment={selectedDepartment} shipmentId={selectedMoveShipmentId} uid={order.uid} article={order.article} quantity={order.quantity} printed={rollPrinted(order)} cut={rollCut(order)} disabledReason={moveBlockedReason} disabled={!canMove || !selectedMoveShipmentId} onDone={confirmMoves} />}
                          {selectedDepartment === "roll" && <button
                            type="button"
                            aria-label={`Изменить количество ${order.article}`}
                            title={
                              selected.sheet.sourceId === "box-printing"
                                ? "Количество в боксе можно изменить в исходном листе"
                                : !canWriteItem ? writeBlockedReason || "Дождитесь обновления состава" : "Изменить количество"
                            }
                            disabled={
                              !canWriteItem ||
                              selected.sheet.sourceId === "box-printing"
                            }
                            onClick={() => {
                              setItemTarget({ action: "updateItem", order });
                              setItemQuantity(String(order.quantity));
                              setItemFormError("");
                              setOperation(null);
                            }}
                          >
                            <Pencil size={16} />
                          </button>}
                          {isLocal ? removeLocalAction(order) : selectedDepartment === "box" ? removeBoxAction(order) : removalAction(
                            order,
                            !canWriteItem ? writeBlockedReason || "Дождитесь обновления состава" :
                              canRemoveOrder(order) ? undefined : (order.packed ?? 0) > 0 ? `Учтена упаковка ${num(order.packed!)} шт. Удаление требует сверки с «RITM Сборка».` : "По артикулу уже есть работа",
                            () => openItemRemoval(order),
                          )}
                        </div>
                      ),
                    },
                  ]}
                />}
              </section>
              {selectedBox && <section className="panel supply-composition">
                <details className="supply-box-transfer">
                  <summary><span><strong>Товары бокса</strong><small>{num(activeBoxOrders.length)} поз.</small></span><span className="supply-box-transfer-toggle"><span className="when-closed">Раскрыть список</span><span className="when-open">Свернуть список</span><ChevronDown size={18}/></span></summary>
                  <div className="supply-composition-toolbar">
                    <Search value={boxSearch} onChange={value => { setBoxSearch(value); setArkadyPosition(null); }} label="Найти артикул в боксе" />
                    {boxSearch.trim() && <span role="status">Найдено {num(boxOrders.length)} из {num(activeBoxOrders.length)}</span>}
                    <div className="supply-composition-toolbar-end">
                      <DepartmentMoveBatch sourceDepartment="box" positions={activeBoxOrders.map(order => ({shipmentId:moveShipmentIdForBox(order.sheetId),uid:order.uid,article:order.article,quantity:order.quantity,printed:rollPrinted(order),cut:rollCut(order)}))} disabled={!canMove} disabledReason={moveBlockedReason} onDone={confirmMoves}/>
                    </div>
                  </div>
                  {boxOrders.length === 0 ? <p className="supply-composition-empty">{boxSearch ? "Артикулы не найдены" : "В боксе нет позиций"}</p> :
                    <DataTable rows={boxOrders} rowKey={boxPositionKey} label="Состав бокса" pageSize={10}
                      selected={arkadyPosition ? boxOrders.find(order => arkadyPositionId(order) === arkadyPositionId(arkadyPosition)) && boxPositionKey(arkadyPosition) : undefined} columns={[
                      {id:'article',label:'Артикул',sort:order=>order.article,render:order=><strong id={arkadyPositionId(order)} tabIndex={-1}>{order.article}</strong>},
                      {id:'quantity',label:'План, шт.',sort:order=>order.quantity,render:order=>num(order.quantity)},
                      {id:'printed',label:'Напечатано',render:order=>{
                        const printed = supplyPrinted(order);
                        return printed === null ? "—" : formatPrintQuantity(printed);
                      }},
                      {id:'cut',label:'Порезано',render:order=>rollCut(order) === null ? "—" : num(rollCut(order)!)},
                      {id:'move',label:'Действия',render:order=><div className="live-supply-row-actions">
                        <DepartmentMove shipmentId={moveShipmentIdForBox(order.sheetId)} uid={order.uid} article={order.article} quantity={order.quantity} printed={rollPrinted(order)} cut={rollCut(order)} disabledReason={moveBlockedReason} disabled={!canMove || !moveShipmentIdForBox(order.sheetId)} onDone={confirmMoves}/>
                        {removeBoxAction(order)}
                      </div>},
                    ]}/>
                  }
                </details>
              </section>}
  </>) : null;

  return (
    <div className="live-supplies">
      <div className="live-supplies-toolbar">
        <div>
          <h2>Производственные поставки</h2>
          <p>
            Товары распределяются по станкам между рулонной печатью и боксом. У
            сборщиков — общий состав поставки.
          </p>
        </div>
        <div className="live-supplies-actions">
          {canReviewAttention && (
            <Button
              type="button"
              className="arkady-launcher"
              aria-haspopup="dialog"
              aria-expanded={arkadyOpen}
              aria-disabled={arkadyLaunch !== null}
              onPointerEnter={preloadArkadyEntrance}
              onFocus={preloadArkadyEntrance}
              onClick={() => launchArkady({ panel: "welcome" })}
            >
              <img src="/help/arkady.webp" width={26} height={26} alt="" />
              Аркадий
            </Button>
          )}
          <a className="button secondary" href={isLocal ? localAssemblyUrl : "https://assembly-v2.zinovevkirill234.chatgpt.site"} target="_blank" rel="noreferrer">RITM Сборка <ArrowSquareOut size={17}/></a>
          {isLocal && <a className="button secondary" href={localPrintingUrl} target="_blank" rel="noreferrer">RITM Печать <ArrowSquareOut size={17}/></a>}
          {!isLocal && writer && writer.mode !== "cloud" && <AssemblyTransfer onDelivered={() => void refreshSupplyData()} />}
          <Button onClick={() => void refreshSupplyData()} disabled={loading}>
            <Package size={17} />
            {loading ? "Обновляю…" : "Обновить данные"}
          </Button>
          <Button
            kind="primary"
            onClick={() => openDialog("create")}
            disabled={busy}
          >
            <Plus size={18} />
            Новая поставка
          </Button>
        </div>
      </div>
      {!isLocal && !canWrite && writeBlockedReason && <p className="supply-write-wait" role="status">{writeBlockedReason}</p>}
      {writer?.assemblyV2Sync ? <p className="supply-write-wait" role="status">RITM Сборка · {writer.assemblyV2Sync.pending ? `ожидают подтверждения ${num(writer.assemblyV2Sync.pending)} передач` : 'доставка поставок подтверждена'}{writer.assemblyV2Sync.failed ? ' · связь повторяется автоматически' : ''}.</p> : null}
      <PendingMoveRecovery onDone={confirmMoves}/>
      {boxRemovalNotice && <div className="supply-operation-result success" role="status">{boxRemovalNotice}</div>}
      {boxRemoval.pending && <div className="supply-operation-result warning" role="status">
        <strong>{boxRemoval.busy ? `Проверяем удаление ${boxRemoval.pending.article}…` : `Удаление ${boxRemoval.pending.article} требует подтверждения`}</strong>
        <Button onClick={boxRemoval.resume} disabled={boxRemoval.busy}>Проверить удаление</Button>
      </div>}
      {boxRemoval.backgroundMessage && <p className="supply-operation-error" role="alert">{boxRemoval.backgroundMessage}</p>}
      {boxRemoval.dialog}
      {skippedCancellationNotice && (
        <div className="supply-operation-result success" role="status">{skippedCancellationNotice}</div>
      )}

      {supplyView !== "plan" && !!(recoveryError || productionNotices.length) && (
        <section className="panel" aria-label="Загрузка поставок по отделам">
          {recoveryError && (
            <div className="supply-operation-error" role="alert">
              {recoveryError}
            </div>
          )}
          {productionNotices.map((item) => (
            <div className="supply-write-confirmation" key={item.id}>
              <strong>
                {item.name} ·{" "}
                {item.status === "verified"
                  ? `Не добавлено позиций: ${num(item.skippedLines?.length || 0)}`
                  : ["deletePart", "deleteSupply"].includes(item.action)
                    ? "Удаление требует проверки"
                    : "Загрузка требует проверки"}
              </strong>
              {item.action === "create" && item.status !== "verified" && (
                <Button disabled={busy} onClick={async () => {
                  setBusy(true); setRecoveryError("");
                  try {
                    const response = await fetch("/api/roll-supplies", {
                      method: "POST", credentials: "same-origin",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({ action: "cancelAbsentCreate", operationId: item.id, explicitWriteApproval: true }),
                    });
                    await readRollSupplyResponse(response);
                    await reloadWriter();
                  } catch (cause) { setRecoveryError(cause instanceof Error ? cause.message : "Не удалось отменить создание."); }
                  finally { setBusy(false); }
                }}>Отменить незавершённое создание</Button>
              )}
              {item.status !== "verified" && (
                <details>
                  <summary>Подробности</summary>
                  {item.message && <span>{item.message}</span>}
                  {item.steps?.map((step) => (
                    <span key={step.department}>
                      {step.name}: {num(step.rows)} новых позиций ·{" "}
                      {step.status === "verified"
                        ? "записано и проверено"
                        : step.status === "pending"
                          ? "ожидает загрузки"
                          : step.status === "failed"
                            ? "ошибка загрузки"
                            : "требует сверки"}
                      {(isLocal ? step.department === "roll" || step.department === "box" : step.spreadsheetUrl) && (
                        <>
                          {" "}
                          ·{" "}
                          <a
                            href={isLocal
                              ? localPrintingDepartmentUrls[step.department === "box" ? "box" : "roll"]
                              : step.spreadsheetUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {isLocal ? (step.department === "box" ? "Открыть Бокс" : "Открыть Рулон") : "Открыть таблицу"}
                          </a>
                        </>
                      )}
                      {step.message && <> · {step.message}</>}
                    </span>
                  ))}
                </details>
              )}
              {!!item.skippedLines?.length && (
                <details>
                  <summary>
                    Не добавлено позиций: {num(item.skippedLines.length)}
                  </summary>
                  <p>
                    Уточните станки в базе, затем дозагрузите эти товары в ту же
                    поставку.
                  </p>
                  <ul className="supply-skipped-lines">
                    {item.skippedLines.map((line) => (
                      <li key={line.article}>
                        <div>
                          {line.article} · {num(line.quantity)} шт. ·{" "}
                          {line.issue || "Станок не определён"}
                        </div>
                        {canReviewAttention && item.status === "verified" && item.canCancelSkipped === true && (
                          <Button type="button" className="supply-skipped-line-action" disabled={!canCancelSkipped}
                            aria-label={`Отменить дозагрузку ${line.article}`}
                            onClick={() => confirmSkippedCancellation(item, [line])}>
                            Отменить
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                  <Button
                    disabled={exporting}
                    onClick={async () => {
                      setExporting(true);
                      setRecoveryError("");
                      try {
                        const bytes = await createSupplyWorkbook(
                          item.skippedLines!.map(({ article, quantity }) => ({
                            article,
                            quantity,
                          })),
                        );
                        saveSupplyWorkbook(
                          bytes,
                          `${item.name} — не добавлены`,
                        );
                      } catch {
                        setRecoveryError(
                          "Не удалось выгрузить пропущенные товары в Excel.",
                        );
                      } finally {
                        setExporting(false);
                      }
                    }}
                  >
                    {exporting ? "Готовлю Excel…" : "Скачать пропущенные"}
                  </Button>
                  {item.retryTarget && (
                    <Button
                      disabled={busy || !canWrite || item.status !== "verified"}
                      onClick={() => {
                        setDialog("append");
                        setAppendTarget({
                          ...item.retryTarget!,
                          name: item.name,
                        });
                        setName(item.name);
                        setItemsText(
                          item
                            .skippedLines!.map(
                              (line) => `${line.article};${line.quantity}`,
                            )
                            .join("\n"),
                        );
                        setFileName("");
                        setFormError("");
                        setNotice("");
                        setOperation(null);
                        setRoutingPreview(null);
                        operationId.current = crypto.randomUUID();
                      }}
                    >
                      Дозагрузить пропущенные
                    </Button>
                  )}
                  {canReviewAttention && item.status === "verified" && item.canCancelSkipped === true &&
                    item.skippedLines.length > 1 && (
                      <Button type="button" className="supply-skipped-cancel-all" disabled={!canCancelSkipped}
                        onClick={() => confirmSkippedCancellation(item, item.skippedLines ?? [])}>
                        Отменить все
                      </Button>
                    )}
                </details>
              )}
              {item.status !== "verified" && (
                <Button
                  disabled={busy || !writer?.production?.available}
                  onClick={async () => {
                    setBusy(true);
                    setRecoveryError("");
                    try {
                      const response = await fetch("/api/roll-supplies", {
                        method: "POST",
                        credentials: "same-origin",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({
                          action: "resume",
                          operationId: item.id,
                          explicitWriteApproval: true,
                        }),
                      });
                      await readRollSupplyResponse(response);
                      await reloadWriter();
                      await onRefresh();
                    } catch (cause) {
                      setRecoveryError(
                        cause instanceof Error
                          ? cause.message
                          : "Не удалось продолжить загрузку.",
                      );
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {["deletePart", "deleteSupply"].includes(item.action)
                    ? "Проверить и продолжить удаление"
                    : "Проверить и продолжить загрузку"}
                </Button>
              )}
            </div>
          ))}
        </section>
      )}

      {writer && !isLocal && !writer.available && writer.reason && (
        <div className="live-supplies-guard" role="status">
          <Warning size={18} />
          <span>{writer.reason}</span>
        </div>
      )}
      {!isLocal && writer?.sheetSync?.status === "error" && (
        <div className="live-supplies-guard" role="status">
          <Warning size={18} />
          <span>
            Не удалось сверить вкладки поставок с Google Sheets. Список не
            менялся; повторная проверка будет выполнена автоматически.
          </span>
        </div>
      )}
      {error && (
        <div className="live-supplies-guard" role="status">
          <Warning size={18} />
          <span>
            {error} Доступные данные остаются предыдущим проверенным снимком;
            запись отключена.
          </span>
        </div>
      )}
      {live?.stale && !error && (
        <div className="live-supplies-guard" role="status">
          <Warning size={18} />
          <span>
            {live.staleReason || "Снимок производства устарел."} Создание и
            добавление товаров отключены до успешной загрузки; удаление
            сверяется отдельно по точному ID вкладки.
          </span>
        </div>
      )}
      {!!live?.issues?.length && !live.stale && (
        <div className="live-supplies-guard" role="status">
          <Warning size={18} />
          <span>
            Данные обновлены, но в журнале есть некорректные строки (
            {num(live.issues.length)}). Они исключены из расчётов; создание и
            добавление товаров временно отключены до проверки журнала.
          </span>
        </div>
      )}

      <div className="supplies-view-switch" aria-label="Вид поставок">
        <Button
          className={supplyView === "directions" ? "is-active" : ""}
          aria-pressed={supplyView === "directions"}
          onClick={() => {
            if (isLocal) {
              setSelectedId(null);
              setSearch("");
              setBrowserKey(n => n + 1);
            }
            setSupplyView("directions");
          }}
        >
          Направления
        </Button>
        {!isLocal && <Button
          className={supplyView === "jobs" ? "is-active" : ""}
          aria-pressed={supplyView === "jobs"}
          onClick={() => setSupplyView("jobs")}
        >
          Производственные задания
        </Button>}
        {isLocal && canReviewAttention && (
          <Button className={supplyView === "plan" ? "is-active" : ""} aria-pressed={supplyView === "plan"}
            onClick={() => setSupplyView("plan")}>
            План{writer?.production?.plans?.length ? ` · ${num(writer.production.plans.length)}` : ""}
          </Button>
        )}
      </div>
      {launchReceipt && (
        <p role="status" className="supply-operation-result success">
          {launchReceipt.delivered
            ? `«${launchReceipt.name}» · задания в Печати, порезке и Сборке.`
            : `«${launchReceipt.name}» запущена. Передаём задания на участки.`}
        </p>
      )}
      {supplyView === "plan" && planNotice && <p role="status" className="supply-operation-result success">{planNotice}</p>}
      {supplyView !== "plan" && live && isLocal && (
        <ShipmentBrowser key={browserKey} supplies={writer?.production?.supplies} imported={writer?.production?.importedSupplies} jobs={unifiedJobs}
          selected={selectedJob?.id || ""} setSelected={id=>{setSearch("");setSelectedId(id||null)}}
          overview={overview} journal={journal} tools={compositionTools}
          deleteAction={deleteAction} manage={canReviewAttention} owner={auth.role==="owner"}
          refresh={async()=>{await Promise.all([refreshSupplyData(),reloadWriter()])}} onRemove={canRemoveLocalItem?openItemRemoval:undefined}

          ask={id=>launchArkady({panel:"summary"},id)} />
      )}
      {supplyView === "directions" && live && !isLocal && (
        <SupplyDirections
          jobs={directionJobs}
          selectedJobId={selectedId || ""}
          onShowJobs={() => setSupplyView("jobs")}
          onOpenJob={(id) => {
            setSearch("");
            setSelectedId(id);
            setSupplyView(isLocal ? "directions" : "jobs");
          }}
          onAskArkady={(id) => launchArkady({ panel: "summary" }, id)}
        />
      )}
      {supplyView === "plan" ? (
        <SupplyPlans
          plans={writer?.production?.plans ?? []}
          ready={Boolean(writer?.production?.plans)}
          unavailableReason={writer?.reason}
          busy={busy || Boolean(writer?.busy)}
          selectedId={selectedPlanId}
          loadPlan={loadSupplyPlan}
          onSelect={setSelectedPlanId}
          onEdit={editSupplyPlan}
          onLaunch={launchSupplyPlan}
        />
      ) : !live && loading ? (
        <section className="panel">
          <Empty title="Читаю рулонную печать">
            {isLocal ? "Загружаю поставки и журнал производства." : "Загружаю список листов и журнал производства."}
          </Empty>
        </section>
      ) : !live ? (
        <section className="panel">
          <Empty title="Нет проверенного снимка">
            Поставки не показаны нулевыми значениями. Проверьте подключение и
            повторите обновление.
          </Empty>
        </section>
      ) : summaries.length === 0 ? (
        <section className="panel">
          <Empty title={isLocal ? "Поставок пока нет" : "Листы рулонной печати не найдены"}>
            {isLocal ? "Создайте поставку или обновите данные." : "Источник доступен, но зарегистрированных вкладок поставок нет."}
          </Empty>
        </section>
      ) : !isLocal && supplyView === 'jobs' ? (
        <div className="live-supplies-layout">
          <section className="panel live-supply-list">
            <div className="live-supply-list-heading">
              <strong>Поставки</strong>
              <span>{num(visible.length)}</span>
            </div>
            <div className="live-supply-search">
              <input
                type="search"
                aria-label="Найти поставку или артикул"
                placeholder="Найти поставку или артикул"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            {!isLocal && listLocks === null && <small className="supply-lock-load-note">Статусы сборки проверяются или недоступны</small>}
            <div className="live-supply-list-items">
              {visible.map((summary) => {
                const box = linkedAssemblyBoxSummary(
                  summary,
                  summaries,
                  effectiveBoxLinks,
                );
                const area = box
                  ? assemblyAreaTotal(
                      [...summary.orders, ...box.orders],
                      box.missingPositions,
                    )
                  : {
                      total: summary.areaObservedOrders
                        ? summary.plannedArea
                        : null,
                      observed: summary.areaObservedOrders,
                      missing: summary.areaMissingOrders,
                    };
                const marketplace = supplyMarketplace(summary.sheet.name);
                const lock = supplyLockState(controlIdsForSummary(summary, summaries, effectiveBoxLinks, live?.sheets || []), listLocks);
                return (
                  <button
                    className={`live-supply-list-item ${selected === summary ? "selected" : ""}${lock === "closed" ? " is-closed" : ""}`}
                    data-marketplace={
                      supplyMarketplace(summary.sheet.name)?.toLowerCase() ||
                      "neutral"
                    }
                    type="button"
                    key={supplySheetKey(summary.sheet)}
                    onClick={() => setSelectedId(supplySheetKey(summary.sheet))}
                    aria-pressed={selected === summary}
                  >
                    <span
                      className={`live-supply-market ${marketplace === "WB" ? "wb" : marketplace === "Ozon" ? "ozon" : "unknown"}`}
                    >
                      {marketplace || "?"}
                    </span>
                    <span className="supply-list-content">
                      <strong>{summary.sheet.name}</strong>
                      {(lock === "closed" || lock === "partial" || lock === "pending") && <span className={`supply-list-lock is-${lock}`}>
                        {lock === "pending" ? <Clock3 size={12} /> : <LockKeyhole size={12} />}
                        {lock === "closed" ? "Закрыта для сборки" : lock === "partial" ? "Частично закрыта" : "Статус меняется"}
                      </span>}
                      <span className="supply-list-total">
                        {num(summary.orders.length + (box?.positions || 0))} поз. · {box && box.quantity === null ? "план не подтверждён" : `${num(summary.planned + (box?.quantity || 0))} шт.`}
                      </span>
                      <span className="supply-list-departments">
                        {summary.sheet.sourceId !== "box-printing" && <span><b className="supply-list-dept-tag roll">Рулон</b>{num(summary.orders.length)} поз. · {num(summary.planned)} шт.</span>}
                        {box && <span><b className="supply-list-dept-tag box">Бокс</b>{num(box.positions)} поз. · {box.quantity === null ? "нет данных" : `${num(box.quantity)} шт.`}</span>}
                        {summary.sheet.sourceId === "box-printing" && <span><b className="supply-list-dept-tag box">Бокс</b>{num(summary.orders.length)} поз. · {num(summary.planned)} шт.</span>}
                      </span>
                      <span className="supply-list-area"><Layers3 size={14} />{area.observed > 0 ? `${num(area.total ?? 0, 2)} м²${area.missing ? ` · без площади: ${num(area.missing)}` : ""}` : "Площадь не определена"}</span>
                    </span>
                  </button>
                );
              })}
              {visible.length === 0 && (
                <Empty title="Ничего не найдено">
                  Проверьте название поставки или артикул.
                </Empty>
              )}
            </div>
          </section>

          {selected ? (
            <div
              className="live-supply-detail"
              data-marketplace={
                supplyMarketplace(selected.sheet.name)?.toLowerCase() ||
                "neutral"
              }
            >
              <ShipmentHero
                marketplace={supplyMarketplace(selected.sheet.name)}
                title={selected.sheet.name}
                department={
                  selected.sheet.sourceId === "box-printing"
                    ? "Бокс"
                    : "Рулонная печать"
                }
                sourceHref={
                  isLocal ? localPrintingDepartmentUrls[selectedDepartment] : selected.sheet.spreadsheetUrl ||
                  (ROLL_PRINTING_URL
                    ? ROLL_PRINTING_URL.replace(
                        /#gid=\d+$/,
                        `#gid=${selected.sheet.sheetId}`,
                      )
                    : undefined)
                }
                sourceLabel={isLocal ? (selectedDepartment === "box" ? "Открыть Бокс" : "Открыть Рулон") : undefined}
                actions={
                  <>
                    <Button
                      type="button"
                      aria-haspopup="dialog"
                      onPointerEnter={preloadArkadyEntrance}
                      onFocus={preloadArkadyEntrance}
                      onClick={() => launchArkady({ panel: "summary" })}
                    >
                      <MessageCircle size={16} /> Спросить Аркадия
                    </Button>
                    {visibility?.available && <Button disabled={visibilityBusy || busy} onClick={() => {
                      setVisibilityError("");
                      setVisibilityDialog(true);
                    }}>
                      {visibility.hidden ? <Eye size={16}/> : <EyeOff size={16}/>}
                      {visibility.hidden ? "Вернуть вкладку" : "Скрыть вкладку"}
                    </Button>}
                    {!isLocal && (selected.sheet.sheetId === writer?.template?.sheetId ? (
                      <span className="live-supply-template-note">
                        Шаблон · удаление запрещено
                      </span>
                    ) : (
                      <Button
                        kind="danger"
                        onClick={() => {
                          setDeleteTarget({
                            name: selected.sheet.name,
                            sheetId: selected.sheet.sheetId,
                            department: selectedDepartment,
                            linked: selectedProductionPart,
                          });
                          setDeleteConfirmation("");
                          setFormError("");
                        }}
                        disabled={!canDeleteSelected}
                        title={
                          !canDeleteSelected
                            ? !writer?.available
                              ? writer?.reason || "Управление недоступно"
                              : writer?.busy
                                ? "Дождитесь завершения текущей операции"
                                : writer?.reason ||
                                  "Google Sheets должно подтвердить точный ID и название перед удалением"
                            : undefined
                        }
                      >
                        <Trash size={16} />
                        {selectedProductionPart
                          ? "Удалить участок"
                          : "Удалить поставку"}
                      </Button>
                    ))}
                    {deleteAction}
                    <Button
                      kind="primary"
                      onClick={() => openDialog("append")}
                      disabled={!canWrite}
                      title={!canWrite ? writeBlockedReason : undefined}
                    >
                      <Plus size={17} />
                      Добавить товары
                    </Button>
                  </>
                }
              >
                <div className="live-supply-summary">
                  <div>
                    <small>
                      {selectedBox ? "Позиций в «RITM Сборка»" : "Артикулов"}
                    </small>
                    <strong>
                      {num(selectedAssemblyPositions)}
                    </strong>
                    {selectedBox && (
                      <small>
                        Рулон {num(selected.orders.length)} · бокс{" "}
                        {num(selectedBox.positions)}
                      </small>
                    )}
                  </div>
                  <div>
                    <small>
                      {selectedBox
                        ? "План «RITM Сборка», шт."
                        : selected.sheet.sourceId === "box-printing"
                          ? "План бокса, шт."
                          : "План рулонной печати, шт."}
                    </small>
                    <strong>
                      {selectedAssemblyPlan === null
                        ? "Нет данных"
                        : num(selectedAssemblyPlan)}
                    </strong>
                    {selectedBox && selectedBox.quantity !== null && (
                      <small>
                        Рулон {num(selected.planned)} · бокс{" "}
                        {num(selectedBox.quantity)}
                      </small>
                    )}
                  </div>
                  <div>
                    <small>
                      {selectedBox
                        ? "Площадь общая"
                        : selected.sheet.sourceId === "box-printing"
                          ? "Площадь бокса"
                          : "Площадь рулонной печати"}
                    </small>
                    <strong
                      className={
                        selectedAssemblyArea.observed === 0
                          ? "supply-value-unknown"
                          : undefined
                      }
                    >
                      {selectedAssemblyArea.observed > 0
                        ? `${num(selectedAssemblyArea.total ?? 0, 2)} м²`
                        : "Не определена"}
                    </strong>
                    {selectedAssemblyArea.missing > 0 && (
                      <small>
                        По {num(selectedAssemblyArea.observed)} из{" "}
                        {num(selectedAssemblyPositions)} позиций · без площади:{" "}
                        {num(selectedAssemblyArea.missing)}
                      </small>
                    )}
                  </div>
                  <div>
                    <small>
                      {selectedBox
                        ? "Напечатано · рулон"
                        : selected.sheet.sourceId === "box-printing"
                          ? "Напечатано · бокс"
                          : "Напечатано · T/X"}
                    </small>
                    <strong>
                      {selected.printed === null
                        ? "Нет данных"
                        : `${formatPrintQuantity(selected.printed)} шт.`}
                    </strong>
                    {selectedBox && selectedBoxPrintedProgress && (
                      <small className="live-supply-linked-summary">
                        Бокс · {observedStageText(
                          selectedBoxPrintedProgress,
                          selectedBox.quantity,
                          selectedBox.positions,
                        )}
                      </small>
                    )}
                  </div>
                  <div>
                    <small>
                      {selectedBox
                        ? "Порезано · рулон"
                        : selected.sheet.sourceId === "box-printing"
                          ? "Порезано · готовность S"
                          : "Порезано · столбец U"}
                    </small>
                    <strong>
                      {selected.cut === null
                        ? "Нет данных"
                        : `${num(selected.cut)} шт.`}
                    </strong>
                    {selected.cut !== null && (
                      <small>
                        {selected.cutMissingOrders
                          ? `Данные по ${selected.cutObservedOrders} из ${selected.orders.length} артикулов`
                          : `Подтверждено по всем ${selected.cutObservedOrders} артикулам`}
                      </small>
                    )}
                    {selectedBox && selectedBoxCutProgress && (
                      <small className="live-supply-linked-summary">
                        Бокс · S: {observedStageText(
                          selectedBoxCutProgress,
                          selectedBox.quantity,
                          selectedBox.positions,
                        )}
                      </small>
                    )}
                  </div>
                </div>
              </ShipmentHero>

              {overview}
              {assemblyControlsAvailable && <>
                <AssemblyOnlyItems shipmentId={selectedControlShipmentIds[0] || ""} />

                <ProductionControls
                  shipmentIds={selectedControlShipmentIds}
                  shipmentName={selected.sheet.name}
                  articles={Array.from(new Set(selectedAssemblyOrders.map((order) => order.article).filter(Boolean)))}
                  onLocksChanged={updateListLocks}
                  taskDraft={arkadyTaskDraft?.sheetKey === `${selected.sheet.sourceId}:${selected.sheet.sheetId}` ? arkadyTaskDraft : null}
                  onTaskDraftOpened={() => setArkadyTaskDraft(null)}
                />
              </>}

              {journal}
              {compositionTools}
            </div>
          ) : null}
        </div>
      ) : null}

      {arkadyLaunch && <ArkadyEntrance onOpen={openArkadyAfterJump} onFinish={finishArkadyLaunch} />}
      {arkadyStart && (() => {
        const selectedMarket = selected ? supplyMarketplace(selected.sheet.name) : undefined;
        const market = selectedMarket === "Ozon" ? "OZON" : selectedMarket === "WB" ? "WB" : undefined;
        function catalogStore(article: string) {
          const matches = selectedAssemblyOrders.filter(order => order.article.trim().toUpperCase() === article.trim().toUpperCase());
          const stores = new Set(matches.map(order => productionStoreName(order)));
          const [store] = stores;
          if (stores.size !== 1) return undefined;
          if (store === "Магазин 1") return "1";
          if (store === "Магазин 2") return "2";
          return undefined;
        }
        const planningGroup = selected && buildProductionGroups(live).find(group =>
          group.sheetId === selected.sheet.sheetId && group.sourceId === selected.sheet.sourceId ||
          group.orders.some(order => order.sheetId === selected.sheet.sheetId && order.sourceId === selected.sheet.sourceId),
        );
        const attentionOperations = (writer?.production?.operations ?? [])
          .filter(item => ["partial", "uncertain", "written_unverified", "verified_with_calculation_errors"].includes(item.status))
          .map(item => ({ id: item.id, title: item.name, detail: describeSupplyOperation(item) }));
        const reminderSupplies = canReviewAttention && auth.mode === "cloud" ? summaries
          .filter(summary => !(summary.sheet.sourceId === "box-printing" && linkedBoxSheetIds.has(summary.sheet.sheetId)))
          .filter(summary => controlIdsForSummary(summary, summaries, effectiveBoxLinks, live?.sheets || []).length > 0)
          .map(({ sheet }) => ({ id: `${sheet.sourceId}:${sheet.sheetId}`, name: sheet.name })) : [];
        function getAttentionActions(item: ArkadyAttentionItem) {
          const target = summaries.find(({ sheet }) => sheet.sourceId === item.sourceId && sheet.sheetId === item.sheetId);
          if (!target) return {};
          const linkedRollId = item.sourceId === "box-printing"
            ? effectiveBoxLinks.find(link => link.boxSheetId === item.sheetId)?.targetRollSheetId : null;
          const summary = linkedRollId == null ? target
            : summaries.find(({ sheet }) => sheet.sourceId === "roll-printing" && sheet.sheetId === linkedRollId);
          if (!summary) return {};
          const sheetKey = `${summary.sheet.sourceId}:${summary.sheet.sheetId}`;
          const navigate = (start: ArkadyStart | null) => {
            setSearch("");
            setSelectedId(sheetKey);
            setSupplyView(isLocal ? "directions" : "jobs");
            setArkadyStart(start);
          };
          const article = item.article;
          const canInspectCatalog = article && auth.mode === "cloud" && supplyMarketplace(summary.sheet.name);
          const canDraftTask = canReviewAttention && assemblyControlsAvailable
            && controlIdsForSummary(summary, summaries, effectiveBoxLinks, live?.sheets || []).length > 0;
          return {
            shipment: () => navigate(null),
            diagnosis: () => navigate({ panel: "diagnosis", article }),
            catalog: canInspectCatalog ? () => navigate({ panel: "catalog", article }) : undefined,
            task: canDraftTask ? () => {
              navigate(null);
              setArkadyTaskDraft({
                sheetKey,
                note: item.detail,
                article: item.article,
                title: item.stage === "catalog" ? "Проверить товар в справочнике" :
                  item.stage === "packing" ? "Проверить остаток упаковки" : "Проверить печать и порезку",
                startReminder: true,
                reminderCheck: item.stage === "catalog" ? "manual" : item.stage,
              });
            } : undefined,
          };
        }
        return <ArkadyAssistant
          key={`${selected?.sheet.sourceId}:${selected?.sheet.sheetId}:${arkadyStart.panel}:${arkadyStart.article ?? ""}`}
          open={arkadyOpen}
          onClose={() => {
            setArkadyStart(null);
            setArkadyLaunch(null);
          }}
          start={arkadyStart}
          attention={canReviewAttention ? {
            live,
            stale: !!error,
            loadingPrinting: loading,
            refreshPrinting: onRefresh,
            getActions: getAttentionActions,
          } : undefined}
          assemblySync={writer?.assemblyV2Sync?.pending ? {
            title: "Доставка в РИТМ Сборку",
            detail: `В очереди: ${num(writer.assemblyV2Sync.pending)}. РИТМ повторяет доставку в фоне.`,
            check: checkArkadyAssemblySync,
          } : undefined}
          supplyName={selected?.sheet.name ?? ""}
          orders={selectedAssemblyOrders}
          summaryPlan={selectedAssemblyPlan}
          planningKey={planningGroup?.key}
          onDeadlinesSaved={() => { void onRefresh(); }}
          snapshotStale={!!(live?.stale || live?.refreshFailed || error)}
          diagnostics={{
            lock: supplyLockState(selectedControlShipmentIds, listLocks),
            missingPositions: selectedBox?.missingPositions,
            packingAvailable: live?.packing?.status !== "unavailable",
          }}
          onRevealOrder={revealArkadyOrder}
          reminderTask={canReviewAttention && auth.mode === "cloud" && assemblyControlsAvailable ? {
            currentId: selected ? `${selected.sheet.sourceId}:${selected.sheet.sheetId}` : undefined,
            supplies: reminderSupplies,
            prepare: id => {
              if (!reminderSupplies.some(item => item.id === id)) return;
              setSearch("");
              setSelectedId(id);
              setSupplyView(isLocal ? "directions" : "jobs");
              setArkadyStart(null);
              setArkadyTaskDraft({ sheetKey: id, note: "", startReminder: true });
            },
          } : undefined}
          createCatalogDraft={canReviewAttention && auth.mode === "cloud"}
          onCatalogIntakeSaved={() => { void onRefresh().catch(() => {}); }}
          onPrepareCatalogTask={canReviewAttention && assemblyControlsAvailable && selected && selectedControlShipmentIds.length ? article => {
            setSupplyView(isLocal ? "directions" : "jobs");
            setArkadyStart(null);
            setArkadyTaskDraft({
              sheetKey: `${selected.sheet.sourceId}:${selected.sheet.sheetId}`,
              title: "Добавить карточку в справочник",
              article,
              note: `В справочнике не нашлась карточка артикула ${article}. Проверьте маркетплейс и магазин.`,
              startReminder: true,
              reminderCheck: "catalog-exists",
            });
          } : undefined}
          onPrepareSupply={canReviewAttention && !busy ? draft => {
            setArkadyStart(null);
            openDialog("create", draft);
          } : undefined}
          previewRouting={selected && market && auth.mode === "cloud" ? async (order, quantity, signal) => {
            const knownStore = productionStoreName(order).match(/^Магазин ([12])$/)?.[1];
            const cards = await lookupArkadyCatalog(market, order.article, signal);
            const matches = knownStore ? cards.filter(card => card.store === knownStore) : cards;
            if (matches.length === 0) throw new Error("Карточка артикула для этого магазина не найдена.");
            if (matches.length !== 1) throw new Error("Уточните магазин в справочнике перед проверкой распределения.");
            return checkArkadyDistribution(matches[0], selected.sheet.name, quantity, signal);
          } : undefined}
          catalog={selected && market && auth.mode === "cloud" ? {
            market,
            getStore: catalogStore,
            lookup: async (article, signal) => {
              const cards = await lookupArkadyCatalog(market, article, signal);
              const knownStore = catalogStore(article);
              return knownStore ? cards.filter(card => card.store === knownStore) : cards;
            },
            save: auth.role === "owner" ? saveArkadyCatalog : undefined,
            checkDistribution: (card) => {
              const matches = selectedAssemblyOrders.filter(order =>
                order.article.trim().toUpperCase() === card.article.trim().toUpperCase() &&
                productionStoreName(order) === `Магазин ${card.store}`);
              if (matches.length !== 1) return Promise.resolve("Для проверки распределения уточните магазин и позицию в составе.");
              return checkArkadyDistribution(card, selected.sheet.name, matches[0].quantity);
            },
          } : undefined}
          operation={{ read: readArkadyOperation, resume: resumeArkadyOperation, attention: attentionOperations }}
        />;
      })()}
      <Modal
        open={skippedCancellation !== null}
        onClose={() => !busy && setSkippedCancellation(null)}
        title="Отменить дозагрузку?"
        description={skippedCancellation && `«${skippedCancellation.name}» · ${skippedCancellation.lines.length === 1
          ? `${skippedCancellation.lines[0].article} · ${num(skippedCancellation.lines[0].quantity)} шт.`
          : `${num(skippedCancellation.lines.length)} поз.`}` || undefined}
      >
        <form onSubmit={cancelSkippedLines}>
          <p>Позиции исчезнут из списка пропущенных в этой поставке.</p>
          {skippedCancellationError && <p role="alert" className="supply-operation-error">{skippedCancellationError}</p>}
          {skippedCancellation && writer?.production && !skippedCancellationCurrent && (
            <p role="status">Список обновился. Выберите позиции заново.</p>
          )}
          <div className="modal-actions">
            <Button type="button" disabled={busy} onClick={() => setSkippedCancellation(null)}>Назад</Button>
            <Button kind="danger" type="submit" disabled={!canCancelSkipped || !skippedCancellationCurrent}>
              {busy ? "Подтверждаю отмену…" : "Отменить дозагрузку"}
            </Button>
          </div>
        </form>
      </Modal>
      <Modal
        open={dialog !== null}
        onClose={() => !busy && setDialog(null)}
        className={dialog === "create" ? "supply-create-modal" : undefined}
        title={
          dialog === "append"
            ? "Добавить товары в поставку"
            : editingPlan ? "Изменить план поставки" : "Создать поставку"
        }
        description={
          dialog === "append"
            ? `Новые товары будут добавлены в поставку «${appendTarget?.name || ""}» по своим отделам. Существующие артикулы, их ID и выполненная работа сохранятся.`
            : createReview ? "Проверка распределения" : undefined
        }
      >
        <form noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <div ref={supplyDialogBody} className={dialog === "create" ? "supply-create-body" : undefined}>
          {!formAvailable && <p className="supply-write-wait" role="status">{routingAvailable === undefined ? "Проверяем доступ к поставкам…" : writeBlockedReason || "Проверьте доступ к управлению поставками"}</p>}
          {dialog === "create" && formError && (
            <div className="supply-operation-error" role="alert">{formError}</div>
          )}
          {dialog === "create" && !createReview && (
            <>
              <div className="supply-create-details">
                <Field label="Название поставки">
                  <input
                    value={name}
                    maxLength={100}
                    readOnly={dialogReadOnly}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="Например, OZON Москва · 27 ноября"
                  />
                </Field>
                <Field label="Приоритет поставки">
                  <select
                    value={supplyPriority}
                    onChange={(event) => setSupplyPriority(event.target.value as "normal" | "urgent")}
                    disabled={dialogReadOnly}
                  >
                    <option value="normal">Обычная</option>
                    <option value="urgent">Срочная</option>
                  </select>
                </Field>
              </div>
              <ProductionDeadlineFields
                ready={productionReadyAt}
                packing={packingAt}
                ship={shippingAt}
                onReady={setProductionReadyAt}
                onPacking={setPackingAt}
                onShip={setShippingAt}
                disabled={dialogReadOnly}
                timeline
              />
            </>
          )}
          {!createReview && <ExcelItemsField
            value={itemsText}
            onChange={setItemsText}
            error={
              dialog === "append" && formError && (itemsText.trim() || fileName)
                ? formError
                : undefined
            }
            fileName={fileName}
            onFile={(file) => void onFile(file)}
            importing={importing}
            onTemplate={() => void onTemplate()}
            downloading={downloading}
            onExport={() => void onExport()}
            exporting={exporting}
            canExport={!!itemsText.trim()}
            readOnly={dialogReadOnly}
            split={dialog === "create"}
          />}
          {dialog === "create" && !createReview && assemblyControlsAvailable && (
            <label className="supply-lock-option">
              <input
                type="checkbox"
                checked={lockAfterCreate}
                disabled={dialogReadOnly}
                onChange={(event) => setLockAfterCreate(event.target.checked)}
              />
              <span>
                <strong>Закрыть для сборки сразу после создания</strong>
                <small>Сборщики увидят поставку. Работа с заданиями и коробами откроется после снятия замка.</small>
              </span>
            </label>
          )}
          {!needsPreview && routingPreview && (
            <>
              {createReview && (
                <div className="supply-create-source">
                  <div>
                    {fileName ? <FileSpreadsheet size={21} aria-hidden="true" /> : <Layers3 size={20} aria-hidden="true" />}
                    <strong>{fileName || "Список товаров"}</strong>
                  </div>
                  <Button type="button" kind="ghost" disabled={formDisabled} onClick={editSupplyDraft}>
                    <Pencil size={16} aria-hidden="true" /> Изменить состав
                  </Button>
                </div>
              )}
              {createReview && isLocal && (
                <SupplyAreaCards area={supplyPlanArea(roundedLines.map(line => ({
                  ...line, quantity: line.plannedQuantity,
                })))} />
              )}
              <SupplyRoutingReview
                name={dialog === "append" ? appendTarget?.name || "" : name}
                lines={roundedLines}
                layoutCheck={isLocal ? routingPreview.layoutCheck : undefined}
                filter={reviewFilter}
                checking={checkingRouting}
                disabled={formDisabled || !formAvailable}
                onFilterChange={chooseReviewFilter}
                onChoose={chooseSupplyRounding}
                onRecheck={() => void submit(true)}
                onCatalogRoute={choice => void submit(true, choice)}
              />
              {pendingCatalogRouting && (
                <p className="supply-review-guide" role="status">Укажите участок, станок и расширение печати для товаров без карточки.</p>
              )}
              {!pendingCatalogRouting && (routingPreview.blocked || (!pendingRounding && plannedRows.length === 0)) && (
                <p className="supply-review-guide" role="status">
                  Для создания задания нужна хотя бы одна распознанная позиция с количеством больше нуля.
                </p>
              )}
            </>
          )}
          {dialog === "append" && formError && !itemsText.trim() && !fileName && (
            <div className="supply-operation-error" role="alert">
              {formError}
            </div>
          )}
          {notice && (
            <div
              className={`supply-operation-result ${operation?.status === "verified" ? "success" : "warning"}`}
              role="status"
              aria-live="polite"
            >
              <strong>{notice}</strong>
              {operation?.message && <span>{operation.message}</span>}
              {operation?.steps?.map((step) => (
                <span key={step.department}>
                  {step.name}: {num(step.rows)} новых позиций ·{" "}
                  {step.status === "verified"
                    ? "состав проверен"
                    : step.status === "pending"
                      ? "ожидает загрузки"
                      : "требует сверки"}
                  {step.message && <> · {step.message}</>}
                </span>
              ))}
              {!!operation?.calculations?.length && (
                <span>
                  Ошибки формул:{" "}
                  {operation.calculations
                    .map((item) => `${item.cell} ${item.error}`)
                    .join(", ")}
                </span>
              )}
              {!isLocal && operation?.spreadsheetUrl && (
                <a
                  href={operation.spreadsheetUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  Открыть вкладку <ArrowSquareOut size={14} />
                </a>
              )}
              {isLocal && operation?.status === "verified" && operation.steps?.filter(
                (step) => step.department === "roll" || step.department === "box",
              ).map((step) => (
                <a key={step.department} href={localPrintingDepartmentUrls[step.department === "box" ? "box" : "roll"]}
                  target="_blank" rel="noreferrer">
                  {step.department === "box" ? "Открыть Бокс" : "Открыть Рулон"} <ArrowSquareOut size={14} />
                </a>
              ))}
              {operation &&
                operation.status === "partial" && (
                  <Button type="button" disabled={busy} onClick={async () => {
                    setBusy(true);
                    setFormError("");
                    try {
                      const response = await fetch("/api/roll-supplies", {
                        method: "POST", credentials: "same-origin",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ action: "resume", operationId: operation.id, explicitWriteApproval: true }),
                        signal: AbortSignal.timeout(240000),
                      });
                      const data = await readRollSupplyResponse(response);
                      setOperation(data.operation);
                      setNotice(describeSupplyOperation(data.operation));
                      await reloadWriter();
                      if (data.operation.status === "verified") await onRefresh();
                    } catch (cause) {
                      setFormError(cause instanceof Error ? cause.message : "Не удалось продолжить загрузку.");
                    } finally { setBusy(false); }
                  }}>
                    Проверить и продолжить эту поставку
                  </Button>
                )}
              {operation &&
                [
                  "uncertain",
                  "written_unverified",
                  "checking",
                  "writing",
                ].includes(operation.status) && (
                  <Button
                    type="button"
                    onClick={() => void checkOperation(operation.id)}
                    disabled={busy}
                  >
                    Проверить состояние
                  </Button>
                )}
            </div>
          )}
          {dialog === "append" && <div className="supply-write-confirmation">
            <strong>Что будет записано</strong>
            <span>Поставка «{appendTarget?.name || ""}»</span>
            <span>Новые строки получат уникальные ID и формулы; существующие позиции сдвинутся вниз вместе со своими ID и данными производства.</span>
            <span>
              Нажатие кнопки подтверждает добавление распознанных товаров в эту
              поставку. Пропущенные сохранятся отдельным списком.
            </span>
          </div>}
          </div>
          <div className={`modal-actions${createReview ? " supply-create-review-actions" : ""}`}>
            {createReview && !dialogReadOnly ? (
              <Button type="button" onClick={editSupplyDraft} disabled={formDisabled}>
                <ArrowLeft size={17} aria-hidden="true" /> Назад к составу
              </Button>
            ) : (
              <Button type="button" onClick={() => setDialog(null)} disabled={busy}>
                {createReview ? "Закрыть" : "Отмена"}
              </Button>
            )}
            {!needsPreview && pendingRounding && (
              <Button type="button" disabled={formDisabled || !formAvailable} onClick={() => {
                chooseReviewFilter("rounding");
                supplyDialogBody.current?.scrollTo({ top: 0 });
              }}>
                Округлить ещё {num(pendingRoundingCount)} поз.
              </Button>
            )}
            <Button
              type="submit"
              kind="primary"
              disabled={
                formDisabled ||
                (!needsPreview && routingPreview &&
                  (routingPreview.blocked || pendingCatalogRouting || pendingRounding || plannedRows.length === 0)) ||
                !formAvailable
              }
            >
              {busy
                ? (checkingRouting ? "Проверяем распределение…" : "Сохраняем поставку…")
                : needsPreview
                  ? "Проверить распределение"
                  : dialog === "append"
                    ? "Подтвердить и добавить товары"
                    : isLocal ? "Сохранить в план" : "Подтвердить и создать поставку"}
            </Button>
          </div>
        </form>
      </Modal>
      <Modal
        open={itemTarget !== null}
        onClose={() => {
          if (!busy) {
            setItemTarget(null);
            setItemFormError("");
          }
        }}
        title={
          itemTarget?.action === "removeItem"
            ? localRemoval ? "Снять артикул с плана поставки?" : "Удалить артикул из поставки?"
            : "Изменить количество артикула"
        }
        description={
          itemTarget
            ? `${itemTarget.order.article} · сейчас ${num(itemTarget.order.quantity)} шт.`
            : undefined
        }
      >
        <form noValidate onSubmit={submitItemChange}>
          {itemTarget?.action === "updateItem" ? (
            <>
              <Field
                label="Новое количество, шт."
                error={itemFormError || undefined}
              >
                <input
                  type="number"
                  min={1}
                  max={1_000_000}
                  step={1}
                  value={itemQuantity}
                  readOnly={busy}
                  onChange={(event) => setItemQuantity(event.target.value)}
                  autoFocus
                />
              </Field>
              <div className="supply-write-confirmation">
                <strong>Уже выполненная работа сохранится</strong>
                <span>
                  Остаток печати пересчитается с учётом уже напечатанного.
                  Количество нельзя уменьшить ниже подтверждённых объёмов
                  печати, резки или упаковки.
                </span>
              </div>
            </>
          ) : localRemoval ? (
            <div className="supply-delete-warning">
              Артикул уйдёт из планов печати и упаковки. Выполненные работы останутся в журнале.
              Если товар уже в коробе, его фактический состав нужно сверить отдельно.
            </div>
          ) : itemTarget ? (
            <div className="supply-delete-warning" role="alert">
              Позиция будет убрана из списка. Удаление доступно только если
              свежие данные подтверждают, что по ней ещё не записаны печать,
              резка и упаковка.
            </div>
          ) : null}
          {itemFormError && itemTarget?.action === "removeItem" && (
            <div className="supply-operation-error" role="alert">
              {itemFormError}
            </div>
          )}
          {notice &&
            operation &&
            ["updateItem", "removeItem"].includes(operation.action) && (
              <div
                className={`supply-operation-result ${operation.status === "verified" ? "success" : "warning"}`}
                role="status"
                aria-live="polite"
              >
                <strong>{notice}</strong>
                {operation.message && <span>{operation.message}</span>}
              </div>
            )}
          <div className="modal-actions">
            <Button
              type="button"
              onClick={() => {
                if (!busy) {
                  setItemTarget(null);
                  setItemFormError("");
                }
              }}
              disabled={busy}
            >
              Отмена
            </Button>
            <Button
              kind={itemTarget?.action === "removeItem" ? "danger" : "primary"}
              type="submit"
              disabled={
                busy ||
                !canSubmitItem ||
                (!!operation && !["failed", "retry_same_request"].includes(operation.status))
              }
            >
              {busy
                ? "Проверяю и сохраняю…"
                : itemTarget?.action === "removeItem"
                  ? localRemoval ? "Снять с плана" : "Удалить артикул"
                  : "Сохранить количество"}
            </Button>
          </div>
        </form>
      </Modal>
      <Modal open={visibilityDialog && !!visibility} onClose={() => { if (!visibilityBusy) setVisibilityDialog(false); }}
        title={visibility?.hidden ? "Вернуть вкладку?" : "Скрыть вкладку?"}
        description={tabName}
      >
        <p>{visibility?.hidden
          ? "Лист снова появится среди вкладок Google Таблиц."
          : "Вкладка исчезнет из нижней панели Google Таблиц у всех сотрудников. Поставка останется в RITM и «RITM Сборка»."}</p>
        {visibilityError && <p role="alert" className="supply-operation-error">{visibilityError}</p>}
        <div className="modal-actions">
          <Button disabled={visibilityBusy} onClick={() => setVisibilityDialog(false)}>Отмена</Button>
          <Button kind="primary" disabled={visibilityBusy} onClick={() => void changeTabVisibility()}>
            {visibilityBusy ? "Проверяю…" : visibility?.hidden ? "Вернуть вкладку" : "Скрыть вкладку"}
          </Button>
        </div>
      </Modal>
      <Modal
        open={deleteTarget !== null}
        onClose={() => {
          if (!busy) {
            setDeleteTarget(null);
            setDeleteConfirmation("");
            setFormError("");
          }
        }}
        title={
          deleteTarget?.wholeShipmentId
            ? "Удалить поставку целиком?"
            : deleteTarget?.linked
            ? `Удалить участок «${deleteTarget.department === "box" ? "Бокс" : "Рулонная печать"}»?`
            : "Удалить поставку и лист?"
        }
        description={
          deleteTarget
            ? isLocal
              ? `Поставка «${deleteTarget.name}» исчезнет из главного РИТМа, Рулонной печати, Бокса, Резчика и Сборки, включая завершённые. Выработка и история сохранятся.`
              : deleteTarget.wholeShipmentId
              ? `В рабочих таблицах будут удалены листы «${deleteTarget.name}» (${deleteTarget.departments?.map(department => department === "box" ? "Бокс" : "Рулонная печать").join(", ")}), включая скрытые. Поставка уйдёт из активной сборки. Удаление листов нельзя отменить.`
              : deleteTarget.linked
              ? `Будет удалён только лист участка «${deleteTarget.department === "box" ? "Бокс" : "Рулонная печать"}» для поставки «${deleteTarget.name}». Второй участок и его товары останутся в общей поставке сборщиков. Это действие нельзя отменить.`
              : `Будет удалён лист «${deleteTarget.name}» вместе с его данными в Google Sheets. Это действие нельзя отменить.`
            : undefined
        }
      >
        <form noValidate onSubmit={submitDelete}>
          <div className="supply-delete-warning" role="alert">
            {isLocal ? "Списки участков обновятся при синхронизации." : deleteTarget?.wholeShipmentId
              ? "RITM проверит название, ID и связь каждого листа перед удалением."
              : deleteTarget?.linked
              ? `Будет удалён только участок ${deleteTarget.department === "box" ? "Бокс" : "Рулонная печать"} (лист ID ${deleteTarget.sheetId}); оставшийся участок продолжит отображаться у сборщиков.`
              : `Удаление затронет только этот лист с ID ${deleteTarget?.sheetId}. Другие поставки и шаблон не изменятся.`}
          </div>
          <Field
            label={isLocal ? "Введите точное название поставки" : "Введите название листа точно, чтобы подтвердить удаление"}
            error={formError || undefined}
          >
            <input
              autoComplete="off"
              value={deleteConfirmation}
              readOnly={busy}
              onChange={(event) => setDeleteConfirmation(event.target.value)}
              aria-label={isLocal ? "Точное название поставки" : "Точное название удаляемого листа"}
            />
          </Field>
          {notice &&
            (operation?.action === "delete" ||
              operation?.action === "deletePart" || operation?.action === "deleteSupply") && (
              <div
                className={`supply-operation-result ${operation.status === "verified" ? "success" : "warning"}`}
                role="status"
                aria-live="polite"
              >
                <strong>{notice}</strong>
                {operation.message && <span>{operation.message}</span>}
              </div>
            )}
          <div className="modal-actions">
            <Button
              type="button"
              onClick={() => {
                if (!busy) {
                  setDeleteTarget(null);
                  setDeleteConfirmation("");
                  setFormError("");
                }
              }}
              disabled={busy}
            >
              Отмена
            </Button>
            <Button
              kind="danger"
              type="submit"
              disabled={
                busy ||
                !canSubmitDelete ||
                deleteConfirmation !== deleteTarget?.name
              }
            >
              {busy
                ? "Удаляю и проверяю…"
                : deleteTarget?.wholeShipmentId
                  ? "Удалить поставку целиком"
                  : deleteTarget?.linked
                  ? "Удалить этот участок"
                  : "Удалить лист и поставку"}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

