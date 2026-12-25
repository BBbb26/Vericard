'use strict';

const C=require('./comparison');
const {comparisonImages}=require('./recognition');
const {labels:fieldLabels}=require('./extract');
const {optimizeOffers}=require('./purchase-optimizer');
const language=require('./agent/plan-language');
const {route}=require('./agent/dialogue');
const {planNext,inspectOption}=require('./agent/planner');
const {compose}=require('./agent/answer');
const {assessValue,assessment,withoutPlan}=require('./agent/value');

const dateFormat=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
const numberWords={一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10};
const number=value=>/^\d+$/.test(String(value))?Number(value):numberWords[value]??null;
const weekdays={日:0,天:0,一:1,二:2,三:3,四:4,五:5,六:6};
const preferredDays=[2,4,6,0,1,3,5];
const dayMs=86400000;
const isoDay=value=>{
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value??''))return null;
  const d=new Date(value+'T00:00:00Z');return !Number.isNaN(+d)&&d.toISOString().slice(0,10)===value?value:null;
};
const cents=value=>C.cents(String(value??''));
const point=result=>result?.best?{cost:result.best.cost,covered:result.best.covered,
  missing:result.best.missing,items:result.best.items.map(i=>({id:i.id,name:i.name,quantity:i.quantity}))}:null;
const better=(next,base)=>Boolean(next?.best&&(!base?.best||next.best.covered>base.best.covered||
  next.best.covered===base.best.covered&&next.best.cost<base.best.cost));
const changes=(left,right)=>JSON.stringify(point(left))!==JSON.stringify(point(right));

function parseGoal(question,previous={},today=dateFormat.format(new Date())){
  const text=language.normalize(question)
    .replace(/(?:改成|改为|换成|改到|调整为|就去|只去|打算去|我去|总共去|预计去|^去)(?:去)?([一二两三四五六七八九十\d]+)次(?!卡|券|套餐)/,'总共$1次');
  const patch={};
  const plan=C.parseVisitPlan(text.replace(/(周[一二三四五六日天])(?=周[一二三四五六日天])/g,'$1、'),{},true);
  if(plan){
    patch.planConflict=plan.conflicting;
    if(plan.visits)Object.assign(patch,{visits:plan.visits,visitRange:null});
    if(plan.frequency)patch.frequency=plan.frequency;
    if(plan.weeks)Object.assign(patch,{weeks:plan.weeks,days:plan.weeks*7,monthApproximation:false});
  }
  const uncertain=/(?:可能|大概|预计|准备|计划)?(?:去|到访|消费|使用)?(\d+)(?:到|至|~|[-–—])(\d+)次(?!卡|券|套餐)/.exec(text);
  if(uncertain&&Number(uncertain[1])>0&&Number(uncertain[2])>=Number(uncertain[1])&&Number(uncertain[2])<=84){
    patch.visitRange=[Number(uncertain[1]),Number(uncertain[2])];patch.visits=Number(uncertain[2]);patch.frequency=null;
  }
  const date=/(20\d{2})[-年/](\d{1,2})[-月/](\d{1,2})(?:日)?/.exec(text);
  if(date){
    const value=[date[1],date[2].padStart(2,'0'),date[3].padStart(2,'0')].join('-');
    if(isoDay(value))patch.start=value;
  }else if(/从今天|今天开始/.test(text))patch.start=today;
  else if(/从明天|明天开始/.test(text))patch.start=new Date(Date.parse(today+'T00:00:00Z')+dayMs).toISOString().slice(0,10);
  else if(/从下周|下周开始/.test(text)){
    const now=new Date(today+'T00:00:00Z'),delta=(8-now.getUTCDay())%7||7;
    patch.start=new Date(+now+delta*dayMs).toISOString().slice(0,10);
  }
  const dayList=/(?:每周|每星期)([一二三四五六日天](?:(?:、|和|及|,|，|周)[一二三四五六日天]){1,6})/.exec(text);
  if(dayList){
    patch.weekdays=[...new Set([...dayList[1]].filter(c=>Object.hasOwn(weekdays,c)).map(c=>weekdays[c]))];
    patch.frequency=patch.weekdays.length;

  }else if(/每个工作日|工作日每天/.test(text)){patch.weekdays=[1,2,3,4,5];patch.frequency=5;}
  else if(/每周末|周六周日都去/.test(text)){patch.weekdays=[0,6];patch.frequency=2;}
  else if(patch.frequency&&previous.frequency!==patch.frequency)patch.weekdays=[];
  const month=/(?:连续|计划|准备|未来|接下来)?([一二两三四五六\d]+)个?月(?!卡)/.exec(text);
  const span=/(?:连续|未来|接下来|周期为?)(\d+)天/.exec(text);
  if(!date&&/下个月|下月(?!卡)/.test(text)){
    const first=new Date(today.slice(0,7)+'-01T00:00:00Z');
    first.setUTCMonth(first.getUTCMonth()+1);
    patch.start=first.toISOString().slice(0,10);
    first.setUTCMonth(first.getUTCMonth()+1,0);
    if(!patch.weeks)Object.assign(patch,{days:first.getUTCDate(),weeks:4,monthApproximation:false});
  }else if(!date&&month&&number(month[1])&&number(month[1])<=3&&!patch.weeks){
    patch.days=30*number(month[1]);patch.weeks=Math.floor(patch.days/7);
    patch.monthApproximation=true;
  }
  if(span)Object.assign(patch,{days:Number(span[1]),weeks:Math.floor(Number(span[1])/7)||null,monthApproximation:false});
  const duration=/(?:^|[,。]|每次(?:停留|待|坐|使用|学习)?|一次(?:停留|待|坐|使用)?|每次大概)(\d+(?:\.\d+)?|[一二两三四五六])(?:个)?(小时|分钟)(?!卡|券|套餐)/.exec(text);
  if(duration){const amount=Number(duration[1])||number(duration[1]);if(amount)patch.minutes=Math.round(amount*(duration[2]==='小时'?60:1));}
  const arrival=C.parseArrivalQuestion(text,previous.arrivals??{});
  if(arrival)patch.arrivals=(arrival.workdays||arrival.weekends)&&previous.arrivals?.time?
    {workdays:arrival.workdays??previous.arrivals.time,weekends:arrival.weekends??previous.arrivals.time}:arrival;
  const examples=C.arrivalExamples(text,previous.arrivals??{});
  if(!arrival&&examples.length>1)patch.arrivalExamples=examples;
  else if(arrival)patch.arrivalExamples=null;
  const budget=/(?:预算(?:控制在|只有|最多|上限是|上限为|改成|改为|为|是)?|不超过|最多花|最多支出|控制在)(?:¥|￥)?(\d+(?:\.\d{1,2})?)(?:元|块|以内|以下|(?=[,;。!?]|$))/.exec(text);
  if(budget&&cents(budget[1])!==null)patch.budgetCents=cents(budget[1]);
  if(/取消预算|不限预算|没有预算限制|预算(?:取消|不用考虑|不限|不限制)/.test(text))patch.budgetCents=null;
  const price=/(?:单次(?:消费|付款|价格|收费|付费)?|按次(?:消费|付款|收费)?|散客价)(?:是|为|每次|[:：])?(?:¥|￥)?(\d+(?:\.\d{1,2})?)(?:元|块)/.exec(text);
  if(price&&cents(price[1])!==null&&!/单次.{0,8}(?:多少钱|多少元|是否)/.test(text))patch.singlePriceCents=cents(price[1]);
  if(/不考虑单次|没有单次消费|不能按次|不能单买|没有单次|不支持单次/.test(text)){patch.singlePriceCents=null;patch.singleUnavailable=true;}
  if(/(?:不允许|不能|不想|不要)(?:混合|组合|搭配)购买|只买一种套餐/.test(text))patch.allowMix=false;
  else if(/允许(?:混合|组合|搭配)|可以(?:混合|组合|搭配)|(?:混合|组合|搭配)购买都行|允许一起用/.test(text))patch.allowMix=true;
  if(/已有权益|已有卡|卡包|剩余权益|已经有.*卡|之前买过/.test(text))patch.wantsExisting=true;
  const existing=/(?:已有|还剩|剩余|手里还有)(\d+|[一二两三四五六七八九十])次(?:可用)?(?:权益|卡|券)/.exec(text);
  if(existing&&number(existing[1])!==null){patch.existingVisits=number(existing[1]);patch.wantsExisting=true;}
  if(/不考虑已有|不用已有|不使用卡包/.test(text)){patch.wantsExisting=false;patch.existingVisits=0;patch.walletIds=[];}
  return patch;
}

function validatePatch(patch){
  if(!patch||typeof patch!=='object'||Array.isArray(patch))return {};
  const allowed={};
  for(const [key,value] of Object.entries(patch)){
    const max={visits:84,weeks:12,frequency:7,days:84,minutes:1440,existingVisits:84}[key];
    if(max!==undefined&&(value===null||Number.isInteger(value)&&value>=(key==='existingVisits'?0:1)&&value<=max))allowed[key]=value;
    if(['budgetCents','singlePriceCents'].includes(key)&&(value===null||Number.isSafeInteger(value)&&value>=0&&value<=100000000))allowed[key]=value;
    if(['allowMix','wantsExisting','monthApproximation','planConflict','singleUnavailable'].includes(key)&&(value===null||typeof value==='boolean'))allowed[key]=value;
    if(key==='start'&&(value===null||isoDay(value)))allowed.start=value;
    if(key==='weekdays'&&Array.isArray(value)&&value.every(v=>Number.isInteger(v)&&v>=0&&v<=6))allowed.weekdays=[...new Set(value)];
    if(key==='arrivals'&&(value===null||C.arrivalCandidate(value)))allowed.arrivals=value===null?null:C.arrivalCandidate(value);
    if(key==='arrivalExamples'&&(value===null||Array.isArray(value)&&value.length<=4))allowed.arrivalExamples=value;
    if(key==='walletIds'&&Array.isArray(value)&&value.length<=8&&value.every(v=>typeof v==='string'&&v.length<=64))allowed.walletIds=[...new Set(value)];
    if(key==='visitRange'&&(value===null||Array.isArray(value)&&value.length===2&&value.every(v=>Number.isInteger(v)&&v>=1&&v<=84)&&value[0]<=value[1]))allowed.visitRange=value;
  }
  return allowed;
}

function buildProfile(goal,offers,today,variant={}){
  const g={...goal,...variant};
  const assumptions=[];
  if(g.planConflict)return {question:{key:'quantity',text:'这几个数字对不上。你一共打算去多少次？直接告诉我总次数就行。'}};
  const visitCount=g.visits??(g.frequency&&g.weeks?g.frequency*g.weeks:null);
  if(!visitCount&&g.frequency)return {question:{key:'quantity',text:'每周去 '+g.frequency+' 次，打算持续几周？也可以直接告诉我总次数。'}};
  if(!visitCount)return {question:{key:'quantity',text:'你预计去多少次？可以告诉我每周几次、连续几周，或直接给出总次数。'}};
  if(g.inferredWeeks)assumptions.push('按每周 '+g.frequency+' 次推算，需要 '+g.weeks+' 周。');
  const start=g.start??today;
  if(!g.start)assumptions.push('开始日按今天 '+start+' 试算');
  let days=g.days??(g.weeks?g.weeks*7:null);
  if(!days){days=Math.max(visitCount,30);assumptions.push('使用周期未明确，暂按 '+days+' 天安排');}
  const mode=offers.some(offer=>offer.type==='hours'||offer.type==='period'||offer.window==='split'||offer.visitMax||/自习|健身/.test(offer.name))||g.minutes||g.arrivals?'study':'coffee';
  const weeks=Math.ceil(days/7);
  const minutes=g.minutes??120;
  if(mode==='study'&&!g.minutes)assumptions.push('每次停留暂按120分钟');
  const arrivals=g.arrivals??{time:'19:00'};
  if(!g.arrivals&&offers.some(o=>o.window==='restricted'||o.windows))assumptions.push('到访时刻暂按19:00示例');
  let selected=g.weekdays?.length?g.weekdays:null;
  if(!selected&&g.frequency){selected=preferredDays.slice(0,g.frequency);assumptions.push('每周到访星期暂按 '+selected.map(v=>'周'+'日一二三四五六'[v]).join('、')+' 分布');}
  let offsets=[];
  if(selected){
    const first=Date.parse(start+'T00:00:00Z');
    offsets=Array.from({length:days},(_,index)=>index).filter(offset=>selected.includes(new Date(first+offset*dayMs).getUTCDay())).slice(0,visitCount);
    if(offsets.length<visitCount)return {question:{key:'calendar',text:'指定星期与周期只能容纳 '+offsets.length+' 个到访日，请调整日期或次数。'}};
  }else{
    if(days<visitCount)return {question:{key:'calendar',text:'计划次数多于天数，请确认同一天是否多次消费，或增加计划周期。'}};
    offsets=Array.from({length:visitCount},(_,i)=>Math.floor(i*days/visitCount));
    assumptions.push('未指定具体日期，暂将到访均匀分布在计划周期内');
  }
  if(g.monthApproximation)assumptions.push('自然语言的“月”暂按30天建模');
  const profile=mode==='study'?C.makeProfile({start,weeks,minutes,frequency:g.frequency??1,weekdays:selected??[],time:arrivals.time,
    arrivals,visitOffsets:offsets,sameProduct:true},'study'):C.makeProfile({start,count:visitCount,gap:1,visitOffsets:offsets,time:arrivals.time},'coffee');
  return {profile,assumptions,days};
}

function applyReply(raw,reply){
  if(!reply?.fields)return raw;
  const fields=reply.fields;
  return {...raw,
    ...(fields.purchaseLimit!==undefined?{limit:fields.purchaseLimit==='unlimited'?'0':String(fields.purchaseLimit)}:{}),
    ...(fields.stackingAllowed!==undefined?{stackingBlocked:fields.stackingAllowed===false}:{}),
    ...(fields.priceCents!==undefined?{price:String(fields.priceCents/100)}:{}),
    ...(fields.durationDays?{validity:'relative',days:String(fields.durationDays)}:{}),
    ...(fields.activationAnchor==='first_visit'&&!fields.durationDays&&raw.days?{validity:'relative'}:{}),
    ...(fields.schedule??{}),
  };
}

function packageOffers(session,images,goal,merchant){
  const projected=comparisonImages(images,session.recognition);
  const byId=new Map(projected.map(i=>[i.id,i]));
  const unavailable=[];
  const offers=[];
  for(const group of session.recognition?.groups??[]){
    if(session.selectedGroupId && session.selectedGroupId!==group.id)continue;
    const members=group.imageIds.map(id=>byId.get(id)).filter(Boolean);
    const draft=C.draft(members);
    const savedReply=merchant[group.id];
    const reply=savedReply?.imageIds?.slice().sort().join(':')===group.imageIds.slice().sort().join(':')?savedReply:undefined;
    const raw=applyReply({...draft.values,name:draft.values.name||group.name},reply);
    const blockers=group.blockedFields.filter(field=>!Object.hasOwn(group.confirmedFields??{},field)&&
      !((field==='purchaseLimit'||field==='stackingAllowed')&&Object.hasOwn(reply?.fields??{},field))&&
      !(field==='price'&&reply?.fields?.priceCents!==undefined)&&!(field==='schedule'&&reply?.fields?.schedule));
    if(blockers.some(field=>['price','total','unit','planType','schedule'].includes(field))){
      unavailable.push({id:group.id,name:group.name,reason:'关键识别字段待核实',fields:blockers});continue;
    }
    try{
      const limit=goal.purchaseCaps?.[group.id];
      const known=raw.limit===''||raw.limit==null?null:Number(raw.limit);
      const assumed=Number.isInteger(limit)&&limit>0;
      if(assumed&&(known===null||known===0||known>limit))raw.limit=String(limit);
      if(raw.type==='hours'&&!raw.billing)raw.billing='1';
      if(raw.type==='hours'&&raw.units&&!raw.minimum)raw.minimum='0';
      const stacking=reply?.fields?.stackingAllowed??(group.confirmedFields?.stackingAllowed==='yes'?true:group.confirmedFields?.stackingAllowed==='no'?false:
        group.facts?.some(f=>f.field==='stackingAllowed'&&f.value==='yes')?true:null);
      raw.purchaseAssumed=assumed&&(known!==Number(raw.limit)||stacking===null);
      raw.restrictionsPending=Boolean(draft.candidates.unmodeled?.length||C.activeIssues(group).length);
      raw.purchaseDaysConflict=!raw.purchaseDays&&new Set((draft.candidates.purchaseDays??[]).map(c=>c.value)).size>1;
      const option=C.makeOffer(raw);
      const notes=[];
      if(group.grouping!=='user_confirmed'&&group.imageIds.length>1)notes.push('截图归属待用户确认');
      if(reply?.fields&&Object.keys(reply.fields).length)notes.push('按本次关联商家的明确回复试算，保留原始条款');
      if(option.type==='hours'&&!draft.values.billing)notes.push('小时卡扣减步长尚待核实，按分钟试算');
      if(option.type==='period'&&raw.validity==='relative'&&!reply?.fields?.activationAnchor&&!group.confirmedFields?.expiryDays)notes.push('连续使用期起算点尚需核实');
      const dailyLimits=[...new Set((group.facts??[]).filter(f=>f.field==='dailyPurchaseLimit').map(f=>Number(f.value)).filter(n=>Number.isInteger(n)&&n>0))];
      const dailyLimit=Number(group.confirmedFields?.dailyPurchaseLimit)|| (dailyLimits.length===1?dailyLimits[0]:null);
      if(dailyLimit)notes.push('当前一次性购入最多按每人每日 '+dailyLimit+' 份核算');
      offers.push({...option,id:group.id,shortName:C.packageSummary(members).shortName||group.name,
        notes,source:'screenshot',groupId:group.id,dailyLimit,stackingUnknown:stacking===null&&option.type!=='period',
        limitConfirmedByMerchant:reply?.fields?.purchaseLimit!==undefined});
    }catch(error){unavailable.push({id:group.id,name:group.name,reason:error.message});}
  }
  if(goal.singlePriceCents!=null){
    offers.push({...C.makeOffer({name:'单次消费',type:'single',price:String(goal.singlePriceCents/100),limit:'0',validity:'unlimited',window:'all'}),
      id:'single-pay',source:'user',notes:['单次报价来自用户提供；按可在相同时段购买和使用的条件试算']});
  }
  return {offers,unavailable};
}

function parseMerchantReply(text,group,offer,otherGroups=[]){
  const cleaned=String(text??'').normalize('NFKC').replace(/[^\S\n]+/g,'');
  const fields={};const claims=[];
  const put=(key,value,quote)=>{if(Object.hasOwn(fields,key)&&JSON.stringify(fields[key])!==JSON.stringify(value))return false;
    fields[key]=value;claims.push({field:key,value,quote});return true;};
  const clauses=[...cleaned.matchAll(/([^。；;!！?？\n]+)([。；;!！?？\n]|$)/g)].filter(match=>!/[?？]/.test(match[2])).map(match=>match[1]);
  const wrongScope=otherGroups.some(g=>g.id!==group.id&&g.name&&cleaned.includes(g.name)&&!cleaned.includes(group.name));
  if(wrongScope)return {fields:{},claims:[],status:'needs_review',reason:'回复可能指向另一套餐，请确认适用对象。'};
  let conflict=false;
  for(const clause of clauses){
    if(/是否|能不能|可不可以|不确定|可能|应该|大概|请问|吗$|还是|不是限购|以前|此前/.test(clause))continue;
    const limit=/(?:每个人|每人|每个账号|每个用户|一人|一个账号)(?:最多购买|最多买|限购|只能购买|只能买|仅限购买|仅限|只限|只可购买)(\d+|[一二两三四五六七八九十])(?:张|份)/.exec(clause)
      ||/^(?:限购|最多购买|只能购买)(\d+|[一二两三四五六七八九十])(?:张|份)/.exec(clause);
    if(limit){const value=number(limit[1]);if(value>0)conflict||=!put('purchaseLimit',value,limit[0]);}
    if(/每人不限购|每个账号不限购|不限购买次数/.test(clause))conflict||=!put('purchaseLimit','unlimited',clause);
    if(/(?:同款|多张|多份|两张|套餐)(?:卡)?(?:不能|不可|不得|不允许|不支持)(?:叠加|合用|合并)使用|不能叠加使用|不可合用/.test(clause))conflict||=!put('stackingAllowed',false,clause);
    if(/(?:多张|多份|两张|同款).{0,10}(?:可以|允许|支持)(?:叠加|合用|合并)使用|可以叠加使用|允许合用/.test(clause))conflict||=!put('stackingAllowed',true,clause);
    const duration=/(?:首次)?(?:核销|验券|激活|开卡|首次到店|第一次到店)(?:后|日起|之日起)(?:连续)?(\d+)天(?:内有效|内可用|有效|使用)/.exec(clause);
    if(duration&&Number(duration[1])>0)conflict||=!put('durationDays',Number(duration[1]),duration[0]);
    if(/(?:从|自)(?:第一次到店|首次到店|首次核销|第一次核销)(?:开始|起)(?:计算|算起|计时)?/.test(clause))conflict||=!put('activationAnchor','first_visit',clause);
    const price=/(?:当前售价|实际套餐价|活动价|现价|套餐售价)[:：]?¥?(\d+(?:\.\d{1,2})?)(?:元|$|,|，)/.exec(clause);
    if(price&&cents(price[1])!==null)conflict||=!put('priceCents',cents(price[1]),price[0]);
    const spans=C.scheduleSpans(clause,true);
    const work=spans.find(span=>span.scope==='workdays'),weekend=spans.find(span=>span.scope==='weekends');
    if(work&&weekend)conflict||=!put('schedule',{window:'split',workdayOpens:work.opens,workdayCloses:work.closes,weekendOpens:weekend.opens,weekendCloses:weekend.closes},clause);
    else if(spans.length===1&&spans[0].scope==='all')conflict||=!put('schedule',{window:'restricted',weekdays:'all',opens:spans[0].opens,closes:spans[0].closes},clause);
  }
  if(conflict)return {fields:{},claims,status:'needs_review',reason:'回复中出现相互冲突的条件，需人工核实。'};
  if(!Object.keys(fields).length)return {fields:{},claims,status:'needs_review',reason:'没有找到足以改变套餐约束的明确陈述。'};
  return {fields,claims,status:'applied',reason:'已按当前套餐的明确商家回复更新试算条件。'};
}

function existingOffer(card){
  if(!card||card.archived||['expired','closed','not_started'].includes(card.status)||card.pendingCount>0)return null;
  const remaining=card.remaining?.visits;
  if(!Number.isSafeInteger(remaining)||remaining<=0)return null;
  const end=card.deadline?.endDate;
  const raw={name:card.name+'（已有权益）',type:'visits',price:'0',units:String(remaining),limit:'1',
    validity:end?'fixed':'',until:end??'',from:card.activationDate??'',window:''};
  return {...C.makeOffer(raw),id:'wallet:'+card.id,existing:true,notes:['已有权益由用户选择为同一服务，时段及适用范围仍按原卡条款核实']};
}

function createDecisionAgent({getImages,getWallet,clock=()=>new Date(),modelGateway=null}){
  const empty=()=>({version:1,goal:{},merchant:{},replyHistory:[],history:[],steps:[],result:null,status:'ask'});
  function taskOffers(session,goal,merchant,steps){
    const images=getImages(session.images);
    const {offers,unavailable}=packageOffers(session,images,goal,merchant);
    steps.push({tool:'read_packages',detail:'读取 '+offers.length+' 个有明确报价与类型的购买选项；'+unavailable.length+' 个暂未进入计算。'});
    const walletChoices=[];
    if(goal.wantsExisting||goal.walletIds?.length){
      const cards=getWallet?.()??[];
      for(const card of cards){
        const option=existingOffer(card);
        if(!option)continue;
        walletChoices.push({id:card.id,name:card.name,remaining:card.remaining.visits,endDate:card.deadline?.endDate??null});
        if(goal.walletIds?.includes(card.id))offers.push(option);
      }
      if(goal.existingVisits>0&&!goal.walletIds?.length)offers.push({...C.makeOffer({name:'用户提供的已有权益',type:'visits',price:'0',
        units:String(goal.existingVisits),limit:'1',validity:'',window:''}),id:'user-existing',existing:true,notes:['用户说明已有次数；适用门店、有效期及剩余权益待核实']});
      steps.push({tool:'read_wallet',detail:'查询 '+walletChoices.length+' 张可供用户选择的次数卡；只使用本任务明确选中的卡。'});
    }
    return {offers,unavailable,walletChoices};
  }
  function evaluate(session,task,reason){
    const today=dateFormat.format(clock());
    const goal=task.goal;
    const steps=[];
    const questions=[];
    const assumptions=[];
    const previous=point(task.result?.base);
    const {offers,unavailable,walletChoices}=taskOffers(session,goal,task.merchant,steps);
    const built=buildProfile(goal,offers,today);
    let result=null;
    if(built.question){
      questions.push(built.question);

    }else if(!offers.length){
      const detail=unavailable.map(item=>{
        const fields=(item.fields??[]).map(field=>fieldLabels[field]??field);
        return item.name+'（'+(fields.length?fields.join('、'):item.reason)+'）';
      }).join('；');
      questions.push({key:'materials',text:detail
        ? '有 '+unavailable.length+' 个套餐暂时不能计算：'+detail+'。请核对以上字段，或补充截图。'
        : '当前没有可计算的明确套餐，请先核对报价、权益类型及关键条款。'});
      steps.push({tool:'wait_evidence',detail:questions[0].text});
    }else{
      assumptions.push(...built.assumptions);
      const run=(variantOffers=offers,profile=built.profile,mix=goal.allowMix===true)=>optimizeOffers(variantOffers,profile,{
        budgetCents:goal.budgetCents??null,allowMix:mix,
      });
      const base=run();
      if(offers.some(o=>o.purchaseDays&&!o.validity))assumptions.push('暂按计划开始当天买卡，购后有效期从这天算起。');
      const warnings=[];
      let pendingValidity=false;
      for(const item of base.best?.items??[]){
        const group=session.recognition?.groups.find(g=>g.id===item.id);
        if(!group)continue;
        const conflict=C.activeIssues(group).find(i=>i.kind==='conflict'&&i.field==='purchaseValidityDays');
        if(conflict){
          const days=[...new Set(group.facts.filter(f=>f.field==='purchaseValidityDays').map(f=>Number(f.value)).filter(n=>Number.isInteger(n)&&n>0))];
          const last=base.best.visitPlan.filter(v=>v.optionId===item.id&&v.date).map(v=>Date.parse(v.date+'T00:00:00Z')/dayMs).sort((a,b)=>a-b).at(-1);
          if(days.length>1&&last!=null&&built.profile.start!=null&&last-built.profile.start>=Math.min(...days)){
            pendingValidity=true;
            warnings.push(item.name.split(/[〖【]/)[0]+'的截图里分别写了 '+days.join(' 天、')+' 天。按 '+Math.min(...days)+' 天算，最后几次可能用不了。下单前请确认这张卡能用到哪天。');
          }
        }
        const terms=group.facts.filter(f=>f.field==='refund').map(f=>String(f.value||f.quote).normalize('NFKC').replace(/\s/g,''));
        const blocked=terms.find(t=>/(验券|核销|使用|激活)后(?:不支持退|不可退|不能退)/.test(t));
        const fee=terms.map(t=>/未消费金额(?:的)?(\d+(?:\.\d+)?%)的?手续费/.exec(t)).find(Boolean);
        const name=item.name.split(/[〖【]/)[0];
        if(blocked&&terms.some(t=>/部分未使用可退|部分可退/.test(t)))
          warnings.push(name+'的截图同时写了“验券后不可退”和“部分未使用可退”。买前请确认用过一次后还能不能退。');
        else if(blocked)warnings.push(name+'的页面写着“'+blocked.slice(0,80)+'”。');
        else if(fee&&Number.parseFloat(fee[1])>0)warnings.push(name+'退款可能要扣未消费金额的 '+fee[1]+' 作为手续费。');
        else if(terms.some(t=>/不可退|不能退|概不退|不支持退/.test(t)))warnings.push(name+'有退款限制，购买前请核对退款条件。');
      }
      steps.push({tool:'optimize',detail:'对 '+base.visits+' 次到访搜索了 '+base.states+' 个购买组合，并为每次到访匹配可用权益。'});
      const next=planNext({offers,goal,base,profile:built.profile,walletChoices,deferred:task.deferred,
        profileFor:variant=>buildProfile(goal,offers,today,variant).profile});
      steps.push(...next.steps);
      if(next.question?.scenarioLabel){
        next.question.uncertainValidity=next.question.impact.items.some(item=>{
          const group=session.recognition?.groups.find(g=>g.id===item.id);
          return group&&C.activeIssues(group).some(i=>i.kind==='conflict'&&i.field==='purchaseValidityDays');
        });
      }
      if(next.question)questions.push(next.question);
      const scenarios=next.scenarios;
      if(goal.arrivalExamples?.length>1){
        for(const example of goal.arrivalExamples.slice(0,3)){
          const alternate=buildProfile(goal,offers,today,{arrivals:example.plan});
          if(alternate.profile)scenarios.push({key:'arrival:'+example.label,label:example.label+'示例',result:run(offers,alternate.profile)});
        }
      }
      if(goal.visitRange&&goal.visitRange[0]!==goal.visitRange[1]){
        for(const count of new Set([goal.visitRange[0],Math.floor((goal.visitRange[0]+goal.visitRange[1])/2)])){
          const offsets=C.calendarOffsets(built.profile);
          const visitOffsets=Array.from({length:count},(_,i)=>offsets[Math.floor(i*offsets.length/count)]);
          scenarios.push({key:'usage:'+count,label:'实际使用 '+count+' 次情景',result:run(offers,{...built.profile,visitOffsets})});
        }
        assumptions.push('消费次数存在范围，主方案按'+goal.visitRange[1]+'次覆盖目标，另列较少使用的情景');
      }
      if(!questions.length&&!base.feasible&&goal.singlePriceCents==null&&!goal.singleUnavailable&&goal.budgetCents!==0){
        questions.push({key:'single',text:goal.allowMix===false?'如果全部按次付费，单次多少钱？':'剩下的次数可以单独付费吗？如果可以，单次多少钱？'});
      }
      if(unavailable.length)assumptions.push('有 '+unavailable.length+' 个套餐关键字段仍待核实，未参加当前优化');
      if(session.recognition?.unmatched?.length)assumptions.push('部分截图归属待核对，尚未纳入优化');
      if(scenarios.length)steps.push({tool:'simulate',detail:'额外试算 '+scenarios.length+' 种条件，选择可能改变当前购买方案的疑点。'});
      steps.push({tool:'verify',detail:base.truncated?'搜索达到上限；展示已验证候选，尚不能证明全局最优。':'已核对匹配去重、使用日期时段、数量限制、预算及总支出。'});
      const value=assessValue(offers,built.profile,goal,base,scenarios);
      result={base,value,scenarios,warnings,pendingValidity,assumptions,unavailable,walletChoices,profile:built.profile,offers:offers.map(o=>({id:o.id,name:o.name,price:o.price,type:o.type})),
        conditional:Boolean(assumptions.length||questions.length||base.truncated||base.best?.notes.length)};
      if(value){
        value.summary=assessment({result,goal});
        value.details=assessment({result,goal},true);
      }
    }
    if(result&&!questions.length&&C.topUp({goal,result}))questions.push({key:'single',text:'如果能按次付费，单次多少钱？'});
    const deferred=task.deferred??[];
    for(let i=questions.length-1;i>=0;i--)if(deferred.includes(questions[i].key)){
      if(result)result.assumptions.push('暂未确认，按当前条件估算。'+questions[i].text);
      questions.splice(i,1);
    }
    if(result&&deferred.length)result.conditional=true;
    if(questions.length)steps.push({tool:'ask_user',detail:questions[0].text});
    else if(result)steps.push({tool:'finish',detail:result.base.feasible?'已获得当前条件下可执行候选。':'当前预算和条件内无法完全覆盖需求。'});
    const current=point(result?.base);
    const history=[...(task.history??[])];
    if(!history.length||changes(task.result?.base,result?.base)||reason.startsWith('商家回复'))history.push({at:clock().toISOString(),reason,previous,current});
    return {...task,policyVersion:3,version:(task.version??0)+1,steps,questions:questions.slice(0,4),result,
      status:questions.length?'awaiting_information':result?.base?.feasible?(result.conditional?'conditional':'complete'):'no_full_coverage',
      history:history.slice(-40),updatedAt:clock().toISOString()};
  }
  async function update(session,{question='',patch={},useDeepSeek=false}={},resolved){
    const task=session.decisionTask??empty();
    const parsed=resolved??parseGoal(question,task.goal,dateFormat.format(clock()));
    let modelStep=null;
    if(useDeepSeek&&question&&!Object.keys(patch).length){
      const turn=await route(question,task,parsed,true,modelGateway);
      if(turn.provider==='deepseek'&&turn.patch&&!turn.previewOnly){
        Object.assign(parsed,turn.patch);
        modelStep={tool:'interpret_goal',detail:'已根据本次输入核对模型提取的消费条件。'};
      }
    }
    const explicit=validatePatch(patch);
    const invalid=Object.keys(patch).filter(key=>patch[key]!==undefined&&!Object.hasOwn(explicit,key));
    if(invalid.length)throw Error('消费计划包含无效输入，请检查：'+invalid.join('、'));
    if(Object.hasOwn(explicit,'visits')&&!Object.hasOwn(explicit,'visitRange')&&!parsed.visitRange)explicit.visitRange=null;
    const goal=language.reconcile(task.goal,{...validatePatch(parsed),...explicit});
    if(/^(?:总共|一共)(?:去)?[一二两三四五六七八九十\d]+次[。！!]?$/.test(question)&&goal.visits&&goal.frequency&&goal.weeks&&!goal.inferredWeeks&&goal.frequency*goal.weeks!==goal.visits)
      goal.frequency=null;
    if(explicit.singlePriceCents!=null||parsed.singlePriceCents!=null)goal.singleUnavailable=false;
    if(explicit.visits!=null&&!parsed.planConflict){
      goal.planConflict=false;
    }
    const conflict=language.checkSchedule(goal);
    if(conflict)throw Object.assign(Error(conflict),{planInput:true});
    if(explicit.wantsExisting===false||parsed.wantsExisting===false){
      goal.walletIds=[];goal.existingVisits=0;
    }
    if(question){
      const packageList=packageOffers(session,getImages(session.images),goal,task.merchant).offers.filter(o=>o.groupId);
      const limits=C.parsePurchaseLimits(question,packageList.map(o=>({...o,images:[{id:o.groupId}]})));
      if(Object.keys(limits.limits).length)goal.purchaseCaps={...(goal.purchaseCaps??{}),...limits.limits};
    }
    const deferred=(task.deferred??[]).filter(k=>!({arrival:goal.arrivals,minutes:goal.minutes,single:goal.singlePriceCents!=null,mix:goal.allowMix!=null,weekdays:goal.weekdays?.length,quantity:goal.visits})[k]);
    const result=evaluate(session,{...task,deferred,goal,lastQuestion:question||task.lastQuestion},question?'用户补充：'+question:'用户更新消费计划');
    if(modelStep)result.steps.unshift(modelStep);
    return result;
  }
  function replan(session,reason='套餐识别结果已更新'){
    return session.decisionTask?evaluate(session,session.decisionTask,reason):null;
  }
  function reply(session,{groupId,text,evidence=[],requestId}){
    const task=session.decisionTask??empty();
    if(requestId&&task.replyHistory.some(item=>item.requestId===requestId))return task;
    const group=session.recognition?.groups.find(g=>g.id===groupId);
    if(!group)throw new Error('请指定商家回复对应的套餐。');
    const packageList=packageOffers(session,getImages(session.images),task.goal,task.merchant).offers;
    const parsed=parseMerchantReply(text,group,packageList.find(o=>o.id===groupId),session.recognition.groups);
    const merchant={...task.merchant};
    const saved=merchant[groupId];
    const prior=saved?.imageIds?.slice().sort().join(':')===group.imageIds.slice().sort().join(':')?saved.fields??{}:{};
    const conflict=Object.entries(parsed.fields).some(([key,value])=>Object.hasOwn(prior,key)&&JSON.stringify(prior[key])!==JSON.stringify(value));
    if(conflict&&!/更正|说错|以.*为准|现在确认/.test(text)){
      parsed.status='needs_review';parsed.reason='新的回复与已采用的商家条件不一致，请确认适用版本或明确更正。';parsed.fields={};
    }
    const event={requestId:requestId??null,groupId,text,evidence,at:clock().toISOString(),status:parsed.status,claims:parsed.claims,reason:parsed.reason};
    if(parsed.status==='applied')merchant[groupId]={imageIds:[...group.imageIds],fields:{...prior,...parsed.fields},evidence:[...(merchant[groupId]?.evidence??[]),event]};
    const updated=evaluate(session,{...task,merchant,replyHistory:[...task.replyHistory,event].slice(-40)},'商家回复：'+group.name+' · '+parsed.reason);
    if(parsed.status==='needs_review'){
      updated.steps.push({tool:'wait_evidence',detail:parsed.reason});
      updated.questions=[{key:'merchant:'+groupId,text:parsed.reason+' 请补充该商品明确的商家答复。'},...(updated.questions??[])].slice(0,4);
      updated.status='awaiting_information';
      if(updated.result)updated.result.conditional=true;
    }
    else updated.steps.unshift({tool:'update_constraints',detail:'关联 '+group.name+' 的商家回复，更新 '+Object.keys(parsed.fields).length+' 项约束后重算。'});
    return updated;
  }
  async function decide(session,question,useDeepSeek){
    const task=session.decisionTask??empty();
    const pending=task.questions?.[0];
    const short=question.trim().replace(/[。！!]+$/,'');
    const query=language.normalize(short);
    const aboutValue=/回本|几次.*(?:省|划算|合算|值)|值得(?:买|办|预付)|要不要(?:买|办)|有必要(?:买|办)|使用率|会浪费|不办卡|办卡划算/.test(query);
    const range=/(\d+)(?:到|至|~|[-–—])(\d+)次(?!卡|券|套餐)/.exec(query);
    if(range&&(!Number(range[1])||Number(range[2])<Number(range[1])||Number(range[2])>84))
      return {turn:{clarify:'请从小到大告诉我次数范围，例如“10 到 15 次”，最多 84 次。原计划已保留。'}};
    if(aboutValue&&!/(?:去|到访|预算|每次)[零一二两三四五六七八九十\d]+(?:次(?!卡)|元|块|小时)|每周|改成/.test(query)&&!range){
      const filter=query.replace(/([一二两三四五六七八九十]+)次卡/g,(_,n)=>language.decimal(n)+'次卡').match(/\d+次卡|月卡|年卡|季卡|周卡|小时卡/)?.[0];
      const {singlePriceCents}=parseGoal(query,task.goal);
      const priceFollowUp=singlePriceCents==null&&task.goal.singlePriceCents==null&&!task.goal.singleUnavailable?
        {suffix:filter||!task.result?'，'+(filter??'')+'几次回本':''}:undefined;
      if(!task.result){
        const {offers}=packageOffers(session,getImages(session.images),task.goal,task.merchant);
        return {turn:{provider:'local',priceFollowUp,valueAnswer:withoutPlan(offers,singlePriceCents??task.goal.singlePriceCents,filter)}};
      }
      const fresh=singlePriceCents!=null?evaluate(session,{...task,goal:{...task.goal,singlePriceCents,singleUnavailable:false}},'按给定单价试算'):
        task.result.value?task:evaluate(session,task,'按现有计划比较预付费用');
      const rows=assessment(fresh,true,filter);
      if(singlePriceCents!=null&&rows.length)rows.push('本次按你给出的单价试算，原计划没有改动。');
      return {turn:{provider:'local',priceFollowUp:fresh.result?.value?.existing?undefined:priceFollowUp,valueAnswer:rows.join('\n')||'现有报价还不足以判断办卡是否划算，请先核对套餐和使用限制。'}};
    }
    const fewer=/^(?:那)?(?:我)?(?:如果|要是|假如)?(?:我)?(?:比原来)?少去([一二两三四五六七八九十\d]+)次(?:的话)?(?:呢|会怎样|怎么办)?[?]?$/.exec(query);
    if(fewer){
      if(task.goal.visitRange&&task.goal.visitRange[0]!==task.goal.visitRange[1])
        return {turn:{clarify:'当前计划是 '+task.goal.visitRange.join(' 到 ')+' 次。你想按多少次试算？可以说“如果只去8次呢”。'}};
      const delta=Number(/^\d+$/.test(fewer[1])?fewer[1]:language.decimal(fewer[1]));
      if(!task.goal.visits||!delta||delta>=task.goal.visits)return {turn:{clarify:'请直接告诉我想试算的总次数，原计划不会改动。'}};
      return decide(session,'如果只去'+(task.goal.visits-delta)+'次',false);
    }
    if(task.result&&/为什么|为啥|怎么不|不如|不选|不买|怎么样|合适吗|划算吗/.test(short)&&/次卡|月卡|季卡|年卡|周卡|小时卡|单次/.test(short)){
      const {offers}=packageOffers(session,getImages(session.images),task.goal,task.merchant);
      return {turn:inspectOption(short,offers,task.result)};
    }
    if(pending?.key==='single'&&/^(没有|不能|不可以|不支持|不行|只能买卡|没有单次票|没有单次)$/.test(short)){
      return {turn:{provider:'local'},decisionTask:await update(session,{question:'不考虑单次'})};
    }
    if(pending?.key.startsWith('limit:')&&pending.groupId&&pending.quantity&&
      /^(可以|允许|能|行|不能|不行|不允许|不可以)$/.test(short)){
      const quantity=/^不/.test(short)?1:pending.quantity;
      const goal={...task.goal,purchaseCaps:{...task.goal.purchaseCaps,[pending.groupId]:quantity}};
      return {turn:{provider:'local'},decisionTask:evaluate(session,{...task,goal},'按用户提供的购买条件重算')};
    }
    const {preview:hypothetical,input}=language.wording(question,task);
    const local=parseGoal(input,task.goal,dateFormat.format(clock()));
    const turn=await route(input,task,local,useDeepSeek===true,modelGateway,{preview:hypothetical});
    if(turn.defer&&hypothetical)return {turn:{clarify:'请告诉我想试算的次数、时间或预算。'}};
    if(turn.defer){
      if(['quantity','materials','calendar'].includes(turn.defer))return {turn:{clarify:'这项信息决定能否试算。你可以先看套餐条款，确定后再告诉我。'}};
      const deferred=[...new Set([...(task.deferred??[]),turn.defer])];
      return {turn,decisionTask:evaluate(session,{...task,deferred},'暂时跳过未确认条件')};
    }
    if(!turn.patch)return {turn};
    const valid=validatePatch(turn.patch);
    if(Object.keys(valid).length!==Object.keys(turn.patch).length)return {turn:{clarify:'输入超出了可试算范围，原计划没有改动。请核对次数、时长或金额。'}};
    let decisionTask;
    try{decisionTask=await update(session,{question:input,patch:valid},local);}
    catch(error){
      if(!error.planInput)throw error;
      return {turn:{clarify:error.message}};
    }
    if(hypothetical||turn.previewOnly){
      const {result,goal,questions}=decisionTask;
      return {turn:{provider:turn.provider,preview:{result,goal,questions}}};
    }
    if(turn.provider==='deepseek')decisionTask.steps.unshift({tool:'interpret_goal',detail:'已根据本次输入核对模型提取的消费条件。'});
    return {turn:{provider:turn.provider},decisionTask};
  }
  async function dialogue(session,question,useDeepSeek){
    const decision=await decide(session,question,useDeepSeek);
    const {turn,decisionTask}=decision;
    const target=turn.preview??decisionTask;
    if(useDeepSeek===true&&turn.provider==='deepseek'&&target?.result){
      const sentence=await compose(target,session.decisionTask,!!turn.preview,modelGateway);
      if(sentence)turn.sentence=sentence;
    }
    return decision;
  }
  return {update,replan,reply,dialogue};
}

module.exports={parseGoal,validatePatch,buildProfile,packageOffers,parseMerchantReply,point,better,changes,createDecisionAgent};
