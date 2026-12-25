'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {createDecisionAgent}=require('../decision-agent');
const {createModelGateway,settings,withModelContext}=require('../model-gateway');
const {getImages}=require('../server');
const {createRecognition}=require('../recognition');
const project=require('../data/project.json');
const groups=project.groups.filter(g=>['review-18','review-19'].includes(g.id));
const ids=groups.flatMap(g=>g.imageIds);
const images=getImages(new Set(ids));
const dir=path.join(__dirname,'work','phase3-intent');
const gateway=createModelGateway({directory:dir,config:{...settings({}),siteCalls:1,userCalls:1,taskCalls:1,siteTokens:10000}});
async function main(){
  const recognition=await createRecognition({crop:async()=>({lines:[]})}).analyze(images,{manualGroups:groups.map(g=>g.imageIds)});
  const service=createDecisionAgent({getImages:()=>images,modelGateway:gateway,clock:()=>new Date('2026-11-10T00:00:00Z')});
  // This is synthetic test text. No images or user account details are sent.
  const task=await withModelContext({actor:'synthetic-intent-test',task:'goal'},()=>service.update({images:ids,recognition},{
    question:'能承受的消费开销上限是400元，预计到店12回。',useDeepSeek:true,
  }));
  const events=fs.existsSync(path.join(dir,'events.jsonl'))?fs.readFileSync(path.join(dir,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse):[];
  const output={goal:task.goal,steps:task.steps,status:task.status,events};
  fs.writeFileSync(path.join(__dirname,'phase3-intent-results.json'),JSON.stringify(output,null,2));
  console.log(JSON.stringify(output,null,2));
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
