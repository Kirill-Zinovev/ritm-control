// Apply to the verified offline staff runtime during release packaging only.
import { readFileSync, writeFileSync } from 'node:fs';
import { createWorkEvents } from './office-work-events.mjs';

const [source, target] = process.argv.slice(2);
const original = readFileSync(source, 'utf8');
let runtime = original.replaceAll('\r\n','\n');
function replaceOnce(from, to) {
  if (runtime.split(from).length !== 2) throw new Error('Unsupported runtime fragment: ' + from);
  runtime = runtime.replace(from, () => to);
}
replaceOnce('let catalogRevision = Date.now();', `let catalogRevision = Date.now();
  const workEvents = createWorkEvents(async () => {
    await Promise.resolve(running).catch(() => undefined);
    if (!closed) await assemblyService("/api/ritm/sync", JSON.stringify({force:true}));
  });`);
replaceOnce('return Response.json({ catalogRevision: `${catalogRevision}:${titleRevision}` });',
  'const {production, layoutRevision} = workEvents.signals(department);\n        return Response.json({ catalogRevision: `${catalogRevision}:${titleRevision}:${production}`, layoutRevision }, {headers:{"cache-control":"no-store"}});');
replaceOnce('return layoutWorkflowSeed ? forwardPrintingLayouts', 'const result = layoutWorkflowSeed ? await forwardPrintingLayouts');
replaceOnce('fetchWorker, layoutService, media, reconcilePrintingLayoutFormats, catalogRevision,\n        }) : Response.json',
  'fetchWorker, layoutService, media, reconcilePrintingLayoutFormats, catalogRevision: catalogRevision + ":" + workEvents.signals().layoutRevision,\n        }) : Response.json');
replaceOnce('Реестр макетов пока недоступен." }, { status: 503 });\n      }', `Реестр макетов пока недоступен." }, { status: 503 });
        if (req.method === "POST" && result.ok) workEvents.saved(app, url.pathname, url.searchParams.get("view"));
        return result;
      }`);
replaceOnce('const response = await fetchWorker(app,req,safe);', `const response = await fetchWorker(app,req,safe);
      if (req.method === "POST" && response.ok) workEvents.saved(app, url.pathname);`);
replaceOnce('return { assembly, printing, delivery };', 'workEvents.imported(printing.value);\n      return { assembly, printing, delivery };');
replaceOnce('Promise.allSettled([running, arkadyRunning, catalogRouteRunning])','Promise.allSettled([running, arkadyRunning, catalogRouteRunning, workEvents.close()])');
if (original.includes('\r\n')) runtime = runtime.replaceAll('\n','\r\n');
writeFileSync(target, runtime + '\n' + createWorkEvents.toString() + '\n');
