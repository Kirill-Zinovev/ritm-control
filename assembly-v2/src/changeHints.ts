// One stream per visible tab. The normal polling interval is restored on disconnect.
const watchers = new Set<(topics: string[]) => void>();
let stream: EventSource | undefined;
function connect() {
  if (document.hidden || !watchers.size) {
    stream?.close();
    stream = undefined;
    return;
  }
  if (stream || location.hostname.toLowerCase() !== "zzz" || typeof EventSource === "undefined") return;
  const source = stream = new EventSource("/api/ritm-events");
  source.onopen = () => {
    if (source === stream) for (const watcher of watchers) watcher(["reconnect"]);
  };
  source.onmessage = event => {
    if (source !== stream) return;
    try {
      const topics = JSON.parse(event.data);
      if (Array.isArray(topics)) for (const watcher of watchers) watcher(topics);
    } catch { /* malformed hints never replace authoritative reads */ }
  };
  source.onerror = () => {
    if (source.readyState === EventSource.CLOSED && source === stream) stream = undefined;
  };
}

export function watchChanges(topics: string[], check: () => void) {
  const watcher = (changes: string[]) => {
    if (changes.includes("reconnect") || topics.some(topic => changes.includes(topic))) check();
  };
  watchers.add(watcher);
  document.addEventListener("visibilitychange", connect);
  connect();
  return () => {
    watchers.delete(watcher);
    if (!watchers.size) {
      document.removeEventListener("visibilitychange", connect);
      connect();
    }
  };
}

export function connected() {
  return stream?.readyState === 1;
}
