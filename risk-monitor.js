'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const fmt=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
const dayMs=86400000;
const diff=(a,b)=>(Date.parse(a+'T00:00:00Z')-Date.parse(b+'T00:00:00Z'))/dayMs;

function cardRisk(card,today,plans=[],detail=null){
  if(card.archived||card.status==='closed')return null;
  const daysLeft=card.deadline?.daysLeft;
  const deadline=card.deadline?.endDate;
  if(!Number.isFinite(daysLeft)||!deadline||daysLeft>14)return null;
  const visits=card.remaining?.visits;
  const minutes=card.remaining?.minutes;
  const balance=card.remaining?.totalCents;
  if(Number.isFinite(visits)&&visits<=0||Number.isFinite(minutes)&&minutes<=0||Number.isFinite(balance)&&balance<=0)return null;
  let unplanned=null,planned=null,method='deadline_only',estimatedCostCents=null;
  const savedDates=detail?.source?.plannedDates;
  const selected=plans.filter(plan=>plan.cardId===card.id).sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]??(savedDates?.length?{dates:savedDates}:null);
  if(Number.isSafeInteger(visits)&&visits>0&&!(card.pendingCount>0)){
    if(daysLeft<0){unplanned=visits;planned=0;method='expired';}
    else if(selected){
      planned=new Set(selected.dates.filter(date=>date>=today&&date>=(card.activationDate??card.purchasedOn??today)&&date<=deadline&&
        !(date===today&&card.redeemedDates?.includes(today)))).size;
      unplanned=Math.max(0,visits-planned);method='scheduled';
    }else{
      const observedStart=[card.activationDate??card.purchasedOn,new Date(Date.parse(today+'T00:00:00Z')-27*dayMs).toISOString().slice(0,10)].sort().at(-1);
      const elapsed=diff(today,observedStart)+1;
      const records=detail?.events?.filter(event=>['consume','consume_confirmation'].includes(event.type)&&
        event.status==='confirmed'&&!event.reversed&&event.date>=observedStart&&event.date<=today&&Number.isSafeInteger(event.debit?.visits))??[];
      if(elapsed>=7&&records.length>=2){
        const consumed=records.reduce((sum,event)=>sum+event.debit.visits,0);
        planned=Math.floor(consumed/elapsed*(daysLeft+1));
        unplanned=Math.max(0,visits-planned);method='recent_usage';
      }
    }
    if(unplanned!==null&&card.initial?.visits>0&&Number.isSafeInteger(card.paidCents)){
      estimatedCostCents=Math.round(card.paidCents/card.initial.visits*unplanned);
    }
  }
  const message=daysLeft<0?'权益已经到期，请核查未使用权益及退款条件。':
    method==='scheduled'&&unplanned>0?'按目前的计划，还有 '+unplanned+' 次没安排。':
    method==='scheduled'?'按目前的计划，剩余次数能在到期前用完。':
    method==='recent_usage'&&unplanned>0?'按近期已确认使用频率估算，预计还有 '+unplanned+' 次权益可能用不完。':
    method==='recent_usage'?'按近期已确认使用频率估算，当前剩余次数有机会用完。':
    card.pendingCount>0?'有消费还没确认，请先核对实际扣减。':'权益即将到期，请检查剩余权益与可用日期。';
  return {id:card.id+':'+deadline,cardId:card.id,name:card.name,deadline,daysLeft,remainingVisits:visits??null,
    remainingMinutes:minutes??null,remainingCents:balance??null,planned,unplanned,method,estimatedCostCents,message,
    actions:daysLeft<0?['核对退款条款','向商家确认未使用权益处理方式']:['安排到期前的可用日期','核实延期及预约条件','避免在权益未用完时重复购买']};
}

function createRiskMonitor({file=null,getCards,getDetail=()=>null,getPlans=()=>[],clock=()=>new Date()}){
  let state;
  function read(){
    if(state)return state;
    if(file){
      try{state=JSON.parse(fs.readFileSync(file,'utf8'));}
      catch(error){if(error.code!=='ENOENT')throw Error('权益提醒记录无法读取');}
      if(state&&(state.version!==1||!Array.isArray(state.alerts)||!Array.isArray(state.history)))throw Error('权益提醒记录格式无效');
    }
    return state??={version:1,alerts:[],history:[]};
  }
  function persist(){
    if(!file)return;
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file+'.tmp',JSON.stringify(state,null,2));fs.renameSync(file+'.tmp',file);
  }
  function scan(){
    const at=clock(),today=fmt.format(at),saved=read(),plans=getPlans();
    const current=getCards().flatMap(card=>{
      const detail=Number.isFinite(card.deadline?.daysLeft)&&card.deadline.daysLeft<=14&&card.type==='visit_pack'?getDetail(card.id):null;
      const risk=cardRisk(card,today,plans,detail);return risk?[risk]:[];
    }).sort((a,b)=>a.daysLeft-b.daysLeft);
    const old=new Map(saved.alerts.map(a=>[a.id,a]));
    const alerts=current.map(risk=>{
      const fingerprint=createHash('sha256').update(JSON.stringify(risk)).digest('hex');
      const prior=old.get(risk.id);
      if(prior?.fingerprint===fingerprint)return prior;
      const event={...risk,firstDetectedAt:prior?.firstDetectedAt??at.toISOString(),updatedAt:at.toISOString(),fingerprint};
      saved.history.push({id:risk.id,at:at.toISOString(),kind:prior?'updated':'detected',method:risk.method,unplanned:risk.unplanned});
      return event;
    });
    for(const prior of saved.alerts.filter(a=>!alerts.some(item=>item.id===a.id)))saved.history.push({id:prior.id,at:at.toISOString(),kind:'resolved'});
    if(JSON.stringify(alerts)!==JSON.stringify(saved.alerts)){
      saved.alerts=alerts;saved.history=saved.history.slice(-300);persist();
    }
    return {today,alerts:saved.alerts,historyCount:saved.history.length};
  }
  return {scan};
}
module.exports={cardRisk,createRiskMonitor};
