'use strict';

const C=require('./comparison');

function capacity(offer,visits){
  if(offer.type==='period')return visits.length;
  if(offer.type==='hours'){
    const debit=Math.max(...visits.map(use=>C.hourlyDebit(offer,use)),1);
    return Math.floor(offer.units/debit);
  }
  return offer.type==='single'?1:offer.units;
}

// Exact maximum bipartite assignment for a purchase vector. Reassignment prevents
// a flexible card from taking a visit that only the restricted card can cover.
function assign(offers,visits,profile,quantities,caps,eligible){
  const slots=quantities.map((count,i)=>Math.min(visits.length,count*caps[i]));
  const assigned=offers.map(()=>[]);
  const ordered=[...visits.keys()].sort((a,b)=>eligible[a].length-eligible[b].length||a-b);
  const priorities=eligible.map(ids=>[...ids].sort((a,b)=>
    Number(Boolean(offers[b].existing))-Number(Boolean(offers[a].existing))||
    (offers[a].until??Infinity)-(offers[b].until??Infinity)||a-b));
  function place(visit,seen){
    for(const option of priorities[visit]){
      if(slots[option]<=0||seen.has(option))continue;
      seen.add(option);
      const list=assigned[option];
      if(list.length<slots[option]){list.push(visit);return true;}
      for(let index=0;index<list.length;index++){
        const prior=list[index];
        if(place(prior,seen)){list[index]=visit;return true;}
      }
    }
    return false;
  }
  for(const visit of ordered)place(visit,new Set());
  const byVisit=new Map();
  assigned.forEach((list,option)=>list.forEach(visit=>byVisit.set(visit,option)));
  const cost=offers.reduce((sum,offer,i)=>sum+offer.price*quantities[i],0);
  const items=offers.flatMap((offer,i)=>quantities[i]?[{
    id:offer.id,name:offer.name,quantity:quantities[i],cost:offer.price*quantities[i],
    covered:assigned[i].length,unused:offer.type==='period'?null:Math.max(0,quantities[i]*caps[i]-assigned[i].length),
    existing:offer.existing===true,assumedMultiple:offer.purchaseAssumed===true&&quantities[i]>1,
  }]:[]);
  const notes=[...new Set(offers.flatMap((offer,i)=>quantities[i]?
    [...C.uncertainties(offer,profile,visits,quantities[i]),...(offer.notes??[]),
      ...(offer.stackingUnknown&&quantities[i]>1?['同款多份能否合用仍需核对，本组合按可合用条件试算']:[])]:[]))];
  return {cost,covered:byVisit.size,missing:visits.length-byVisit.size,items,notes,
    unused:items.reduce((sum,item)=>sum+(item.unused??0),0),
    visitPlan:visits.map((use,index)=>({index,date:use.date===null?null:new Date(use.date*86400000).toISOString().slice(0,10),
      time:use.start==null?null:Math.floor(use.start/60).toString().padStart(2,'0')+':'+String(use.start%60).padStart(2,'0'),
      minutes:use.minutes,optionId:byVisit.has(index)?offers[byVisit.get(index)].id:null,optionName:byVisit.has(index)?offers[byVisit.get(index)].name:null}))};
}

function optimizeOffers(offers,profile,{budgetCents=null,allowMix=false,maxStates=25000}={}){
  const visits=C.uses(profile);
  if(!visits.length||visits.length>84)throw new Error('请填写 1–84 次明确的消费计划。');
  const usable=offers.filter(offer=>Number.isSafeInteger(offer.price)&&offer.price>=0&&
    ['visits','hours','period','single'].includes(offer.type)&&
    (offer.type==='period'||offer.type==='single'||Number.isInteger(offer.units)&&offer.units>0));
  const caps=usable.map(offer=>capacity(offer,visits));
  const eligible=visits.map(use=>usable.map((offer,index)=>({offer,index})).filter(({offer,index})=>caps[index]>0&&C.eligible(offer,use,profile)).map(({index})=>index));
  const limits=usable.map((offer,index)=>{
    if(offer.existing)return 1;
    if(!caps[index]||!eligible.some(ids=>ids.includes(index)))return 0;
    if(offer.stackingBlocked||offer.type==='period')return 1;
    const needed=Math.ceil(visits.length/caps[index]);
    const known=offer.limit===0?needed:offer.limit??1;
    const allowed=Math.min(known,offer.dailyLimit??needed,offer.stackingUnknown&&!offer.purchaseAssumed?1:needed);
    return Math.max(0,Math.min(needed,allowed));
  });
  const payAsYouGo=row=>row.items.some(i=>i.id==='single-pay')&&row.items.every(i=>i.existing||i.id==='single-pay');
  const compare=(a,b)=>b.covered-a.covered||a.cost-b.cost||a.unused-b.unused||
    Number(payAsYouGo(b))-Number(payAsYouGo(a))||
    a.items.filter(i=>!i.existing).reduce((n,i)=>n+i.quantity,0)-b.items.filter(i=>!i.existing).reduce((n,i)=>n+i.quantity,0);
  const best=[];
  let cheapestFull=null,states=0,truncated=false;
  const quantities=usable.map(offer=>offer.existing?1:0);
  function record(){
    if(states>=maxStates){truncated=true;return;}
    states++;
    const result=assign(usable,visits,profile,quantities,caps,eligible);
    if(result.missing===0&&(!cheapestFull||compare(result,cheapestFull)<0))cheapestFull=result;
    if(budgetCents!==null&&result.cost>budgetCents)return;
    if(best.some(row=>row.items.map(i=>i.id+':'+i.quantity).join('|')===result.items.map(i=>i.id+':'+i.quantity).join('|')))return;
    best.push(result);best.sort(compare);
    if(best.length>5)best.length=5;
  }
  if(!allowMix){
    record();
    for(let i=0;i<usable.length;i++){
      if(usable[i].existing)continue;
      for(let count=1;count<=limits[i];count++){quantities[i]=count;record();}
      quantities[i]=0;
    }
  }else{
    function search(index,cost){
      if(truncated)return;
      if(index===usable.length){record();return;}
      if(usable[index].existing){search(index+1,cost);return;}
      for(let count=0;count<=limits[index];count++){
        const next=cost+count*usable[index].price;
        // Once five full-cover plans exist no larger cost can improve these or
        // the cheapest full plan. For equal costs keep searching for better reuse.
        if(best.length>=5&&best[4].missing===0&&next>best[4].cost)break;
        quantities[index]=count;search(index+1,next);
        if(truncated)break;
      }
      quantities[index]=0;
    }
    search(0,0);
  }
  return {visits:visits.length,states,truncated,budgetCents,allowMix,best:best[0]??null,
    alternatives:best.slice(1),cheapestFull,feasible:best[0]?.missing===0,
    strategy:allowMix?'组合枚举与到访匹配':'单方案与已有权益匹配'};
}
module.exports={optimizeOffers};
