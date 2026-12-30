import { useEffect, useState } from "react";
import { CircleAlert, Printer, RefreshCw } from "lucide-react";
import { labelStatusText, type LabelStatus } from "../shared/labels";
import { Button, Dialog } from "./ui";
import { request } from "./useWorkspace";

type Issue={positionId:string;sku:string;name:string;market:string;store:string;supply:string;status:LabelStatus;missing:string[];canGenerate:boolean};
type Report={checked:number;truncated:boolean;issues:Issue[]};
export function LabelPreflight({refreshKey,onLabel}:{refreshKey:number;onLabel:(id:string)=>void}){
  const [data,setData]=useState<Report>();
  const [loading,setLoading]=useState(false),[error,setError]=useState("");
  const [refresh,setRefresh]=useState(0),[open,setOpen]=useState(false);
  const [filter,setFilter]=useState<"missing"|"all">("missing");
  useEffect(()=>{
    const controller=new AbortController();
    const load=()=>{setLoading(true);setError("");void request<Report>("/api/labels/preflight",{signal:controller.signal,cache:"no-store"})
      .then(result=>{if(!controller.signal.aborted)setData(result);})
      .catch(error=>{if(!controller.signal.aborted)setError(String(error.message??error));})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});};
    const timer=window.setTimeout(load,1200);
    return()=>{window.clearTimeout(timer);controller.abort();};
  },[refresh,refreshKey]);
  useEffect(()=>{
    const timer=window.setInterval(()=>{if(document.visibilityState==="visible")setRefresh(n=>n+1);},120000);
    return()=>window.clearInterval(timer);
  },[]);
  const blocked=data?.issues.filter(i=>!i.canGenerate)??[];
  const available=data?.issues.filter(i=>i.canGenerate).length??0;
  return <>
    <div className="label-preflight-summary" aria-live="polite">
      <button type="button" className="label-preflight-link" onClick={()=>{setFilter("missing");setOpen(true);}}><CircleAlert size={15}/>
        {data?`Этикетки · требуется ${blocked.length}`:loading?"Проверяем этикетки…":"Проверка этикеток"}</button>
      {data&&<span className="label-preflight-ok">Готовы {data.checked-data.issues.length} · Можно сформировать {available}</span>}
      {data?.truncated&&<small>Проверены первые {data.checked} позиции</small>}
    </div>
    {open&&<Dialog title="Проверка этикеток" kicker="Активные поставки" onClose={()=>setOpen(false)} className="label-preflight-dialog">
      <div className="label-preflight-content">
        <div className="label-preflight-toolbar">
          <Button primary={filter==="missing"} onClick={()=>setFilter("missing")}>Требуют проверки · {blocked.length}</Button>
          <Button primary={filter==="all"} onClick={()=>setFilter("all")}>Без готового файла · {data?.issues.length??0}</Button>
          <Button disabled={loading} onClick={()=>setRefresh(n=>n+1)}><RefreshCw size={15}/>Обновить</Button>
        </div>
        {error&&<p role="alert">{error}</p>}
        {loading&&!data&&<p role="status">Проверяем активные поставки…</p>}
        {data?.truncated&&<p>Показаны первые {data.checked} позиции.</p>}
        {data&&(filter==="missing"?blocked:data.issues).map(issue=><div key={issue.positionId} className="label-preflight-row">
          <div><strong>{issue.sku}</strong><small>{issue.supply} · {issue.market} · Магазин {issue.store}</small></div>
          <span>{issue.canGenerate?"Можно сформировать":issue.missing.length?issue.missing.join(", "):labelStatusText[issue.status]}</span>
          <Button onClick={()=>{setOpen(false);onLabel(issue.positionId);}}><Printer size={15}/>Этикетка</Button>
        </div>)}
        {data&&!(filter==="missing"?blocked:data.issues).length&&<p>Все этикетки готовы к печати.</p>}
      </div>
    </Dialog>}
  </>;
}
