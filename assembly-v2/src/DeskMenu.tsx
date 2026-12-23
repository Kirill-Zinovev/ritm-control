import { useEffect, useRef, type ReactNode } from "react";

/** Anchor a menu to the trigger, independently of the trigger's width. */
export function DeskMenu({
  className,
  label,
  children,
}: {
  className: string;
  label: ReactNode;
  children: (close: () => void) => ReactNode;
}) {
  const panel = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const popup = useRef<HTMLDivElement>(null);

  function place() {
    if (!panel.current?.open || !trigger.current || !popup.current) return;
    const rect = trigger.current.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      panel.current.open = false;
      return;
    }
    popup.current.style.visibility = "visible";
    const menu = popup.current;
    const height = document.documentElement.clientHeight;
    const width = document.documentElement.clientWidth;
    const above = rect.top - 16;
    const below = height - rect.bottom - 16;
    const flip = below < menu.scrollHeight + 2 && above > below;
    menu.style.left =
      Math.max(8, Math.min(rect.left, width - menu.offsetWidth - 8)) + "px";
    menu.style.maxHeight = Math.max(0, flip ? above : below) + "px";
    menu.style.top = flip ? "auto" : rect.bottom + 8 + "px";
    menu.style.bottom = flip ? height - rect.top + 8 + "px" : "auto";
  }

  useEffect(() => {
    const dismiss = (event: Event) => {
      const current = panel.current;
      if (
        current?.open &&
        event.target instanceof Node &&
        !current.contains(event.target)
      )
        current.open = false;
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, []);

  function close() {
    if (panel.current) panel.current.open = false;
    trigger.current?.focus({ preventScroll: true });
  }
  return (
    <details
      className={className}
      ref={panel}
      onToggle={() => {
        if (!panel.current?.open && popup.current)
          popup.current.style.visibility = "hidden";
        else place();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && event.currentTarget.open) {
          event.preventDefault();
          close();
        }
      }}
    >
      <summary ref={trigger}>{label}</summary>
      <div className="desk-popup" ref={popup}>
        {children(close)}
      </div>
    </details>
  );
}
