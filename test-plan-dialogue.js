'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createDecisionAgent}=require('./decision-agent');
const {createRecognition}=require('./recognition');
const C=require('./comparison');
test('回本询问不需要先填次数，也不会把试算单价当成预算或保存到计划',async()=>{
  const {session,say}=await conversation();
  const first=await say('单次30元，十次卡去几次回本？');
  assert.match(first.valueAnswer,/8 次/);
  assert.equal(session.decisionTask,undefined);
  await say('五次，预算400元');
  const before=structuredClone(session.decisionTask);
  assert.match((await say('单次30元，十次卡去几次回本？')).valueAnswer,/8 次.*5 次/);
  assert.deepEqual(session.decisionTask,before);
  const ask=await say('值得办卡吗');
  assert.equal(ask.priceFollowUp.suffix,'');
  await say('单次30元');
  assert.equal(session.decisionTask.goal.budgetCents,40000);
  assert.match(session.decisionTask.result.value.summary.join(''),/79.00.*先不办卡/);
});
test('减少次数只试算，区间输入保留时间和上下限',async()=>{
  const {session,say}=await conversation();
  await say('十一次，晚上七点');
  const before=structuredClone(session.decisionTask);
  assert.equal((await say('少去两次呢')).preview.goal.visits,9);
  assert.deepEqual(session.decisionTask,before);
  await say('我可能去八到十次');
  const {goal,result}=session.decisionTask;
  assert.deepEqual(goal.visitRange,[8,10]);
  assert.equal(goal.arrivals.time,'19:00');
  assert.equal(result.value.low.visits,8);
  assert.match((await say('少去两次呢')).clarify,/8 到 10/);
  assert.match((await say('十五到十次')).clarify,/从小到大/);
  assert.deepEqual(session.decisionTask.goal,goal);
});
for(const q of ['我如果去十五次呢','如果我去十五次呢？','那我如果去15次','我假如去十五次划算吗','我要是去十五次呢','我去十五次的话呢','那么，我如果去十五次呢']){
  test('追问到店时间时插入假设 '+q,async()=>{
    const {session,say}=await conversation();
    await say('十一次');
    const before=structuredClone(session.decisionTask);
    const {preview}=await say(q);
    assert.equal(preview?.goal.visits,15);
    assert.equal(preview.result.base.visits,15);
    assert.deepEqual(session.decisionTask,before);
    await say('晚上六点');
    assert.equal(session.decisionTask.goal.visits,11);
  });
}
test('模型补全陌生表达时核对中文数字，只试算不写入',async()=>{
  const {session,say}=await conversation();
  await say('十一次');
  const before=structuredClone(session.decisionTask);
  let value=15;
  const agent=createDecisionAgent({getImages:()=>[image],getWallet:()=>[],modelGateway:{call:async()=>({
    json:{action:'update',fields:[{key:'visits',value,quote:'跑满十五次'}]}
  })}});
  const ask=()=>agent.dialogue(session,'我如果跑满十五次呢',true);
  const {turn}=await ask();
  assert.equal(turn.provider,'deepseek');
  assert.equal(turn.preview.goal.visits,15);
  value=16;
  assert.equal((await ask()).turn.preview,undefined);
  assert.deepEqual(session.decisionTask,before);
});
const image={id:'b'.repeat(64),name:'自习室',ocr:{width:1000,height:1800,lines:[
  '套餐名称：十次卡','10次卡','套餐价¥229','购买后90天内有效'
].map((text,id)=>({id,text,box:{x:5,y:310+id*50,width:450,height:32}}))}};
const source=createRecognition({crop:async()=>({lines:[]})}).analyze([image]);
async function conversation(){
  const service=createDecisionAgent({getImages:()=>[image],getWallet:()=>[],clock:()=>new Date('2026-12-20T00:00:00Z')});
  const session={images:[image.id],recognition:await source};
  const say=async q=>{
    const {decisionTask,turn}=await service.dialogue(session,q,false);
    if(decisionTask)session.decisionTask=JSON.parse(JSON.stringify(decisionTask));
    return turn;
  };
  return {session,say,service};
}
function scenario(q,expected,prior){
  test((prior?prior+' → ':'')+q,async()=>{
    const {session,say}=await conversation();
    if(prior)await say(prior);
    const turn=await say(q);
    assert.equal(turn.clarify,undefined);
    for(const [k,v] of Object.entries(expected))assert.deepEqual(session.decisionTask?.goal[k],v,k);
  });
}
const base='十八次，晚上六点，预算400元';
const full={visits:18,arrivals:{time:'18:00'},budgetCents:40000};
for(const q of ['晚六点','傍晚六点','18点','18：00','晚上六点'])scenario(q,{arrivals:full.arrivals});
for(const q of ['两小时','两个钟头','每次两小时','120分钟','每次一百二十分钟'])scenario(q,{minutes:120});
for(const q of ['预算四百','预算四百块','最多花400','预算四百元','四百块'])scenario(q,{budgetCents:40000});
for(const q of ['十八次','去个十八回','我去18趟','18 次','预计十八次'])scenario(q,{visits:18});
for(const n of ['十八次','去十八回','我准备去18趟','预计18次','去个十八回']){
  for(const q of [n+'，晚上六点，预算四百', '晚六点，预算四百块，'+n,'预算400元，'+n+'，18点','傍晚六点，'+n+'，最多花400元，多少钱？'])scenario(q,full);
}
for(const [q,patch] of [
  ['每周三次',{frequency:3,weeks:6}],['一周去三回',{frequency:3,weeks:6}],['每星期三次',{frequency:3,weeks:6}],
  ['每次两个钟头',{minutes:120}],['每次90分钟',{minutes:90}],['一个月',{days:30}],['接下来30天',{days:30}],
  ['下个月',{days:31,start:'2027-01-01'}],['周末下午两点',{arrivals:{workdays:'18:00',weekends:'14:00'}}],
  ['工作日七点',{arrivals:{workdays:'07:00',weekends:'18:00'}}],['连续四周',{weeks:4}],
  ['预算500元',{budgetCents:50000}],['单次三十元',{singlePriceCents:3000}],['从明天开始',{start:'2026-12-21'}],
  ['每次半小时',{minutes:30}]
])scenario(q,{...full,...patch},base);
for(const q of ['不是十八次，是十二次','不是18次，改成12次','我说的是十二次，不是十八次','改成十二次','还是十二次吧'])scenario(q,{...full,visits:12},base);
for(const q of ['不是六点，是晚上七点','我说的是晚上七点，不是六点','就改成晚上七点','晚上七点吧','改到19:00'])scenario(q,{...full,arrivals:{time:'19:00'}},base);
for(const q of ['取消预算','不限预算','预算取消','预算不用考虑了','没有预算限制'])scenario(q,{...full,budgetCents:null},base);
for(const q of ['如果只去八次呢','要是去8次呢','假设去八次','换成八次呢','下午两点呢','那下午两点呢','八次呢','那我只去十次呢','如果预算只有三百呢','如果十八次，晚上六点，多少钱']){
  test('临时试算 '+q,async()=>{
    const {session,say}=await conversation();await say(base);
    const before=structuredClone(session.decisionTask);
    const {preview}=await say(q);
    assert.deepEqual(session.decisionTask,before);
    assert.ok(preview?.result);
    if(/十八次/.test(q))assert.equal(preview.goal.visits,18);
    else if(/八次|8次/.test(q))assert.equal(preview.goal.visits,8);
    else if(/十次/.test(q))assert.equal(preview.goal.visits,10);
    if(/两点/.test(q))assert.equal(preview.goal.arrivals.time,'14:00');
    if(/三百/.test(q))assert.equal(preview.goal.budgetCents,30000);
  });
}
for(const q of ['每周三次，连续四周，总共十八次','八次，十二次','预算三百元，预算五百元','下午两点，晚上六点','改成100次','改成0次','预算四百元，25:99','去八次，预算若干元','不是十八次','去十次，时间25:61']){
  test('有歧义或无效时保留原计划 '+q,async()=>{
    const {session,say}=await conversation();await say(base);
    const before=structuredClone(session.decisionTask);
    const turn=await say(q);
    assert.ok(turn.clarify);
    assert.deepEqual(session.decisionTask,before);
  });
}
for(const q of [base,'十九次，晚上六点','每周两次','每次两小时','连续4周','工作日下午两点','预算三百元','预算取消','改成十二次','明天开始']){
  test('保存恢复后重发 '+q,async()=>{
    const {session,say}=await conversation();await say(base);await say(q);
    const before=structuredClone(session.decisionTask);
    await say(q);
    assert.deepEqual(session.decisionTask.goal,before.goal);
    assert.equal(session.decisionTask.history.length,before.history.length);
    assert.deepEqual(session.decisionTask.questions,before.questions);
  });
}
test('推算周期跟随频率，明确周期保持不变',async()=>{
  const {session,say}=await conversation();await say(base);await say('每周三次');await say('每周两次');
  assert.equal(session.decisionTask.goal.weeks,9);
  assert.equal(session.decisionTask.goal.visits,18);
  await say('连续九周');
  assert.match((await say('每周一次')).clarify,/9.*18|18.*9/);
  assert.equal(session.decisionTask.goal.frequency,2);
});
test('先给频率再给总数，缺周期时只问周期',async()=>{
  const {session,say}=await conversation();await say('每周三次');
  assert.match(C.decisionAnswer(session.decisionTask,null,String),/几周/);
  await say('一共十八次');
  assert.equal(session.decisionTask.goal.weeks,6);
});
test('只查条款，保留已有条件',async()=>{
  const {session,say}=await conversation();await say(base);
  for(const q of ['18次卡多少钱','晚上七点能用吗','买了还可以退款吗','有效期多久']){
    assert.ok((await say(q)).topics);
    assert.equal(session.decisionTask.goal.arrivals.time,'18:00');
  }
});
scenario('我准备下个月去十八次，每次待两个小时，晚上六点过去，预算四百。',{...full,start:'2027-01-01',days:31,minutes:120});
scenario('不是晚上六点，是七点',{arrivals:{time:'19:00'}},base);
scenario('每周去三次，连续四周',{visits:12,frequency:3,weeks:4});
scenario('每周去三次',{visits:18,frequency:3,weeks:6},base);
scenario('十八次，晚上六点，多少钱？',{visits:18,arrivals:full.arrivals});
scenario('一个半小时',{minutes:90},base);
scenario('十二次，两个小时，下午两点，预算三百元',{visits:12,minutes:120,arrivals:{time:'14:00'},budgetCents:30000});
scenario('十八次，每周两次',{visits:18,frequency:2,weeks:9,days:63});
test('冲突澄清后接受总数，后续纠正不覆盖预算',async()=>{
  const {session,say}=await conversation();
  await say(base);
  const turn=await say('每周三次，连续四周，一共十八次');
  assert.match(turn.clarify,/12.*18/);
  await say('总共去12次');
  assert.equal(session.decisionTask.goal.visits,12);
  assert.equal(session.decisionTask.goal.budgetCents,40000);
});
test('每周到访与整月天数冲突，保留原条件',async()=>{
  const {session,say}=await conversation();await say(base);await say('每周两次');
  const before=structuredClone(session.decisionTask);
  assert.match((await say('只安排在下个月')).clarify,/31.*18/);
  assert.deepEqual(session.decisionTask,before);
});
test('开启后普通对话优先调用模型，模型识别的临时试算不写入计划',async()=>{
  const {session}=await conversation();
  const requests=[];
  const compositions=[];
  const modelGateway={call:async messages=>{
    const request=JSON.parse(messages[1].content);
    if(request.mode){
      compositions.push(request);
      return {json:{sentence:'【方案】能覆盖【次数】，预计花费【总价】。'}};
    }
    requests.push(request);
    const trial=request.input.includes('模拟');
    return {json:{action:trial?'preview':'update',fields:[
      {key:'visits',value:trial?15:11,quote:trial?'十五次':'十一次'}
    ]}};
  }};
  const agent=createDecisionAgent({getImages:()=>[image],getWallet:()=>[],modelGateway});
  const first=await agent.dialogue(session,'十一次',true);
  assert.equal(first.turn.provider,'deepseek');
  session.decisionTask=first.decisionTask;
  const second=await agent.dialogue(session,'帮我模拟一下去十五次',true);
  assert.equal(second.turn.preview.goal.visits,15);
  assert.equal(second.decisionTask,undefined);
  assert.equal(requests[1].goal.visits,11);
  assert.equal(requests.length,2);
  assert.equal(compositions.length,2);
  assert.equal(compositions[1].covered,10);
  assert.match(second.turn.sentence,/能覆盖/);
  assert.equal(session.decisionTask.goal.visits,11);
});
test('本地明确的假设不被模型改成正式计划，失败时仍能试算',async()=>{
  const {session,say}=await conversation();await say('十一次');
  for(const fail of [false,true]){
    const modelGateway={call:async messages=>{
      assert.equal(JSON.parse(messages[1].content).preview,true);
      if(fail)throw Error('offline');
      return {json:{action:'update',fields:[{key:'visits',value:15,quote:'十五次'}]}};
    }};
    const agent=createDecisionAgent({getImages:()=>[image],getWallet:()=>[],modelGateway});
    const result=await agent.dialogue(session,'我如果去十五次呢',true);
    assert.equal(result.turn.provider,fail?'fallback':'deepseek');
    assert.equal(result.turn.preview.goal.visits,15);
    assert.equal(result.decisionTask,undefined);
  }
});
test('关闭云端后复合表达和纠正不调用模型',async()=>{
  let calls=0;
  const {session}=await conversation();
  const service=createDecisionAgent({getImages:()=>[image],getWallet:()=>[],modelGateway:{call:async()=>{calls++;throw Error('offline');}}});
  for(const q of ['我准备下个月去十八次，每次待两个小时，晚上六点过去，预算四百。','不是十八次，是十二次','不是晚上六点，是七点','预算不用考虑了']){
    const {turn,decisionTask}=await service.dialogue(session,q,false);
    assert.equal(turn.provider,'local');session.decisionTask=decisionTask;
  }
  assert.equal(calls,0);
  assert.equal(session.decisionTask.goal.visits,12);
});
scenario('每周三次，连续四周',{visits:12,frequency:3,weeks:4},'每周两次，连续四周');
test('推算值和用户填写的值分开，单改预算不锁定推算周期',async()=>{
  const {session,service,say}=await conversation();
  await say('十八次，每周三次');
  session.decisionTask=await service.update(session,{patch:{budgetCents:45000}});
  await say('每周两次');
  assert.equal(session.decisionTask.goal.weeks,9);
  assert.equal(session.decisionTask.goal.budgetCents,45000);
});

