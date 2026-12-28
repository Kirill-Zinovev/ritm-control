type Options = {
  fetcher?: typeof fetch;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  onWaiting?: () => void;
};

export async function saveShipmentAmendment<T>(payload: object, {
  fetcher = fetch,
  now = Date.now,
  wait = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  timeoutMs = 240_000,
  onWaiting = () => {},
}: Options = {}): Promise<T> {
  // The operation ID and the original shipment stamp stay identical on retries.
  const body = JSON.stringify(payload);
  const deadline = now() + timeoutMs;
  let attempt = 0;
  while (true) {
    const response = await fetcher('/api/roll-supplies', {
      method: 'POST', cache: 'no-store', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body,
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data && data.ok !== false) return data as T;
    const waiting = response.status === 409 &&
      ['supply_writer_occupied', 'cloud_operation_busy'].includes(data?.error);
    if (!waiting) throw Error(data?.message || 'Нет подтверждения от сервера. Обновите поставку.');
    const remaining = deadline - now();
    if (remaining <= 0) throw Error('Запись пока занята. Изменения остались в форме. Нажмите «Сохранить», чтобы продолжить.');
    onWaiting();
    await wait(Math.min(1000 + attempt++ * 500, 3000, remaining));
    if (now() >= deadline) throw Error('Запись пока занята. Изменения остались в форме. Нажмите «Сохранить», чтобы продолжить.');
  }
}
