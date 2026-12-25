'use strict';

const E=require('./extract');
const Compare=require('./comparison');
const {regionFor}=require('./image-review');

const critical=new Set(['price','total','planType','unit','schedule','purchaseLimit','dailyPurchaseLimit','stackingAllowed']);
const scalarFields=['price','total','planType','unit','purchaseValidityDays','purchaseDays','expiryDays',
  'continuousDays','fixedEnd','purchaseLimit','dailyPurchaseLimit','perUseVoucherLimit','stackingAllowed'];
const moneyFields=new Set(['price','listPrice']);
const nameFor=field=>E.labels[field]??field;
const clean=value=>E.clean(value??'');
const norm=(field,value)=>{
  if(moneyFields.has(field))return Compare.cents(String(value))===null?String(value):String(Compare.cents(String(value)));
  if(field==='schedule')return clean(value).replace(/(\d{1,2})点(?!半|\d)/g,'$1:00')
    .replace(/(?<=\d)[·．一—–～~](?=\d)/g,'-').replace(/[，、]/g,',').replace(/^[“"。·]+/,'');
  return clean(value);
};
const distinct=(facts,field)=>[...new Set(facts.filter(f=>f.field===field).map(f=>norm(field,f.value)))];
function appendUnique(facts,next){
  for(const fact of next){
    if(!facts.some(f=>f.field===fact.field&&f.value===fact.value&&f.imageId===fact.imageId&&
      f.lineId===fact.lineId&&f.sourceType===fact.sourceType&&f.quote===fact.quote))facts.push(fact);
  }
}
function prepared(image){
  return image.ocr ? {...image,ocr:{...image.ocr,lines:(image.ocr.lines??[]).map((line,index)=>({...line,id:line.id??index}))}} : image;
}
function draftFacts(images){
  const facts=images.flatMap(E.extract);
  const values=Compare.draft(images);
  const keys={name:'title',price:'price',units:'total',purchaseDays:'purchaseValidityDays',limit:'purchaseLimit'};
  // draft 对时长卡（hours）把时长存为分钟；extract 的 total 记录原文单位（小时）。
  // 映射回 total 候选时换算回同一单位，避免同一时长的两种单位被 distinct() 当成冲突候选。
  const totalValue=entry=>{
    if(values.values.type!=='hours')return String(entry.value);
    const minutes=Number(entry.value);
    if(!Number.isFinite(minutes)||minutes<=0||minutes%60!==0)return String(entry.value);
    if(/分钟/.test(clean(values.values.unit??'')))return String(entry.value);
    return String(minutes/60);
  };
  for(const [key,field] of Object.entries(keys)){
    for(const entry of values.candidates[key]??[]){
      const image=images.find(i=>i.id===entry.imageId);
      const line=image?.ocr?.lines.find(l=>l.text===entry.quote);
      if(!line||!entry.quote||field==='purchaseLimit'&&/每日|每天|每次/.test(clean(line.text)))continue;
      appendUnique(facts,[{field,value:field==='total'?totalValue(entry):String(entry.value),imageId:image.id,lineId:line.id,box:entry.box??line.box,
        quote:entry.quote,status:'待核对',sourceType:'ocr',method:'原文结构提取'}]);
    }
  }
  const type=values.values.type;
  const inferred={visits:'次数',period:'期限',hours:'时长'}[type];
  if(inferred&&!facts.some(f=>f.field==='planType')){
    const candidate=(values.candidates.type??[]).find(c=>c.value===type);
    const image=images.find(i=>i.id===candidate?.imageId);
    const line=image?.ocr?.lines.find(l=>l.text===candidate.quote);
    if(line)appendUnique(facts,[{field:'planType',value:inferred,imageId:image.id,lineId:line.id,box:line.box,
      quote:line.text,status:'待核对',sourceType:'ocr',method:'商品卡型识别'}]);
  }
  return facts;
}
function isRange(text){
  return /\d{1,2}[:：]\d{2}[-·.一—–~至到]\d{1,2}[:：]\d{2}|\d{1,2}点[-·一—–~至到]\d{1,2}点/.test(text);
}
function regionJobs(group){
  const jobs=[];
  const add=(image,line,field,reason,priority)=>{
    const region=regionFor(image,line);
    if(!region||jobs.some(j=>j.image.id===image.id&&j.line.id===line.id&&j.field===field))return;
    jobs.push({image,line,field,reason,priority,region,groupId:group.id});
  };
  for(const image of group.images){
    for(const line of image.ocr?.lines??[]){
      const text=clean(line.text);
      const lineFacts=group.facts.filter(f=>f.imageId===image.id&&f.lineId===line.id);
      if(/^(?:折后|券后|套餐价|团购价|活动价)[:：]?¥?\d/.test(text)&&!lineFacts.some(f=>f.field==='price')){
        add(image,line,'price','报价区域存在不完整或损坏数字',5);
      }
      if(/(?:工作日|周[一二三四五六日末]|使用时间|使用时段)/.test(text)&&
        /\d{1,2}(?:[:：]|点|占)|\d{2}[.·]\d{2}/.test(text)&&
        !/退款|如月卡|购买后|营业时间/.test(text)&&(!isRange(text)||/\d占|\d[:：]\D/.test(text))){
        add(image,line,'schedule','开放时段可能存在误读',4);
      }
      // A visibly elided UI sentence cannot be recovered by enlarging it.
      for(const field of ['price','total','purchaseLimit']){
        if(distinct(group.facts,field).length>1&&lineFacts.some(f=>f.field===field)){
          add(image,line,field,'同一字段存在不同候选，复核对应原文',field==='price'?6:3);
        }
      }
    }
  }
  const evidence=Compare.packageSummary(group.images).evidence;
  for(const scope of ['weekday','weekend']){
    const ranges=evidence[scope]??[];
    if(new Set(ranges.map(r=>r.value)).size<=1)continue;
    for(const range of ranges){
      const image=group.images.find(i=>i.id===range.imageId);
      const line=image?.ocr?.lines.find(l=>l.text===range.quote);
      if(line)add(image,line,'schedule','同一适用日期存在不同开放时间',4);
    }
  }
  return jobs;
}
function fromReading(job,reading,source){
  const image={...job.image,ocr:{...job.image.ocr,lines:(reading.lines??[]).filter(line=>line.text&&
    !/[.…]{2,}|�/.test(line.text)).map((line,index)=>({...line,id:index}))}};
  const facts=E.extract(image).filter(f=>f.field===job.field);
  if(job.field==='price'){
    for(const line of image.ocr.lines){
      const quoted=clean(line.text).replace(/(?<=\d)[·．](?=\d)/g,'.');
      const offer=/^(?:折后|券后|套餐价|团购价|活动价)[:：]?¥?(\d+(?:\.\d{1,2})?)\//.exec(quoted);
      if(offer&&!facts.some(f=>f.value===offer[1]))facts.push({field:'price',value:offer[1],imageId:image.id,lineId:line.id,quote:line.text,box:line.box,status:'待核对'});
    }
  }
  return facts.map(f=>({
    ...f,lineId:job.line.id,sourceLineId:job.line.id,quote:f.quote,originalQuote:job.line.text,
    sourceType:source,method:reading.engine??source,region:job.region,
  }));
}
function match(facts,prior,field){
  const values=distinct(facts,field), priorValues=distinct(prior,field);
  return values.length===1&&priorValues.length===1&&values[0]===priorValues[0];
}
function addIssue(group,issue){
  group.issues.push({...issue,id:group.id+'-issue-'+(group.issues.length+1)});
}
async function resolveJob(group,job,tools,options){
  const before=group.facts.filter(f=>f.field===job.field&&f.imageId===job.image.id&&f.lineId===job.line.id);
  const event={field:job.field,imageId:job.image.id,lineId:job.line.id,region:job.region,original:job.line.text,
    reason:job.reason,attempts:[]};
  let local=[],visual=[];
  for(let attempt=1;attempt<=2;attempt++){
    try{
      const reading=await tools.crop(job.image,job.region,attempt);
      const candidates=fromReading(job,reading,'ocr-recheck');
      appendUnique(local,candidates);
      event.attempts.push({tool:'局部放大 OCR',attempt,engine:reading.engine,values:candidates.map(f=>f.value),
        outcome:candidates.length?'read':'unknown'});
      if(distinct(local,job.field).length===1)break;
    }catch(error){event.attempts.push({tool:'局部放大 OCR',attempt,outcome:'failed',reason:error.message});}
  }
  const localAgrees=match(local,before,job.field);
  const otherEvidence=group.facts.filter(f=>f.field===job.field&&(f.imageId!==job.image.id||f.lineId!==job.line.id));
  const supportedElsewhere=match(local,otherEvidence,job.field);
  // A normalized clock unit must not suppress independent review of damaged OCR.
  const repairedClock=job.field==='schedule'&&/\d占/.test(clean(job.line.text));
  if(options.allowVisual&&(repairedClock||!localAgrees||before.length===0)&&tools.vision&&options.visionRemaining>0){
    options.visionRemaining--;
    try{
      const reading=await tools.vision(job.image,job.region,job.field,nameFor(job.field));
      visual=fromReading(job,reading,'vision');
      event.attempts.push({tool:'云端视觉复核',engine:reading.engine,cacheHit:reading.cacheHit,
        values:visual.map(f=>f.value),outcome:visual.length?'read':'unknown'});
    }catch(error){event.attempts.push({tool:'云端视觉复核',outcome:'failed',reason:error.message});}
  }
  const corroborated=match(local,visual,job.field);
  const uniqueLocal=distinct(local,job.field).length===1;
  const conflicting=before.length>0&&!localAgrees&&!corroborated&&local.length>0;
  const visualDisagrees=visual.length>0&&local.length>0&&!corroborated;
  // A different reading replaces an earlier value only if two independent tools
  // agree over this exact source region. Different screenshots are kept separate.
  if(corroborated&&!localAgrees&&uniqueLocal){
    const refuted=before.filter(f=>norm(job.field,f.value)!==norm(job.field,local[0].value));
    group.refuted.push(...refuted.map(f=>({...f,reason:'同一原图区域的第二 OCR 与视觉模型一致'})));
    group.facts=group.facts.filter(f=>!refuted.includes(f));
  }
  if(uniqueLocal)appendUnique(group.facts,local);
  if(corroborated)appendUnique(group.facts,visual);
  // A vision-only quote is an unverified suggestion. Keep it visible without
  // inserting it into the calculation input.
  if(visual.length&&!corroborated)group.unverified.push(...visual);
  const accepted=uniqueLocal&&(localAgrees||corroborated||before.length===0&&!visualDisagrees);
  if(accepted&&!localAgrees){
    group.replacements.push({imageId:job.image.id,lineId:job.line.id,field:job.field,
      text:local[0].quote,box:local[0].box,corroborated,original:job.line.text,
      replace:corroborated&&before.length>0});
  }
  event.status=localAgrees||corroborated||accepted&&supportedElsewhere?'corroborated':accepted?'candidate':'needs_review';
  if(conflicting||visualDisagrees)event.status='needs_review';
  if(event.status==='needs_review'&&critical.has(job.field)&&
    (conflicting||visualDisagrees||before.length===0&&distinct(group.facts,job.field).length===0||job.field==='schedule'))group.blocked.add(job.field);
  group.events.push(event);
  if(event.status==='needs_review')addIssue(group,{kind:'reading',field:job.field,status:'needs_review',
    imageId:job.image.id,region:job.region,message:job.reason+'，请核对原图中的'+nameFor(job.field)+'。',
    candidates:[...before,...local,...visual].map(f=>({value:f.value,quote:f.quote,source:f.sourceType}))});
}
function finishGroup(group){
  const invalid=group.facts.filter(f=>{
    if(moneyFields.has(f.field))return Compare.cents(f.value)===null;
    if(['total','purchaseDays','purchaseValidityDays','expiryDays','continuousDays','dailyPurchaseLimit','perUseVoucherLimit','purchaseLimit'].includes(f.field)){
      if(f.field==='purchaseLimit'&&f.value==='unlimited')return false;
      return !/^\d+$/.test(f.value)||Number(f.value)<=0||!Number.isSafeInteger(Number(f.value));
    }
    if(['fixedStart','fixedEnd','purchaseDeadline','activationDeadlineDate'].includes(f.field)){
      const date=new Date(f.value+'T00:00:00Z');
      return !/^\d{4}-\d{2}-\d{2}$/.test(f.value)||Number.isNaN(+date)||date.toISOString().slice(0,10)!==f.value;
    }
    return false;
  });
  if(invalid.length){
    group.refuted.push(...invalid.map(f=>({...f,reason:'字段格式或数值无效'})));
    group.facts=group.facts.filter(f=>!invalid.includes(f));
    for(const field of new Set(invalid.map(f=>f.field)))addIssue(group,{kind:'invalid',field,status:'needs_review',message:nameFor(field)+'存在无效值，请核对原图。'});
  }
  for(const field of scalarFields){
    const values=distinct(group.facts,field);
    if(values.length>1){
      if(critical.has(field))group.blocked.add(field);
      addIssue(group,{kind:'conflict',field,status:'needs_review',
        message:nameFor(field)+'存在多个候选，请核实这些表述的适用范围。',
        candidates:group.facts.filter(f=>f.field===field).map(f=>({value:f.value,quote:f.quote,imageId:f.imageId,source:f.sourceType}))});
    }
  }
  if(!distinct(group.facts,'price').length){
    group.blocked.add('price');
    addIssue(group,{kind:'missing',field:'price',status:'needs_review',message:'未找到完整的套餐展示价，请补充商品主页或确认报价。'});
  }
  if(!group.facts.some(f=>['purchaseValidityDays','purchaseDays','expiryDays','continuousDays','fixedEnd','validityMode'].includes(f.field))){
    addIssue(group,{kind:'missing',field:'expiryDays',status:'needs_review',message:'资料未提供明确有效期，请补充购买须知。'});
  }
  if(group.facts.some(f=>f.field==='continuousDays')&&!group.facts.some(f=>f.field==='expiryDays')){
    addIssue(group,{kind:'meaning',field:'continuousDays',status:'needs_review',message:'请问从买卡当天开始算，还是从第一次使用开始算？'});
  }
  const reservation=group.facts.filter(f=>f.field==='reservation').map(f=>clean(f.value??f.quote));
  if(reservation.some(v=>/无需预约|免预约|不进行提前预约/.test(v))&&reservation.some(v=>/提前.{0,20}预约/.test(v)&&!/不进行提前预约/.test(v))){
    addIssue(group,{kind:'conflict',field:'reservation',status:'needs_review',message:'资料同时存在免预约与提前预约的表述，请确认适用条件。'});
  }
  const claims=Compare.packageSummary(comparisonImages(group.images,{groups:[{
    id:group.id,imageIds:group.images.map(i=>i.id),replacements:group.replacements,blockedFields:[],facts:group.facts,
  }]})).evidence;
  for(const [field,scope] of [['weekday','工作日'],['weekend','周末']]){
    const intervals=claims[field]??[];
    if(new Set(intervals.map(i=>i.value)).size>1){
      group.blocked.add('schedule');
      addIssue(group,{kind:'conflict',field:'schedule',status:'needs_review',message:scope+'开放时间出现不同表述，请核对原图。',
        candidates:intervals.map(i=>({value:i.value,quote:i.quote,imageId:i.imageId}))});
    }
  }
  return {id:group.id,name:group.name,imageIds:group.images.map(image=>image.id),facts:group.facts,
    blockedFields:[...group.blocked],issues:group.issues,events:group.events,replacements:group.replacements,
    refuted:group.refuted,unverified:group.unverified,grouping:group.grouping};
}

function visionFacts(reading,image){
  const {width,height}=image.ocr??{};
  const box=Number.isFinite(width)&&Number.isFinite(height)&&width>0&&height>0?{x:0,y:0,width,height}:undefined;
  return (reading?.candidates??[]).map(candidate=>({
    field:candidate.field,value:candidate.value,imageId:image.id,lineId:null,box,
    quote:candidate.quote,status:'待核对',sourceType:'vision',method:'DeepSeek 视觉直读',
  }));
}

function createRecognition(tools){
  async function analyze(rawImages,{allowVisual=false,manualGroups=null,previous=null,useDeepSeek=false}={}){
    const images=rawImages.map(prepared);
    const byId=new Map(images.map(image=>[image.id,image]));
    const grouped=manualGroups?{groups:manualGroups.map(ids=>ids.map(id=>byId.get(id))),unmatched:images.filter(i=>!manualGroups.flat().includes(i.id)),reasons:{},inferred:0}:
      Compare.groupPackages(images);
    const options={allowVisual,visionRemaining:2,directRemaining:4};
    const groups=grouped.groups.map((members,index)=>{
      const facts=draftFacts(members);
      const name=Compare.draft(members).values.name||facts.find(f=>f.field==='title')?.value||'待核对套餐 '+(index+1);
      const id='group-'+members[0].id;
      const group={id,name,images:members,facts,issues:[],events:[],replacements:[],refuted:[],unverified:[],blocked:new Set(),
        grouping:manualGroups?'user_confirmed':'provisional'};
      for(const image of members.filter(i=>!i.ocr?.lines?.length))addIssue(group,{
        kind:'image',field:'image',status:'needs_review',imageId:image.id,message:'未读取到这张图的有效文字，请上传更清晰的原图或手动填写。'});
      return group;
    });
    // 视觉直读主通道（路线 A）：用户授权后，按"每组件首图优先"把整图交给云端 VLM 抽取字段候选，
    // 与本地规则候选共存于 facts，由 finishGroup 的 distinct() 做交叉校验（不一致 → 待核实）。
    // 失败（无密钥/额度/网络）立即停止剩余直读，整个分析回退本地规则路径（B 式回退）。
    if(allowVisual&&tools.visionRead){
      const queue=[];
      for(const group of groups){if(group.images[0])queue.push({group,image:group.images[0]});}
      for(const group of groups){for(const image of group.images.slice(1))queue.push({group,image});}
      for(const {group,image} of queue){
        if(options.directRemaining<=0)break;
        options.directRemaining--;
        try{
          const reading=await tools.visionRead(image);
          const facts=visionFacts(reading,image);
          if(facts.length){
            appendUnique(group.facts,facts);
            group.events.push({status:'candidate',field:'vision_direct',imageId:image.id,reason:'整图视觉直读',
              attempts:[{tool:'整图视觉直读',engine:reading.model,cacheHit:reading.cacheHit,outcome:'read',values:facts.length}]});
          }else{
            group.events.push({status:'needs_review',field:'vision_direct',imageId:image.id,reason:'整图视觉直读未返回可用字段',
              attempts:[{tool:'整图视觉直读',engine:reading.model,cacheHit:reading.cacheHit,outcome:'unknown'}]});
          }
        }catch(error){
          group.events.push({status:'fallback',field:'vision_direct',imageId:image.id,
            reason:'整图视觉直读不可用，已回退本地规则结果：'+error.message,
            attempts:[{tool:'整图视觉直读',outcome:'failed',reason:error.message}]});
          break;
        }
      }
    }
    // For a single analysis, prioritize the highest decision-impact regions across groups.
    const allJobs=groups.flatMap(regionJobs).sort((a,b)=>b.priority-a.priority);
    const seen=new Set();
    let processed=0;
    for(const job of allJobs){
      const group=groups.find(g=>g.id===job.groupId);
      const key=job.image.id+':'+job.line.id+':'+job.field;
      if(seen.has(key))continue;
      seen.add(key);
      const saved=previous?.groups?.flatMap(g=>g.events??[]).find(e=>e.imageId===job.image.id&&e.lineId===job.line.id&&e.field===job.field);
      // Group changes preserve previously read evidence for the exact same image.
      if(saved&&(!allowVisual||saved.status==='corroborated'||saved.attempts.some(a=>a.tool==='云端视觉复核'))){
        const old=previous.groups.find(g=>g.imageIds.includes(job.image.id));
        const keyMatches=f=>f.imageId===job.image.id&&f.lineId===job.line.id&&f.field===job.field;
        const refuted=old.refuted.filter(keyMatches);
        group.facts=group.facts.filter(f=>!refuted.some(r=>keyMatches(f)&&r.value===f.value&&r.quote===f.quote));
        appendUnique(group.facts,old.facts.filter(keyMatches));
        group.refuted.push(...refuted);group.unverified.push(...old.unverified.filter(keyMatches));
        group.replacements.push(...old.replacements.filter(keyMatches));
        group.events.push(saved);
        if(saved.status==='needs_review'&&old.blockedFields.includes(job.field))group.blocked.add(job.field);
        continue;
      }
      if(processed>=4||!tools.crop){
        if(critical.has(job.field)&&distinct(group.facts,job.field).length===0)group.blocked.add(job.field);
        addIssue(group,{kind:'reading',field:job.field,status:'needs_review',imageId:job.image.id,region:job.region,
          message:job.reason+'，达到本次复核预算，保留待核对。'});
        continue;
      }
      processed++;
      await resolveJob(group,job,tools,options);
    }
    if(useDeepSeek&&tools.extract){
      for(const group of groups){
        if(group.facts.some(f=>f.field==='planType')&&distinct(group.facts,'price').length===1)continue;
        try{
          const result=await tools.extract(group.images,true);
          appendUnique(group.facts,(result.candidates??[]).filter(f=>f.imageId&&f.quote&&f.lineId!=null&&
            !critical.has(f.field)&&!['purchaseDays','expiryDays','fixedEnd'].includes(f.field)));
          group.events.push({status:'candidate',reason:'卡型或报价信息不完整，辅助理解原文',
            attempts:[{tool:'文本整理',outcome:result.fallback?'fallback':'read',cacheHit:result.cacheHit,reason:result.warnings?.[0]}]});
        }catch(error){group.events.push({status:'needs_review',reason:'文本整理失败',attempts:[{tool:'文本整理',outcome:'failed'}]});}
      }
    }
    return {schemaVersion:1,groups:groups.map(finishGroup),unmatched:grouped.unmatched.map(i=>i.id),
      reasons:grouped.reasons,inferred:grouped.inferred,localRegions:processed,visualCalls:2-options.visionRemaining};
  }
  return {analyze};
}

function comparisonImages(images,recognition,merchant={}){
  if(!recognition)return images;
  return images.map(image=>{
    const group=recognition.groups.find(g=>g.imageIds.includes(image.id));
    if(!group)return image;
    const lines=(image.ocr?.lines??[]).map((line,index)=>({...line,id:line.id??index}));
    for(const repair of group.replacements.filter(r=>r.imageId===image.id)){
      const index=lines.findIndex(line=>line.id===repair.lineId);
      const replacement={id:repair.lineId,text:repair.text,box:repair.box,originalText:repair.original,verifiedRegion:true};
      if(repair.replace&&index>=0)lines[index]=replacement;
      else lines.push({...replacement,id:'recheck-'+repair.lineId+'-'+repair.field});
    }
    const confirmed=group.confirmedFields??{};
    const reply=merchant?.[group.id];
    const sameMembership=reply?.imageIds&&reply.imageIds.slice().sort().join(':')===group.imageIds.slice().sort().join(':');
    const merchantFields=sameMembership?reply.fields??{}:{};
    const resolved={price:'priceCents',schedule:'schedule',purchaseLimit:'purchaseLimit',stackingAllowed:'stackingAllowed'};
    return {...image,ocr:image.ocr?{...image.ocr,lines}:image.ocr,recognitionBlocked:group.blockedFields.filter(field=>
      !Object.hasOwn(confirmed,field)&&!Object.hasOwn(merchantFields,resolved[field]??'')),
      recognitionFacts:group.facts.filter(f=>f.imageId===image.id&&['ocr-recheck','vision'].includes(f.sourceType)),
      recognitionConfirmed:confirmed,
      merchantFields,
      recognitionGroup:group.id};
  });
}

module.exports={createRecognition,comparisonImages,draftFacts,regionJobs};
