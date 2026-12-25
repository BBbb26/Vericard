'use strict';

const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const C=require('../comparison');
const {getImages}=require('../server');
const project=require('../data/project.json');
const groups=['review-18','review-19'].map(id=>project.groups.find(g=>g.id===id));
const drafts=groups.map(group=>C.draft(getImages(new Set(group.imageIds))));
assert.equal(drafts[0].values.price,'229');
assert.equal(drafts[1].values.price,'359');
assert.deepEqual([...new Set(drafts[1].candidates.purchaseDays.map(c=>c.value))],['15','90']);
assert.equal(drafts[1].values.workdayOpens,'18:00');
const offers=drafts.map((draft,index)=>C.makeOffer({...draft.values,
  name:index?'晚自习月卡':'十次卡',
  limit:index?'1':'2',purchaseAssumed:true,
  purchaseDaysConflict:index===1,restrictionsPending:true,
}));
const profiles=[
  {id:'A',weeks:3,weekdays:[2,4,6],time:'19:00'},
  {id:'B',weeks:4,weekdays:[0,2,4,6],time:'19:00'},
  {id:'C',weeks:4,weekdays:[0,2,4,6],arrivals:{workdays:'14:00',weekends:'19:00'}},
];
const cases=profiles.map(profile=>{
  const plan=C.makeProfile({...profile,start:'2026-11-10',minutes:120,sameProduct:true},'study');
  const result=C.compare(offers,plan);
  return {id:profile.id,rows:result.rows.map(({name,cost,covered,missing,quantity,notes})=>({name,cost,covered,missing,quantity,notes}))};
});
assert.deepEqual(cases.map(c=>c.rows.map(row=>[row.cost,row.covered])),[
  [[22900,9],[35900,9]],[[45800,16],[35900,16]],[[45800,16],[35900,8]],
]);
fs.writeFileSync(path.join(__dirname,'main-case-results.json'),JSON.stringify({
  notes:'基于两组真实截图提取的价格及开放时段。覆盖计算采用条件性假设：允许买并合用两张十次卡，且有效期、预约、扣减规则和连续使用起算条件均满足。',
  cases,
},null,2));
console.log(cases.map(c=>[c.id,c.rows.map(row=>[row.name,row.cost,row.covered])]));
