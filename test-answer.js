'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const C=require('./comparison');
const {compose,validSentence}=require('./agent/answer');
const {route}=require('./agent/dialogue');
const money=n=>'¥'+(n/100).toFixed(2);
const item={name:'晚自习月卡',id:'m',quantity:1,covered:11};
const base={visits:11,feasible:true,best:{cost:35900,covered:11,items:[item],notes:[],missing:0},alternatives:[]};
const arrival={key:'arrival',text:'你通常几点到店？',scenarioLabel:'14:00 到店',baseline:base.best,
  impact:{cost:43900,covered:11,missing:0,items:[{...item,id:'p',name:'20次卡'}]},uncertainTime:true};
const task={goal:{visits:11},result:{base,pendingValidity:true,conditional:true,offers:[],warnings:['有效期需核对。']},questions:[arrival]};
test('model wording is separated from amounts, comparison, conditions and the one question',async()=>{
  let prompt;
  const sentence=await compose(task,null,false,{call:async messages=>{
    prompt=messages[1].content;
    return {json:{sentence:'【方案】能覆盖【次数】，预计花费【总价】。'}};
  }});
  assert.doesNotMatch(prompt,/自习|月卡|核对|14:00/);
  assert.ok(sentence);
  const answer=C.decisionAnswer(task,null,money,sentence);
  assert.match(answer,/暂按 19:00.*如果有效期.*晚自习月卡能覆盖 11\/11 次，预计花费 ¥359.00.*32.64/s);
  assert.match(answer,/14:00.*20次卡.*439.00.*80.00.*确认.*几点到店/s);
  assert.equal(answer.split('？').length,2);
  assert.doesNotMatch(answer,/【|】/);
});
test('fabricated numbers, false terms and swapped fields reject the whole rewrite',async()=>{
  for(const sentence of ['【方案】，共【总价】，能用【次数】。随时可退','【方案】共99元，能用【次数】。',
    '【方案】共【次数】，能用【总价】。','【方案】共【总价】，能用【次数】。保证能用。',
    '【方案】最便宜，合计【总价】，能用【次数】。','【方案】共【总价】。','【方案】共【总价】，能用【次数】。再买一份']){
    assert.equal(validSentence(sentence),false);
    assert.equal(await compose(task,null,false,{call:async()=>({json:{sentence}})}),undefined);
  }
});
test('composition failure uses the unchanged local calculation',async()=>{
  const sentence=await compose(task,null,false,{call:async()=>{throw Error('quota');}});
  assert.equal(sentence,undefined);
  assert.match(C.decisionAnswer(task,null,money,sentence),/359.00.*11\/11.*几点到店/s);
});
test('repeating the same plan and a simple known purchase skip extra calls',async()=>{
  let calls=0;
  const gateway={call:async()=>{calls++;throw Error('unexpected');}};
  await compose(task,task,false,gateway);
  await compose({questions:[],result:{base}},null,false,gateway);
  assert.equal(calls,0);
  assert.doesNotMatch(C.decisionAnswer(task,task,money),/几点到店|14:00/);
});
test('uncertainty is scoped to the current question, with alternatives and no new demand',async()=>{
  const after={...task,questions:[],deferred:['arrival']};
  assert.equal((await route('时间还没定',task,{},false)).defer,'arrival');
  const answer=C.decisionAnswer(after,task,money,null,'arrival');
  assert.match(answer,/19:00.*14:00.*439.00.*确认.*有效期/s);
  assert.doesNotMatch(answer,/？|平均每次/);
  assert.match((await route('不知道',after,{},false)).clarify,/保留/);
  assert.equal((await route('时间还没定',{...after,questions:[{key:'single'}]}, {},false)).defer,undefined);
});

