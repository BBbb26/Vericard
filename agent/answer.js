'use strict';
const {callDeepSeekJson}=require('../ai-extract');

// The model writes a short sentence around typed values. Reject any extra
// claim, number, missing field or malformed clause before displaying it.
const plan=/^(?:用|选|选择|按|考虑|可以考虑|可以选|可以用|可以看看|可以先看|可以先看看|可以对比|先看|先看看|看看|试算下来|这次用|这次选|这次可以考虑|按目前的安排|按你的计划|按目前的计划)?【方案】(?:来算|计算|算下来|这张卡|的话|试算)?$/;
const price=/^(?:共|共计|合计|费用为|总费用为|总价|总价为|总共|总共是|总共要花|预计花费|预计支出|预计需要|需支付|要花|花费|需要|需|花|一共|一共是|一共要花|一共需要|价格为)【总价】$/;
const covered=/^(?:预计|大约)?(?:能用|可用|可以用|能覆盖|可覆盖|可以覆盖|能安排|可安排|覆盖|可以满足|能满足)(?:你计划的|计划中的|计划的)?【次数】$/;
function validSentence(value){
  if(typeof value!=='string'||value.length>76)return false;
  const text=value.replace(/ /g,'').replace(/，|、/g,',').replace(/。$/,'');
  const parts=text.split(/[,。]/);
  if(parts.length===2){
    const cut=parts[0].indexOf('【方案】')+4;
    if(cut<4)return false;
    parts.unshift(parts[0].slice(0,cut));
    parts[1]=parts[1].slice(cut);
  }
  return parts.length===3&&plan.test(parts[0])&&(
    price.test(parts[1])&&covered.test(parts[2])||covered.test(parts[1])&&price.test(parts[2]));
}

async function compose(task,previous,preview,gateway){
  const base=task.result?.base,best=base?.best,old=previous?.result?.base?.best;
  if(!best?.covered||best.items.some(i=>i.existing)||!best.items.length||!best.cost)return;
  const key=task.questions[0]?.key;
  if(!preview&&old&&best.cost===old.cost&&best.covered===old.covered&&
    base.visits===previous.result.base.visits&&key===previous.questions[0]?.key)return;
  if(!preview&&!key&&!task.result.pendingValidity&&!best.missing&&!best.notes.length)return;
  // Only send the shape of this decision. No user text, screenshot evidence,
  // dates, merchant names or wallet identifiers are needed for composition.
  const facts={mode:preview?'临时试算':'当前计划',visits:base.visits,covered:best.covered,
    costCents:best.cost,combination:best.items.length>1,conditional:!!task.result.conditional,
    pending:key?.split(':')[0]??null};
  try{
    const {json}=await callDeepSeekJson([
      {role:'system',content:'你是消费决策助手。根据本次计算结果，写一句自然简短的中文费用说明，只返回 JSON {"sentence":"…"}。先说【方案】，再根据重点安排费用和次数的顺序。次数不足时先说能用几次，试算时用中性语气。必须原样保留【方案】【总价】【次数】各一次，次数会填成可用次数/总次数。示例：“用【方案】，共【总价】，能用【次数】。”“【方案】能覆盖【次数】，预计花费【总价】。” 不写具体数字、评价、条款、假设或问题，系统会另行补充。'},
      {role:'user',content:JSON.stringify(facts)}
    ],{structured:true,cache:true,cacheContext:'answer-v1',timeoutMs:6000,maxTokens:120,
      validate:r=>validSentence(r?.sentence),...(gateway?{gateway}:{})});
    if(validSentence(json?.sentence))return json.sentence.replace(/ /g,'').replace(/[,、]/g,'，').replace(/。?$/,'。');
  }catch{ /* The local answer remains available even when quota is exhausted. */ }
}
module.exports={compose,validSentence};

