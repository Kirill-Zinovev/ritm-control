import React from 'react';
import './printing-chrome.css';

export function PrintingHeader({title, className = '', children}) {
  return <header className={`header printing-header ${className}`.trim()}>
    <div className="brand"><b>RITM /</b> Печать</div>
    <span className="department-title">{title}</span>
    <span className="printing-header-art" aria-hidden="true"/>
    <div className="header-actions">{children}</div>
  </header>;
}

export function SearchField({label, className = '', placeholder = label, ...inputProps}) {
  return <label className={`printing-search ${className}`.trim()}>
    <span className="sr-only">{label}</span>
    <input {...inputProps} className="printing-search-input" type="search" placeholder={placeholder}/>
  </label>;
}

export function JobSourceTabs({stock, stockTakeCount = 0, onChange, disabled, sheets = false, onOpenSheets}) {
  return <div className="segments job-source-tabs" role="group" aria-label="Вид заданий">
    <button type="button" aria-pressed={!stock && !sheets} onClick={() => onChange(false)} disabled={disabled}>Поставки</button>
    <button type="button" aria-pressed={stock && !sheets} onClick={() => onChange(true)} disabled={disabled}
      aria-label={stockTakeCount > 0 ? 'Запасы, в работу ' + stockTakeCount : undefined}>
      Запасы{stockTakeCount > 0 && <strong> {stockTakeCount}</strong>}
    </button>
    {onOpenSheets && <button type="button" aria-pressed={sheets} onClick={onOpenSheets} disabled={disabled}>FBS/FBO</button>}
  </div>;
}
