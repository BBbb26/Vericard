'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const C=require('./comparison');
const {planNext,inspectOption}=require('./agent/planner');
const {optimizeOffers}=require('./purchase-optimizer');
const {createRecognition}=require('./recognition');
const {createDecisionAgent,buildProfile}=require('./decision-agent');
const today='2026-12-20';
function pack(id,price,extra={}){
  return {...C.makeOffer({name:id,type:'visits',units:'10',price:String(price),window:'all',validity:'unlimited',limit:'1',...extra}),id};
}
function run(offers,goal){
  const profileFor=v=>buildProfile(goal,offers,today,v).profile;
  const profile=profileFor({});
  const base=optimizeOffers(offers,profile,{budgetCents:goal.budgetCents??null});
  return {...planNext({offers,base,profile,goal,profileFor}),base,profile};
}
test('a morning-only plan is discovered even if 14:00 and 19:00 give identical choices',()=>{
  const offers=[pack('早鸟卡',100,{window:'restricted',opens:'06:00',closes:'08:00'}),pack('全天卡',200)];
  const decision=run(offers,{visits:6});
  assert.equal(decision.question.key,'arrival');
  assert.equal(decision.question.impact.cost,10000);
  assert.match(decision.question.text,/06:00/);
  assert(!decision.steps.some(s=>s.tool==='compare_purchases'));
  assert.equal(run(offers,{visits:6,arrivals:{time:'06:00'}}).question,undefined);
});

test('given two useful multi-buy changes, prioritize additional visits over cost',()=>{
  const a=pack('小卡',50,{limit:'',units:'4'}),b=pack('大卡',120,{limit:'',units:'5'});
  const d=run([{...a,dailyLimit:2},b],{visits:10,allowMix:false});
  assert.equal(d.question.groupId,'大卡');
  assert.equal(d.question.quantity,2);
  assert.equal(d.question.impact.covered,10);
  assert.equal(run([pack('够用',70),a,b],{visits:8}).question,undefined);
});

test('named offer is compared in isolation, even outside the saved alternatives',()=>{
  const offers=Array.from({length:7},(_,i)=>pack('方案'+i,100+i));
  offers.push(pack('晚自习月卡',359,{window:'split',workdayOpens:'18:00',workdayCloses:'23:59',weekendOpens:'06:00',weekendCloses:'23:59'}));
  const result=run(offers,{visits:7,days:7,arrivals:{time:'14:00'}});
  const {option}=inspectOption('为什么不买月卡？',offers,result);
  assert.equal(option.covered,2);
  assert.equal(option.missing,5);
  assert.match(option.timeReason,/14:00/);
  assert.match(option.timeReason,/18:00/);
});

test('hypotheticals do not consume the active question; a yes applies only to that exact group',async()=>{
  const image={id:'c'.repeat(64),name:'套餐',ocr:{width:1000,height:1800,lines:[
    '套餐名称：十次卡','10次卡','套餐价¥229','购买后90天内有效'
  ].map((text,id)=>({id,text,box:{x:5,y:310+id*50,width:450,height:32}}))}};
  const recognition=await createRecognition({crop:async()=>({lines:[]})}).analyze([image]);
  const agent=createDecisionAgent({getImages:()=>[image],getWallet:()=>[],clock:()=>new Date(today)});
  const session={images:[image.id],recognition};
  session.decisionTask=(await agent.dialogue(session,'去12次')).decisionTask;
  const before=structuredClone(session.decisionTask);
  assert.match(before.questions[0].key,/^limit:/);
  const preview=await agent.dialogue(session,'如果只去8次呢？');
  assert(!preview.decisionTask);
  assert.equal(preview.turn.preview.result.base.best.cost,22900);
  assert.equal(preview.turn.preview.goal.visits,8);
  assert.deepEqual(session.decisionTask,before);
  const budget=await agent.dialogue(session,'假设预算只有200元');
  assert.equal(budget.turn.preview.goal.budgetCents,20000);
  assert.equal(budget.turn.preview.result.base.best.covered,0);
  assert.deepEqual(session.decisionTask,before);
  const yes=await agent.dialogue(session,'可以');
  assert.equal(yes.decisionTask.result.base.best.cost,45800);
  assert.equal(yes.decisionTask.questions.length,1);
  assert.equal(yes.decisionTask.questions[0].key,'single');
  assert.equal(yes.decisionTask.goal.purchaseCaps[before.questions[0].groupId],2);
  const no=await agent.dialogue(session,'不行');
  assert.equal(no.decisionTask.result.base.best.covered,10);
  assert.equal(no.decisionTask.questions[0].key,'single');
  session.decisionTask=no.decisionTask;
  const stop=await agent.dialogue(session,'没有');
  assert.equal(stop.decisionTask.questions.length,0);
  assert.equal(stop.decisionTask.status,'no_full_coverage');
});

test('partial budget reports the actual full-cover shortfall',()=>{
  const offers=[pack('10次卡',229),{...C.makeOffer({name:'单次消费',price:'30',type:'single',window:'all',limit:'0',validity:'unlimited'}),id:'single-pay'}];
  const profile=buildProfile({visits:11},offers,today).profile;
  const base=optimizeOffers(offers,profile,{budgetCents:20000,allowMix:true});
  const result={base,offers};
  assert.equal(base.best.covered,6);
  assert.match(C.decisionReason({result,goal:{}},v=>'¥'+v/100),/259.*多 ¥59/);
});
