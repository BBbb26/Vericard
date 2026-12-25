'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const E=require('./extract');
const {buildPackageEvidence,migrateLegacyGroup}=require('./package-evidence');
const {extractPackage}=require('./ai-extract');

const screenshot=(id,texts)=>({id,ocr:{width:1000,height:2000,lines:texts.map((text,index)=>({
  id:index,text,box:{x:10,y:400+index*80,width:900,height:40}
}))}});
const facts=texts=>E.extract(screenshot('original',texts));

test('generic purchase validity, explicit first redemption and continuous use are independent fields',()=>{
  const evidence=buildPackageEvidence(facts([
    '购买后15天内有效','购买后90天内有效','购买后30天内首次核销',
    '首次核销后60天有效','连续30天使用','购买截止：2026-12-31',
    '首次核销截止：2027-01-30',
  ]));
  assert.equal(evidence.fields.purchaseValidityDays.state,'conflicting');
  assert.deepEqual(evidence.fields.purchaseValidityDays.candidates.map(c=>c.value),['15','90']);
  assert.equal(evidence.fields.activationDeadlineDays.candidates[0].value,'30');
  assert.equal(evidence.fields.useDurationDays.candidates[0].value,'60');
  assert.equal(evidence.fields.continuousDays.candidates[0].value,'30');
  assert.equal(evidence.fields.purchaseDeadline.candidates[0].value,'2026-12-31');
  assert.equal(evidence.fields.activationDeadlineDate.candidates[0].value,'2027-01-30');
});

test('purchase limits, daily limits, per-redemption limits and same-package stacking are separate',()=>{
  const f=facts(['每次消费限用1张','每人每天最多购买3张美团券','可与其他优惠同享']);
  const evidence=buildPackageEvidence(f);
  assert.equal(evidence.fields.perUseVoucherLimit.candidates[0].value,'1');
  assert.equal(evidence.fields.dailyPurchaseLimit.candidates[0].value,'3');
  assert.equal(evidence.fields.purchaseLimit.state,'missing');
  assert.equal(evidence.fields.stackingAllowed.state,'missing');
  const confirmed=buildPackageEvidence(facts(['每人限购2张','同款不可合并使用']),{purchaseLimit:{value:'1',status:'用户核对'}});
  assert.equal(confirmed.fields.purchaseLimit.value,'1');
  assert.equal(confirmed.fields.purchaseLimit.hasNewConflict,true);
  assert.equal(confirmed.fields.purchaseLimit.candidates[0].value,'2');
  assert.equal(confirmed.fields.stackingAllowed.candidates[0].value,'no');
});

test('original price and offer price have different evidence; unlabelled price stays unknown',async()=>{
  const local=await extractPackage({text:'原价¥399\n折后¥229\n10次卡'});
  assert.equal(local.priceCents,22900);
  assert.equal(local.packageEvidence.fields.listPrice.candidates[0].value,'399');
  assert.equal(local.packageEvidence.fields.price.value,null);
  assert.equal((await extractPackage({text:'优惠券¥10\n其他推荐¥99'})).priceCents,null);
});

test('cloud extraction preserves source image and original line rather than fabricating a location',async()=>{
  const gateway={call:async()=>({json:{candidates:[
    {field:'purchaseDays',value:'90',lineId:7,quote:'购买后90天内有效'},
    {field:'purchaseValidityDays',value:'90',lineId:7,quote:'购买后90天内有效'},
    {field:'price',value:'229',lineId:99,quote:'折后¥229'},
  ]},model:'fixture',usage:null})};
  const box={x:11,y:22,width:33,height:44};
  const res=await extractPackage({lines:[{id:7,sourceLineId:2,imageId:'second',text:'购买后90天内有效',box}],imageIds:['first','second']},{mode:'deepseek',gateway});
  assert.equal(res.packageEvidence.fields.activationDeadlineDays.state,'missing');
  const e=res.packageEvidence.fields.purchaseValidityDays.candidates[0].evidence[0];
  assert.deepEqual([e.imageId,e.lineId,e.box],['second',2,box]);
  assert.equal(res.packageEvidence.fields.price.state,'missing');
});

test('legacy unconfirmed purchase-validity and continuous-use fields migrate without rewriting confirmed values',()=>{
  const old={id:'sample',fields:{
    purchaseDays:{value:'90',status:'待核对',evidence:[{field:'purchaseDays',quote:'购买后90天内有效'}]},
    expiryDays:{value:'30',status:'用户核对',evidence:[{field:'expiryDays',quote:'连续30天使用'}]},
  }};
  const migrated=migrateLegacyGroup(old);
  assert.equal(migrated.fields.purchaseDays,undefined);
  assert.equal(migrated.fields.purchaseValidityDays.value,'90');
  assert.equal(migrated.fields.purchaseValidityDays.evidence[0].field,'purchaseValidityDays');
  assert.equal(migrated.legacyFields.purchaseDays,old.fields.purchaseDays);
  assert.equal(migrated.fields.expiryDays.value,'30');
  assert.equal(old.fields.purchaseDays.value,'90');
  assert.equal(migrateLegacyGroup(migrated),migrated);
});
