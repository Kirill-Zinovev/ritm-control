export function isUrgentSupplyName(name: string) {
  return name.includes("🔥");
}

export function urgentSuppliesFirst<T>(rows: readonly T[], isUrgent: (row: T) => boolean): T[] {
  const urgent: T[] = [];
  const ordinary: T[] = [];
  for (const row of rows) (isUrgent(row) ? urgent : ordinary).push(row);
  return [...urgent, ...ordinary];
}
