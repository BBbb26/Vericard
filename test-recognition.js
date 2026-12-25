'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createRecognition,comparisonImages}=require('./recognition');
const {safeVisualRegion}=require('./image-review');
const Compare=require('./comparison');
const {createAgent}=require('./agent/agent');
const {createServer,getImages}=require('./server');
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');

function page(id,texts){
  return {id:id.repeat(64).slice(0,64),name:id+'.png',url:'/images/'+id+'.png',
    ocr:{width:1000,height:2000,lines:texts.map((text,index)=>({id:index,text,box:{x:30,y:350+index*100,width:680,height:40}}))}};
}
const lineReading=(text,engine='test-ocr')=>({engine,lines:[{id:0,text,box:{x:30,y:350,width:680,height:40}}]});
const noCloud=()=>{throw Error('unexpected cloud call')};

test('same price and merchant do not merge different titles; ambiguous details remain unassigned',()=>{
  const a=page('a',['套餐名称：河景十次卡','套餐价¥229','商家：乐橙']);
  const b=page('b',['套餐名称：晚间月卡','套餐价¥229','商家：乐橙']);
  const detail=page('c',['套餐价¥229','购买后90天内有效']);
  const out=Compare.groupPackages([a,b,detail]);
  assert.deepEqual(out.groups.map(g=>g.map(i=>i.id)),[[a.id],[b.id]]);
  assert.deepEqual(out.unmatched.map(i=>i.id),[detail.id]);
});

test('two independent readers correct only the matching damaged source region',async()=>{
  const a=page('a',['套餐名称：十次卡','折后¥229','10次卡']);
  const b=page('b',['折后¥239','购买后90天内有效']);
  let cloud=0;
  const engine=createRecognition({
    crop:async()=>lineReading('折后¥239'),
    vision:async()=>{cloud++;return lineReading('折后¥239','vision');},
  });
  const out=await engine.analyze([a,b],{allowVisual:true,manualGroups:[[a.id,b.id]]});
  const group=out.groups[0];
  assert.equal(cloud,1);
  assert.equal(group.events[0].status,'corroborated');
  assert(group.refuted.some(f=>f.imageId===a.id&&f.value==='229'));
  assert(!group.refuted.some(f=>f.imageId===b.id));
  assert(!group.blockedFields.includes('price'));
  const revised=Compare.draft(comparisonImages([a,b],out));
  assert.equal(revised.values.price,'239');
  assert.equal(a.ocr.lines[1].text,'折后¥229');
});

test('disagreement and vision-only guesses remain unresolved and cannot enter an unconditional calculation',async()=>{
  const a=page('a',['套餐名称：自习室月卡','套餐价¥359','工作日18点-24占周六周日全天可用']);
  let calls=0;
  const recognition=createRecognition({
    crop:async()=>lineReading('工作日18点-24点,周六周日全天可用'),
    vision:async()=>{calls++;return lineReading('工作日8点-24点,周六周日全天可用','vision');},
  });
  const out=await recognition.analyze([a],{allowVisual:true,manualGroups:[[a.id]]});
  const group=out.groups[0];
  assert.equal(calls,1);
  assert(group.blockedFields.includes('schedule'));
  assert(group.unverified.some(f=>f.sourceType==='vision'));
  assert.equal(Compare.draft(comparisonImages([a],out)).values.window,'');
  assert.equal(Compare.packagePreview(Compare.packageSummary(comparisonImages([a],out)),5,30),null);
  assert.equal(group.refuted.length,0);
});

test('semantic conflicts are preserved, limits have distinct scopes, and truncated expiry is not invented',async()=>{
  const a=page('a',['套餐名称：晚自习月卡','套餐价¥359','购买后15天内有效','每次消费限用1张']);
  const b=page('b',['套餐价¥359','购买后90天内有效','连续30天使用','每人每天最多购买3张']);
  const out=await createRecognition({crop:async()=>lineReading(''),vision:noCloud}).analyze([a,b],{manualGroups:[[a.id,b.id]]});
  const group=out.groups[0];
  assert(group.issues.some(i=>i.field==='purchaseValidityDays'&&i.kind==='conflict'));
  assert.deepEqual([...new Set(group.facts.filter(f=>f.field==='purchaseValidityDays').map(f=>f.value))],['15','90']);
  assert(!group.facts.some(f=>['purchaseDays','expiryDays','purchaseLimit'].includes(f.field)));
  assert(group.facts.some(f=>f.field==='dailyPurchaseLimit'&&f.value==='3'));
  assert(group.facts.some(f=>f.field==='perUseVoucherLimit'&&f.value==='1'));
});

test('vision is opt-in; two local attempts per region and four regions per task are bounded',async()=>{
  const a=page('a',['套餐名称：十次卡','10次卡','折后¥22叨','折后¥23叨','折后¥24叨','折后¥25叨','折后¥26叨']);
  let crops=0;
  const out=await createRecognition({crop:async()=>{crops++;return lineReading('读不清');},vision:noCloud}).analyze([a],{manualGroups:[[a.id]]});
  assert.equal(crops,8);
  assert.equal(out.localRegions,4);
  assert.equal(out.visualCalls,0);
  assert(out.groups[0].blockedFields.includes('price'));
  assert(out.groups[0].issues.some(i=>i.message.includes('预算')));
});

test('private OCR rows block visual-region upload',()=>{
  const a=page('a',['订单号：1234567890','套餐价¥229']);
  assert.equal(safeVisualRegion(a,{left:0,top:340,width:900,height:60}),false);
  assert.equal(safeVisualRegion(a,{left:0,top:445,width:900,height:60}),true);
});

test('visual API failure falls back to local candidate without claiming corroboration',async()=>{
  const a=page('a',['套餐名称：次卡','折后¥229.叨','10次卡']);
  const out=await createRecognition({crop:async()=>lineReading('折后¥229.9'),
    vision:async()=>{throw new Error('云端模型调用额度已达上限');}}).analyze([a],{allowVisual:true,manualGroups:[[a.id]]});
  const group=out.groups[0];
  assert(group.events.some(e=>e.attempts.some(a=>a.tool==='云端视觉复核'&&a.outcome==='failed')));
  assert(group.facts.some(f=>f.field==='price'&&f.value==='229.9'&&f.sourceType==='ocr-recheck'));
  assert(!group.facts.some(f=>f.sourceType==='vision'));
  assert(!group.events.some(e=>e.status==='corroborated'));
});

test('group selection isolates values and preserves explicit confirmation across group changes; plan editing reuses evidence',async()=>{
  const a=page('a',['套餐名称：十次卡','10次卡','套餐价¥229']);
  const b=page('b',['套餐名称：晚间月卡','套餐价¥359','连续30天使用']);
  const map=new Map([a,b].map(i=>[i.id,i]));
  const recognition=createRecognition({crop:async()=>lineReading(''),vision:noCloud});
  let runs=0;
  const agent=createAgent({readImage:id=>map.get(id),recognize:async()=>{},extract:async()=>({candidates:[]}),
    recognizePackages:(images,options)=>{runs++;return recognition.analyze(images,options);}});
  let session=await agent.create({imageIds:[a.id,b.id],input:{}});
  assert.equal(session.review,null);
  assert.equal(session.state,'grouping');
  assert.equal(session.recognition.groups.length,2);
  session=agent.selectGroup(session.analysisId,{revision:session.revision,groupId:session.recognition.groups[0].id});
  assert.equal(session.review.fields.price.value,'229');
  assert(session.review.fields.price.candidates.every(c=>c.imageId===a.id));
  session=agent.decision({analysisId:session.analysisId,revision:session.revision,changes:{manualConfirm:{field:'price',value:'230'}}});
  assert.equal(session.review.fields.price.value,'230');
  assert.equal(session.review.fields.price.verification,'用户核对');
  const oldGroup=session.selectedGroupId;
  session=agent.selectGroup(session.analysisId,{revision:session.revision,groupId:session.recognition.groups[1].id});
  assert.equal(session.review.fields.price.value,'359');
  session=agent.selectGroup(session.analysisId,{revision:session.revision,groupId:oldGroup});
  assert.equal(session.review.fields.price.value,'230');
  session=agent.decision({analysisId:session.analysisId,revision:session.revision,changes:{input:{referencePrice:'40'}}});
  assert.equal(runs,1);
  session=await agent.regroup(session.analysisId,{revision:session.revision,groups:[[a.id],[b.id]]});
  session=agent.selectGroup(session.analysisId,{revision:session.revision,groupId:oldGroup});
  assert.equal(session.review.fields.price.value,'230');
  assert.equal(Compare.draft(comparisonImages([a],session.recognition)).values.price,'230');
});

test('real HTTP entry groups the six demo screenshots and comparison receives the same group IDs',async t=>{
  if(!fs.existsSync(path.join(__dirname,'data','project.json'))){t.skip('历史材料未提供');return;}
  const project=require('./data/project.json');
  if(!project?.groups?.length){t.skip('历史材料未提供');return;}
  const ids=project.groups.filter(g=>['review-18','review-19'].includes(g.id)).flatMap(g=>g.imageIds);
  assert.equal(ids.length,6);
  const server=createServer(0);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const port=server.address().port;
  const call=(url,data)=>new Promise((resolve,reject)=>{
    const request=http.request({host:'127.0.0.1',port,path:url,method:data?'POST':'GET',
      headers:{Host:'127.0.0.1:0','Content-Type':'application/json','X-KDZ-Local':'1'}},response=>{
      let text='';response.on('data',chunk=>text+=chunk);response.on('end',()=>resolve({status:response.statusCode,value:JSON.parse(text)}));
    });
    request.on('error',reject);request.end(data&&JSON.stringify(data));
  });
  const {status,value}=await call('/api/agent/sessions',{imageIds:ids,input:{},allowVisual:false});
  assert.equal(status,201);
  assert.equal(value.recognition.groups.length,2);
  assert.equal(value.recognition.unmatched.length,0);
  assert.equal(value.review,null);
  const result=await call('/api/agent/sessions/'+value.analysisId+'/comparison');
  assert.equal(result.status,200);
  assert.deepEqual(result.value.grouping.groups,value.recognition.groups.map(g=>g.imageIds));
  const images=new Map(result.value.images.map(i=>[i.id,i]));
  const summaries=result.value.grouping.groups.map(g=>Compare.packageSummary(g.map(id=>images.get(id))));
  assert.deepEqual(summaries.map(g=>g.price),[22900,35900]);
  assert(getImages(new Set(ids)).every(i=>!i.recognitionFacts));
});
