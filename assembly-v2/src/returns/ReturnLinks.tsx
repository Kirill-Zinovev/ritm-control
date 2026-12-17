import { useEffect, useState } from "react";
import { Link2, Copy, Unlink } from "lucide-react";
import { returnEmployees, type ReturnEmployee } from "../../shared/returns";
import { catalogRequest } from "../catalog-client";
import { Button, Dialog } from "../ui";

function EmployeeLink({ employee }: { employee: ReturnEmployee }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!message || url) return;
    const timer = setTimeout(() => setMessage(""), 4000);
    return () => clearTimeout(timer);
  }, [message, url]);
  async function act(action: "link" | "revoke") {
    setBusy(true);
    setUrl("");
    setError("");
    setMessage("");
    setConfirm(false);
    try {
      const result = await catalogRequest<{ token?: string }>("/api/access/returns/" + action, { employee });
      if (action === "link" && result.token) {
        const link = location.origin + "/?view=returns#returns-access=" + encodeURIComponent(result.token);
        try {
          await navigator.clipboard.writeText(link);
          setMessage(employee + " · Ссылка скопирована");
        } catch {
          setUrl(link);
          setMessage("Скопируйте ссылку из поля");
        }
      } else if (action === "revoke") {
        setUrl("");
        setMessage("Доступ отозван");
      } else throw Error("Не удалось получить ссылку.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось изменить доступ.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack">
      <strong>{employee}</strong>
      <div className="actions">
        <Button disabled={busy} onClick={() => void act("link")} aria-label={"Скопировать ссылку · " + employee}>
          <Copy size={16} />
          Скопировать ссылку
        </Button>
        <Button disabled={busy} onClick={() => setConfirm(true)} aria-label={"Отозвать доступ · " + employee}>
          <Unlink size={16} />
          Отозвать
        </Button>
      </div>
      {url && (
        <input readOnly aria-label={"Ссылка · " + employee} value={url} onFocus={(e) => e.currentTarget.select()} />
      )}
      {message && <small role="status">{message}</small>}
      {error && <small role="alert">{error}</small>}
      {confirm && (
        <Dialog title={employee + " · Отозвать доступ?"} onClose={() => setConfirm(false)}>
          <p>Старая ссылка и открытые по ней сеансы перестанут работать. Короба и выработка сохранятся.</p>
          <div className="actions">
            <Button onClick={() => setConfirm(false)}>Назад</Button>
            <Button danger onClick={() => void act("revoke")}>
              Отозвать доступ
            </Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

export function ReturnLinks() {
  return (
    <section className="panel stack">
      <h2>
        <Link2 size={20} /> Только возвраты
      </h2>
      <p className="muted">
        Передайте каждой сотруднице её ссылку. Она откроет приёмку, свои короба и выработку без доступа к Сборке.
      </p>
      {returnEmployees.map((person) => (
        <EmployeeLink key={person} employee={person} />
      ))}
    </section>
  );
}
