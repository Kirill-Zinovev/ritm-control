import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Check, ImagePlus, ScanLine, Square } from "lucide-react";
import { deviceKey, ManualEntry, returnsApi, ReturnsHeader, sheetLabel, storage } from "./returns-ui.jsx";
import useReturnScanner from "./useReturnScanner.js";
import { recognizeReturnMark } from "./returns-ocr.js";

const pendingKey = "ritm-returns-pending-scan";
const phaseText = {
  opening: "Открываем камеру…", loading: "Загружаем распознавание…", waitingFrame: "Ждём изображение с камеры…",
  adjust: "Приблизьте артикул и уберите блик.", uncertain: "Наведите камеру ближе к строке.",
  ambiguous: "Оставьте в рамке одну строку с артикулом.", next: "Уберите лист из рамки, затем покажите следующий.",
};

function readDraft() {
  try {
    const saved = JSON.parse(storage.read(pendingKey) || "null");
    return typeof saved?.article === "string" && typeof saved.scanId === "string" ? saved : null;
  } catch { return null; }
}

async function canvasFromPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 2000 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally { URL.revokeObjectURL(url); }
}

export default function PhoneScanner() {
  const [pairing] = useState(() => new URLSearchParams(location.hash.slice(1)).get("pair"));
  const [device, setDevice] = useState(() => pairing ? "" : storage.read(deviceKey) || "");
  const [linked, setLinked] = useState(false);
  const [attempt, retryConnection] = useState(0);
  const [linkIssue, setLinkIssue] = useState("");
  const [error, setError] = useState("");
  const [last, setLast] = useState(null);
  const [draft, setDraft] = useState(() => pairing ? null : readDraft());
  const [saving, setSaving] = useState(false);
  const [reading, setReading] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const pairingRequest = useRef(null);
  const sending = useRef(false);
  const draftRef = useRef(draft);
  const photo = useRef(null);

  const saveDraft = useCallback(next => {
    draftRef.current = next;
    storage.write(pendingKey, next ? JSON.stringify(next) : null);
    setDraft(next);
  }, []);

  useEffect(() => {
    if (!pairing || device) return;
    if (location.hash) history.replaceState(history.state, "", location.pathname + location.search);
    let active = true;
    setLinkIssue("");
    if (!pairingRequest.current) {
      const request = returnsApi("connect", { body: { token: pairing } });
      pairingRequest.current = request;
      request.catch(() => { if (pairingRequest.current === request) pairingRequest.current = null; });
    }
    pairingRequest.current.then(result => {
      if (!active) return;
      storage.write(deviceKey, result.deviceToken);
      saveDraft(null);
      setDevice(result.deviceToken);
      setLinked(true);
    }).catch(issue => { if (active) setLinkIssue(issue.message); });
    return () => { active = false; };
  }, [pairing, device, attempt, saveDraft]);

  useEffect(() => {
    if (!device) return;
    const controller = new AbortController();
    let timer;
    async function ping() {
      try {
        await returnsApi("device", { device, signal: controller.signal });
        if (controller.signal.aborted) return;
        setLinked(true);
        setLinkIssue("");
        timer = setTimeout(ping, 12000);
      } catch (issue) {
        if (controller.signal.aborted) return;
        setLinked(false);
        setLinkIssue(issue.message);
        if (issue.status !== 401 && issue.status !== 403) timer = setTimeout(ping, 5000);
        else storage.write(deviceKey, null);
      }
    }
    void ping();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [device, attempt]);

  const send = useCallback(async (mark, retry = false) => {
    if (!linked || !device || sending.current || (!retry && draftRef.current)) return false;
    const item = retry ? mark : { article: mark.article, scanId: crypto.randomUUID(),
      ...(mark.sheetNumber && mark.sheetTotal && { sheetNumber: mark.sheetNumber, sheetTotal: mark.sheetTotal }) };
    sending.current = true;
    saveDraft(item);
    setSaving(true);
    setError("");
    try {
      const result = await returnsApi("scan", { body: { ...item, deviceToken: device } });
      saveDraft(null);
      setLast(result.item);
      return true;
    } catch (issue) {
      setError(issue.message);
      if (issue.status === 401 || issue.status === 403) {
        setLinked(false);
        storage.write(deviceKey, null);
      }
      if (issue.status >= 400 && issue.status < 500 && issue.status !== 429) saveDraft(null);
      return false;
    } finally {
      sending.current = false;
      setSaving(false);
    }
  }, [device, linked, saveDraft]);

  const onMark = useCallback(mark => send(mark), [send]);
  const scanner = useReturnScanner({ enabled: linked && !showManual, onMark, onError: setError });
  const { stop } = scanner;
  useEffect(() => { if (!linked) stop(); }, [linked, stop]);

  async function startCamera() {
    setError("");
    const result = await scanner.start();
    if (result === "native" || result === "unavailable") {
      setError("Камера недоступна. Разрешите доступ в браузере или выберите фото маркировки.");
    }
  }

  async function recognizePhoto(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || reading || draftRef.current) return;
    setReading(true);
    setError("");
    try {
      await stop();
      const mark = await recognizeReturnMark(await canvasFromPhoto(file));
      if (mark?.article) await send(mark);
      else setError("Артикул не прочитан. Сделайте фото ближе или введите артикул вручную.");
    } catch { setError("Не удалось прочитать фото. Выберите JPG или PNG либо введите артикул вручную."); }
    finally { setReading(false); }
  }

  return <div className="rret-app rret-phone-app">
    <ReturnsHeader phone />
    <main className="rret-phone">
      {!linked ? <section className="rret-phone-pairing">
        <ScanLine size={42} aria-hidden="true" />
        <h2>{linkIssue || !pairing && !device ? "Подключите телефон к ПК" : "Подключаем телефон…"}</h2>
        <p>{linkIssue || (!pairing && !device ? "Откройте приёмку на ПК и отсканируйте QR-код." : "Оставьте эту страницу открытой.")}</p>
        {linkIssue && <button className="rret-button" type="button" onClick={() => retryConnection(value => value + 1)}>Повторить подключение</button>}
      </section> : <>
        <span className="rret-live is-connected"><i aria-hidden="true" />Подключён к ПК</span>
        <div className={`rret-camera${scanner.streaming ? " is-streaming" : ""}`}>
          <video ref={scanner.videoRef} className="rret-video" muted autoPlay playsInline aria-label="Изображение с камеры" />
          <div className="rret-guide" ref={scanner.guideRef} aria-hidden="true"><i /><i /><i /><i /></div>
          {!scanner.streaming && <div className="rret-camera-start">
            <ScanLine size={52} aria-hidden="true" />
            <button type="button" className="rret-button rret-primary" onClick={startCamera}
              disabled={readerBusy(scanner.phase, reading)}><Camera size={19} /> Включить камеру</button>
          </div>}
        </div>
        <p className="rret-camera-hint" role="status">{saving ? "Записываем…" : reading ? "Распознаём фото…" : showManual ? "Введите артикул вручную."
          : phaseText[scanner.phase] || "Наведите камеру на напечатанную строку с артикулом."}</p>
        {error && <div className="rret-error" role="alert">{error}</div>}
        {draft && !saving && <button className="rret-button rret-primary rret-retry" type="button" onClick={() => send(draft, true)}>
          Повторить запись {draft.article}
        </button>}
        {last && <div className="rret-phone-accepted" role="status"><Check size={21} /><div>
          <strong className="rret-article">{last.article}</strong><small>{sheetLabel(last) || "Добавлено на ПК"}</small>
        </div></div>}
        <div className="rret-camera-actions">
          {scanner.streaming && <button type="button" className="rret-button" onClick={stop}><Square size={16} /> Выключить</button>}
          <button type="button" className="rret-button" onClick={() => photo.current?.click()} disabled={reading || !!draft}>
            <ImagePlus size={17} /> С фото
          </button>
          <input ref={photo} type="file" accept="image/*" capture="environment" hidden onChange={recognizePhoto} />
          <button type="button" className="rret-button" onClick={() => setShowManual(value => !value)} aria-expanded={showManual}>Вручную</button>
        </div>
        {showManual && <ManualEntry onSubmit={article => send({ article })} disabled={reading || !!draft} resetKey={last?.id} />}
      </>}
    </main>
  </div>;
}

const readerBusy = (phase, reading) => phase === "opening" || reading;
