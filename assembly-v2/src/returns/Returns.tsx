import { MarketBadge, MarketChevron, MarketProduct } from "./MarketProduct";
import { useCatalogRefresh } from "../useCatalogRefresh";
import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  List,
  Volume2,
  VolumeX,
  Ellipsis,
  Undo2,
  Sheet,
  Check,
  CircleCheck,
  CircleX,
  PackageCheck,
  Minus,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  ScanBarcode,
  Search,
  Trash2,
  X,
  ZoomIn,
} from "lucide-react";
import { catalogKey } from "../../shared/catalog";
import { missingLabelFields } from "../../shared/product-label-fields";
import {
  moscowDay,
  maxReturnBatchArticles,
  maxReturnBatchQueryLength,
  maxReturnBoxNameLength,
  maxReturnQty,
  outcomes,
  returnBarcodeChoices,
  returnCard,
  returnBoxLabel,
  returnBatchQueries,
  returnEmployees,
  returnQuery,
  sheetCount,
  type Outcome,
  type ReturnBatchCommand,
  type ReturnBatchSearch,
  type ReturnBox,
  type ReturnBoxTarget,
  type ReturnCommand,
  type ReturnEmployee,
  type ReturnSearchCard,
  type ReturnSearchPage,
} from "../../shared/returns";
import { Barcode } from "../CatalogProductPreview";
import { catalogRequest, type WithCatalogThumbnail } from "../catalog-client";
import { generateProductLabel } from "../generate-product-label";
import { ProductPhoto } from "../ProductPhoto";
import { Button, Dialog, Field } from "../ui";
import { ReturnBatchAcceptDialog } from "./ReturnBatchAcceptDialog";
import { ReturnLabelQueue } from "./ReturnLabelQueue";
import { appendReturnLabels, type QueuedReturnLabel } from "./return-label-queue";
import { ReturnSearchResults, type ReturnSearchResultRow, type ReturnSearchSelection } from "./ReturnSearchResults";
import { Boxes, BoxContents, Productivity } from "./ReturnWarehouse";
import { useReturns } from "./useReturns";
import "./returns.css";
import { LiveBox, enableSound, signal } from "./LiveBox";
import "./desk.css";
import "./batch-search.css";
import "./my-boxes.css";

type Card = WithCatalogThumbnail<ReturnSearchCard>;
type BatchResult = { key: string; rows: ReturnSearchResultRow[]; error?: string };
type ReceiptAction = Outcome | "close";
type ReceiptCommand = ReturnCommand & { action: ReceiptAction };
type ReturnWriteCommand =
  | ReturnCommand
  | ReturnBatchCommand
  | {
      action: "undo";
      employee: ReturnEmployee;
      requestId: string;
      receipt: string;
    };
type ReturnWriteAttempt = { command: ReturnWriteCommand; labelRows: readonly string[] };
type BatchAcceptance = {
  target: string;
  entries: ReturnSearchSelection[];
  command: Omit<ReturnBatchCommand, "complete" | "labelled">;
};
type ReturnBoxItem = ReturnBox["items"][number];
type RemovalTarget = { box: ReturnBox; item?: ReturnBoxItem; quantity: string };
type AdditionTarget = { box: ReturnBox; item: ReturnBoxItem };
const tabs = ["Приёмка", "Мои короба", "Выработка"] as const;
type Tab = (typeof tabs)[number];

function Photo({ card }: { card: Card }) {
  return (
    <ProductPhoto
      importId={card.importId}
      id={card.photoId}
      sku={card.sku}
      sourceUrl={card.photoUrl}
      thumbnailUrl={card.thumbnailUrl || undefined}
    />
  );
}

function batchCard(card: Card, previous?: Card | null): Card {
  const barcodes = returnBarcodeChoices(card);
  if (barcodes.length <= 1) return card.barcode || !barcodes.length ? card : { ...card, barcode: barcodes[0] };
  const selected = previous?.id === card.id && previous.importId === card.importId && barcodes.includes(previous.barcode);
  return { ...card, primaryBarcode: card.primaryBarcode ?? card.barcode, barcode: selected ? previous.barcode : "" };
}

async function printBarcode(card: Card, qty: number) {
  const popup = window.open("", "_blank");
  if (!popup) throw new Error("Разрешите всплывающие окна для печати.");
  popup.opener = null;
  try {
    const doc = popup.document;
    doc.title = "ШК · " + card.sku;
    const style = doc.createElement("style");
    style.textContent =
      "@page{size:58mm 40mm;margin:0}body{margin:0}img{display:block;width:58mm;height:40mm;break-inside:avoid}img+img{break-before:page}";
    doc.head.append(style);
    const url = URL.createObjectURL(await generateProductLabel(card, true));
    try {
      await Promise.all(
        Array.from({ length: qty }, () => {
          const image = doc.createElement("img");
          image.alt = card.sku;
          image.src = url;
          doc.body.append(image);
          return image.decode();
        }),
      );
    } finally {
      URL.revokeObjectURL(url);
    }
    popup.focus();
    popup.print();
  } catch (e) {
    popup.close();
    throw e;
  }
}

function itemSummary(box: ReturnBox, item: ReturnBoxItem) {
  return [item.sku, item.barcode, `${item.qty} шт.`, item.market, `Магазин ${item.store}`, box.label]
    .filter(Boolean)
    .join(" · ");
}

function AddToClosedBoxDialog({
  box,
  item,
  disabled,
  onClose,
  onAdd,
}: AdditionTarget & {
  disabled: boolean;
  onClose: () => void;
  onAdd: (qty: number) => void;
}) {
  const [quantity, setQuantity] = useState("1");
  const [confirmed, setConfirmed] = useState(false);
  const qty = Number(quantity);
  const validQty = /^\d+$/.test(quantity) && qty >= 1 && qty <= maxReturnQty;
  const canAdd = !disabled && validQty && confirmed;

  return (
    <Dialog title="Добавить товар в короб" onClose={onClose} initialFocusId="rv-add-qty">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (canAdd) onAdd(qty);
        }}
      >
        <p>{itemSummary(box, item)}</p>
        <Field
          id="rv-add-qty"
          label="Сколько штук добавить"
          inputMode="numeric"
          value={quantity}
          onFocus={(event) => event.target.select()}
          onChange={(event) => {
            setQuantity(event.target.value.trim());
            setConfirmed(false);
          }}
          error={validQty ? undefined : `Введите от 1 до ${maxReturnQty} шт.`}
          hint={`Будет в коробе: ${item.qty + qty} шт. этого артикула.`}
        />
        <label className="rv-check">
          <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
          Комплектность проверена, этикетки наклеены
        </label>
        <div className="rv-footer">
          <Button onClick={onClose}>Отмена</Button>
          <Button type="submit" primary disabled={!canAdd}>
            Добавить
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function Intake({
  employee,
  tab,
  onTab,
  canCorrect,
  list,
  setList,
}: {
  list: boolean;
  setList: (v: boolean) => void;
  employee: ReturnEmployee;
  tab: Tab;
  onTab: (next: Tab) => void;
  canCorrect: boolean;
}) {
  const [day, setDay] = useState(moscowDay);
  const { state, error, refresh } = useReturns(tab === "Приёмка" ? moscowDay() : day, employee, canCorrect && tab === "Приёмка");
  const box = state?.boxes.find((item) => item.current);
  const [undo, setUndo] = useState<{ receipt: string; qty: number }>();
  const [sound, setSound] = useState(() => {
    try {
      return localStorage.getItem("ritm.return.sound") !== "off";
    } catch {
      return true;
    }
  });
  const [sealed, setSealed] = useState<ReturnBox>();
  const parcel = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!sealed) return;
    const timer = setTimeout(() => setSealed(undefined), 2200);
    return () => clearTimeout(timer);
  }, [sealed]);
  const recent = state?.lines.filter((x) => x.action === "accept").slice(0, 4) ?? [];
  const field = useRef<HTMLInputElement>(null);
  const [market, setMarket] = useState<"all" | "WB" | "OZON">("all");
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Card[]>([]);
  const [batchResult, setBatchResult] = useState<BatchResult>();
  const [batchRetry, setBatchRetry] = useState(0);
  const [searching, setSearching] = useState(false);
  const [card, setCard] = useState<Card>();
  const [checked, setChecked] = useState<number[]>([]);
  const [labelled, setLabelled] = useState(false);
  const [labelQueue, setLabelQueue] = useState<QueuedReturnLabel[]>([]);
  const [batchAcceptance, setBatchAcceptance] = useState<BatchAcceptance>();
  const [removal, setRemoval] = useState<RemovalTarget>();
  const [addition, setAddition] = useState<AdditionTarget>();
  const [newBoxName, setNewBoxName] = useState("");
  const [rename, setRename] = useState<{ box: NonNullable<typeof box>; name: string }>();
  const [quantity, setQuantity] = useState("1");
  const qty = Number(quantity);
  const validQty = /^\d+$/.test(quantity) && qty >= 1 && qty <= maxReturnQty;
  function changeQty(value: string) {
    if (value === quantity) return;
    setQuantity(value);
    setLabelled(false);
    setChecked([]);
  }
  const [zoom, setZoom] = useState(false);
  const [message, setMessage] = useState("");
  const [warning, setWarning] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<ReceiptCommand>();
  const [retry, setRetry] = useState<ReturnWriteAttempt>();
  const count = sheetCount(card || null);
  const missing = card ? missingLabelFields(card, true) : [];
  const batchQueries = list ? returnBatchQueries(query, true) : [];
  const savedList = useRef("");
  const previousList = useRef(list);
  useEffect(() => {
    if (previousList.current === list) return;
    previousList.current = list;
    if (list && returnBatchQueries(query).length) return;
    if (!list) savedList.current = query;
    const value = list ? savedList.current : "";
    setQuery(value);
    setMatches([]);
    setSearching(false);
    returnToBatch();
    field.current?.focus();
  }, [list]);
  const codes = batchQueries.join(" ");
  const batchKey = codes && market + ":" + codes;
  const batchMode = Boolean(batchKey);
  const batchOversize = batchQueries.length > maxReturnBatchArticles;
  const activeBatch = batchResult?.key === batchKey ? batchResult : undefined;
  const pendingRows = !activeBatch && batchResult?.key.startsWith(market + ":")
    ? batchResult.rows.filter(row => batchQueries.includes(row.code)) : [];
  const code = batchMode && card ? card.sku : returnQuery(query);
  function reset(value: string) {
    if (returnBatchQueries(value).length) setList(true);
    setQuery(value);
    setMatches([]);
    setSearching(!returnBatchQueries(value, list).length && returnQuery(value).length >= 2);
    if (!value.trim() && list) setBatchResult(undefined);
    setCard(undefined);
    setQuantity("1");
    setChecked([]);
    setLabelled(false);
    setWarning("");
    setMessage("");
  }
  function updateBatchRow(code: string, update: (row: ReturnSearchResultRow) => ReturnSearchResultRow) {
    setBatchResult((previous) =>
      previous?.key === batchKey
        ? { ...previous, rows: previous.rows.map((row) => (row.code === code ? update(row) : row)) }
        : previous,
    );
  }
  function returnToBatch() {
    setCard(undefined);
    setQuantity("1");
    setChecked([]);
    setLabelled(false);
    setZoom(false);
  }
  function openBatchCard(item: Card, qty: number) {
    setMessage("");
    setWarning("");
    setChecked([]);
    setLabelled(false);
    setQuantity(String(qty));
    setCard(item);
  }
  function enqueueLabels(items: { card: Card; qty: number }[]) {
    setWarning("");
    setMessage("");
    try {
      setLabelQueue(appendReturnLabels(labelQueue, items));
    } catch (error) {
      setWarning(error instanceof Error ? error.message : "Не удалось добавить этикетки.");
      return false;
    }
    const copies = items.reduce((sum, item) => sum + item.qty, 0);
    setMessage(`Добавлено в список этикеток ${copies} шт.`);
    return true;
  }
  function addToLabelQueue(item: Card, copies: number) {
    if (!enqueueLabels([{ card: item, qty: copies }])) return;
    field.current?.focus();
    field.current?.select();
  }

  useEffect(() => {
    if (!batchKey || batchOversize) return;
    const request = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ view: "returns", codes, related: "ozon" });
        const data = await catalogRequest<ReturnBatchSearch>(`/api/catalog?${params}`, undefined, request.signal);
        if (request.signal.aborted) return;
        const cards = new Map(data.items.map((item) => [item.id, item]));
        const matchesByCode = new Map(data.results.map(({ query, itemIds }) => [query, itemIds]));
        setBatchResult((previous) => {
          const priorRows = new Map(previous?.rows.map((entry) => [entry.code, entry]));
          const rows = codes.split(" ").map((code) => {
            const matches = (matchesByCode.get(code) ?? []).flatMap((id) => {
              const item = cards.get(id);
              return item && (market === "all" || item.market === market) ? [item] : [];
            });
            const old = previous?.key.startsWith(market + ":") ? priorRows.get(code) : undefined;
            const card =
              matches.find((item) => item.id === old?.card?.id && item.importId === old.card.importId) ??
              (matches.length === 1 ? matches[0] : undefined);
            const nextCard = card ? batchCard(card, old?.card) : null;
            return {
              code,
              matches,
              card: nextCard,
              quantity: priorRows.get(code)?.quantity,
              selected: old?.selected,
              verified: !!old?.verified && !!old.card && !!nextCard &&
                JSON.stringify(returnCard(old.card)) === JSON.stringify(returnCard(nextCard)),
            };
          });
          return { key: batchKey, rows };
        });
      } catch (failure) {
        if (!request.signal.aborted) {
          setBatchResult({
            key: batchKey,
            rows: [],
            error: failure instanceof Error ? failure.message : "Не удалось открыть справочник.",
          });
        }
      }
    }, codes.length > 30 ? 50 : 220);
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [batchKey, batchOversize, batchRetry, codes, market]);

  useEffect(() => {
    if (batchMode || code.length < 2 || card) return;
    const request = new AbortController();
    const timer = setTimeout(async () => {
      try {
        let result: ReturnSearchPage | undefined;
        if (returnBatchQueries(code, true).length === 1 && (/^\d+$/.test(code) || market === "OZON")) {
          const params = new URLSearchParams({ view: "returns", codes: code, related: "ozon" });
          const page = await catalogRequest<ReturnBatchSearch>("/api/catalog?" + params, undefined, request.signal);
          if (page.items.length) result = { items: page.items, total: page.items.length, exact: true };
        }
        result ??= await catalogRequest<ReturnSearchPage>(
          "/api/catalog?view=returns&q=" + encodeURIComponent(code),
          undefined,
          request.signal,
        );
        if (market !== "all") {
          const items = result.items.filter(item => item.market === market);
          result = { ...result, items, total: result.total === result.items.length ? items.length : result.total };
        }
        if (request.signal.aborted) return;
        const cards: Card[] = result.items.map((row) => {
          if (row.market !== "WB") return row;
          const variants = returnBarcodeChoices(row);
          if (variants.length > 1) {
            const primaryBarcode = row.primaryBarcode ?? row.barcode;
            if (variants.includes(code)) return { ...row, primaryBarcode, barcode: code };
            if (row.wbCode === code) return { ...row, primaryBarcode, barcode: "" };
            return { ...row, primaryBarcode };
          }
          if (!row.barcode && variants.length === 1) return { ...row, barcode: variants[0] };
          return row;
        });
        if (result.exact) {
          if (result.total === 1) setCard(cards[0]);
          else setMatches(cards);
          return;
        }
        const exact = cards.filter((row) => [row.sku, row.barcode].some((s) => s && catalogKey(s) === code));
        if (result.total === 1 && exact.length === 1) setCard(exact[0]);
        else if (result.total === cards.length && exact.length === 1 && catalogKey(exact[0].barcode) === code)
          setCard(exact[0]);
        else setMatches(cards);
      } catch (e) {
        if (!request.signal.aborted) setWarning(e instanceof Error ? e.message : "Не удалось открыть справочник.");
      } finally {
        if (!request.signal.aborted) setSearching(false);
      }
    }, /^(?:[A-Z]{2}\d{4}\.A\d{4}(?:\(OZ\))?|OZN\d{9,}|\d{13})$/i.test(code) ? 0 : 220);
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [code, card, query, batchMode, batchRetry, market]);

  const [catalogChange, setCatalogChange] = useState(0);
  useCatalogRefresh(
    () => {
      setCatalogChange((v) => v + 1);
      setBatchRetry((v) => v + 1);
    },
    busy || !!confirm || !!retry || !!batchAcceptance,
  );
  const appliedChange = useRef(0);
  useEffect(() => {
    if (appliedChange.current === catalogChange || busy || confirm || retry || batchAcceptance) return;
    if (!card) {
      appliedChange.current = catalogChange;
      return;
    }
    const controller = new AbortController();
    void catalogRequest<ReturnSearchPage>(
      "/api/catalog?view=returns&q=" + encodeURIComponent(card.sku),
      undefined,
      controller.signal,
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        const fresh = result.items.find((item) => item.id === card.id && item.importId === card.importId);
        appliedChange.current = catalogChange;
        const next = fresh && batchCard(fresh, card);
        if (JSON.stringify(next) === JSON.stringify(card)) return;
        setCard(next);
        setChecked([]);
        setLabelled(false);
        setWarning("Карточка изменилась в справочнике. Проверьте комплектность и штрихкод ещё раз.");
      })
      .catch(() => {
        if (!controller.signal.aborted) setWarning("Не удалось обновить карточку. Повторите поиск.");
      });
    return () => controller.abort();
  }, [catalogChange, card, busy, confirm, retry, batchAcceptance]);
  useEffect(() => {
    if (sound && (warning || error)) signal(false);
  }, [warning, error, sound]);
  function fly() {
    const source = panel.current?.querySelector(
      ".rv-photo img, .rv-search-result-row:has(.rv-search-result-select input:checked) img",
    );
    if (!source || !parcel.current || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const start = source.getBoundingClientRect(),
      end = parcel.current.getBoundingClientRect();
    const ghost = source.cloneNode(true) as HTMLImageElement;
    Object.assign(ghost.style, {
      position: "fixed",
      pointerEvents: "none",
      zIndex: "9999",
      width: "55px",
      height: "70px",
      borderRadius: "7px",
      top: start.y + "px",
      left: start.x + "px",
    });
    document.body.append(ghost);
    const x = end.x + end.width * 0.72 - start.x,
      y = end.y + end.height * 0.35 - start.y;
    ghost
      .animate(
        [
          { transform: "scale(1)" },
          { transform: "translate(" + x * 0.5 + "px," + (y * 0.5 - 70) + "px) rotate(12deg)" },
          { transform: "translate(" + x + "px," + y + "px) scale(.25)", opacity: 0 },
        ],
        { duration: 570, easing: "ease-in-out" },
      )
      .finished.then(
        () => ghost.remove(),
        () => ghost.remove(),
      );
  }
  function command(action: ReceiptAction): ReceiptCommand {
    return {
      requestId: crypto.randomUUID(),
      qty: action === "close" ? 1 : qty,
      employee,
      action,
      carton: box ? Number(box.id) : null,
      version: box?.version ?? 0,
      code: action === "close" ? "" : code,
      card: action !== "close" && card ? returnCard(card) : null,
      checked: action === "close" ? [] : checked,
      labelled,
      ...(action === "accept" && !box && newBoxName.trim() ? { boxName: newBoxName.trim() } : {}),
    };
  }
  async function save(input: ReturnWriteCommand, labelRows: readonly string[] = []) {
    if (busy) return;
    if (sound) enableSound();
    setBusy(true);
    setConfirm(undefined);
    setBatchAcceptance(undefined);
    setRename(undefined);
    setRemoval(undefined);
    setAddition(undefined);
    setWarning("");
    setMessage("");
    try {
      const result = await fetch("/api/returns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      const answer = await result.json();
      if (!result.ok || !answer.ok) {
        if (result.status < 500) {
          setRetry(undefined);
          if (input.action === "undo") setUndo(undefined);
          refresh();
          setWarning(answer.error || "Обновите данные.");
          return;
        }
        throw Error();
      }
      setRetry(undefined);
      if (sound) signal(true);
      const closedBatch = input.action === "accept-batch" && input.previousClosedAt;
      if (input.action === "accept" || (input.action === "accept-batch" && !closedBatch)) {
        setSealed(undefined);
        try {
          fly();
        } catch {
          /* Motion never affects the receipt. */
        }
      }
      const reversibleQty =
        input.action === "accept-batch"
          ? input.items.reduce((n, x) => n + x.qty, 0)
          : input.action !== "undo" && input.action in outcomes
            ? (input.qty ?? 1)
            : 0;
      setUndo(canCorrect && reversibleQty && !closedBatch ? { receipt: input.requestId, qty: reversibleQty } : undefined);
      if (input.action === "undo") {
        setMessage("Последняя приёмка отменена.");
      } else if (input.action === "accept-batch") {
        if (input.fromLabels) {
          const accepted = new Set(labelRows);
          setLabelQueue((rows) => rows.filter(({ id }) => !accepted.has(id)));
        }
        const total = input.items.reduce((sum, item) => sum + item.qty, 0);
        setBatchResult((previous) =>
          previous?.key === batchKey
            ? {
                ...previous,
                rows: previous.rows.map((row) => {
                  const selected = row.card;
                  return selected &&
                    input.items.some(
                      ({ card }) =>
                        card.id === selected.id &&
                        card.importId === selected.importId &&
                        card.barcode === selected.barcode,
                    )
                    ? { ...row, selected: false, verified: false }
                    : row;
                }),
              }
            : previous,
        );
        if (input.carton === null) setNewBoxName("");
        setMessage(input.previousClosedAt ? `Добавлено в закрытый короб ВОЗ${input.carton} · ${total} шт.` : `Добавлено в короб ${total} шт.`);
      } else if (input.action === "rename") {
        setMessage("Название короба сохранено.");
      } else if (input.action === "remove-box") {
        setMessage("Короб удалён.");
      } else if (input.action === "remove-items") {
        setMessage(`Из короба убрано ${input.removeQty} шт.`);
      } else if (input.action === "add-items") {
        setMessage(`В короб добавлено ${input.qty} шт.`);
      } else if (input.action === "close") {
        setSealed(box);
        const label = box?.id === String(input.carton) ? box.label : returnBoxLabel(input.carton!);
        setMessage("Короб «" + label + "» закрыт и доступен на складе.");
      } else {
        if (batchMode) {
          if (input.card)
            setBatchResult(
              (previous) =>
                previous && {
                  ...previous,
                  rows: previous.rows.map((row) =>
                    row.card?.id === input.card?.id ? { ...row, selected: false, verified: false } : row,
                  ),
                },
            );
          returnToBatch();
        } else reset("");
        if (input.action === "accept") setNewBoxName("");
        setMessage((input.card?.sku || input.code) + " · " + outcomes[input.action] + " · " + input.qty + " шт.");
      }
      refresh();
      requestAnimationFrame(() => field.current?.focus());
    } catch {
      setRetry({ command: input, labelRows });
      setWarning("Нет подтверждения записи. Повторите тот же запрос.");
    } finally {
      setBusy(false);
    }
  }
  const locked = busy || !!retry;
  const blocked = locked || !!error || !state;
  const target = box?.label ?? (newBoxName.trim() ? "короб «" + newBoxName.trim() + "»" : "новый короб");
  function chooseBatchAcceptance(entries: ReturnSearchSelection[], fromLabels = false, closed?: ReturnBoxTarget) {
    const destination = closed ?? box;
    if (blocked) return;
    setWarning("");
    setMessage("");
    setBatchAcceptance({
      target: closed ? closed.label + " · останется закрытым" : target,
      entries,
      command: {
        requestId: crypto.randomUUID(),
        action: "accept-batch",
        employee,
        ...(fromLabels ? { fromLabels: true } : {}),
        ...(closed?.closedAt ? { previousClosedAt: closed.closedAt } : {}),
        carton: destination ? Number(destination.id) : null,
        version: destination?.version ?? 0,
        ...(!destination && newBoxName.trim() ? { boxName: newBoxName.trim() } : {}),
        items: entries.map(({ card, qty }) => ({ card: returnCard(card), qty })),
      },
    });
  }
  function chooseRemoval(targetBox: ReturnBox, item?: ReturnBoxItem) {
    setRemoval({ box: targetBox, item, quantity: "1" });
  }
  const removeQty = Number(removal?.quantity);
  const removalQuantityError =
    removal?.item && (!/^\d+$/.test(removal.quantity) || removeQty < 1 || removeQty > removal.item.qty)
      ? `Введите от 1 до ${removal.item.qty} шт.`
      : undefined;
  const quantityControl = (
    <div className="rv-quantity">
      <label htmlFor="rv-qty">Количество</label>
      <div>
        <button
          aria-label="Уменьшить количество"
          disabled={locked || !validQty || qty <= 1}
          onClick={() => changeQty(String(qty - 1))}
        >
          <Minus size={18} />
        </button>
        <input
          id="rv-qty"
          inputMode="numeric"
          value={quantity}
          aria-invalid={!validQty}
          disabled={locked}
          onFocus={(e) => e.target.select()}
          onChange={(e) => changeQty(e.target.value.trim())}
        />
        <button
          aria-label="Увеличить количество"
          disabled={locked || !validQty || qty >= maxReturnQty}
          onClick={() => changeQty(String(qty + 1))}
        >
          <Plus size={18} />
        </button>
      </div>
      шт.
      {!validQty && <small role="alert">Введите от 1 до {maxReturnQty} шт.</small>}
    </div>
  );
  const notices = (message || warning || error || undo) && (
    <div role={warning || error ? "alert" : "status"} className="rv-message">
      <span>{warning || error || message || "Последняя приёмка"}</span>
      {undo && !warning && !error && !retry && (
        <Button
          disabled={blocked}
          onClick={() => void save({ action: "undo", employee, requestId: crypto.randomUUID(), receipt: undo.receipt })}
        >
          <Undo2 size={16} /> Отменить · {undo.qty} шт.
        </Button>
      )}
      {retry ? (
        <Button disabled={busy} onClick={() => void save(retry.command, retry.labelRows)}>
          Повторить запрос
        </Button>
      ) : error ? (
        <Button onClick={refresh}>Обновить</Button>
      ) : null}
    </div>
  );
  const removalDialog = removal && (
    <Dialog
      title={removal.item ? "Убрать товар из короба" : "Удалить короб?"}
      onClose={() => setRemoval(undefined)}
      initialFocusId={removal.item && removal.item.qty > 1 ? "rv-remove-qty" : undefined}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (blocked || removalQuantityError) return;
          void save({
            requestId: crypto.randomUUID(),
            employee,
            action: removal.item ? "remove-items" : "remove-box",
            carton: Number(removal.box.id),
            version: removal.box.version,
            previousClosedAt: removal.box.closedAt,
            ...(removal.item ? { itemIds: [removal.item.id], removeQty } : {}),
            card: null,
            code: "",
            checked: [],
            labelled: false,
          });
        }}
      >
        <p>{removal.item ? itemSummary(removal.box, removal.item) : `${removal.box.label} · ${removal.box.qty} шт.`}</p>
        {removal.item && removal.item.qty > 1 && (
          <Field
            id="rv-remove-qty"
            label="Сколько штук убрать"
            inputMode="numeric"
            value={removal.quantity}
            onFocus={(event) => event.target.select()}
            onChange={(event) => setRemoval({ ...removal, quantity: event.target.value.trim() })}
            error={removalQuantityError}
            hint={`Останется в коробе: ${removal.item.qty - removeQty} шт. этого артикула.`}
          />
        )}
        {removal.item && !removalQuantityError && removeQty === removal.box.qty && (
          <p>Короб опустеет и будет удалён.</p>
        )}
        <div className="rv-footer">
          <Button onClick={() => setRemoval(undefined)}>Отмена</Button>
          <Button type="submit" danger disabled={blocked || !!removalQuantityError}>
            Удалить
          </Button>
        </div>
      </form>
    </Dialog>
  );
  if (tab !== "Приёмка")
    return (
      <>
        {notices}
        {tab === "Мои короба" ? (
          <Boxes
            boxes={state?.boxes ?? []}
            day={day}
            onDayChange={setDay}
            onRefresh={refresh}
            loading={!state && !error}
            onAdd={canCorrect ? (box, item) => setAddition({ box, item }) : undefined}
            onRemove={canCorrect ? chooseRemoval : undefined}
            disabled={blocked}
          />
        ) : <section className="rv-panel">
          <div className="rv-bar">
            <h2>{tab}</h2>
            <label>
              Дата работы, МСК{" "}
              <input type="date" value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />
            </label>
            <Button onClick={refresh}>
              <RefreshCw size={17} />
              Обновить
            </Button>
          </div>
          {state ? (
            <Productivity lines={state.lines} />
          ) : (
            !error && <p role="status">Загружаем…</p>
          )}
        </section>}
        {removalDialog}
        {addition && (
          <AddToClosedBoxDialog
            {...addition}
            disabled={blocked}
            onClose={() => setAddition(undefined)}
            onAdd={(qty) =>
              void save({
                requestId: crypto.randomUUID(),
                employee,
                action: "add-items",
                carton: Number(addition.box.id),
                version: addition.box.version,
                previousClosedAt: addition.box.closedAt,
                itemIds: [addition.item.id],
                qty,
                card: null,
                code: "",
                checked: [],
                labelled: true,
              })
            }
          />
        )}
      </>
    );
  return (
    <>
      {notices}
      <div className="rv-shift">
        <strong>Сегодня</strong>
        {Object.entries(outcomes).map(([key, title]) => (
          <span key={key}>
            {key === "accept" ? "Принято" : title}{" "}
            <b>{state ? state.lines.reduce((n, x) => n + (x.action === key ? x.qty : 0), 0) : "—"}</b>
          </span>
        ))}
        <span>
          Закрыто коробов <b>{state ? state.boxes.filter((b) => b.closedAt).length : "—"}</b>
        </span>
        <button
          aria-pressed={sound}
          aria-label="Звуковые сигналы"
          onClick={() => {
            try {
              localStorage.setItem("ritm.return.sound", sound ? "off" : "on");
            } catch {
              /* Session only */
            }
            if (!sound) enableSound();
            setSound(!sound);
          }}
        >
          {sound ? <Volume2 size={18} /> : <VolumeX size={18} />} Звук
        </button>
      </div>
      <div
        className="rv-columns"
        onPointerDown={() => {
          if (sound) enableSound();
        }}
      >
        <section ref={panel} className="rv-panel rv-intake">
          <div className="rv-market-filter" role="group" aria-label="Маркетплейс товара">
            {(["all", "WB", "OZON"] as const).map(value => (
              <Button key={value} primary={market === value} aria-pressed={market === value}
                disabled={locked} onClick={() => {
                  if (market === value) return;
                  setMarket(value);
                  setBatchResult(previous => previous?.key === batchKey ? previous : undefined);
                  reset(query);
                }}>
                {value === "all" ? "Все" : value === "OZON" ? "Ozon" : "WB"}
              </Button>
            ))}
            <small>По коду WB можно найти этикетку Ozon. Проверьте магазин перед печатью.</small>
          </div>
          <div className="rv-search-line">
            <div className="rv-search">
              <Search />
              <input
                autoFocus
                ref={field}
                disabled={locked}
                maxLength={maxReturnBatchQueryLength}
                aria-label="Артикул, код WB или штрихкод"
                placeholder="Артикул, код WB или штрихкод"
                autoComplete="off"
                value={query}
                onChange={(e) => reset(e.target.value)}
                onPaste={(event) => {
                  const text = event.clipboardData.getData("text");
                  if (!/[\r\n\t]/.test(text)) return;
                  event.preventDefault();
                  const { value, selectionStart, selectionEnd } = event.currentTarget;
                  const next =
                    value.slice(0, selectionStart ?? value.length) +
                    text.trim().replace(/\s+/gu, " ") +
                    value.slice(selectionEnd ?? value.length);
                  if (next.length > maxReturnBatchQueryLength) {
                    setWarning(`Вставьте до ${maxReturnBatchArticles} артикулов за раз.`);
                    return;
                  }
                  reset(next);
                }}
              />
              {query && (
                <button
                  aria-label="Очистить"
                  disabled={locked}
                  onClick={() => {
                    reset("");
                    field.current?.focus();
                  }}
                >
                  <X />
                </button>
              )}
              <button
                aria-label="Сканировать в поле поиска"
                onClick={() => {
                  field.current?.focus();
                  field.current?.select();
                }}
              >
                <ScanBarcode />
              </button>
            </div>
            {list && !card && (
              <Button
                disabled={locked}
                onClick={async () => {
                  try {
                    const text = (await navigator.clipboard.readText()).trim().replace(/\s+/gu, " ");
                    if (!text || text.length > maxReturnBatchQueryLength || !returnBatchQueries(text, true).length) {
                      setWarning("Вставьте один столбец с артикулами, кодами WB или штрихкодами.");
                      return;
                    }
                    reset(text);
                  } catch {
                    field.current?.focus();
                    setWarning("Вставьте столбец в строку поиска через Ctrl+V.");
                  }
                }}
              >
                <Sheet size={18} /> Вставить из Excel
              </Button>
            )}
          </div>
          {!card && (
            <p className="rv-search-hint">
              Введите артикулы, коды WB или штрихкоды через пробел или вставьте столбец из Excel.
            </p>
          )}
          {batchMode && !card ? (
            batchOversize ? (
              <p role="alert">Укажите до {maxReturnBatchArticles} артикулов за раз.</p>
            ) : !activeBatch && !pendingRows.length ? (
              <p role="status">Ищем артикулы в справочнике…</p>
            ) : activeBatch?.error ? (
              <div className="rv-message" role="alert">
                {activeBatch.error}
                <Button
                  disabled={locked}
                  onClick={() => {
                    setBatchResult(undefined);
                    setBatchRetry((value) => value + 1);
                  }}
                >
                  Повторить поиск
                </Button>
              </div>
            ) : (
              <>
              {!activeBatch && <p className="rv-result-updating" role="status">Обновляем список…</p>}
              <ReturnSearchResults
                rows={activeBatch?.rows ?? pendingRows}
                disabled={locked || !activeBatch}
                acceptDisabled={blocked}
                onChoose={(code, chosen) =>
                  updateBatchRow(code, (row) => ({
                    ...row,
                    verified: false,
                    card: batchCard(chosen, row.card?.id === chosen.id ? chosen : undefined),
                  }))
                }
                onVerified={(code, verified) => updateBatchRow(code, (row) => ({ ...row, verified }))}
                onQuantity={(code, quantity) => updateBatchRow(code, (row) => ({ ...row, quantity, verified: false }))}
                onSelect={(code, selected) => updateBatchRow(code, (row) => ({ ...row, selected }))}
                onSelectAll={(selected) =>
                  setBatchResult((previous) =>
                    previous?.key === batchKey
                      ? {
                          ...previous,
                          rows: previous.rows.map((row) =>
                            row.card && !missingLabelFields(row.card, true).length ? { ...row, selected } : row,
                          ),
                        }
                      : previous,
                  )
                }
                onOpen={openBatchCard}
                onAccept={chooseBatchAcceptance}
                onPdf={async (entries) => {
                  setBusy(true);
                  setWarning("");
                  try {
                    const { buildReturnLabelsPdf } = await import("../exports/return-labels");
                    const { downloadPdf } = await import("../exports/download-pdf");
                    const pdf = await buildReturnLabelsPdf(
                      entries.map(({ card, qty }) => ({ product: card, copies: qty })),
                    );
                    downloadPdf(pdf, "Возвраты — Этикетки — " + moscowDay() + ".pdf");
                  } catch (e) {
                    setWarning(e instanceof Error ? e.message : "Не удалось подготовить PDF.");
                  } finally {
                    setBusy(false);
                  }
                }}
                onQueue={(entries) => {
                  if (!enqueueLabels(entries)) return;
                  const added = new Set(entries.map(({ code }) => code));
                  setBatchResult((previous) =>
                    previous?.key === batchKey
                      ? {
                          ...previous,
                          rows: previous.rows.map((row) => (added.has(row.code) ? { ...row, selected: false } : row)),
                        }
                      : previous,
                  );
                }}
              />
              </>
            )
          ) : (
            <>
              {batchMode && (
                <Button disabled={locked} onClick={returnToBatch}>
                  <ArrowLeft size={17} /> К результатам поиска
                </Button>
              )}
              <div className="rv-review">
                {code && !searching && !card && !matches.length && quantityControl}
                <button
                  disabled={blocked || !code || searching || !validQty}
                  onClick={() => setConfirm(command("review"))}
                >
                  {card ? "На проверку" : "Не нашли товар? На проверку"}
                </button>
              </div>
              {!card ? (
                searching ? (
                  <p role="status">Ищем в справочнике…</p>
                ) : matches.length ? (
                  <div className="rv-matches">
                    <h3>Выберите товар и магазин</h3>
                    {matches.map((item) => (
                      <button
                        key={item.id}
                        data-rv-market={item.market}
                        disabled={locked}
                        onClick={() => {
                          setCard(item);
                          setMatches([]);
                        }}
                      >
                        <Photo card={item} />
                        <MarketProduct product={item} />
                        <MarketChevron />
                      </button>
                    ))}
                  </div>
                ) : !code && recent.length && !list ? (
                  <div className="rv-recent">
                    <h3>Последние принятые сегодня</h3>
                    {recent.map((line, i) => {
                      const item = state?.boxes
                        .find((b) => Number(b.id) === line.carton)
                        ?.items.find((x) => x.sku === line.sku);
                      return (
                        <button key={i} disabled={locked} onClick={() => reset(line.sku)}>
                          {item && (
                            <ProductPhoto
                              sku={item.sku}
                              importId={item.catalogImportId || ""}
                              id={item.photoId}
                              sourceUrl={item.photoUrl}
                            />
                          )}
                          <span>
                            <b>{line.sku}</b>
                            <small>{item?.name}</small>
                          </span>
                          <span>{line.cartonLabel ?? "ВОЗ" + line.carton}</span>
                          <b>{line.qty} шт.</b>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="rv-empty">
                    <ScanBarcode size={58} />
                    <h2>{code.length < 2 ? "Найдите товар" : "Товар не найден"}</h2>
                    <p>
                      {code.length < 2
                        ? "Введите артикул с листа или отсканируйте штрихкод."
                        : "Проверьте артикул или отложите товар на проверку."}
                    </p>
                  </div>
                )
              ) : (
                <>
                  <div className="rv-product">
                    <div>
                      <button className="rv-photo" aria-label="Увеличить фото" onClick={() => setZoom(true)}>
                        <Photo card={card} />
                        <ZoomIn />
                      </button>
                      <span className="rv-source">
                        <CircleCheck size={18} />
                        {card.wbExport ? "Выгрузка с WB" : "Из справочника РИТМ"}
                      </span>
                    </div>
                    <div className="rv-details">
                      <h2>{card.sku}</h2>
                      <div className="rv-market" data-rv-market={card.market}>
                        <MarketBadge market={card.market} store={card.store} />
                        {card.wbCode && <span>Код WB {card.wbCode}</span>}
                      </div>
                      <p>{card.name}</p>
                      <div className="rv-spec">
                        {[
                          ["Размер", card.size],
                          ["Упаковка", card.packaging],
                          ["Листов", count],
                        ].map(([label, v]) => (
                          <div key={label}>
                            {label}
                            <strong>{v || "—"}</strong>
                          </div>
                        ))}
                      </div>
                      {quantityControl}
                      {count > 0 && (
                        <>
                          <div className="rv-bar">
                            <h3>{qty > 1 && validQty ? "Проверить у всех · " + qty + " шт." : "Комплектность"}</h3>
                            <b>{checked.length} из {count}</b>
                          </div>
                          <div className="rv-sheets">
                            {Array.from({ length: count }, (_, i) => i + 1).map((n) => (
                              <button
                                disabled={locked}
                                key={n}
                                aria-pressed={checked.includes(n)}
                                onClick={() =>
                                  setChecked((prev) => (prev.includes(n) ? prev.filter((v) => v !== n) : [...prev, n]))
                                }
                              >
                                <span>{checked.includes(n) && <Check size={16} />}</span>Лист {n}
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                      <div className="rv-label">
                        <strong>Внутренний ШК товара</strong>
                        {returnBarcodeChoices(card).length > 1 && (
                          <label className="rv-bar">
                            Баркод варианта
                            <select
                              value={card.barcode}
                              disabled={locked}
                              onChange={(event) => {
                                const barcode = event.target.value;
                                setCard({ ...card, barcode });
                                setLabelled(false);
                              }}
                            >
                              {!card.barcode && (
                                <option value="" disabled>
                                  Выберите баркод
                                </option>
                              )}
                              {returnBarcodeChoices(card).map((barcode) => (
                                  <option key={barcode} value={barcode}>
                                    {barcode}
                                  </option>
                                ))}
                            </select>
                          </label>
                        )}
                        <div className="rv-bar">
                          <Barcode value={card.barcode} />
                          <Button
                            disabled={locked || !!missing.length || !validQty}
                            onClick={async () => {
                              setBusy(true);
                              setWarning("");
                              try {
                                await printBarcode(card, qty);
                              } catch (e) {
                                setWarning(e instanceof Error ? e.message : "Ошибка печати.");
                              } finally {
                                setBusy(false);
                              }
                            }}
                          >
                            <Printer size={20} />
                            Печать ШК{validQty && qty > 1 ? " × " + qty : ""}
                          </Button>
                        </div>
                        <div className="rv-bar">
                          <Button
                            disabled={locked || !!missing.length || !validQty}
                            onClick={() => addToLabelQueue(card, qty)}
                          >
                            <Plus size={18} />
                            Добавить в список этикеток
                          </Button>
                        </div>
                        {missing.length ? (
                          <small role="alert">Не заполнено — {missing.join(", ")}</small>
                        ) : (
                          <label className="rv-check">
                            <input
                              type="checkbox"
                              disabled={locked || !validQty}
                              checked={labelled}
                              onChange={(e) => setLabelled(e.target.checked)}
                            />
                            {validQty && qty > 1 ? "ШК наклеены на все " + qty + " шт." : "ШК наклеен на товар"}
                          </label>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="rv-actions">
                    <Button
                      className="rv-warn"
                      disabled={blocked || !validQty || (!!count && checked.length === count)}
                      onClick={() => setConfirm(command("incomplete"))}
                    >
                      <AlertTriangle size={20} />
                      Некомплект
                    </Button>
                    <Button danger disabled={blocked || !validQty} onClick={() => setConfirm(command("defect"))}>
                      <CircleX size={20} />
                      Брак
                    </Button>
                    <Button
                      primary
                      disabled={
                        blocked || !validQty || checked.length !== count || !labelled || !!missing.length
                      }
                      onClick={() => void save(command("accept"))}
                    >
                      <Plus />
                      <span>
                        Добавить в {target} · {validQty ? qty : "—"} шт.
                      </span>
                    </Button>
                  </div>
                </>
              )}
            </>
          )}
        </section>
        <div className="rv-side">
          <section className="rv-panel rv-current">
            <div className="rv-bar">
              <h2>Текущий короб</h2>
              <button aria-label="Обновить короб" onClick={refresh} disabled={locked}>
                <RefreshCw size={18} />
              </button>
            </div>
            <div className="rv-box-hero" ref={parcel}>
              <div>
                <strong>{sealed ? "ВОЗ" + sealed.id : box ? "ВОЗ" + box.id : "Новый короб"}</strong>
                <span>{sealed?.name || box?.name || (!box && !sealed ? newBoxName : "")}</span>
                <small>{sealed ? "Закрыт" : box ? "Открыт" : "Ожидает приёмки"}</small>
              </div>
              <LiveBox qty={sealed?.qty ?? box?.qty ?? 0} sealed={!!sealed} />
            </div>
            {state ? (
              box ? (
                <>
                  <div className="rv-box-tools">
                    <h3>
                      Артикулов · {box.itemCount}　{box.qty} шт.
                    </h3>
                    <details
                      onBlur={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
                      }}
                    >
                      <summary aria-label="Действия с коробом">
                        <Ellipsis />
                      </summary>
                      <div>
                        <Button disabled={blocked} onClick={() => setRename({ box, name: box.name ?? "" })}>
                          <Pencil size={17} /> Изменить название
                        </Button>
                        {canCorrect && (
                          <Button danger disabled={blocked} onClick={() => chooseRemoval(box)}>
                            <Trash2 size={17} /> Удалить короб
                          </Button>
                        )}
                      </div>
                    </details>
                  </div>
                  <BoxContents box={box} onRemove={canCorrect ? chooseRemoval : undefined} disabled={blocked} />
                  <div className="rv-footer">
                    <Button disabled={blocked} onClick={() => setConfirm(command("close"))}>
                      <PackageCheck /> Закрыть короб
                    </Button>
                  </div>
                </>
              ) : (
                <div className="rv-empty">
                  <label className="rv-box-name">
                    Название короба
                    <input
                      disabled={locked}
                      maxLength={maxReturnBoxNameLength}
                      placeholder="Например, Магниты"
                      value={newBoxName}
                      onChange={(e) => setNewBoxName(e.target.value)}
                    />
                  </label>
                  <p>Название по желанию. Номер ВОЗ появится с первым товаром.</p>
                  <Button onClick={() => onTab("Мои короба")}>Мои короба</Button>
                </div>
              )
            ) : (
              !error && <p>Загружаем короб…</p>
            )}
          </section>
          {labelQueue.length > 0 && (
            <ReturnLabelQueue
              entries={labelQueue} onChange={setLabelQueue} disabled={locked} blocked={blocked}
              target={target} closedTargets={canCorrect ? state?.closedTargets ?? [] : []}
              onAccept={(rows, closed) => chooseBatchAcceptance(
                rows.map(({ id, product, copies }) => ({ code: id, card: product, qty: copies })), true, closed,
              )}
            />
          )}
        </div>
      </div>
      {removalDialog}
      {batchAcceptance && (
        <ReturnBatchAcceptDialog
          entries={batchAcceptance.entries}
          target={batchAcceptance.target}
          fromLabels={batchAcceptance.command.fromLabels}
          disabled={blocked}
          onClose={() => setBatchAcceptance(undefined)}
          onConfirm={() => {
            if (blocked) return;
            const labelRows = batchAcceptance.command.fromLabels ? batchAcceptance.entries.map(({ code }) => code) : [];
            void save({ ...batchAcceptance.command, complete: true, labelled: true }, labelRows);
          }}
        />
      )}
      {zoom && card && (
        <Dialog title={card.sku} className="rv-zoom" onClose={() => setZoom(false)}>
          <Photo card={card} />
        </Dialog>
      )}
      {confirm && (
        <Dialog
          title={confirm.action === "close" ? "Закрыть короб?" : "Подтвердите результат"}
          onClose={() => setConfirm(undefined)}
        >
          <p>
            {confirm.action === "close"
              ? (box?.label ?? returnBoxLabel(confirm.carton!)) +
                (box?.id === String(confirm.carton) ? ` · ${box.qty} шт.` : "") +
                ". Короб попадёт в отчёт склада. Следующий короб откроется с первым товаром."
              : (confirm.card?.sku || confirm.code) +
                " · " +
                outcomes[confirm.action] +
                " · " +
                confirm.qty +
                " шт. В короб не попадут."}
          </p>
          {confirm.action === "incomplete" && !!count && (
            <p>
              Отсутствуют листы{" "}
              {Array.from({ length: count }, (_, i) => i + 1)
                .filter((n) => !checked.includes(n))
                .join(", ")}
            </p>
          )}
          <div className="actions">
            <Button onClick={() => setConfirm(undefined)}>Назад</Button>
            <Button primary disabled={blocked} onClick={() => void save(confirm)}>
              Подтвердить
            </Button>
          </div>
        </Dialog>
      )}
      {rename && (
        <Dialog
          title={"Название короба " + returnBoxLabel(rename.box.id)}
          initialFocusId="rv-rename-box"
          onClose={() => setRename(undefined)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (blocked || rename.name.trim() === (rename.box.name ?? "")) return;
              void save({
                ...command("close"),
                action: "rename",
                carton: Number(rename.box.id),
                version: rename.box.version,
                boxName: rename.name,
                previousBoxName: rename.box.name ?? "",
              });
            }}
          >
            <label className="rv-box-name">
              Новое название
              <input
                id="rv-rename-box"
                maxLength={maxReturnBoxNameLength}
                value={rename.name}
                onChange={(e) => setRename({ ...rename, name: e.target.value })}
              />
            </label>
            <div className="actions">
              <Button onClick={() => setRename(undefined)}>Отмена</Button>
              <Button primary type="submit" disabled={blocked || rename.name.trim() === (rename.box.name ?? "")}>
                Сохранить
              </Button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}

export default function Returns({
  onBack,
  assigned,
  canCorrect,
}:
  | { onBack: () => void; assigned?: never; canCorrect?: boolean }
  | { assigned: ReturnEmployee; onBack?: never; canCorrect?: never }) {
  const [employee, setEmployee] = useState<ReturnEmployee | undefined>(assigned);
  const [list, setList] = useState(false);
  const [tab, setTab] = useState<Tab>("Приёмка");
  const [logoutError, setLogoutError] = useState(false);
  useEffect(() => {
    if (assigned) document.title = "RITM Возвраты · " + assigned;
  }, [assigned]);
  async function logout() {
    try {
      const response = await fetch("/api/access/returns/logout", { method: "POST" });
      if (!response.ok && response.status !== 403) throw Error();
      try {
        localStorage.setItem("av2-return-session", crypto.randomUUID());
      } catch {
        /* Optional */
      }
      location.replace("?view=returns");
    } catch {
      setLogoutError(true);
    }
  }
  return (
    <div className="rv rv-desk">
      <header>
        <div className="rv-nav">
          {assigned ? (
            <span className="rv-brand">
              <b>RITM</b> Возвраты
            </span>
          ) : (
            <button onClick={onBack} title="Перейти в Сборку">
              <b>RITM</b> Возвраты
            </button>
          )}
          {employee ? (
            <>
              <nav aria-label="Возвраты">
                {tabs.map((t) => (
                  <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
                    {t}
                  </button>
                ))}
              </nav>
              {assigned ? (
                <>
                  <span className="rv-avatar">{assigned[0]}</span>
                  <strong>{assigned}</strong>
                  <button onClick={() => void logout()}>Выйти</button>
                </>
              ) : (
                <>
                  <button
                    onClick={() => {
                      setEmployee(undefined);
                      setTab("Приёмка");
                    }}
                  >
                    <span aria-hidden="true" className="rv-avatar">
                      {employee[0]}
                    </span>
                    {employee} · Сменить
                  </button>
                  <button onClick={onBack}>В Сборку</button>
                </>
              )}
            </>
          ) : (
            <button onClick={onBack}>
              <ArrowLeft size={18} />В Сборку
            </button>
          )}
        </div>
        <div className="rv-title">
          <h1>{tab === "Приёмка" ? "Приёмка возвратов" : tab}</h1>
          {employee && tab === "Приёмка" && (
            <div className="rv-modes">
              <button aria-pressed={!list} onClick={() => setList(false)}>
                <ScanBarcode size={20} /> По одному
              </button>
              <button aria-pressed={list} onClick={() => setList(true)}>
                <List size={20} /> Списком
              </button>
            </div>
          )}
        </div>
      </header>
      <main>
        {logoutError && <p role="alert">Не удалось выйти. Проверьте соединение и повторите.</p>}
        {employee ? (
          <Intake
            list={list}
            setList={setList}
            key={employee}
            employee={employee}
            tab={tab}
            onTab={setTab}
            canCorrect={Boolean(assigned || canCorrect)}
          />
        ) : (
          <section className="rv-panel rv-staff">
            <h2>Кто принимает возвраты?</h2>
            {returnEmployees.map((person) => (
              <button
                key={person}
                onClick={() => {
                  setEmployee(person);
                  setTab("Приёмка");
                }}
              >
                <span aria-hidden="true" className="rv-avatar">
                  {person[0]}
                </span>
                {person}
              </button>
            ))}
          </section>
        )}
      </main>
    </div>
  );
}
