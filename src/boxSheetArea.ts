export type BoxSheetMaterial = "acrylic" | "pet";

export const squareMetersPerSheet: Readonly<Record<BoxSheetMaterial, number>> = {
  acrylic: 0.32,
  pet: 0.56,
};

export function areaForSheets(sheets: number, material: BoxSheetMaterial): number {
  return sheets * squareMetersPerSheet[material];
}
