// In-memory change signals for the local RITM runtime. Never carry product or employee data.
export function createWorkEvents(syncAssembly) {
  let layouts = 0, production = 0, nextSync = 0;
  let timer, pending, dirty = false, stopped = false;
  function schedule() {
    if (timer || pending || stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      dirty = false;
      nextSync = Date.now() + 3000;
      // Regular reconciliation remains the fallback if a service is unavailable.
      pending = Promise.resolve().then(syncAssembly).catch(() => undefined).finally(() => {
        pending = undefined;
        if (dirty) schedule();
      });
    }, Math.max(750, nextSync - Date.now()));
    timer.unref();
  }
  return {
    signals(department) {
      return {
        production,
        ...(department !== 'cutter' && {layoutRevision:String(layouts)}),
      };
    },
    saved(app, path, view) {
      if (stopped) return;
      if ((app === 'printing' && path === '/api/printing-layouts' && !view?.startsWith('employee-')) ||
          (app === 'main' && path === '/api/layout-workflow')) layouts++;
      if (app === 'main' && path === '/api/roll-supplies') {
        layouts++;
        production++;
      }
      if (app === 'printing' && ['/api/printing-write','/api/printing-cutter/work','/api/printing-cutter'].includes(path)) {
        production++;
        dirty = true;
        schedule();
      }
    },
    imported(result) {
      if ([result?.box,result?.roll,result?.stocks?.box,result?.stocks?.roll]
        .some(entry => entry?.value?.supplies > 0 || entry?.value?.changed > 0)) production++;
    },
    close() {
      stopped = true;
      clearTimeout(timer);
      return pending;
    },
  };
}
