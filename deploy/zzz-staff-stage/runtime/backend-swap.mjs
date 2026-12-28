import { performance } from "node:perf_hooks";

const appsAllowed = new Set(["main", "printing", "assembly"]);
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

// Only root operations enter this gate. In particular, never enter it again
// from an in-flight worker's outbound service: that would deadlock draining.
export function createAdmissionGate() {
  let paused = false, closed = false, active = 0, queued = 0, queuedDuringPause = 0;
  let opened = deferred(), idle = deferred();
  idle.resolve();
  async function enter(signal) {
    let counted = false;
    try {
      while (paused) {
        if (closed) throw new Error("BACKEND_GATE_CLOSED");
        if (signal?.aborted) throw signal.reason;
        if (!counted) { queued++; queuedDuringPause++; counted = true; }
        const opening = opened.promise;
        if (!signal) await opening;
        else await new Promise((resolve, reject) => {
          const abort = () => { cleanup(); reject(signal.reason); };
          const cleanup = () => signal.removeEventListener("abort", abort);
          signal.addEventListener("abort", abort, { once: true });
          opening.then(() => { cleanup(); resolve(); });
          if (signal.aborted) abort();
        });
      }
      if (closed) throw new Error("BACKEND_GATE_CLOSED");
      if (signal?.aborted) throw signal.reason;
      if (active++ === 0) idle = deferred();
      let released = false;
      return () => {
        if (!released) {
          released = true;
          if (--active === 0) idle.resolve();
        }
      };
    } finally { if (counted) queued--; }
  }
  async function run(operation, options = {}) {
    const leave = await enter(options.signal);
    try { return await operation(); }
    finally { leave(); }
  }
  function background(operation) {
    if (paused || closed) return Promise.resolve(undefined);
    return run(operation);
  }
  function pause() {
    if (closed || paused) throw new Error("BACKEND_GATE_ALREADY_PAUSED");
    paused = true;
    queuedDuringPause = 0;
    opened = deferred();
  }
  function resume() {
    if (closed) return;
    paused = false;
    opened.resolve();
  }
  async function drain(timeoutMs) {
    let timer;
    try {
      await Promise.race([idle.promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("BACKEND_DRAIN_TIMEOUT")), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }
  function close() {
    closed = true;
    opened.resolve();
  }
  return { run, background, pause, resume, drain, close, status: () => ({ paused, closed, active, queued, queuedDuringPause }) };
}

// Only self-contained reads may continue on a different application during
// exchange. Mutations, unknown paths and calls with service bindings drain together.
const isolatedReads = {
  // Main can renew a device session on both runtime and catalog GETs.
  main: new Set(),
  assembly: new Set(['/api/access','/api/revision','/api/ritm/status','/api/catalog-revision']),
  printing: new Set(['/api/printing-access','/box','/roll','/layouts','/cutter']),
};
export function localReadScope(app, method, target) {
  if (method !== 'GET' || !appsAllowed.has(app) || typeof target !== 'string') return;
  const route = target.split('?',1)[0];
  if (route === '/' || /^\/assets\/[\w.-]+\.(?:js|css|webp|png|woff2|svg)$/.test(route) ||
      isolatedReads[app].has(route)) return app;
}

// A production release must be validated and warmed on a disposable copy by
// prepareCandidate; the gate closes only after preparing that exact candidate.
// The worker callbacks must resolve only after the actual operation completed;
// racing start/dispose with a timeout could leave two writers on one D1 file.
export function createBackendSwap({
  startWorker, stopWorker, verifyWorker, prepareCandidate,
  beforeStop = async () => undefined, restoreState = async () => {},
  onExchange = async () => {}, afterResume = async () => {}, drainTimeoutMs = 30_000,
}) {
  if (![startWorker, stopWorker, verifyWorker, prepareCandidate].every(fn => typeof fn === "function") ||
      !Number.isSafeInteger(drainTimeoutMs) || drainTimeoutMs <= 0) throw new Error("BACKEND_SWAP_CONFIG");
  const gate = createAdmissionGate();
  const local = new Map([...appsAllowed].map(app => [app,createAdmissionGate()]));
  function withRequest(operation, options = {}) {
    return (local.get(options.localRead) ?? gate).run(operation, options);
  }
  function stopAdmission() {
    gate.close();
    for (const scope of local.values()) scope.close();
  }
  const active = new Map();
  let previousSwap = Promise.resolve();
  function register(app, descriptor, worker) {
    if (!appsAllowed.has(app) || active.has(app) || typeof descriptor?.version !== "string" || !descriptor.version || !worker)
      throw new Error("BACKEND_REGISTER_INVALID");
    active.set(app, { descriptor, worker });
  }
  function status() {
    return { ...gate.status(), versions: Object.fromEntries([...active].map(([app, record]) => [app, record.descriptor.version])) };
  }
  async function execute(app, candidate) {
    const old = active.get(app);
    if (!old || gate.status().closed) throw new Error("BACKEND_NOT_AVAILABLE");
    const previousVersion = old.descriptor.version;
    const started = performance.now();
    let next;
    try {
      next = await prepareCandidate(app, candidate, old.descriptor);
      if (typeof next?.version !== "string" || !next.version || next.version === previousVersion) throw new Error("BACKEND_CANDIDATE_INVALID");
    } catch {
      return { result: "rejected", app, previousVersion, activeVersion: previousVersion,
        reason: "candidate-validation", prepareMs: Math.round(performance.now() - started), pauseMs: 0, queued: 0 };
    }
    const preparedAt = performance.now();
    const scope = local.get(app);
    scope.pause();
    gate.pause();
    let state, candidateWorker, oldStopped = false, fatal = false, reason = "drain", result = "rejected";
    try {
      await Promise.all([gate.drain(drainTimeoutMs),scope.drain(drainTimeoutMs)]);
      reason = "backup";
      state = await beforeStop(app, old.descriptor, next);
      reason = "old-dispose";
      await stopWorker(app, old.worker);
      oldStopped = true;
      reason = "new-start";
      candidateWorker = await startWorker(app, next);
      reason = "new-verify";
      await verifyWorker(app, candidateWorker, next);
      reason = "exchange";
      await onExchange(app, candidateWorker, next);
      active.set(app, { descriptor: next, worker: candidateWorker });
      result = "updated";
      reason = undefined;
    } catch {
      if (oldStopped) {
        try {
          if (candidateWorker) await stopWorker(app, candidateWorker);
          // No submitted work has run since the snapshot. Never restore a
          // backup after the gate opens, as doing so could erase real work.
          await restoreState(app, state, old.descriptor);
          const worker = await startWorker(app, old.descriptor);
          await verifyWorker(app, worker, old.descriptor);
          await onExchange(app, worker, old.descriptor);
          active.set(app, { descriptor: old.descriptor, worker });
          result = "reverted";
        } catch { fatal = true; }
      } else if (reason === "old-dispose") {
        // A rejected dispose is ambiguous; don't risk a concurrent writer.
        fatal = true;
      }
    }
    const queued = gate.status().queuedDuringPause + scope.status().queuedDuringPause;
    const pauseMs = Math.round(performance.now() - preparedAt);
    if (fatal) {
      active.delete(app);
      stopAdmission();
      return { result: "fatal", app, previousVersion, activeVersion: null, reason, prepareMs: Math.round(preparedAt - started), pauseMs, queued };
    }
    scope.resume();
    gate.resume();
    await Promise.resolve().then(() => afterResume(app, result)).catch(() => undefined);
    return { app, previousVersion, activeVersion: active.get(app).descriptor.version, result, reason,
      prepareMs: Math.round(preparedAt - started), pauseMs, queued };
  }
  function swap(app, candidate) {
    const updating = previousSwap.then(() => execute(app, candidate));
    previousSwap = updating.catch(() => undefined);
    return updating;
  }
  async function close() {
    await previousSwap;
    stopAdmission();
    await Promise.all([gate,...local.values()].map(item => item.drain(drainTimeoutMs)));
  }
  return { register, get: app => active.get(app)?.worker, withRequest,
    withBackground: gate.background, swap, status, close };
}
