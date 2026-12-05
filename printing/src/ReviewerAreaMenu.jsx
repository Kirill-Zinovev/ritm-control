import React, { useEffect, useId, useRef, useState } from 'react';
import { printingDepartments } from './printing-departments.mjs';

const areas = ['box','roll','cutter','layouts'];
const icons = {
  box:'M3 7l9-4 9 4v10l-9 4-9-4V7zm0 0 9 4 9-4m-9 4v10',
  roll:'M6 4h11a4 8 0 0 1 0 16H6m4-8a4 8 0 1 1-8 0 4 8 0 0 1 8 0zm-4-3v6',
  cutter:'m4 20 2-6L17 3l4 4L10 18l-6 2zm9-13 4 4',
  layouts:'m3 8 9-5 9 5-9 5-9-5zm0 4 9 5 9-5M3 16l9 5 9-5',
};

export function ReviewerAreaMenu({ currentArea, onSwitch, disabled }) {
  const [open,setOpen] = useState(false);
  const menu = useRef(null);
  const trigger = useRef(null);
  const panelId = useId();
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    function dismiss(event) {
      if (!menu.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown',dismiss,true);
    document.addEventListener('focusin',dismiss);
    return () => {
      document.removeEventListener('pointerdown',dismiss,true);
      document.removeEventListener('focusin',dismiss);
    };
  },[open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  return <div className="reviewer-area-switch" ref={menu} onKeyDown={event => {
    if (open && event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  }}>
    <button className="outline reviewer-area-trigger" type="button" ref={trigger} disabled={disabled}
      aria-controls={open ? panelId : undefined} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      Участок <span className="reviewer-area-chevron" aria-hidden="true"/>
    </button>
    {open && <nav className="reviewer-area-panel" id={panelId} aria-labelledby={titleId}>
      <span className="reviewer-area-label" id={titleId}>Проверяющий</span>
      {areas.map(area => <button key={area} className="reviewer-area-option" type="button" disabled={disabled}
        aria-current={currentArea === area ? 'page' : undefined} onClick={() => {
          close();
          onSwitch(area);
        }}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"
          strokeLinejoin="round" aria-hidden="true"><path d={icons[area]}/></svg>
        {printingDepartments[area] || 'Макеты'}
        {currentArea === area && <span className="reviewer-area-check" aria-hidden="true"/>}
      </button>)}
    </nav>}
  </div>;
}
