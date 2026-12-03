const endpoint = '/api/printing-fbs-fbo';
const requestTimeout = 12_000;

export const maxSheets = 1_000_000;
export const fboMaterials = [{key:'acrylic',label:'Акрил'},{key:'pet',label:'ПЭТ'}];

export const sheetRetryText = {
  POST:'Сохранение не подтверждено. Повторите запись с теми же значениями.',
  DELETE:'Удаление не подтверждено. Повторите удаление той же записи.',
};

export function parseSheetQuantity(text) {
  if (!/^\d*$/.test(text)) return null;
  const value = Number(text);
  return value <= maxSheets ? value : null;
}

export async function requestSheets(path, {signal,...options}) {
  const timeout = AbortSignal.timeout(requestTimeout);
  const requestSignal = signal ? AbortSignal.any([signal,timeout]) : timeout;
  try {
    const response = await fetch(endpoint+path,{...options,signal:requestSignal});
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      throw Object.assign(new Error(data?.message || 'Учёт листов временно недоступен.'),{status:response.status});
    }
    return data;
  } catch (error) {
    if (timeout.aborted || error instanceof TypeError) {
      throw new Error(sheetRetryText[options.method] || 'Не удалось прочитать данные по листам. Повторите попытку.');
    }
    throw error;
  }
}
