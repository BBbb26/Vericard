'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const C=require('./comparison');
const {buildProfile}=require('./decision-agent');
const {optimizeOffers}=require('./purchase-optimizer');
const {assessValue,assessment,withoutPlan}=require('./agent/value');

const pack=(price,opts={})=>({...C.makeOffer({name:'10次卡',price:String(price),type:'visits',units:'10',window:'all',validity:'unlimited',limit:'1',...opts}),id:opts.name??'ten'});
const month=pack(359,{type:'period',name:'晚自习月卡'});
function check(n,rate,offers=[pack(229),month],extra={}){
  const list=offers.slice();
  if(rate!=null)list.push({...pack(rate,{type:'single',name:'按次',limit:'0'}),id:'single-pay'});
  const goal={visits:n,arrivals:{time:'19:00'},...extra};
  const {profile}=buildProfile(goal,list,'2026-12-20');
  const base=optimizeOffers(list,profile,goal);
  const value=assessValue(list,profile,goal,base,[]);
  const text=assessment({goal,result:{base,value}},true).join('\n');
  return {text,value,base};
}

test('unknown unit price uses exact cent boundary and conditional top-up only',()=>{
  const {value,text}=check(11,null);
  assert.equal(value.minimumRate,3264);
  assert.equal(value.supplement.gap,13000);
  assert.match(text,/低于 ¥130.00.*32.64/s);
  assert.equal(check(11,null,undefined,{allowMix:false}).value.supplement,undefined);
  assert.equal(check(11,null,undefined,{singleUnavailable:true}).value.minimumRate,undefined);
  assert.equal(check(10,null).value.minimumRate,2291);
});
test('strict savings treat equality as a reason to keep cash',()=>{
  const {text,base,value}=check(8,30,[pack(240)]);
  assert.equal(base.best.items[0].id,'single-pay');
  assert.equal(value.wait,true);
  assert.match(text,/同价.*先不办卡.*9 次/s);
  assert.equal(check(9,30,[pack(240)]).base.best.cost,24000);
  assert.match(check(10,30,[pack(300)]).text,/用满 10 次也只和按次付费同价/);
  assert.match(check(10,30,[pack(310)]).text,/用满 10 次也比按次付费贵/);
});
test('per-use comparison measures only the same service volume',()=>{
  const {text,base}=check(5,30);
  assert.equal(base.best.cost,15000);
  assert.match(text,/79.00.*先不办卡/);
  assert.match(check(8,30).text,/240.00.*11.00.*80%.*8 次/s);
  assert.match(check(15,30).text,/450.00.*91.00.*12 次/s);
  const limited=check(15,30,undefined,{budgetCents:22900});
  assert.match(limited.text,/还差 5 次/);
  assert.doesNotMatch(limited.text,/预计省|少花/);
});
test('zero rate, wallet and incomplete optimization do not give false savings',()=>{
  assert.match(check(10,0).text,/0 元/);
  const wallet={...pack(0),id:'owned',existing:true};
  assert.doesNotMatch(check(10,30,[wallet,month]).text,/至少用|预计省/);
  assert.equal(assessValue([],{}, {},{best:{},truncated:true},[]),null);
});
test('time windows and pack capacity constrain actual usage',()=>{
  const limited=pack(229,{window:'restricted',opens:'07:00',closes:'12:00'});
  const {value,text}=check(10,30,[limited]);
  assert.equal(value.cards[0].covered,0);
  assert.match(text,/能用 0 次/);
  const partial=check(8,null,[pack(229)]);
  assert.deepEqual(partial.value.usage,[{name:'10次卡',used:8,units:10,unused:2}]);
});
test('price-only comparison needs no guessed visit plan',()=>{
  const offers=[pack(229),month,pack(439,{name:'20次卡',units:'20'})];
  assert.match(withoutPlan(offers,3000,'月卡'),/12 次/);
  assert.doesNotMatch(withoutPlan(offers,3000,'月卡'),/10次卡/);
  assert.match(withoutPlan(offers,3000,'20次卡'),/15 次/);
  assert.match(withoutPlan(offers,null,'10次卡'),/还需要知道单次价格/);
});

