import { useEffect, useRef, useState } from "react";
import { RefreshCw, ChevronDown } from "lucide-react";
import { catalogRequest } from "./catalog-client";
import type { PrintingCatalogReport } from "../shared/printing-catalog-report";
import "./catalog-delivery.css";

const sections = [
  ["main", "Главный РИТМ", "Маршрут и плановая площадь"],
  ["roll", "Рулонная печать", "Тираж, станок, расширение, размер и листы"],
  ["box", "Бокс", "Тираж, станок, расширение, размер и листы"],
  ["cut", "Порезка", "По общей строке Печати и порезки"],
  ["assembly", "Сборка", "Привязка, тираж, название, ШК и вместимость"],
  ["stock", "Запасы", "Маршрут и размеры открытых заданий"],
  ["layout", "Макеты", "Согласование по артикулу и расширению"],
  ["returns", "Возвраты", "Поиск, название, ШК, упаковка, размер и листы"],
] as const;
type Receipt = {
  revision: number;
  at: number;
  checks: { section: string; title: string; reason: string }[];
  retry?: string;
  report?: PrintingCatalogReport;
};

export function CatalogDelivery({
  id,
  importId,
  revision,
  disabled,
  expanded,
  onRoute,
}: {
  id: string;
  importId: string;
  revision: number;
  disabled: boolean;
  expanded: boolean;
  onRoute: () => void;
}) {
  const [open, setOpen] = useState(expanded),
    [result, setResult] = useState<Receipt>(),
    [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const retry = useRef(false);
  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    const repeat = retry.current;
    retry.current = false;
    setLoading(true);
    setError("");
    if (!refresh) setResult(undefined);
    void catalogRequest<Receipt>(
      "/api/catalog/delivery",
      { id, importId, revision, retry: repeat },
      ctrl.signal,
    )
      .then((data) => {
        if (!ctrl.signal.aborted)
          setResult((old) => ({
            ...data,
            retry: data.retry ?? old?.retry,
            report: data.retry ? data.report : old?.report,
          }));
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) {
          setResult(undefined);
          setError(e.message || "Нет ответа");
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [id, importId, revision, open, refresh]);
  useEffect(() => {
    if (
      !open ||
      !expanded ||
      loading ||
      refresh > 1 ||
      !result?.checks.some((r) => r.reason)
    )
      return;
    const timer = setTimeout(
      () => setRefresh((n) => n + 1),
      refresh ? 30000 : 6000,
    );
    return () => clearTimeout(timer);
  }, [open, expanded, refresh, result, loading]);
  const problems = result?.checks.filter((c) => c.reason) ?? [];
  const route = problems.some((c) =>
    /станок|участок|расширение|маршрут/i.test(c.reason),
  );
  const run = (repeat: boolean) => {
    retry.current = repeat;
    setRefresh((n) => n + 1);
  };
  return (
    <section className="cd-sync">
      <button
        type="button"
        className="cd-summary"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <RefreshCw size={16} /> Синхронизация по участкам
        <small role="status">
          {open &&
            (loading
              ? "Проверяю…"
              : error
                ? "Нет ответа"
                : result
                  ? problems.length
                    ? "Есть замечания"
                    : "Сверено"
                  : "")}
        </small>
        <ChevronDown size={16} />
      </button>
      {open && (
        <div className="cd-results">
          {error && <p role="alert">{error}</p>}
          {result && (
            <>
              <p>
                Проверено{" "}
                {new Date(result.at).toLocaleTimeString("ru-RU", {
                  timeZone: "Europe/Moscow",
                })}{" "}
                МСК · версия {result.revision}
              </p>
              {sections.map(([key, label, scope]) => {
                const rows = result.checks.filter((r) => r.section === key);
                const issues = rows.filter((r) => r.reason);
                return (
                  <details
                    key={key}
                    className="cd-row"
                    open={issues.length > 0}
                  >
                    <summary>
                      {label}
                      <b
                        data-status={
                          issues.length
                            ? "warning"
                            : rows.length
                              ? "ok"
                              : "empty"
                        }
                      >
                        {issues.length
                          ? "Проверить · " + issues.length
                          : rows.length
                            ? key === "layout"
                              ? "Согласован"
                              : "Совпадает"
                            : key === "layout"
                              ? "Нет требования"
                              : "Нет заданий"}
                      </b>
                    </summary>
                    <small>{scope}</small>
                    {rows.map((r, i) => (
                      <p key={i}>
                        {r.title} · {r.reason || "Совпадает"}
                      </p>
                    ))}
                  </details>
                );
              })}
              {result.retry && (
                <p role="status">
                  {result.retry === "pending"
                    ? "Повторная отправка пока не подтверждена."
                    : result.retry === "incomplete"
                      ? "Укажите размер и число листов."
                      : result.report
                        ? "Обновлено заданий: " +
                          result.report.updated +
                          ". Уже начато: " +
                          result.report.started +
                          ". Заблокировано: " +
                          result.report.blocked +
                          "."
                        : "Проверьте результаты выше."}
                </p>
              )}
            </>
          )}
          <p>
            {disabled
              ? "Для повтора сначала сохраните изменения."
              : "Повтор обновляет размер и листы доступных заданий. Для переноса проверьте маршрут отдельно."}
          </p>
          <div className="cd-actions">
            <button type="button" disabled={loading} onClick={() => run(false)}>
              Проверить ещё раз
            </button>
            <button
              type="button"
              disabled={loading || disabled || !revision}
              title={!revision ? "Сначала сохраните карточку" : undefined}
              onClick={() => run(true)}
            >
              Повторить синхронизацию
            </button>
            {route && (
              <button
                type="button"
                disabled={loading || disabled}
                onClick={onRoute}
              >
                Сверить и повторить маршрут
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
