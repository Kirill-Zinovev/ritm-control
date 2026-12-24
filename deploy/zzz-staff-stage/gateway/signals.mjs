// Only invalidation hints cross applications. Never send payloads, IDs or cookies.
const peers = new Set();
const pending = new Set();
let flush;
export function invalidate(topic) {
  pending.add(topic);
  flush ??= setTimeout(() => {
    flush = undefined;
    const frame = 'data: ' + JSON.stringify([...pending]) + '\n\n';
    pending.clear();
    for (const res of peers) send(res, frame);
  }, 350);
}

function send(res, frame) {
  if (res.destroyed || res.writableEnded || !peers.has(res)) return;
  if (!res.write(frame)) res.end();
}

export function subscribe(res) {
  if (res.destroyed || res.writableEnded) return;
  if (peers.size >= 128) { res.writeHead(503); res.end(); return; }
  res.writeHead(200, { 'content-type':'text/event-stream', 'cache-control':'no-store',
    'x-content-type-options':'nosniff', 'cross-origin-resource-policy':'same-origin' });
  peers.add(res);
  const heartbeat = setInterval(() => send(res, ': alive\n\n'), 15000);
  const expiry = setTimeout(() => {
    cleanup();
    if (!res.destroyed && !res.writableEnded) res.end();
  }, 300000);
  function cleanup() {
    peers.delete(res);
    clearTimeout(expiry);
    clearInterval(heartbeat);
  }
  res.once('finish', cleanup);
  res.once('close', cleanup);
  res.on('error', () => { cleanup(); res.destroy(); });
  send(res, 'retry: 5000\n: connected\n\n');
}

const windows = new Map();
export function observe(app, route, req, res) {
  // Bounded, aggregate-only telemetry. No request URLs or bodies in logs.
  const area = route.match(/^\/api\/(command|state|revision|returns|catalog|stock-queue|warehouse|labels|printing-layouts|printing-workspace|printing-write|printing-cutter|printing|supplies)(?:\/|$)/)?.[1] ?? 'other';
  const write = !['GET','HEAD'].includes(req.method);
  const key = [app,area,write?'write':'read'].join('/');
  const start = performance.now();
  res.once('finish', () => {
    const ms = Math.round(performance.now()-start);
    const window = windows.get(key) ?? {since:Date.now(),ms:[],errors:0};
    windows.set(key,window);
    window.ms.push(ms);
    if (res.statusCode >= 400) window.errors++;
    if (res.statusCode >= 400 || ms >= 1200) console.warn('ritm-request',key,res.statusCode,ms);
    if (window.ms.length >= 100 || Date.now()-window.since >= 60000) {
      window.ms.sort((a,b)=>a-b);
      console.info('ritm-perf',key,{count:window.ms.length,errors:window.errors,
        p50:window.ms[Math.ceil(window.ms.length*.5)-1],p95:window.ms[Math.ceil(window.ms.length*.95)-1]});
      windows.delete(key);
    }
    res.removeListener('close', closed);
  });
  function closed(){ if (!res.writableFinished) console.warn('ritm-disconnect',key); }
  res.once('close',closed);
}
