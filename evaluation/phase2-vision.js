'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {getImages}=require('../server');
const {createRecognition}=require('../recognition');
const {createImageReview}=require('../image-review');
const {createModelGateway,settings,withModelContext}=require('../model-gateway');

const images=getImages();
const selected=[
  {image:images.find(i=>i.id.startsWith('2e9d7f0b')),field:'price'},
  {image:images.find(i=>i.id.startsWith('34b8a497')),field:'schedule'},
];
if(selected.some(item=>!item.image))throw new Error('评测原图缺失');
const dataDir=path.join(__dirname,'work','phase2-vision');
const cacheOnly=process.argv.includes('--cache-only');
const gateway=createModelGateway({directory:dataDir,config:{...settings({}),siteCalls:4,userCalls:4,taskCalls:2,siteTokens:20000}});
const tools=createImageReview({fileFor:id=>path.join(__dirname,'..','data','images',images.find(i=>i.id===id).file),
  gateway:()=>gateway,cacheOnly});
const permitted=new Set(selected.map(item=>item.image.id+':'+item.field));
const limited={...tools,vision:(image,region,field,label)=>{
  if(!permitted.has(image.id+':'+field))throw new Error('该区域不属于本次已授权测试范围');
  return tools.vision(image,region,field,label);
}};

async function main(){
  const result=await withModelContext({actor:'phase2-test',task:'two-regions'},()=>createRecognition(limited).analyze(
    selected.map(item=>item.image),{allowVisual:true,manualGroups:selected.map(item=>[item.image.id])}));
  const groups=result.groups.map(g=>({id:g.id,name:g.name,imageIds:g.imageIds,events:g.events,blockedFields:g.blockedFields,
    refuted:g.refuted,replacements:g.replacements,issues:g.issues,
    facts:g.facts.filter(f=>['price','schedule'].includes(f.field))}));
  const usage=fs.existsSync(path.join(dataDir,'events.jsonl'))?
    fs.readFileSync(path.join(dataDir,'events.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
  fs.writeFileSync(path.join(__dirname,cacheOnly?'phase2-vision-cache-results.json':'phase2-vision-results.json'),JSON.stringify({
    localRegions:result.localRegions,visualCalls:result.visualCalls,groups,usage,
  },null,2));
  console.log(JSON.stringify(groups.map(g=>({name:g.name,blocked:g.blockedFields,events:g.events.map(e=>({
    field:e.field,status:e.status,attempts:e.attempts,replacements:g.replacements.map(r=>r.text),
  }))})),null,2));
  if(!groups.some(g=>g.events.some(e=>e.attempts.some(a=>a.tool==='云端视觉复核'&&a.outcome==='read'))))process.exitCode=1;
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
