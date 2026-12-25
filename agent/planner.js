'use strict';

const C=require('../comparison');
const {optimizeOffers}=require('../purchase-optimizer');

const clock=minute=>String(Math.floor(minute/60)).padStart(2,'0')+':'+String(minute%60).padStart(2,'0');
const label=offer=>offer.name.split(/[〖【]/)[0];
const signature=result=>JSON.stringify([result.best?.covered,result.best?.cost,
  result.best?.items.filter(i=>i.covered).map(i=>[i.id,i.quantity])]);
const gain=(before,after)=>[after.best.covered-before.best.covered,before.best.cost-after.best.cost];
const improved=([uses,saving])=>uses>0||uses===0&&saving>0;

// Try representative opening times. Equivalent eligibility patterns need only one search.
function candidateTimes(offers,minutes){
  const times=new Set([14*60,9*60]);
  for(const o of offers){
    const spans=o.windows??(o.window==='restricted'?[[o.opens,o.closes]]:[]);
    for(const [start,end] of spans){
      if(end-start>=minutes)times.add(start);
    }
  }
  return [...times].filter(t=>t!==19*60&&t>=0&&t<1440).map(clock);
}

function planNext({offers,goal,profile,base,profileFor,deferred=[],walletChoices=[]}){
  const steps=[],questions=[],scenarios=[];
  const skip=key=>deferred.includes(key);
  const run=(list,p,mix=goal.allowMix===true)=>optimizeOffers(list,p,{budgetCents:goal.budgetCents??null,allowMix:mix});
  const point=r=>({cost:r.best.cost,covered:r.best.covered,missing:r.best.missing,
    items:r.best.items.map(({id,name,quantity,existing,covered})=>({id,name,quantity,existing,covered}))});
  function add(key,title,text,sim,extra={}){
    scenarios.push({key,label:title,result:sim});
    questions.push({key,text,impact:point(sim),baseline:point(base),...extra});
  }
  function finish(){
    questions.sort((a,b)=>Math.abs(b.impact.covered-base.best.covered)-Math.abs(a.impact.covered-base.best.covered)||
      Math.abs(b.impact.cost-base.best.cost)-Math.abs(a.impact.cost-base.best.cost));
    return {steps,scenarios,question:questions[0]};
  }
  if(goal.wantsExisting&&!goal.walletIds?.length&&!goal.existingVisits&&walletChoices.length&&!skip('wallet')){
    return {steps,scenarios,question:{key:'wallet',text:'卡包里有可用次数。请在“修改消费计划”里选出这家店能用的卡，我会先扣掉已有次数。'}};
  }
  const scheduleRelevant=offers.some(o=>o.windows||o.window==='restricted');
  const pattern=p=>JSON.stringify(C.uses(p).map(v=>offers.map(o=>C.eligible(o,v,p))));
  const seen=new Set([pattern(profile)]);
  let probes=0;
  function checkSchedule(key,title,text,variant){
    const p=profileFor(variant);
    if(!p)return false;
    if(key!=='minutes'){
      const code=pattern(p);
      if(seen.has(code))return false;
      seen.add(code);
    }
    probes++;
    const sim=run(offers,p);
    if(signature(sim)===signature(base))return false;
    add(key,title,text,sim,{scenarioLabel:title,uncertainTime:sim.best.notes.some(n=>n.includes('可用时段待确认'))});
    return true;
  }
  if(!goal.arrivals&&scheduleRelevant&&!skip('arrival')){
    for(const time of candidateTimes(offers,goal.minutes??120)){
      if(checkSchedule('arrival',time+' 到店','你通常几点到店？比如 '+time+' 或 19:00。',{arrivals:{time}}))break;
    }
  }
  if(!goal.weekdays?.length&&!skip('weekdays')&&offers.some(o=>o.windows||o.weekdays!=='all')){
    const variants=goal.frequency?[1,6].map(start=>Array.from({length:goal.frequency},(_,i)=>(i+start)%7)):[[1,2,3,4,5],[6,0]];
    for(const weekdays of variants){
      const title=goal.frequency?'每周'+weekdays.map(d=>'日一二三四五六'[d]).join('、'):weekdays.includes(0)?'只在周末去':'只在工作日去';
      if(checkSchedule('weekdays',title,'你一般周几去？',{weekdays}))break;
    }
  }
  if(!goal.minutes&&profile.mode==='study'&&!skip('minutes')&&offers.some(o=>o.type==='hours'||o.visitMax)){
    for(const minutes of [60,240]){
      if(checkSchedule('minutes','每次 '+minutes+' 分钟','你每次大概待多久？停留时间会影响这张卡能用几次。',{minutes}))break;
    }
  }
  if(probes)steps.push({tool:'check_schedule',detail:'比较了 '+probes+' 种会改变可用时段或扣减量的安排。'});
  // Resolve the schedule before asking the merchant about conditional purchases.
  if(questions.length||base.feasible&&base.best.cost===0)return finish();
  let tests=0;
  if(goal.allowMix==null&&!skip('mix')&&offers.filter(o=>!o.existing).length>1){
    const mixed=run(offers,profile,true);
    tests++;
    if(improved(gain(base,mixed)))add('mix','允许搭配购买','这些套餐能搭配使用吗？',mixed);
  }
  for(const offer of offers){
    const key='limit:'+offer.id;
    if(skip(key)||goal.purchaseCaps?.[offer.id]===1||offer.existing||offer.source==='user'||offer.type==='period'||offer.stackingBlocked||
      (offer.limit!==null&&!offer.stackingUnknown))continue;
    const capacity=offer.type==='hours'?Math.floor(offer.units/C.hourlyDebit(offer,{minutes:goal.minutes??120})):offer.units??1;
    if(!capacity)continue;
    const count=Math.min(Math.ceil(base.visits/capacity),offer.limit||Infinity,offer.dailyLimit??Infinity);
    if(count<=1||offer.price*2>(goal.budgetCents??Infinity)||base.feasible&&offer.price*2>=base.best.cost)continue;
    tests++;
    const simulated=run(offers.map(o=>o===offer?{...o,limit:count,purchaseAssumed:true}:o),profile);
    const quantity=simulated.best.items.find(i=>i.id===offer.id)?.quantity;
    if(quantity>1&&improved(gain(base,simulated)))add(key,'允许购买并合用 '+quantity+' 份'+label(offer),
      '「'+label(offer)+'」能买 '+quantity+' 份并一起用吗？',simulated,{quantity,groupId:offer.id});
  }
  if(tests)steps.push({tool:'compare_purchases',detail:'试算了 '+tests+' 种搭配或多买方案，只有能多用几次或省钱时才追问。'});
  return finish();
}

// Re-run a named option even if the five alternatives kept by the optimizer omit it.
function inspectOption(text,offers,result){
  const query=text.normalize('NFKC').replace(/\s/g,'').replace(/二十次卡/g,'20次卡').replace(/十次卡/g,'10次卡');
  const token=query.match(/\d+次卡|月卡|季卡|年卡|周卡|小时卡|单次(?:消费|付费)?/)?.[0];
  const exact=offers.filter(o=>!o.existing&&query.includes(label(o).replace(/\s/g,'')));
  const matches=exact.length?exact:offers.filter(o=>!o.existing&&token&&(token.startsWith('单次')?o.type==='single':label(o).replace(/\s/g,'').includes(token)));
  if(matches.length!==1)return {clarify:matches.length?'有多张同类卡，请说一下具体套餐名称。':'当前比较中没有找到这张卡，请核对名称和截图分组。'};
  const offer=matches[0];
  const {profile,base}=result;
  const alone=optimizeOffers([offer],profile);
  const unavailable=C.uses(profile).filter(v=>!C.eligible(offer,v,profile));
  const reason=unavailable.find(v=>C.eligible({...offer,windows:null,window:'all'},v,profile));
  let timeReason='';
  if(reason&&reason.start!=null){
    const weekend=reason.weekday===0||reason.weekday===6;
    const span=offer.windows?.[weekend?1:0]??[offer.opens,offer.closes];
    if(!offer.windows&&offer.weekdays!=='all'&&(offer.weekdays==='weekends')!==weekend)timeReason=weekend?'这张卡周末不能用。':'这张卡工作日不能用。';
    else if(span.every(Number.isInteger))
      timeReason=(weekend?'周末':'工作日')+'可用时间为 '+clock(span[0])+'–'+clock(span[1])+'，'+clock(reason.start)+' 到店'+(reason.start>=span[0]&&reason.start<span[1]?'来不及待满 '+reason.minutes+' 分钟。':'不在这个时段内。');
  }
  return {option:{name:label(offer),visits:base.visits,price:offer.price,
    cost:alone.best.cost,covered:alone.best.covered,missing:alone.best.missing,quantity:alone.best.items[0]?.quantity??0,
    unused:alone.best.unused,timeReason,periodUnknown:alone.best.notes.some(n=>n.includes('可用时段待确认')),
    budget:base.budgetCents,referenceCost:base.feasible?base.best.cost:null}};
}

module.exports={planNext,candidateTimes,inspectOption};
