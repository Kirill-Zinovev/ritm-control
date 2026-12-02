import { useEffect, useState } from "react";
import { localAssemblyUrl } from "./localRitmLinks";
import { Busy, Button, Notice } from "./ui";
import "./printingAreaRepair.css";

type AreaFields = {
  widthM?: number | null;
  heightM?: number | null;
  sheetsInProduct?: number | null;
  areaPerPiece?: number | null;
};

type Target = AreaFields & {
  supplyId: string;
  rowId: string;
  revision: number;
  supplyName: string;
  market?: string | null;
  store?: string | null;
  article: string;
  machine?: string | null;
  extension?: string | null;
  size?: string | null;
  plan: number;
};

type Preview = {
  status: "ready" | "unchanged" | "unavailable" | "conflict";
  target?: Target;
  catalog?: AreaFields & { plannedArea?: number | null };
  confirmation?: string;
  message?: string;
};

type ApplyResult = {
  status: "applied" | "unchanged";
  target?: Target;
  message?: string;
};

const endpoint = "/api/printing-area-repair";
const numberFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 8 });
const previewStatuses = ["ready", "unchanged", "unavailable", "conflict"];

function displayNumber(value: number | null | undefined, unit: string) {
  return typeof value === "number" && Number.isFinite(value) ? `${numberFormat.format(value)} ${unit}` : "—";
}

function catalogLink(target: Target) {
  const market = target.market?.toUpperCase();
  const store = String(target.store ?? "").trim();
  if ((market !== "WB" && market !== "OZON") || !/^[1-9]\d*$/.test(store) || !target.article?.trim()) return null;
  const query = new URLSearchParams({
    view: "catalog", catalog_q: target.article, catalog_market: market, catalog_store: store, catalog_open: "1",
  });
  return new URL(`/?${query}`, localAssemblyUrl).href;
}

function reasonMessage(reason: unknown, fallback: string) {
  return reason instanceof Error && !["TimeoutError", "AbortError", "TypeError"].includes(reason.name)
    ? reason.message : fallback;
}

export default function PrintingAreaRepair() {
  const [query] = useState(() => new URLSearchParams(location.search));
  const supplyId = query.get("supply") || "";
  const rowId = query.get("row") || "";
  const hasTarget = !!supplyId && !!rowId;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(hasTarget);
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");

  useEffect(() => {
    if (!hasTarget) return;
    const controller = new AbortController();
    async function read() {
      setLoading(true);
      setError("");
      setPreview(null);
      try {
        const params = new URLSearchParams({ supply: supplyId, row: rowId });
        const response = await fetch(`${endpoint}?${params}`, {
          credentials: "same-origin", cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
        });
        const value: Preview | null = await response.json().catch(() => null);
        if (!value || !previewStatuses.includes(value.status) || (!response.ok && value.status === "ready")) {
          throw new Error(value?.message || "Не удалось загрузить параметры задания.");
        }
        if (value.target && (value.target.supplyId !== supplyId || value.target.rowId !== rowId)) {
          throw new Error("РИТМ вернул параметры другого задания. Обновите страницу.");
        }
        if (!controller.signal.aborted) setPreview(value);
      } catch (reason) {
        if (!controller.signal.aborted) setError(reasonMessage(reason, "Не удалось загрузить параметры задания. Повторите обновление."));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void read();
    return () => controller.abort();
  }, [hasTarget, rowId, supplyId, refresh]);

  const target = preview?.target;
  const source = preview?.catalog;
  const link = target && catalogLink(target);
  const canApply = preview?.status === "ready" && !!preview.confirmation && !!target && !!source &&
    Number.isSafeInteger(target.revision) && target.revision >= 0;

  async function apply() {
    if (!canApply || !target || !preview?.confirmation || saving || loading) return;
    setSaving(true);
    setError("");
    setResult("");
    try {
      const response = await fetch(endpoint, {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ supplyId, rowId, revision: target.revision, confirmation: preview.confirmation }),
      });
      const value: ApplyResult | null = await response.json().catch(() => null);
      if (!response.ok || !value || !["applied", "unchanged"].includes(value.status) ||
          (value.target && (value.target.supplyId !== supplyId || value.target.rowId !== rowId))) {
        throw new Error(value?.message || "Сохранение не подтверждено. Обновите параметры перед повтором.");
      }
      setPreview(null);
      setResult(value.message || (value.status === "applied" ? "Параметры применены к заданию." : "В задании уже сохранены эти параметры."));
      setRefresh(count => count + 1);
    } catch (reason) {
      setPreview(null);
      setError(reasonMessage(reason, "Сохранение не подтверждено. Обновите параметры перед повтором."));
    } finally {
      setSaving(false);
    }
  }

  const rows = target && [
    ["Ширина", displayNumber(target.widthM, "м"), displayNumber(source?.widthM, "м")],
    ["Высота", displayNumber(target.heightM, "м"), displayNumber(source?.heightM, "м")],
    ["Листов на изделие", displayNumber(target.sheetsInProduct, "л."), displayNumber(source?.sheetsInProduct, "л.")],
    ["Площадь изделия", displayNumber(target.areaPerPiece, "м²"), displayNumber(source?.areaPerPiece, "м²")],
    ["Площадь по плану", displayNumber(target.areaPerPiece == null ? null : target.areaPerPiece * target.plan, "м²"), displayNumber(source?.plannedArea, "м²")],
  ];
  const previewMessage = preview?.message || (preview?.status === "unchanged" ? "Параметры задания совпадают со справочником." :
    preview && !canApply ? "Нельзя применить параметры. Проверьте карточку товара и обновите данные." : "");

  return <section className="panel printing-area-repair" aria-label="Выбранное задание">
    <div className="panel-heading">
      <div>
        <h2>{target?.article || "Задание"}</h2>
        {target && <p>{target.supplyName}</p>}
      </div>
      {hasTarget && <Button type="button" disabled={loading || saving} onClick={() => {
        setResult(""); setRefresh(count => count + 1);
      }}>{loading ? "Обновляю…" : "Обновить"}</Button>}
    </div>
    {loading && <Busy label="Сверяю параметры со справочником…" />}
    {!hasTarget && <Notice tone="warning">Откройте ссылку из сообщения об ошибке в РИТМ Печать.</Notice>}
    {error && <div role="alert"><Notice tone="warning">{error}</Notice></div>}
    {result && <div role="status"><Notice>{result} Вернитесь в РИТМ Печать, обновите задание и повторите запись.</Notice></div>}
    {previewMessage && !result && <div role="status"><Notice tone={preview?.status === "conflict" || preview?.status === "unavailable" ? "warning" : "info"}>{previewMessage}</Notice></div>}
    {target && rows && <>
      <dl className="printing-area-job-facts">
        <div><dt>План</dt><dd>{displayNumber(target.plan, "шт.")}</dd></div>
        {target.machine && <div><dt>Станок</dt><dd>{target.machine}</dd></div>}
        {target.extension && <div><dt>Расширение</dt><dd>{target.extension}</dd></div>}
        {target.size && <div><dt>Размер</dt><dd>{target.size}</dd></div>}
      </dl>
      <table className="printing-area-comparison">
        <thead><tr><th scope="col">Параметр</th><th scope="col">В задании</th><th scope="col">В справочнике</th></tr></thead>
        <tbody>{rows.map(([label, current, proposed]) => <tr key={label}>
          <th scope="row">{label}</th><td>{current}</td><td>{proposed}</td>
        </tr>)}</tbody>
      </table>
      {(link || canApply) && <div className="panel-footer printing-area-actions">
        {link && <a className="button secondary" href={link} target="_blank" rel="noopener noreferrer">Открыть карточку в справочнике</a>}
        {canApply && <Button kind="primary" type="button" disabled={loading || saving} onClick={() => void apply()}>
          {saving ? "Сохраняю…" : "Применить к заданию"}
        </Button>}
      </div>}
    </>}
  </section>;
}
