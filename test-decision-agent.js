'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const C=require('./comparison');
const {optimizeOffers}=require('./purchase-optimizer');
const {createDecisionAgent,parseGoal,parseMerchantReply}=require('./decision-agent');
const {createRecognition}=require('./recognition');
const {createAgent}=require('./agent/agent');
const {getImages}=require('./server');
const {createServer}=require('./server');
const http=require('node:http');

function offer(id,name,type,price,extra={}){
  return {...C.makeOffer({name,type,price:String(price),limit:'1',validity:'unlimited',window:'all',...extra}),id};
}
const plan=(weeks,days,arrivals)=>C.makeProfile({start:'2026-11-10',weeks,weekdays:days,minutes:120,
  time:arrivals?.time,arrivals},'study');

test('mixed purchase search assigns each visit once, minimizes cost and honors budget',()=>{
  const pack=offer('pack','十次卡','visits',229,{units:'10',limit:'1'});
  const month=offer('month','晚间月卡','period',359,{validity:'relative',days:'30'});
  const single=offer('single','单次消费','single',30,{limit:'0'});
  const profile=plan(4,[2,4,6],{time:'19:00'});
  const result=optimizeOffers([pack,month,single],profile,{allowMix:true,budgetCents:40000});
  assert.equal(result.best.cost,28900);
  assert.equal(result.best.covered,12);
  assert.deepEqual(result.best.items.map(i=>[i.id,i.quantity]),[['pack',1],['single',2]]);
  assert.equal(new Set(result.best.visitPlan.map(v=>v.index)).size,12);
  assert.equal(optimizeOffers([pack,month,single],profile,{allowMix:false}).best.cost,35900);
  const low=optimizeOffers([pack,month,single],profile,{allowMix:true,budgetCents:20000});
  assert(low.best.cost<=20000);assert(low.best.missing>0);assert.equal(low.cheapestFull.cost,28900);
});

test('eligibility matching reserves flexible cards for times the restricted card cannot cover',()=>{
  const pack=offer('pack','十次卡','visits',229,{units:'10',limit:'1'});
  const month=offer('month','晚间月卡','period',359,{window:'split',workdayOpens:'18:00',workdayCloses:'23:59',
    weekendOpens:'06:00',weekendCloses:'23:59',validity:'relative',days:'30'});
  const profile=plan(4,[0,2,4,6],{workdays:'14:00',weekends:'19:00'});
  const result=optimizeOffers([pack,month],profile,{allowMix:true,budgetCents:60000});
  assert.equal(result.best.cost,58800);assert.equal(result.best.covered,16);
  for(const visit of result.best.visitPlan.filter(v=>v.time==='14:00'))assert.equal(visit.optionId,'pack');
  const constrained=optimizeOffers([pack,month],profile,{allowMix:true,budgetCents:40000});
  assert.equal(constrained.feasible,false);assert.equal(constrained.best.covered,10);assert.equal(constrained.cheapestFull.cost,58800);
});

test('already purchased rights reduce new purchases without double consumption',()=>{
  const pack=offer('pack','十次卡','visits',229,{units:'10'});
  const old={...offer('old','已有权益','visits',0,{units:'3'}),existing:true};
  const profile=plan(4,[2,4,6],{time:'19:00'});
  const result=optimizeOffers([old,pack],profile,{allowMix:false});
  assert.equal(result.best.cost,22900);assert.equal(result.best.covered,12);
  assert.equal(result.best.items.find(i=>i.id==='old').covered,3);
});

test('scope and time changes preserve unaffected user facts, ambiguous replies are not applied',()=>{
  const prior={arrivals:{time:'19:00'},visits:16};
  assert.deepEqual(parseGoal('工作日下午两点到',prior).arrivals,{workdays:'14:00',weekends:'19:00'});
  const group={id:'g1',name:'十次卡',imageIds:['image']};
  assert.equal(parseMerchantReply('请问每人限购一张？',group).status,'needs_review');
  assert.deepEqual(parseMerchantReply('每个人只能购买一张，不能续购。',group).fields,{purchaseLimit:1});
});

test('real screenshots A/B/C/D update the decision and avoid unnecessary questions for 9 visits',async t=>{
  if(!fs.existsSync(path.join(__dirname,'data','project.json'))){t.skip('历史材料未提供');return;}
  const groups=require('./data/project.json').groups.filter(g=>['review-18','review-19'].includes(g.id));
  const ids=groups.flatMap(g=>g.imageIds);
  const images=getImages(new Set(ids));
  const recognition=await createRecognition({crop:async()=>({lines:[]})}).analyze(images,{manualGroups:groups.map(g=>g.imageIds)});
  const service=createDecisionAgent({getImages:()=>images,getWallet:()=>[],clock:()=>new Date('2026-11-10T12:00:00Z')});
  const session={images:ids,recognition,decisionTask:null};
  const ten=recognition.groups.find(g=>g.name.includes('10次卡'));
  session.decisionTask=await service.update(session,{question:'从2026-11-10开始，连续3周，每周二、四、六到访，每次停留2小时，晚上七点到。'});
  assert.equal(session.decisionTask.result.base.best.cost,22900);
  assert.equal(session.decisionTask.result.base.best.covered,9);
  assert(!session.decisionTask.questions.some(q=>q.key.startsWith('limit:')));
  session.decisionTask=await service.update(session,{question:'连续4周，每周二、四、六、日到访，十次卡可以买两张。'});
  assert.equal(session.decisionTask.result.base.best.cost,35900);
  assert.equal(session.decisionTask.result.base.best.covered,16);
  session.decisionTask=await service.update(session,{question:'工作日下午两点到，周末晚上七点到。'});
  assert.equal(session.decisionTask.result.base.best.cost,45800);
  assert.equal(session.decisionTask.result.base.best.covered,16);
  session.decisionTask=await service.update(session,{patch:{budgetCents:40000,allowMix:false}});
  const before=session.decisionTask.result.base.best;
  assert.equal(before.missing,6);
  session.decisionTask=service.reply(session,{groupId:ten.id,text:'每人限购一张，不能续购。',requestId:'reply-1'});
  assert.equal(session.decisionTask.merchant[ten.id].fields.purchaseLimit,1);
  assert.equal(session.decisionTask.result.base.feasible,false);
  assert(session.decisionTask.replyHistory.at(-1).status==='applied');
  assert(!session.decisionTask.result.base.alternatives.some(row=>row.items.some(i=>i.id===ten.id&&i.quantity>1)));
  assert(session.decisionTask.history.some(h=>h.reason.startsWith('商家回复')));
});

test('saved decision tasks survive a new agent instance and structured changes reuse tool evidence',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'vericard-task-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const file=path.join(directory,'sessions.json');
  const id='1'.repeat(64);
  const image={id,name:'商品',ocr:{width:1000,height:2000,lines:[
    {id:0,text:'套餐名称：十次卡',box:{x:5,y:300,width:400,height:30}},
    {id:1,text:'10次卡',box:{x:5,y:350,width:400,height:30}},
    {id:2,text:'套餐价¥229',box:{x:5,y:400,width:400,height:30}},
  ]}};
  const recognition=createRecognition({crop:async()=>({lines:[]})});
  const service=createDecisionAgent({getImages:()=>[image],getWallet:()=>[],clock:()=>new Date('2026-11-10T00:00:00Z')});
  const deps={readImage:()=>image,recognize:async()=>{},recognizePackages:recognition.analyze,decisionService:service};
  const first=createAgent(deps,{file,ttl:30*dayMs()});
  let session=await first.create({imageIds:[id]});
  session=await first.optimize(session.analysisId,{revision:session.revision,patch:{visits:6,weeks:3,weekdays:[2,4],minutes:120,arrivals:{time:'19:00'}}});
  const reopened=createAgent(deps,{file,ttl:30*dayMs()}).read(session.analysisId);
  assert.equal(reopened.decisionTask.result.base.best.cost,22900);
  assert.equal(reopened.decisionTask.result.base.best.covered,6);
  assert.equal(reopened.error,null);
});
function dayMs(){return 86400000;}

test('normal HTTP task endpoint and merchant reply replan the real six-image comparison',async t=>{
  if(!fs.existsSync(path.join(__dirname,'data','project.json'))){t.skip('历史材料未提供');return;}
  const ids=require('./data/project.json').groups.filter(g=>['review-18','review-19'].includes(g.id)).flatMap(g=>g.imageIds);
  const server=createServer(0);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const port=server.address().port;
  const call=(url,data)=>new Promise((resolve,reject)=>{
    const request=http.request({host:'127.0.0.1',port,path:url,method:data?'POST':'GET',
      headers:{Host:'127.0.0.1:0','Content-Type':'application/json','X-KDZ-Local':'1'}},res=>{
      let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>{
        const value=JSON.parse(text);if(res.statusCode>=400)reject(Error(value.error));else resolve(value);
      });
    });
    request.on('error',reject);request.end(data&&JSON.stringify(data));
  });
  let session=await call('/api/agent/sessions',{imageIds:ids,input:{}});
  const url='/api/agent/sessions/'+session.analysisId;
  const ten=session.recognition.groups.find(g=>g.name.includes('10次卡'));
  session=await call(url+'/optimize',{revision:session.revision,question:'从2026-11-10开始，连续4周，每周二、四、六、日到访，每次停留2小时，工作日下午两点，周末晚上七点。十次卡可以买两张。'});
  assert.equal(session.decisionTask.result.base.best.cost,45800);
  assert.equal(session.decisionTask.result.base.best.covered,16);
  session=await call(url+'/merchant-reply',{revision:session.revision,groupId:ten.id,text:'每人限购一张，不能续购。',requestId:'http-reply'});
  assert.equal(session.decisionTask.result.base.feasible,false);
  assert.equal(session.decisionTask.result.base.best.covered,10);
  const projected=await call(url+'/comparison');
  const members=projected.images.filter(i=>ten.imageIds.includes(i.id));
  assert.equal(C.draft(members).values.limit,'1');
  const restored=await call(url);
  assert.equal(restored.decisionTask.result.base.best.covered,10);
  assert(Array.isArray((await call('/api/wallet/risks')).alerts));
});

test('merchant screenshot reply is locally read, scoped, preserved and used in the task',async()=>{
  const ids=['a','b','c'].map(c=>c.repeat(64));
  const image=(id,texts)=>({id,name:id.slice(0,2),ocr:{width:1000,height:1800,lines:texts.map((text,index)=>({
    id:index,text,box:{x:8,y:350+index*50,width:350,height:30},
  }))}});
  const images=[image(ids[0],['套餐名称：十次卡','10次卡','套餐价¥229']),image(ids[1],['套餐名称：月卡','连续30天使用','套餐价¥359']),
    image(ids[2],['每人限购一张，不能续购。'])];
  const map=new Map(images.map(i=>[i.id,i]));
  const rec=createRecognition({crop:async()=>({lines:[]})});
  const service=createDecisionAgent({getImages:arr=>arr.map(id=>map.get(id)),clock:()=>new Date('2026-11-10T08:00:00Z')});
  let reads=0;
  const agent=createAgent({readImage:id=>map.get(id),recognize:async()=>{reads++;},recognizePackages:rec.analyze,decisionService:service});
  let session=await agent.create({imageIds:ids.slice(0,2)});
  session=await agent.optimize(session.analysisId,{revision:session.revision,question:'连续4周，每周去4次，十次卡可以买两张，预算500元。'});
  const group=session.recognition.groups[0];
  session=await agent.merchantReply(session.analysisId,{revision:session.revision,groupId:group.id,imageIds:[ids[2]],requestId:'screenshot-1',confirmMerchant:true});
  assert.equal(reads,3);
  assert.equal(session.decisionTask.merchant[group.id].fields.purchaseLimit,1);
  const event=session.decisionTask.replyHistory.at(-1);
  assert.equal(event.evidence[0].imageId,ids[2]);
  assert.equal(event.evidence[0].quote,'每人限购一张，不能续购。');
  assert.deepEqual(session.recognition.groups.flatMap(g=>g.imageIds),ids.slice(0,2));
});

test('short answers are scoped to the pending question and policy questions do not change a plan',()=>{
  const turn=(q,key)=>C.decisionTurn(q,{questions:[{key}]});
  assert.deepEqual(turn('12','quantity').patch,{visits:12});
  assert.deepEqual(turn('30元','single').patch,{singlePriceCents:3000});
  assert.equal(turn('30元','arrival'),null);
  assert.equal(turn('不可以','mix').patch.allowMix,false);
  assert.equal(turn('两小时','minutes').patch.minutes,120);
  assert.deepEqual(turn('周二周四周六','weekdays').patch.weekdays,[2,4,6]);
  assert.equal(parseGoal('周二周四周六',{visits:12}).weeks,undefined);
  for(const question of ['中午十二点能用吗？','下午可以用吗','周末能用吗','单次多少钱？'])
    assert.equal(turn(question,'arrival'),null);
  for(const question of ['下午','12:90','中午十二点还是下午三点'])
    assert.match(turn(question,'arrival').clarify,/具体到店时间/);
});

test('numeric and Chinese clocks route to the same decision task',()=>{
  for(const [q,expected] of [['中午十二点','12:00'],['12点','12:00'],['12：00','12:00'],['下午两点半','14:30'],['中午一点','13:00'],['晚上十二点','00:00']]){
    assert.deepEqual(C.decisionTurn(q,{questions:[{key:'arrival'}]}),{patch:{}});
    assert.equal(parseGoal(q).arrivals.time,expected);
  }
});

test('chat replays twelve visits, noon, then evening without losing the original plan',async t=>{
  if(!fs.existsSync(path.join(__dirname,'data','project.json'))){t.skip('历史材料未提供');return;}
  const groups=require('./data/project.json').groups.filter(g=>['review-18','review-19'].includes(g.id));
  const ids=groups.flatMap(g=>g.imageIds);
  const images=getImages(new Set(ids));
  const recognition=await createRecognition({crop:async()=>({lines:[]})}).analyze(images,{manualGroups:groups.map(g=>g.imageIds)});
  const service=createDecisionAgent({getImages:()=>images,getWallet:()=>[],clock:()=>new Date('2026-12-20T00:00:00Z')});
  const session={images:ids,recognition};
  async function say(question){
    const before=session.decisionTask;
    const turn=C.decisionTurn(question,before);
    assert.ok(turn?.patch);
    session.decisionTask=await service.update(session,{question,...turn,useDeepSeek:true});
    assert.ok(!session.decisionTask.steps.some(s=>s.tool==='interpret_goal'));
    return C.decisionAnswer(session.decisionTask,before,n=>'¥'+n/100);
  }
  assert.match(await say('我预计去十二次'),/暂按 19:00.*359.*几点到店/s);
  assert.match(await say('中午十二点'),/12:00.*月卡只能覆盖.*10\/12/s);
  assert.equal(session.decisionTask.goal.visits,12);
  assert.ok(session.decisionTask.result.base.best.visitPlan.every(v=>v.time==='12:00'));
  assert.ok(!session.decisionTask.questions.some(q=>q.key==='arrival'));
  assert.match(await say('晚上七点'),/19:00.*359.*12\/12/);
  for(let i=0;i<2;i++){
    const answer=await say('十八次，晚上六点');
    assert.match(answer,/18:00.*如果有效期.*359.*18\/18/);
    assert.equal(session.decisionTask.result.pendingValidity,true);
    assert.doesNotMatch(answer,/预计去多少次/);
  }
});

test('a single purchase duration is not an ambiguity, including saved issues',()=>{
  const field='purchaseValidityDays';
  const group={facts:[{field,value:'90'},{field,value:90}]};
  const message=C.issueText(group,{field,kind:'meaning',message:'old'});
  assert.equal(message,'购买后 90 天内有效。');
  assert.deepEqual(C.activeIssues({issues:[{field,kind:'meaning'}]}),[]);
  assert.doesNotMatch(message,/核销|截止含义/);
  group.facts.push({field,value:15});
  assert.match(C.issueText(group,{field,kind:'conflict'}),/90 天、15 天.*哪个期限/);
});

test('11 afternoon visits: compare one extra ticket without assuming mixing, then restrict scope',async t=>{
  if(!fs.existsSync(path.join(__dirname,'data','project.json'))){t.skip('历史材料未提供');return;}
  const groups=require('./data/project.json').groups.filter(g=>['review-18','review-19','review-20'].includes(g.id));
  const ids=groups.flatMap(g=>g.imageIds),images=getImages(new Set(ids));
  const recognition=await createRecognition({crop:async()=>({lines:[]})}).analyze(images,{manualGroups:groups.map(g=>g.imageIds)});
  const service=createDecisionAgent({getImages:()=>images,getWallet:()=>[],clock:()=>new Date('2026-12-20T00:00:00Z')});
  const session={images:ids,recognition};
  async function say(question){
    const previous=session.decisionTask;
    const turn=C.decisionTurn(question,previous);
    assert.ok(turn?.patch);
    session.decisionTask=await service.update(session,{question,...turn});
    return C.decisionAnswer(session.decisionTask,previous,n=>'¥'+n/100);
  }
  await say('去十一次');
  assert.match(await say('下午两点'),/4\/11.*439.*剩下 9 次.*229.*210.*单次多少钱/s);
  assert.match(await say('30元'),/如果可以搭配.*259/);
  assert.equal(session.decisionTask.result.base.best.cost,33000);
  assert.match(await say('可以'),/259.*省 ¥71/s);
  session.selectedGroupId=recognition.groups.find(g=>g.name.includes('20次卡')).id;
  const single=service.replan(session);
  assert.equal(single.result.offers.filter(o=>o.id.startsWith('group-')).length,1);
  assert.ok(!single.result.offers.some(o=>o.name.includes('10次卡')));
});
