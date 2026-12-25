'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const C=require('../comparison');
const {getImages}=require('../server');
const {createDecisionAgent}=require('../decision-agent');
const {createRecognition}=require('../recognition');
const {withModelContext,defaultGateway}=require('../model-gateway');
const groups=require('../data/project.json').groups;
const get=ids=>getImages(new Set(ids));
const clock=()=>new Date('2026-12-20T00:00:00Z');
const stats=events=>{
  const success=events.filter(e=>e.outcome==='success'&&e.model==='deepseek-flash'&&Number.isFinite(e.inputTokens)&&Number.isFinite(e.outputTokens));
  const sum=k=>success.reduce((s,r)=>s+r[k],0);
  const input=sum('inputTokens'),output=sum('outputTokens');
  const ms=success.map(e=>e.elapsedMs).sort((a,b)=>a-b);
  return {calls:success.length,input,output,medianMs:ms[Math.ceil(ms.length/2)-1],maxMs:ms.at(-1),peakNoCacheYuan:(input*2+output*8)/1e6};
};
async function main(){
 const report=await require('./benchmark')();
 const grouping=require('./phase2-grouping');
 const draft=C.draft(get(groups.find(g=>g.id==='review-25').imageIds)).values;
 assert.deepEqual([draft.window,draft.workdayOpens,draft.workdayCloses,draft.weekendOpens,draft.weekendCloses],['split','18:00','24:00','00:00','24:00']);
 const ids=groups.filter(g=>['review-18','review-19','review-20'].includes(g.id)).flatMap(g=>g.imageIds);
 const images=get(ids);
 const recognition=await createRecognition({crop:async()=>({lines:[]})}).analyze(images);
 assert.equal(recognition.groups.length,3);
 const session={images:ids,recognition};
 const service=createDecisionAgent({getImages:()=>images,getWallet:()=>[],clock});
 const cases=[];
 async function turn(q,expected,mode='update'){
  const before=structuredClone(session.decisionTask);
  const {decisionTask:t,turn:r}=await service.dialogue(session,q,false);
  const goal=t?.goal??r.preview?.goal;
  const actual=Object.fromEntries(Object.keys(expected).map(k=>[k,goal?.[k]??null]));
  const pass=JSON.stringify(actual)===JSON.stringify(expected)&&(mode==='update'?!!t:
    !t&&!!r[mode]&&JSON.stringify(session.decisionTask)===JSON.stringify(before));
  cases.push({q,pass,mode,...(!pass?{expected,actual,reply:r.clarify}: {})});
  if(t)session.decisionTask=t;
 }
 await turn('我打算去十一回，晚六点，预算四百块',{visits:11,arrivals:{time:'18:00'},budgetCents:40000});
 await turn('那我如果去十五次呢？',{visits:15,budgetCents:40000},'preview');
 await turn('要是少去两次呢',{visits:9},'preview');
 await turn('到期了可以退款吗？',{},'topics');
 await turn('我是说晚上七点，不是六点',{arrivals:{time:'19:00'},visits:11});
 await turn('不对，改成十二次',{visits:12,budgetCents:40000});
 await turn('每星期三次',{frequency:3,weeks:4,visits:12});
 await turn('一周两回',{frequency:2,weeks:6,visits:12});
 await turn('每周三次，连续四周，总共十五次',{},'clarify');
 await turn('单次三十元，月卡几次回本？',{},'valueAnswer');
 await turn('预算不用考虑了',{budgetCents:null});
 await turn('如果预算只有两百元呢',{budgetCents:20000},'preview');
 await turn('我的计划',{},'recap');
 delete session.decisionTask;
 await turn('去十到十五次，晚上七点',{visitRange:[10,15],visits:15});
 await turn('少去两次呢',{},'clarify');
 await turn('单次30元',{singlePriceCents:3000});
 await turn('改成五次',{visits:5,singlePriceCents:3000});
 assert(session.decisionTask.result.value.wait);
 const log=path.join(__dirname,'../data/model/events.jsonl');
 const historical=fs.existsSync(log)?stats(fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)):null;
 const output={fields:report.summary.revisedExtraction,holdout:report.bySplit.holdout.revisedExtraction,
   unresolved:report.rows.filter(r=>r.revisedExtraction!=='correct').map(r=>[r.group,r.field,r.revisedExtraction]),
   grouping:grouping.revised,historical,cases};
 if(process.argv.includes('--cloud')){
   const cloudSession={images:ids,recognition};
   const events=[],turns=[];
   const gateway={call:async(messages,options)=>{
     const res=await defaultGateway().call(messages,options);
     events.push({model:res.model,outcome:res.cacheHit?'cache':'success',inputTokens:res.usage?.prompt_tokens,outputTokens:res.usage?.completion_tokens,elapsedMs:0});
     return res;
   }};
   const agent=createDecisionAgent({getImages:()=>images,getWallet:()=>[],clock,modelGateway:gateway});
   await withModelContext({actor:'local',task:'p4-cloud'},async()=>{
     for(const q of ['我准备去十三次，晚上七点，预算四百五十元','我如果去十六次呢']){
       const start=Date.now();
       const {decisionTask,turn}=await agent.dialogue(cloudSession,q,true);
       if(decisionTask)cloudSession.decisionTask=decisionTask;
       turns.push({q,ms:Date.now()-start,provider:turn.provider,composed:!!turn.sentence,visits:(decisionTask??turn.preview)?.goal.visits});
     }
   });
   const {calls,input,output,peakNoCacheYuan}=stats(events);
   const cloud={turns,calls,input,output,peakNoCacheYuan,cacheHits:events.filter(e=>e.outcome==='cache').length};
   console.log(cloud);
   assert.equal(cloudSession.decisionTask.goal.visits,13);
   assert.equal(cloudSession.decisionTask.goal.budgetCents,45000);
   assert.equal(turns[1].visits,16);
   assert(turns.every(t=>t.provider==='deepseek'));
   fs.writeFileSync(path.join(__dirname,'p4-cloud.json'),JSON.stringify(cloud,null,2));
 }
 fs.writeFileSync(path.join(__dirname,'p4-results.json'),JSON.stringify(output,null,2));
 const failed=cases.filter(c=>!c.pass);
 console.log({...output,cases:cases.length,failed});
 if(failed.length)process.exitCode=1;
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});

