export function supplyLineGeometry(size, sheetsInProduct) {
  const [widthM, heightM] = (size || "").split(/[xх×]/iu)
    .map(value => Number(value.trim().replace(",", ".")) / 100);
  const areaPerItem = widthM * heightM * sheetsInProduct;
  return {
    widthM: widthM > 0 && Number.isFinite(widthM) ? widthM : null,
    heightM: heightM > 0 && Number.isFinite(heightM) ? heightM : null,
    areaPerItem: widthM > 0 && heightM > 0 && areaPerItem > 0 && Number.isFinite(areaPerItem) ? areaPerItem : null,
  };
}

export function supplyLineArea(line) {
  return line.quantity > 0 && line.department && line.areaPerItem > 0 ? line.quantity * line.areaPerItem : null;
}

export function supplyPlanArea(lines) {
  const bucket = () => ({ area: null, missing: 0 });
  const result = { total: bucket(), roll: bucket(), box: bucket() };
  for (const line of lines) {
    if (line.quantity <= 0) continue;
    const area = supplyLineArea(line);
    for (const target of line.department ? [result.total, result[line.department]] : [result.total]) {
      if (area === null) target.missing++;
      else target.area = (target.area || 0) + area;
    }
  }
  return result;
}
