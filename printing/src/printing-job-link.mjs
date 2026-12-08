const supplyIdPattern = /^[\w-]{20,100}:\d{1,16}$/;
const validLinkValue = value => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && value.length <= 240 && !/[\u0000-\u001f\u007f]/u.test(value);

export function readPrintingJobLink(params) {
  const [supplyId, article, positionId] = ['supply','article','position'].map(key => params.get(key));
  if (!supplyIdPattern.test(supplyId ?? '') || !validLinkValue(article) ||
      (positionId !== null && !validLinkValue(positionId))) return null;
  return { supplyId, article, positionId };
}

export function linkedPrintingPosition(rows, market, link) {
  const key = value => {
    const article = String(value ?? '').normalize('NFC').trim().toUpperCase();
    return market === 'OZON' ? article.replace(/\(OZ\)$/u,'').trim() : article;
  };
  const article = key(link.article);
  if (!article) return null;
  const matches = rows.filter(row => !row.stockArchived && key(row.article) === article &&
    (link.positionId === null || row.id === link.positionId));
  return matches.length === 1 ? matches[0] : null;
}
