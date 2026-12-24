import { useState, type FormEvent } from "react";
import { Download } from "lucide-react";
import type { ReturnBox, ReturnState } from "../../shared/returns";
import { catalogRequest } from "../catalog-client";
import { Button, Dialog } from "../ui";

type NumberIssue = { label: string; reason: "missing" | "ambiguous" | "invalid" };
type NumberPreview = { boxes: ReturnBox[]; issues: NumberIssue[] };

function boxNumber(input: string): string | null {
  // ВОЗ is sometimes typed as VOZ or read from a label as BO3. Match a
  // complete positive number after a recognized prefix, never a partial label.
  const match = input.toLocaleUpperCase("ru-RU").match(/^(?:[ВBV][ОO0][ЗZ3])?(\d+)$/u);
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number > 0 ? String(number) : null;
}

const nameKey = (name: string) => name.trim().normalize("NFC").toLocaleUpperCase("ru-RU");

function enteredReturnBoxName(box: ReturnBox) {
  return box.name?.trim() || box.label.split(" · ").slice(1).join(" · ").trim();
}

export function returnBoxDisplayName(box: ReturnBox) {
  return enteredReturnBoxName(box) || "Без названия";
}

export function findReturnBoxes(input: string, all: readonly ReturnBox[]): NumberPreview {
  const boxes: ReturnBox[] = [];
  const issues: NumberIssue[] = [];
  const seen = new Set<string>();
  const picked = new Set<string>();
  const byNumber = new Map<string, ReturnBox[]>();
  const byName = new Map<string, ReturnBox[]>();
  function index(map: Map<string, ReturnBox[]>, key: string, box: ReturnBox) {
    const matches = map.get(key) ?? [];
    if (!matches.includes(box)) matches.push(box);
    map.set(key, matches);
  }
  for (const box of all) {
    const [label] = box.label.split(" · ");
    const number = boxNumber(label);
    if (number) index(byNumber, number, box);
    const internalName = nameKey(enteredReturnBoxName(box));
    if (internalName) index(byName, internalName, box);
    index(byName, nameKey(box.label), box);
  }
  const tokens = input.split(/[\r\n,;]+/u).map(part => part.trim()).filter(Boolean).flatMap(part => {
    if (byName.has(nameKey(part))) return [part];
    const numbers = part.replace(/(^|\s)([ВBV][ОO0][ЗZ3])\s+(\d+)(?=$|\s)/giu, "$1$2$3");
    const words = numbers.split(/\s+/u);
    // Keep an unknown multiword name intact; its last numeric word must not
    // accidentally select an unrelated numbered box.
    return words.every(word => boxNumber(word) || byName.has(nameKey(word))) ? words : [part];
  });
  for (const label of tokens) {
    const number = boxNumber(label);
    const name = nameKey(label);
    const key = number ?? `name:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const matches = (number ? byNumber.get(number) : byName.get(name)) ?? [];
    if (matches.length !== 1) {
      const invalid = !number && /^(?:[ВBV][ОO0][ЗZ3]|\d+)[\d\s]*$/u.test(name);
      issues.push({ label, reason: matches.length ? "ambiguous" : invalid ? "invalid" : "missing" });
      continue;
    }
    const box = matches[0];
    if (!picked.has(box.id)) {
      picked.add(box.id);
      boxes.push(box);
    }
  }
  return { boxes, issues };
}

export async function returnBoxesWorkbook(boxes: ReturnBox[], day?: string, at = new Date().toISOString()) {
  const { warehouseWorkbook } = await import("../exports/excel");
  const book = warehouseWorkbook(boxes.map(box => ({ ...box, label: returnBoxDisplayName(box) })), at);
  const labelWidth = boxes.reduce((width, box) => Math.max(width, returnBoxDisplayName(box).length + 4), 18);
  for (const name of ["Складские короба", "Состав"]) {
    book.getWorksheet(name)!.getColumn(1).width = labelWidth;
  }
  const summary = book.getWorksheet("Складские короба")!;
  const employeeColumn = summary.getColumn(8);
  employeeColumn.width = 22;
  employeeColumn.header = "Сотрудник";
  for (const [index, box] of boxes.entries()) {
    const row = summary.getRow(index + 2);
    row.getCell(8).value = box.employee;
    row.getCell(8).style = { ...row.getCell(7).style };
  }
  summary.getCell("H1").style = { ...summary.getCell("G1").style };
  // The visible labels are staff-entered names. Preserve a stable identity in
  // hidden columns, including for duplicate names and unnamed boxes.
  const composition = book.getWorksheet("Состав")!;
  for (const [sheet, column] of [[summary, 9], [composition, 10]] as const) {
    const identity = sheet.getColumn(column);
    identity.header = "ID короба РИТМ";
    identity.numFmt = "@";
    identity.hidden = true;
  }
  let itemRow = 2;
  for (const [index, box] of boxes.entries()) {
    summary.getCell(index + 2, 9).value = box.id;
    for (let offset = 0; offset < box.items.length; offset++) {
      composition.getCell(itemRow + offset, 10).value = box.id;
    }
    itemRow += box.items.length;
  }
  summary.autoFilter = { from: { row: 1, column: 1 }, to: { row: summary.rowCount, column: 8 } };
  const info = book.getWorksheet("Параметры")!;
  info.getCell("B5").value = "Возвраты · Состав выбранных коробов, МСК. Выгрузка не изменяет остатки, выработку или статусы.";
  for (const data of [["Дата закрытия", day || "За всё время"],
    ["Открытые короба", boxes.filter(box => !box.closedAt).length],
    ["Закрытые короба", boxes.filter(box => !!box.closedAt).length]]) {
    info.addRow(data).eachCell((cell, column) => { cell.style = { ...info.getRow(4).getCell(column).style }; });
  }
  info.autoFilter = { from: { row: 1, column: 1 }, to: { row: info.rowCount, column: 2 } };
  return book;
}

export async function downloadReturnBoxes(boxes: ReturnBox[], day?: string) {
  const book = await returnBoxesWorkbook(boxes, day);
  const { downloadWorkbook } = await import("../exports/excel");
  await downloadWorkbook(book, `Возвраты — короба — ${day || "за всё время"}.xlsx`);
}

const issueText: Record<NumberIssue["reason"], string> = {
  missing: "Короб не найден. Проверьте номер или название.",
  ambiguous: "Несколько коробов с этим номером или названием. Укажите точный номер ВОЗ.",
  invalid: "Неверный номер. Укажите число, номер ВОЗ или название короба.",
};

function sameSelection(a: NumberPreview, b: NumberPreview) {
  return JSON.stringify([a.boxes.map(box => box.id), a.issues]) === JSON.stringify([b.boxes.map(box => box.id), b.issues]);
}

export function ReturnNumberExport({ onClose }: { onClose(): void }) {
  const [numbers, setNumbers] = useState("");
  const [preview, setPreview] = useState<NumberPreview | null>(null);
  const [busy, setBusy] = useState<"search" | "download" | null>(null);
  const [error, setError] = useState("");
  const found = preview?.boxes.length ?? 0;

  async function readPreview() {
    const { boxes } = await catalogRequest<ReturnState>("/api/returns?day=all");
    return findReturnBoxes(numbers, boxes);
  }

  async function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !numbers.trim()) return;
    setPreview(null);
    setError("");
    setBusy("search");
    try {
      setPreview(await readPreview());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось найти короба.");
    } finally {
      setBusy(null);
    }
  }

  async function download() {
    if (busy || !preview?.boxes.length) return;
    setBusy("download");
    setError("");
    try {
      const current = await readPreview();
      if (!sameSelection(preview, current)) {
        setPreview(current);
        setError("Список найденных коробов изменился. Проверьте результат и снова нажмите «Скачать Excel».");
        return;
      }
      await downloadReturnBoxes(current.boxes);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось скачать отчёт.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog title="Скачать состав по номерам" busy={busy !== null} onClose={onClose} initialFocusId="return-number-list">
      <form className="stack" onSubmit={find}>
        <div className="field-wrap">
          <label className="label" htmlFor="return-number-list">Названия или номера коробов возвратов</label>
          <textarea id="return-number-list" className="field" rows={5} spellCheck={false}
            placeholder={"Р16\nТубусы 66"} value={numbers} disabled={busy !== null} aria-describedby="return-number-help"
            onChange={event => { setNumbers(event.target.value); setPreview(null); setError(""); }} />
          <span id="return-number-help" className="muted">Номера разделяйте новой строкой, пробелом или запятой. Названия коробов вводите отдельной строкой или через запятую. Поиск за всё время.</span>
        </div>
        {preview && <>
          <p role="status"><strong>Найдено {found} из {found + preview.issues.length}</strong></p>
          {!!found && <div className="table-scroll">
            <table>
              <thead><tr><th scope="col">Короб</th><th scope="col">Сотрудник</th><th scope="col">Статус</th><th scope="col">Количество, шт.</th></tr></thead>
              <tbody>{preview.boxes.map(box => (
                <tr key={box.id}><td><strong>{returnBoxDisplayName(box)}</strong></td><td>{box.employee}</td>
                  <td>{box.closedAt ? "Закрыт" : "Открыт"}</td><td>{box.qty}</td></tr>
              ))}</tbody>
            </table>
          </div>}
          {!!preview.issues.length && <ul>
            {preview.issues.map(({ label, reason }) => <li key={label}><strong>{label}</strong> · {issueText[reason]}</li>)}
          </ul>}
        </>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="actions">
          <Button type="submit" primary={!found} disabled={busy !== null || !numbers.trim()}>
            {busy === "search" ? "Ищем короба…" : "Найти короба"}
          </Button>
          {!!found && <Button primary disabled={busy !== null} onClick={() => void download()}>
            <Download size={16} aria-hidden="true" />
            {busy === "download" ? "Готовим Excel…" : preview?.issues.length ? "Скачать найденные в Excel" : "Скачать Excel"}
          </Button>}
        </div>
      </form>
    </Dialog>
  );
}
