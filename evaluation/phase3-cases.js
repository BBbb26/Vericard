'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const C=require('../comparison');
const {getImages}=require('../server');
const {createRecognition}=require('../recognition');
const {createDecisionAgent}=require('../decision-agent');
const {optimizeOffers}=require('../purchase-optimizer');
const {cardRisk}=require('../risk-monitor');
const groups=require('../data/project.json').groups.filter(g=>['review-18','review-19'].includes(g.id));
const ids=groups.flatMap(g=>g.imageIds);
const images=getImages(new Set(ids));
async function main(){
  const recognition=await createRecognition({crop:async()=>({lines:[]})}).analyze(images,{manualGroups:groups.map(g=>g.imageIds)});
  const service=createDecisionAgent({getImages:()=>images,getWallet:()=>[],clock:()=>new Date('2026-11-10T00:00:00Z')});
  const session={images:ids,recognition,decisionTask:null};
  const cases=[];
  const record=name=>cases.push({name,goal:session.decisionTask.goal,result:session.decisionTask.result,questions:session.decisionTask.questions,steps:session.decisionTask.steps});
  session.decisionTask=await service.update(session,{question:'从2026-11-10开始，连续3周，每周二、四、六到访，每次停留2小时，晚上七点到。'});record('A');
  session.decisionTask=await service.update(session,{question:'连续4周，每周二、四、六、日到访，十次卡可以买两张。'});record('B');
  session.decisionTask=await service.update(session,{question:'工作日下午两点到，周末晚上七点到。'});record('C');
  session.decisionTask=await service.update(session,{patch:{budgetCents:40000,allowMix:false}});
  const ten=recognition.groups.find(g=>g.name.includes('10次卡'));
  session.decisionTask=service.reply(session,{groupId:ten.id,text:'每人限购一张，不能续购。',requestId:'demo-reply'});record('D');
  assert.deepEqual(cases.map(c=>[c.result.base.best.cost,c.result.base.best.covered]),[[22900,9],[35900,16],[45800,16],[22900,10]]);
  const profile=C.makeProfile({start:'2026-11-10',weeks:4,weekdays:[2,4,6],minutes:120,time:'19:00'},'study');
  const pack={...C.makeOffer({name:'十次卡',type:'visits',units:'10',price:'229',limit:'1',window:'all',validity:'unlimited'}),id:'pack'};
  const single={...C.makeOffer({name:'单次消费',type:'single',price:'30',limit:'0',window:'all',validity:'unlimited'}),id:'single'};
  const month={...C.makeOffer({name:'月卡',type:'period',price:'359',limit:'1',window:'all',validity:'relative',days:'30'}),id:'month'};
  const mixed=optimizeOffers([pack,single,month],profile,{allowMix:true,budgetCents:40000});
  assert.equal(mixed.best.cost,28900);
  const existing=optimizeOffers([pack,{...pack,name:'已有3次权益',id:'old',price:0,units:3,existing:true}],profile);
  assert.equal(existing.best.cost,22900);
  const reminder=cardRisk({id:'test',name:'模拟十次卡',status:'active',paidCents:22900,initial:{visits:10},remaining:{visits:6},
    deadline:{endDate:'2026-12-27',daysLeft:8},pendingCount:0},'2026-12-19',[{cardId:'test',dates:['2026-12-21','2026-12-24']}]);
  assert.equal(reminder.unplanned,4);
  fs.writeFileSync(path.join(__dirname,'phase3-case-results.json'),JSON.stringify({cases,
    notes:'A-D使用实际商品截图中的报价及时段。两张卡的合用、起算及预约等仍为明确条件试算；E、已有权益及临期风险为标注的模拟样例。',
    mixed,existing,reminder,decisionHistory:session.decisionTask.history},null,2));
  console.log(cases.map(c=>[c.name,c.result.base.best.cost,c.result.base.best.covered]),{mixed:mixed.best.cost,existing:existing.best.cost,unplanned:reminder.unplanned});
}
main().catch(error=>{console.error(error);process.exitCode=1;});
