'use strict';

// Keep day names intact. Only convert numerals next to a unit or a money cue.
function decimal(token){
  const digits='零一二三四五六七八九';
  const value=token.replace(/两/g,'二').replace(/〇/g,'零');
  if(!/[十百千]/.test(value))return [...value].map(c=>digits.indexOf(c)).join('');
  let sum=0,last=10000,digit=null;
  for(const c of value){
    const unit={千:1000,百:100,十:10}[c];
    if(unit){
      if(unit>=last||digit===null&&(unit!==10||sum))return token;
      sum+=(digit??1)*unit;last=unit;digit=null;
    }else{
      if(digit)return token;
      digit=digits.indexOf(c);
    }
  }
  if(last>10&&digit&&!value.includes('零'))return token;
  return String(sum+(digit??0));
}

function normalize(question){
  return String(question??'').normalize('NFKC').trim()
    .replace(/(点半?|:\d{2}|元|小时|分钟|次)\s+(?=\d+\s*次|[一二两三四五六七八九十]+次)/g,'$1,')
    .replace(/\s+/g,'')
    .replace(/^(?:我说的是|我的意思是)/,'')
    .replace(/^不是(早上|上午|中午|下午|晚上)[^,。]+[,。](?:而是|是)(?=[一二两三四五六七八九十\d]+点)/,'$1')
    .replace(/^不是([^,。]+)[,。](?:而是|是|改成|改为)(.+)$/,'$2')
    .replace(/,不是[^,。]+(?=[,。]|$)/,'')
    .replace(/^(?:不是|原来|之前).+?(?:改成|改为|换成)/,'改成')
    .replace(/^(?:那我|我)?还是(?=去|[一二两三四五六七八九十\d]+次|晚上|下午)/,'')
    .replace(/吧(?=[,。!]|$)/g,'')
    .replace(/(?<!傍)晚(?=[零一二两三四五六七八九十\d]+点)/g,'晚上')
    .replace(/去个(?=[一二两三四五六七八九十\d])/g,'去')
    .replace(/([零一二两三四五六七八九十\d]+)(到|至|~|[-–—])([零一二两三四五六七八九十\d]+)次/g,(_,a,sep,b)=>
      [a,b].map(n=>/^\d+$/.test(n)?n:decimal(n)).join(sep)+'次')
    .replace(/(下个?月|这个月|下周|明天开始|今天开始)去(?=[一二两三四五六七八九十\d]+次)/g,'$1,去')
    .replace(/钟头/g,'小时').replace(/([一二两三四五六七八九十\d]+)个半小时/g,(_,n)=>(/^\d+$/.test(n)?Number(n):Number(decimal(n)))+'.5小时')
    .replace(/半小时/g,'30分钟')
    .replace(/[零〇一二两三四五六七八九十百千]+(?=个?小时|分钟|块|元|天内去)/g,decimal)
    .replace(/(预算(?:控制在|只有|最多|上限是|上限为|改成|改为|为|是)?|不超过|最多花|最多支出|控制在)([零〇一二两三四五六七八九十百千]+)/g,(_,cue,n)=>cue+decimal(n))
    .replace(/([一二两三四五六七八九十\d]+)(?:回|趟)(?!卡|券)/g,'$1次');
}

function wording(question,task){
  const q=question.normalize('NFKC').trim().replace(/[。!]+$/,'');
  // Use the same matched clause to decide whether to commit and to extract
  // the hypothetical input. The subject may precede or follow the condition.
  const condition=/^(?:那(?:么)?[, ]*)?(?:我(?:们)?[, ]*)?(?:如果|假如|假设|要是|倘若)[, ]*(?:我(?:们)?)?/.exec(q);
  const alternative=task.goal?.visits && /(?:呢|怎么办)[?？]?$/.test(q) &&
    /次|趟|回|点|:\d\d|预算|元|块|小时/.test(q)&& !/改成|改到|改为|还是|就按|确定|取消/.test(q);
  const preview=Boolean(condition||alternative||/^换成.+[呢?]$/.test(q)||/(?:次|趟|回|点|元|块)的话(?:呢)?[?]?$/.test(q));
  const body=condition?q.slice(condition[0].length):q.replace(/^那/,'');
  const input=preview?body.replace(/[呢?。]+$/,'').replace(/(?:怎么办|的话)$/,'')
    .replace(/^只有(?=.+(?:元|块)$)/,'预算'):q;
  return {preview,input:normalize(input)};
}

// Recompute only derived quantities. A user-supplied period is a constraint.
function reconcile(previous,patch){
  const g={...previous,...patch};
  const has=k=>Object.hasOwn(patch,k);
  if(!['visits','weeks','days','frequency'].some(has))return g;
  if(has('weeks')||has('days')){
    if(!has('monthApproximation'))g.monthApproximation=false;
    g.inferredWeeks=false;
    if(has('weeks')&&!has('days'))g.days=g.weeks?g.weeks*7:null;
  }else if(g.inferredWeeks){
    g.weeks=null;g.days=null;g.inferredWeeks=false;
  }
  if(has('visits'))g.inferredVisits=false;
  else if(g.inferredVisits){g.visits=null;g.inferredVisits=false;}
  if(has('visits')&&previous.inferredVisits&&!has('frequency')&&patch.visits!==previous.visits)g.frequency=null;
  if(g.frequency&&g.weeks&&!g.visits){
    g.visits=g.frequency*g.weeks;
    g.inferredVisits=true;
  }else if(g.frequency&&g.visits&&!g.days&&!g.weeks){
    g.weeks=Math.ceil(g.visits/g.frequency);
    g.days=g.weeks*7;g.inferredWeeks=true;
  }
  return g;
}

function checkSchedule(g){
  if(g.planConflict)return '次数有冲突。请告诉我最终想去的总次数，例如“总共去12次”。';
  if(g.visits>84||g.weeks>12||g.days>84)return '目前最多能安排 12 周、84 次。请缩短周期或减少次数，原计划已保留。';
  if(g.frequency&&g.visits&&g.days&&!g.inferredWeeks&&g.days%7!==0&&g.visits>g.frequency*Math.ceil(g.days/7))
    return '按每周 '+g.frequency+' 次，'+g.days+' 天内排不下 '+g.visits+' 次。请调整每周次数或延长周期。原计划已保留。';
  if(g.frequency&&g.visits&&g.weeks&&!g.inferredWeeks&&!g.monthApproximation&&g.days===7*g.weeks){
    const n=g.frequency*g.weeks;
    if(n!==g.visits)return '每周 '+g.frequency+' 次，连续 '+g.weeks+' 周，共 '+n+' 次，和 '+g.visits+' 次对不上。请说“总共去 '+n+' 次”或“总共去 '+g.visits+' 次”。原计划已保留。';
  }
}

function missing(text,p){
  if(/(?:^|[,。])(?:晚上|上午|下午|中午|早上)?(?:[2][4-9]|[3-9]\d):\d{2}|\d{1,2}:[6-9]\d/.test(text))
    return '到店时间超出了有效范围，请用 00:00 到 23:59 之间的时间。';
  if(/(?:周末|工作日)(?:早上|下午|晚上|上午)(?:去|到店)?[。!?]?$/.test(text)&&!p.arrivals)
    return '这个时段具体几点到店？例如“周末下午两点”。';
  if(/(?:\d{1,2}:\d{2}|[一二两三四五六七八九十\d]+点)/.test(text)&&!p.arrivals)
    return '到店时间还没确定。请给一个具体时间，例如“下午两点”。工作日和周末可以分开说。';
  if(/预算|最多花/.test(text)&&p.budgetCents===undefined&&!/不确定|不知道|没想好/.test(text))
    return '预算是多少元？例如“预算400元”。';
  if(/每次.*(?:小时|分钟)/.test(text)&&!p.minutes)return '每次待多久？例如“每次90分钟”。';
  if(!p.visits&&!p.frequency&&!p.visitRange&&!p.planConflict&&/(?:^|[,。]|去|到访|预计|打算)[零一二两三四五六七八九十\d]+次(?!卡|券|套餐|权益)/.test(text))
    return '这次一共打算去几次？例如“总共去12次”。';
}
module.exports={normalize,wording,reconcile,checkSchedule,missing,decimal};

