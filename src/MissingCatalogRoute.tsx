import { useState } from "react";
import { printExtensionPattern, productionMachines, xeroxExtensionIssue } from "../shared/productionRouting.js";
import { Button, Field } from "./ui";
import "./missingCatalogRoute.css";

export type CatalogRoute = { article: string; department: "roll" | "box"; machine: string; extension: string };
export type CatalogRouteChange = { article: string; route?: CatalogRoute };

export const missingCatalogRouteGuide = "Выберите участок, станок и расширение. Задания появятся на участке и в «Макетах».";

export function catalogRoutes(
  lines: { article: string; catalogMissing?: boolean; department: CatalogRoute["department"] | null; machine?: string; extension?: string | null }[],
  change?: CatalogRouteChange,
) {
  const routes = lines.flatMap(({ article, catalogMissing, department, machine, extension }) =>
    catalogMissing && department && machine && extension && article !== change?.article ? [{ article, department, machine, extension }] : [],
  );
  if (change?.route) routes.push(change.route);
  return routes.length ? { manualRoutes: routes } : {};
}

export function MissingCatalogRoute({ article, selected, disabled, onChange }: {
  article: string;
  selected?: CatalogRoute;
  disabled: boolean;
  onChange: (choice: CatalogRouteChange) => void;
}) {
  const [department, setDepartment] = useState<CatalogRoute["department"] | "">(selected?.department ?? "");
  const [machine, setMachine] = useState(selected?.machine ?? "");
  const [extension, setExtension] = useState(selected?.extension ?? "");
  const code = extension.trim();
  const extensionIssue = code && !printExtensionPattern.test(code) ? "Укажите код из латинских букв и цифр."
    : machine && xeroxExtensionIssue(department, machine, code) || "";
  return (
    <div className="missing-catalog-route-frame">
      <div className="missing-catalog-route">
        <Field label="Участок">
          <select aria-label={`Участок для ${article}`} value={department} disabled={disabled}
            onChange={event => {
              setDepartment(event.target.value as typeof department);
              setMachine("");
            }}>
            <option value="">Выберите участок</option>
            <option value="roll">Рулонная печать</option>
            <option value="box">Бокс</option>
          </select>
        </Field>
        <Field label="Станок">
          <select aria-label={`Станок для ${article}`} value={machine} disabled={disabled || !department}
            onChange={event => setMachine(event.target.value)}>
            <option value="">Выберите станок</option>
            {department && productionMachines[department].map(value =>
              <option key={value} value={value}>{value}</option>)}
          </select>
        </Field>
        <Field label="Расширение" error={extensionIssue || undefined}>
          <input aria-label={`Расширение печати для ${article}`} value={extension} disabled={disabled}
            maxLength={40} onChange={event => setExtension(event.target.value)} />
        </Field>
        <Button type="button" aria-label={`Применить для ${article}`} disabled={disabled || !department || !machine || !code || !!extensionIssue}
          onClick={() => department && machine && code && onChange({ article, route: { article, department, machine, extension: code } })}>
          Применить
        </Button>
      </div>
    </div>
  );
}
