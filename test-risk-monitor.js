'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {cardRisk,createRiskMonitor}=require('./risk-monitor');

const card={id:'abc',name:'自习室十次卡',type:'visit_pack',status:'active',paidCents:22900,initial:{visits:10},
  remaining:{visits:6},deadline:{endDate:'2026-12-27',daysLeft:8},activationDate:'2026-12-01',purchasedOn:'2026-12-01',pendingCount:0};

test('remaining six visits and two scheduled uses produces an explicit four-use risk',()=>{
  const risk=cardRisk(card,'2026-12-19',[{cardId:'abc',updatedAt:'2026-12-19',dates:['2026-12-21','2026-12-24','2026-12-30']}]);
  assert.equal(risk.planned,2);assert.equal(risk.unplanned,4);
  assert.equal(risk.estimatedCostCents,9160);
  assert.equal(risk.method,'scheduled');
});

test('unknown plan does not invent utilization probabilities; pending debit prevents false precision',()=>{
  const risk=cardRisk(card,'2026-12-19',[],null);
  assert.equal(risk.unplanned,null);
  assert.equal(risk.method,'deadline_only');
  const pending=cardRisk({...card,pendingCount:1},'2026-12-19',[{cardId:'abc',dates:['2026-12-20']}]);
  assert.equal(pending.unplanned,null);
});

test('reminders persist, deduplicate, update on plan changes and resolve after use',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'vericard-risk-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const file=path.join(directory,'risk.json');
  let cards=[card],plans=[{cardId:'abc',dates:['2026-12-21','2026-12-24']}];
  const now=()=>new Date('2026-12-19T00:00:00Z');
  const make=()=>createRiskMonitor({file,getCards:()=>cards,getPlans:()=>plans,clock:now});
  let monitor=make();
  assert.equal(monitor.scan().historyCount,1);
  assert.equal(monitor.scan().historyCount,1);
  monitor=make();assert.equal(monitor.scan().historyCount,1);
  plans=[{cardId:'abc',dates:['2026-12-21','2026-12-24','2026-12-26']}];
  assert.equal(monitor.scan().alerts[0].unplanned,3);
  assert.equal(monitor.scan().historyCount,2);
  cards=[{...card,remaining:{visits:0}}];
  assert.equal(monitor.scan().alerts.length,0);
  assert.equal(monitor.scan().historyCount,3);
});

test('only user-selected enrollment dates are used and an updated wallet plan takes precedence',()=>{
  const {reviewWalletSource}=require('./wallet-enrollment');
  const source={kind:'comparison',name:'十次卡',type:'visits',imageIds:[],offer:{name:'十次卡',type:'visits',units:'10',price:'229',validity:'',window:''}};
  const review=dates=>reviewWalletSource({...source,plannedDates:dates},()=>[]).walletSource;
  assert.throws(()=>review(['2026-02-31']),/到访日期/);
  assert.throws(()=>review(['2026-12-22','2026-12-22']),/到访日期/);
  const risk=(dates,plans=[])=>cardRisk(card,'2026-12-19',plans,{source:review(dates)});
  assert.equal(risk().planned,null);
  const dates=['2026-12-20','2026-12-21','2026-12-29'];
  assert.equal(risk(dates).unplanned,4);
  assert.equal(risk(dates,[{cardId:card.id,dates:['2026-12-21']}]).unplanned,5);
});
