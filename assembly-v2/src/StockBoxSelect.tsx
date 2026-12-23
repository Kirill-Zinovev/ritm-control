import { useEffect, useState } from "react";
import type { WarehouseCarton } from "../shared/warehouse";
import { request } from "./useWorkspace";
import { NativeSelect } from "./ui";

export function StockBoxSelect({
  market,
  store,
  value,
  onChange,
  disabled,
  revision,
  exclude,
  illustrated = false,
}: {
  market: string;
  store: string;
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  revision?: number;
  exclude?: string;
  illustrated?: boolean;
}) {
  const [boxes, setBoxes] = useState<WarehouseCarton[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    setError("");
    void request<{ cartons: WarehouseCarton[] }>(
      "/api/warehouse?choices=1&shared=1",
      { signal: abort.signal },
    )
      .then((result) => {
        if (!abort.signal.aborted) setBoxes(result.cartons);
      })
      .catch((error) => {
        if (!abort.signal.aborted) setError(error.message);
      });
    return () => abort.abort();
  }, [revision]);

  const available = boxes.filter((box) => box.id !== exclude);
  const sameStore = (box: WarehouseCarton) =>
    box.market === market && box.store === store;
  const same = available.filter(sameStore);
  const other = available.filter((box) => !sameStore(box));
  const renderBox = (box: WarehouseCarton) => (
    <option value={box.id} key={box.id}>
      {box.label} ·{" "}
      {box.mixed ? "Смешанный короб" : `${box.market} · Магазин ${box.store}`} ·{" "}
      {box.qty} шт.
    </option>
  );

  return (
    <div className={illustrated ? "desk-stock-box-picker" : undefined}>
      {illustrated && (
        <img src="/carton-desk.png" alt="" className="desk-carton-thumb" />
      )}
      <NativeSelect
        label={illustrated ? "Складской короб" : "В какой складской короб"}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">Выберите короб</option>
        {!exclude && <option value="new">+ Создать новый короб</option>}
        {same.length > 0 && (
          <optgroup label="Короба выбранного магазина">
            {same.map(renderBox)}
          </optgroup>
        )}
        {other.length > 0 && (
          <optgroup label="Другие открытые короба">
            {other.map(renderBox)}
          </optgroup>
        )}
      </NativeSelect>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
    </div>
  );
}
