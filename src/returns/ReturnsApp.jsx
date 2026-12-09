import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Link2, QrCode, ScanLine, Smartphone, X } from "lucide-react";
import { clock, ManualEntry, returnsApi, ReturnsHeader, sheetLabel, storage, today, units } from "./returns-ui.jsx";
import "./returns.css";

const PhoneScanner = lazy(() => import("./PhoneScanner.jsx"));
const stationKey = "ritm-returns-station";
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

function makeStation() {
  const saved = storage.read(stationKey, false);
  if (uuid.test(saved || "")) return saved;
  return createStation();
}

function createStation() {
  const created = crypto.randomUUID();
  storage.write(stationKey, created, false);
  return created;
}

function useRead(path, delay) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [reloadId, reload] = useState(0);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer;
    async function read() {
      let shouldRetry = true;
      try {
        const data = await returnsApi(path, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setResult({ path, data });
        setError(null);
      } catch (issue) {
        if (controller.signal.aborted) return;
        setError({ path, issue });
        shouldRetry = issue.status !== 401 && issue.status !== 403;
      } finally {
        if (shouldRetry && !controller.signal.aborted) timer = setTimeout(read, delay);
      }
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, delay, reloadId]);
  return {
    data: result?.path === path ? result.data : null,
    error: error?.path === path ? error.issue : null,
    reload: () => reload(id => id + 1),
  };
}

function Photo({ url, alt = "" }) {
  const [broken, setBroken] = useState(false);
  if (!url || broken) return null;
  return <img key={url} src={url} alt={alt} onError={() => setBroken(true)} />;
}

function IntakeTable({ items, journal }) {
  return <div className="rret-table-wrap"><table className="rret-table">
    <thead><tr><th scope="col">Фото</th><th scope="col">Артикул</th><th scope="col">Количество</th>
      {journal && <th scope="col">Принял</th>}<th scope="col">Время</th></tr></thead>
    <tbody>{items.map(item => <tr key={item.id}>
      <td className="rret-table-photo"><Photo key={item.photoUrl} url={item.photoUrl} /></td>
      <td><strong className="rret-article">{item.article}</strong>
        {sheetLabel(item) && <small className="rret-sheet">{sheetLabel(item)}</small>}</td>
      <td>{units(item.quantity)}</td>
      {journal && <td>{item.operator}</td>}
      <td><time dateTime={item.at}>{clock(item.at)}</time></td>
    </tr>)}</tbody>
  </table></div>;
}

function RecentScan({ item, connected }) {
  if (!item) return <section className="rret-recent rret-recent-empty">
    <ScanLine size={37} aria-hidden="true" />
    <div><h2>Готово к приёмке</h2><p>{connected ? "Наведите камеру на артикул." : "Подключите телефон и наведите камеру на артикул."}</p></div>
  </section>;
  return <section className="rret-recent" aria-label="Последнее сканирование">
    <h2>Последнее сканирование</h2>
    <div className="rret-recent-result" key={item.id}>
      {item.photoUrl && <Photo key={item.photoUrl} url={item.photoUrl} alt={item.name || `Фото ${item.article}`} />}
      <div>
        <div className="rret-recent-article rret-article">{item.article}</div>
        {item.name && <p className="rret-product-name">{item.name}</p>}
        {sheetLabel(item) && <p className="rret-recent-sheet">{sheetLabel(item)}</p>}
        <p className="rret-added" role="status"><CheckCircle2 size={21} /> Добавлено в список</p>
      </div>
    </div>
  </section>;
}

function PairDialog({ pair, close, refresh, pending }) {
  const dialog = useRef(null);
  const [expired, setExpired] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    setExpired(false);
    setCopied(false);
    const deadline = new Date(pair.expiresAt).getTime();
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [pair]);
  async function copy() {
    try { await navigator.clipboard.writeText(pair.url); setCopied(true); }
    catch { document.getElementById("rret-pair-link").select(); }
  }
  return <dialog aria-labelledby="rret-pair-title" className="rret-pair" ref={dialog} onCancel={close}>
    <div className="rret-pair-heading">
      <h2 id="rret-pair-title">Подключить телефон</h2>
      <button type="button" className="rret-icon-button" onClick={close} aria-label="Закрыть"><X size={20} /></button>
    </div>
    {expired ? <>
      <p className="rret-pair-help">Время действия QR-кода истекло.</p>
      <button className="rret-button rret-primary" type="button" onClick={refresh} disabled={pending}>Обновить QR-код</button>
    </> : <>
      <div className="rret-qr"><img src={pair.qr} alt="QR-код для подключения телефона" /></div>
      <p className="rret-pair-help">Подключите телефон к рабочему Wi-Fi и наведите камеру на QR-код.</p>
      {pair.certificateUrl && <p className="rret-pair-help">
        При первом подключении <a href={pair.certificateUrl}>скачайте сертификат</a> и установите его на телефон.
      </p>}
      <div className="rret-pair-link">
        <input id="rret-pair-link" value={pair.url} readOnly aria-label="Ссылка для подключения" />
        <button type="button" className="rret-icon-button" onClick={copy} aria-label="Скопировать ссылку"><Link2 size={20} /></button>
      </div>
      {copied && <span className="rret-copy-status" role="status">Ссылка скопирована</span>}
    </>}
  </dialog>;
}

function DesktopReturns() {
  const [station, setStation] = useState(makeStation);
  const stationReplaced = useRef(false);
  const [view, setView] = useState("intake");
  const [day, setDay] = useState(today);
  const [query, setQuery] = useState("");
  const [article, setArticle] = useState("");
  const [pair, setPair] = useState(null);
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState("");
  const failedScan = useRef(null);
  useEffect(() => {
    const timer = setTimeout(() => setArticle(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);
  const snapshot = useRead(`station?${new URLSearchParams({ station })}`, 1200);
  useEffect(() => {
    if (snapshot.error?.status === 404 && !stationReplaced.current) {
      stationReplaced.current = true;
      setStation(createStation());
    }
  }, [snapshot.error]);
  const journal = useRead(view === "journal" ? `journal?${new URLSearchParams({ day, article })}` : null, 6000);
  const connected = snapshot.data?.connected === true;
  useEffect(() => { if (connected) setPair(null); }, [connected]);
  const stationItems = snapshot.data?.items || [];
  const visible = view === "journal" ? journal : snapshot;
  const items = view === "journal" ? journal.data?.items || [] : stationItems;
  const denied = snapshot.error?.status === 401 || snapshot.error?.status === 403;

  async function connectPhone() {
    setPending(true);
    setActionError("");
    try {
      const result = await returnsApi("pairings", { body: { station } });
      const { default: QRCode } = await import("qrcode");
      const qr = await QRCode.toDataURL(result.url, { width: 256, margin: 3 });
      setPair({ ...result, qr });
    } catch (error) { setActionError(error.message); }
    finally { setPending(false); }
  }

  async function disconnectPhone() {
    setPending(true);
    setActionError("");
    try {
      await returnsApi("disconnect", { body: { station } });
      snapshot.reload();
    } catch (error) { setActionError(error.message); }
    finally { setPending(false); }
  }

  async function addManually(value) {
    const scanId = failedScan.current?.article === value ? failedScan.current.scanId : crypto.randomUUID();
    setActionError("");
    try {
      await returnsApi("scan", { body: { station, article: value, scanId } });
      failedScan.current = null;
      snapshot.reload();
      return true;
    } catch (error) {
      failedScan.current = error.status >= 400 && error.status < 500 ? null : { article: value, scanId };
      setActionError(error.message);
      return false;
    }
  }

  return <div className="rret-app">
    <ReturnsHeader />
    <main className="rret-desktop">
      {denied ? <section className="rret-access"><h2>Войдите в Главный РИТМ</h2>
        <a className="rret-button rret-primary" href="/">Открыть Главный РИТМ</a></section> : <>
        <div className="rret-toolbar">
          <nav className="rret-nav" aria-label="Возвраты">
            <button type="button" aria-pressed={view === "intake"} onClick={() => setView("intake")}>Приёмка</button>
            <button type="button" aria-pressed={view === "journal"} onClick={() => setView("journal")}>Журнал</button>
          </nav>
          <div className="rret-device">
            <span className={connected ? "rret-live is-connected" : "rret-live"}>
              <i aria-hidden="true" />{snapshot.data ? connected ? "Телефон подключён" : "Телефон отключён" : "Проверяем подключение"}
            </span>
            <button className="rret-button" type="button" disabled={!snapshot.data || pending}
              onClick={connected ? disconnectPhone : connectPhone}>
              {connected ? <Smartphone size={17} /> : <QrCode size={17} />}
              {connected ? "Отключить" : "Подключить телефон"}
            </button>
          </div>
        </div>
        {(actionError || visible.error) && <div className="rret-error" role="alert">{actionError || visible.error.message}</div>}
        {view === "intake" && <RecentScan item={stationItems[0]} connected={connected} />}
        <section className="rret-records">
          <div className="rret-records-heading">
            <div><h2>{view === "journal" ? "Журнал возвратов" : "Текущая приёмка"}</h2>
              {items.length > 0 && <span className="rret-total">{units(items.reduce((sum, item) => sum + item.quantity, 0))}</span>}</div>
            {view === "journal" ? <div className="rret-filters">
              <label><span className="rret-sr">Дата</span><input type="date" value={day} max={today()}
                onChange={event => { if (event.target.value) setDay(event.target.value); }} /></label>
              <label><span className="rret-sr">Поиск по артикулу</span><input type="search" value={query} maxLength={40}
                onChange={event => setQuery(event.target.value)} placeholder="Найти артикул" /></label>
            </div> : <ManualEntry onSubmit={addManually} disabled={!snapshot.data} />}
          </div>
          {items.length > 0 ? <IntakeTable items={items} journal={view === "journal"} />
            : <p className="rret-records-empty">{visible.error ? "Не удалось загрузить записи." : !visible.data
              ? "Загружаем записи…" : view === "journal" ? "За выбранный день записей нет." : "Принятые возвраты появятся здесь."}</p>}
        </section>
      </>}
    </main>
    {pair && <PairDialog pair={pair} close={() => setPair(null)} refresh={connectPhone} pending={pending} />}
  </div>;
}

export default function ReturnsApp() {
  if (/^\/returns\/scan\/?$/.test(location.pathname)) {
    return <Suspense fallback={<div className="rret-app"><ReturnsHeader phone /><p className="rret-phone-loading">Открываем сканер…</p></div>}>
      <PhoneScanner />
    </Suspense>;
  }
  return <DesktopReturns />;
}
