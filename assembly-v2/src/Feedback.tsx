import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

type Saved = { qty: number; sku: string; operation: string; id: number };
function Feedback({ event }: { event: Saved }) {
  const [target, setTarget] = useState<Element | null>(null);
  useLayoutEffect(() => {
    const panel = [
      ...document.querySelectorAll<HTMLElement>(".inspector"),
    ].find((el) => el.offsetWidth);
    setTarget(panel ?? null);
  }, [event]);
  if (!target) return null;

  const phrase = "Записано · " + event.qty + " шт.";
  const check = (
    <svg
      className="motion-check"
      viewBox="0 0 32 32"
      width="30"
      height="30"
      fill="none"
      aria-hidden="true"
    >
      <circle
        cx="16"
        cy="16"
        r="13"
        stroke="currentColor"
        strokeWidth="2"
        pathLength="1"
      />
      <path
        d="M9.8 16.3l4 4.1 8.5-9"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="3"
        pathLength="1"
      />
    </svg>
  );
  return (
    <>
      <span role="status" className="motion-sr">
        {phrase} {event.sku} {event.operation}
      </span>
      {createPortal(
        <span aria-hidden="true" className="success-fx wave-fx">
          <span className="motion-label">
            {check}
            <span>
              {phrase}
              {
                <small>
                  {event.sku} · {event.operation}
                </small>
              }
            </span>
          </span>
        </span>,
        target,
      )}
    </>
  );
}

export function useFeedback() {
  const [event, setEvent] = useState<Saved | null>(null);
  const serial = useRef(0);
  useEffect(() => {
    if (!event) return;
    const clear = () => setEvent(null);
    const timer = setTimeout(clear, 1650);
    document.addEventListener("pointerdown", clear, true);
    document.addEventListener("keydown", clear, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", clear, true);
      document.removeEventListener("keydown", clear, true);
    };
  }, [event]);
  return {
    show: (qty: number, sku: string, operation: string) =>
      setEvent({ qty, sku, operation, id: ++serial.current }),
    effect: event && <Feedback key={event.id} event={event} />,
  };
}
