'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const C=require('./comparison');
const {createDecisionAgent,parseGoal}=require('./decision-agent');
const {createRecognition}=require('./recognition');
const {interpret}=require('./agent/dialogue');

async function setup(gateway){
  const image={id:'a'.repeat(64),name:'套餐',ocr:{width:1000,height:1800,lines:[
    '套餐名称：十次卡','10次卡','套餐价¥229','购买后90天内有效','需缴纳未消费金额30%的手续费'
  ].map((text,id)=>({id,text,box:{x:5,y:310+id*50,width:450,height:32}}))}};
  const recognition=await createRecognition({crop:async()=>({lines:[]})}).analyze([image]);
  const service=createDecisionAgent({getImages:()=>[image],getWallet:()=>[],clock:()=>new Date('2026-12-20T00:00:00Z'),modelGateway:gateway});
  const session={images:[image.id],recognition};
  async function say(text,cloud=false){
    const {decisionTask,turn}=await service.dialogue(session,text,cloud);
    if(decisionTask)session.decisionTask=decisionTask;
    return turn;
  }
  return {say,session,service};
}

test('一句话补齐次数与时间，重复提交或从旧的追问继续都能试算',async()=>{
  const {say,session}=await setup();
  await say('晚上六点');
  assert.equal(session.decisionTask.questions[0].key,'quantity');
  for(const q of ['十八次，晚上六点','十八次，晚上六点','晚上六点，18 次','18次18:00','晚上6点 18次','预算500元，十八次，晚上六点']){
    assert.equal(parseGoal(q).visits,18,q);
    const turn=await say(q,false);
    assert.equal(turn.provider,'local',q);
    const {goal,questions,result}=session.decisionTask;
    assert.equal(goal.visits,18,q);
    assert.equal(goal.arrivals.time,'18:00',q);
    assert(!questions.some(item=>item.key==='quantity'),q);
    assert.ok(result.base.best,q);
  }
  await say('八次，下午两点');
  assert.equal(session.decisionTask.goal.visits,8);
  assert.equal(session.decisionTask.goal.arrivals.time,'14:00');
  assert.equal(session.decisionTask.goal.budgetCents,50000);
});

test('套餐次数、剩余次数、有效期和周频率不算作到访总数',()=>{
  for(const q of ['18次卡，晚上六点','晚上六点，18次券','剩下18次，晚上六点','90天有效，晚上六点','18-20次，晚上六点','每次2小时，晚上六点'])
    assert.equal(C.parseVisitPlan(q),null,q);
  assert.equal(C.parseVisitPlan('每周三次，连续四周，晚上六点').visits,12);
  assert.equal(C.parseVisitPlan('每周三次，连续四周，十八次').conflicting,true);
  assert.equal(C.parseVisitPlan('八次，十八次，晚上六点').conflicting,true);
});

test('90 days is one term, never an inferred activation deadline; use the purchase-day boundary',async()=>{
  const {session,say}=await setup();
  assert(!session.recognition.groups[0].issues.some(i=>i.field==='purchaseValidityDays'));
  await say('去8次');
  assert.equal(session.decisionTask.result.base.best.covered,8);
  assert.equal(session.decisionTask.questions.length,0);
  assert.match(session.decisionTask.result.warnings.join(''),/30%/);
  const card=C.makeOffer({type:'visits',name:'十次卡',units:'10',price:'229',purchaseDays:'90',validity:'',window:'all'});
  const profile={start:500};
  assert(C.eligible(card,{date:589},profile));
  assert(!C.eligible(card,{date:590},profile));
  const activation={...card,validity:'relative',days:100};
  assert(C.eligible(activation,{date:590},profile));
});

test('policy inquiries stay local and edits survive a model outage',async()=>{
  let calls=0;
  const {session,say}=await setup({call:async()=>{calls++;throw Error('offline');}});
  assert.equal((await say('去十一次，预算400元，下午两点到，连续4周',true)).provider,'fallback');
  const before=structuredClone(session.decisionTask);
  assert.deepEqual((await say('晚上七点能用吗？',true)).topics,['coverage']);
  assert.deepEqual((await say('有效期多久？',true)).topics,['validity']);
  assert.equal((await say('我的计划',true)).recap,true);
  assert.deepEqual(session.decisionTask,before);
  assert.equal(calls,1);
  await say('改成八次',true);
  const goal=session.decisionTask.goal;
  assert.equal(goal.visits,8);assert.equal(goal.weeks,4);
  assert.equal(goal.arrivals.time,'14:00');assert.equal(goal.budgetCents,40000);
  assert.equal(calls,2);
  assert.ok((await say('不太好说的情况',true)).clarify);
  assert.equal(calls,3);assert.deepEqual(session.decisionTask.goal,goal);
});

test('the model only receives the allowed context, and ungrounded fields are discarded',async()=>{
  const task={questions:[{key:'quantity'}],goal:{arrivals:{time:'14:00'},walletIds:['private']},merchant:{a:'private'}};
  const gateway={call:async messages=>{
    const input=JSON.parse(messages[1].content);
    assert.equal(input.pending,'quantity');assert.equal(input.goal.arrivals.time,'14:00');
    assert(!messages[1].content.includes('private'));assert(!input.input.includes('13812345678'));
    return {json:{action:'update',fields:[
      {key:'visits',value:12,quote:'12趟'},{key:'budgetCents',value:90000,quote:'预算900元'},
      {key:'singlePriceCents',value:1000,quote:'一次30元'},{key:'walletIds',value:1,quote:'12趟'}
    ]}};
  }};
  assert.deepEqual(await interpret('跑12趟，一次30元，13812345678',task,gateway),{patch:{visits:12}});
});

test('deferred question is quiet until an explicit update and no guessed fee is saved',async()=>{
  const {session,say}=await setup();
  await say('去12次');
  const first=session.decisionTask.questions[0].key;
  await say('不知道');
  assert(session.decisionTask.deferred.includes(first));
  assert(!session.decisionTask.questions.some(q=>q.key===first));
  assert.equal(session.decisionTask.goal.singlePriceCents,undefined);
  await say('单次30元');
  assert.equal(session.decisionTask.goal.singlePriceCents,3000);
});
