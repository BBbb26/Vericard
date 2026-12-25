'use strict';
const C=require('../comparison');
const {decimal}=require('./plan-language');
const {optimizeOffers}=require('../purchase-optimizer');
const money=cents=>'¥'+(cents/100).toFixed(2);
const name=o=>(o.shortName||o.name).split(/[〖【]/)[0];
function priceFacts(o,rate){
  return {name:name(o),cost:o.price,units:o.type==='visits'?o.units:null,
    threshold:rate>0?Math.floor(o.price/rate)+1:null,
    tie:rate>0&&o.price%rate===0?o.price/rate:null};
}

// A discounted single-use voucher is not a repeatable walk-in price.
// Compare the same visit list, same time windows and same number of uses.
function assessValue(offers,profile,goal,base,scenarios){
  const {best,visits}=base;
  if(!best||base.truncated)return null;
  const usage=best.items.filter(i=>!i.existing&&i.covered).flatMap(item=>{
    const o=offers.find(o=>o.id===item.id);
    if(o?.type!=='visits')return [];
    const units=o.units*item.quantity;
    return [{name:name(o),units,used:item.covered,unused:units-item.covered}];
  });
  const result={usage,cards:[]};
  const low=scenarios.find(s=>s.key==='usage:'+goal.visitRange?.[0])?.result;
  if(low?.best&&!low.truncated){
    const a=low.best;
    result.low={visits:low.visits,plan:C.planName(a),cost:a.cost,missing:a.missing,
      payOnly:a.items.length>0&&a.items.every(i=>i.id==='single-pay'),
      uncertain:a.notes.some(n=>/待确认|未核实|不同的有效期/.test(n))};
  }
  if(offers.some(o=>o.existing)){result.existing=true;return result;}
  const single=offers.find(o=>o.id==='single-pay');
  const rate=single?.price;
  result.rate=rate??null;
  if(rate!=null)result.payTotal=rate*visits;
  const candidates=offers.filter(o=>['visits','period','hours'].includes(o.type)&&o.price>0);
  for(const o of candidates){
    const one=optimizeOffers([{...o,limit:1}],profile).best;
    result.cards.push({id:o.id,...priceFacts(o,rate),covered:one.covered,
      uncertain:one.notes.some(n=>/可用时段待确认|未核实|不同的有效期|未写明有效期/.test(n))});
  }
  result.cards.sort((a,b)=>b.covered-a.covered||a.cost-b.cost);
  const paidOnly=best.items.length>0&&best.items.every(i=>i.id==='single-pay');
  const fullCard=result.cards.find(c=>c.covered===visits);
  if(paidOnly&&base.feasible&&candidates.length){
    result.wait=true;
    result.extra=fullCard?fullCard.cost-result.payTotal:null;
  }
  if(!base.feasible||!best.cost||goal.singleUnavailable)return result;
  if(rate==null){
    // The first cent at which paying per visit is strictly more expensive.
    result.minimumRate=Math.floor(best.cost/visits)+1;
    if(goal.allowMix!==false){
      const pack=result.cards.filter(c=>c.covered>0&&c.covered<visits&&c.units&&c.cost<best.cost)
        .sort((a,b)=>b.covered-a.covered||a.cost-b.cost)[0];
      if(pack)result.supplement={name:pack.name,missing:visits-pack.covered,gap:best.cost-pack.cost,uncertain:pack.uncertain};
    }
  }
  return result;
}

function thresholdText(card,rate){
  const price=money(card.cost);
  if(rate==null)return card.name+'售价 '+price+'，还缺单次价格。';
  if(!rate)return '单次费用为 0 元，预付不能省钱。';
  const {threshold,tie,units,covered}=card;
  const tieText=tie?'用 '+tie+' 次和按次付费同价。':'';
  if(units&&threshold>units)return card.name+'即使用满 '+units+' 次也'+(units===tie?'只和按次付费同价。':'比按次付费贵。');
  const note=covered!=null&&covered<threshold?'当前计划能用 '+covered+' 次，还差 '+(threshold-covered)+' 次。':card.uncertain?'还需核对使用条件。':'';
  return card.name+'（'+price+'）'+tieText+'至少用 '+threshold+' 次才比按次付费省。'+note;
}

function matching(cards,filter){
  return cards.filter(o=>{
    const title=o.name.replace(/\s/g,'').replace(/([一二两三四五六七八九十]+)次卡/g,(_,n)=>decimal(n)+'次卡');
    return /^\d/.test(filter)?title.match(/\d+次卡/)?.[0]===filter:title.includes(filter);
  });
}

function withoutPlan(offers,rate,filter){
  const cards=offers.filter(o=>o.type!=='single'&&!o.existing&&o.price>0)
    .map(o=>priceFacts(o,rate));
  const selected=filter?matching(cards,filter):cards;
  if(!selected.length)return '还没有找到对应的套餐，请先核对套餐名称和报价。';
  if(rate==null)return '要算出用几次才比按次付费省，还需要知道单次价格。可以问“单次30元，去几次回本？”';
  if(!rate)return '单次费用为 0 元，预付不能省钱。';
  return ['按单次 '+money(rate)+' 比较，以下只看价格。',...selected.map(c=>thresholdText(c,rate)),
    '实际能用几次，还要看有效期和到店时段。'].join('\n');
}

function assessment(task,detail=false,filter=''){
  const {result,goal}=task;
  const value=result?.value;
  if(!value)return [];
  const {rate,cards,low,usage}=value;
  const {best,visits,feasible}=result.base;
  const rows=[];
  if(filter){
    if(value.existing)return ['已有权益会抵扣到访次数，不能直接用全部次数算新卡的回本点。'];
    const matches=matching(cards,filter);
    if(matches.length!==1)return ['请指定要比较的套餐。当前可比较的有'+(cards.map(c=>c.name).join('、')||'待核实的套餐')+'。'];
    const card=matches[0];
    if(rate!=null)return ['按单次 '+money(rate)+'、同一服务和时段计算，'+thresholdText(card,rate)];
    if(!card.covered)return ['按当前到店安排，'+card.name+'没有能用的次数，建议先不买。'];
    return [card.name+'按当前安排能用 '+card.covered+' 次，平均每次 '+money(Math.round(card.cost/card.covered))+'。'+
      (card.uncertain?'需先核对使用条件。':'')+
      (goal.singleUnavailable?'没有单次报价可比较。':'请告诉我单次价格，例如“单次30元”，我再算至少用几次能省钱。')];
  }
  if(low){
    const lower=low.plan?low.plan+'共 '+money(low.cost)+(low.missing?'，还差 '+low.missing+' 次':''):'暂无可用方案';
    const same=low.plan===C.planName(best)&&low.cost===best.cost;
    rows.push('如果只去 '+low.visits+' 次，'+lower+'。'+(same&&!low.missing&&low.cost?'总价不变，平均每次为 '+money(Math.round(low.cost/low.visits))+'。':'')+
      (low.payOnly&&!low.missing&&!value.wait?'次数还没定的话，可以先按次付费。':'')+
      (low.uncertain?'以上按使用条件满足估算。':''));
  }
  if(value.wait){
    rows.push((value.extra===0?'按次付费和办卡同价，':value.extra>0?'按次付费比能覆盖全程的单张卡少花 '+money(value.extra)+'，':'按目前的使用计划，')+'可以先不办卡。');
  }else if(rate!=null&&feasible&&value.payTotal>best.cost){
    rows.push('按单次 '+money(rate)+' 算，全部按次付费要 '+money(value.payTotal)+'，当前方案预计省 '+money(value.payTotal-best.cost)+'。');
  }else if(rate!=null&&feasible&&value.payTotal===best.cost){
    rows.push('按次付费和当前方案同价，可以先不办卡。');
  }
  if(!detail)return rows;
  if(!feasible)rows.push('当前方案还差 '+best.missing+' 次，不能直接拿它和全程费用比较。');
  for(const u of usage)rows.push(u.name+'预计用 '+u.used+'/'+u.units+' 次，使用率 '+Math.round(100*u.used/u.units)+'%。'+(u.unused?'剩 '+u.unused+' 次。':''));
  if(value.existing){
    rows.push('已有权益会抵扣部分到访，不能直接用全部次数算新卡的回本点。');
  }else if(rate!=null&&cards.length){
    rows.push('以下按同一服务、同一时段单次 '+money(rate)+' 比较单张卡。');
    if(!rate)rows.push('单次费用为 0 元，预付不能省钱。');
    else for(const card of cards)rows.push(thresholdText(card.covered===visits?{...card,covered:null}:card,rate));
  }else if(goal.singleUnavailable)rows.push('目前无法按次付费，不能计算与单次价格相比的回本次数。');
  else if(cards.length){
    const s=value.supplement;
    if(s)rows.push('如果允许搭配且时段可用，买'+s.name+'后再补 '+s.missing+' 次，补付总额低于 '+money(s.gap)+' 就比当前方案省。');
    if(value.minimumRate)rows.push('按 '+visits+' 次全部用完算，单次价格至少为 '+money(value.minimumRate)+'，当前方案才比按次付费便宜。');
    rows.push('还缺单次价格。可以告诉我“单次30元”这样的报价，我再算至少用几次才划算。');
  }
  return rows;
}
module.exports={assessValue,assessment,withoutPlan};

