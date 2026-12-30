import { productGroup, productGroups, type ProductGroup } from "../shared/product-groups";
import type { ShiftNorm } from "../shared/work-norm";
import { NativeSelect } from "./ui";

export type GroupOptions = { productGroups?: readonly ProductGroup[]; norms: ShiftNorm[] };

export function ProductKindField({kind, packaging, options, pending, setPending, onChange, disabled}: {
  kind: string; packaging: string; options: GroupOptions; pending: string;
  setPending: (group: string) => void; onChange: (profile: string) => void; disabled: boolean;
}) {
  const current = productGroup(kind, packaging);
  const selected = pending || current || "";
  const available = (group: string) => options.norms
    .filter(n => !n.conflict && productGroup(n.type, packaging) === group)
    .map(n => n.type);
  const choices = available(selected);
  function commit(value: string) {
    setPending("");
    if (kind !== value) onChange(value);
  }
  function choose(group: string) {
    if (!group) { commit(""); return; }
    if (group === current) { setPending(""); return; }
    const matches = available(group);
    if (matches.length === 1) commit(matches[0]);
    else setPending(group);
  }
  return <div className="unified-field">
    <NativeSelect label="Вид товара" value={selected} disabled={disabled || !options.norms.length}
      onChange={event => choose(event.target.value)}
      hint={kind && !current ? "Сохранённая норма «" + kind + "». Проверьте вид и упаковку." : undefined}>
      <option value="">Не указан</option>
      {(options.productGroups ?? productGroups).map(group =>
        <option key={group} disabled={!available(group).length}>{group}</option>)}
    </NativeSelect>
    {!!selected && (choices.length > 1 || pending || !choices.includes(kind)) &&
      <NativeSelect label="Профиль нормы" disabled={disabled} value={pending ? "" : kind}
        hint={pending ? "Выберите норму для расчёта КЭФ" : undefined}
        onChange={event => commit(event.target.value)}>
        <option value="" disabled>Выберите профиль</option>
        {!pending && kind && !choices.includes(kind) && <option disabled>{kind}</option>}
        {choices.map(profile => <option key={profile}>{profile}</option>)}
      </NativeSelect>}
    {pending && <button type="button" disabled={disabled} onClick={() => setPending("")}>Отменить выбор вида</button>}
  </div>;
}
