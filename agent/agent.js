'use strict';

const { AgentError, createSessions } = require('./session');
const { createTools, reviewFrom } = require('./tools');
const { analyzeWorkbench, demoReview } = require('../decision-workbench');
const { fingerprint } = require('../wallet');
const { date } = require('../model');
const Compare=require('../comparison');

const scalar = ['startDate', 'activationDate', 'serviceId', 'referencePrice', 'extraFees', 'assumedPrice'];
const limits = ['low', 'base', 'high'];
const demoInput = {
  visits: { serviceId: '私教', referencePrice: '90' },
  stored: { serviceId: '洗护', referencePrice: '200' },
  time: { serviceId: '健身', referencePrice: '80' },
};
const localDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const money = /^(?:\d{1,12})(?:\.\d{1,2})?$/;

function inputFor(patch = {}, previous = {}) {
  if (!object(patch)) throw new AgentError('计划格式不正确。');
  const input = { ...previous };
  input.startDate ??= localDay.format(new Date());
  for (const key of scalar) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (typeof value !== 'string' || value.length > 120) throw new AgentError('计划输入格式不正确。');
    input[key] = value.trim();
  }
  date(input.startDate, '计划开始日');
  if (input.activationDate) date(input.activationDate, '生效日');
  for (const key of ['referencePrice', 'extraFees', 'assumedPrice']) {
    if (input[key] && !money.test(input[key])) throw new AgentError('金额请输入非负数，最多两位小数。');
  }
  if (patch.scenarios !== undefined && !object(patch.scenarios)) throw new AgentError('情景格式不正确。');
  input.scenarios = Object.fromEntries(limits.map((key, index) => {
    const item = patch.scenarios?.[key] ?? previous.scenarios?.[key] ?? { count: 4 + 2 * index, everyDays: 7 };
    if (!object(item)) throw new AgentError('情景格式不正确。');
    const { count, everyDays } = item;
    if (!/^\d+$/.test(String(count)) || Number(count) > 52 ||
        !/^\d+$/.test(String(everyDays)) || Number(everyDays) < 1 || Number(everyDays) > 365) {
      throw new AgentError('请填写 0–52 次及 1–365 天的使用间隔。');
    }
    return [key, { count: String(count), everyDays: String(everyDays) }];
  }));
  return input;
}

function createAgent(dependencies, sessionOptions) {
  const sessions = createSessions(sessionOptions);
  const tools = createTools(dependencies);

  function snapshot(session) {
    const { schemaVersion, analysisId, source, state, revision, images, review, input, questions, answers,
      skipped, result, steps, cardId, error, createdAt, updatedAt, recognition, selectedGroupId } = session;
    return { schemaVersion, analysisId, source, state, revision, images: tools.imageRecords(images)
      .map(({ id, name, url }) => ({ id, name, url })),
      review, input, questions, answers, skipped, result, steps, cardId, error, createdAt, updatedAt,
      recognition:recognition??null,selectedGroupId:selectedGroupId??null,
      decisionTask:session.decisionTask??null };
  }

  function step(session, tool, result) {
    session.steps.push({ tool, result });
  }

  function calculate(session, changes = {}) {
    const input = inputFor(changes.input, session.input);
    if(session.recognition&&!session.selectedGroupId){
      sessions.save(session,{input,review:null,result:null,questions:[],state:'grouping',error:null});
      return;
    }
    const answers = { ...session.answers };
    let skipped = [...session.skipped];
    const confirmation = { ...session.confirmation };
    if (changes.reopen === true) {
      for (const key of Object.keys(answers)) delete answers[key];
      skipped = [];
    }
    if (changes.answer || changes.skip) {
      const key = changes.answer?.key ?? changes.skip;
      const question = session.questions.find(item => item.key === key);
      if (!question) throw new AgentError('这道问题已更新，请重新读取分析。', 409);
      if (changes.answer) {
        const label = changes.answer.label;
        if (!question.branches.some(branch => branch.label === label)) throw new AgentError('请选择有效的试算条件。');
        answers[key] = { label, intent: 'assumption' };
      } else {
        skipped.push(key);
      }
    }
    if (changes.confirm || changes.manualConfirm) {
      const { field, value } = changes.confirm ?? changes.manualConfirm;
      const candidate = session.review?.fields?.[field];
      const manual=Boolean(changes.manualConfirm);
      const validManual=()=>{
        if(!session.recognition||typeof value!=='string'||!value.trim()||value.length>200)return false;
        if(field==='price')return money.test(value);
        if(['total','purchaseLimit','dailyPurchaseLimit','purchaseValidityDays','purchaseDays','expiryDays','continuousDays'].includes(field))
          return field==='purchaseLimit'&&value==='unlimited'||/^\d{1,5}$/.test(value)&&Number(value)>0;
        if(field==='planType')return ['次数','期限','储值','时长'].includes(value);
        if(field==='unit')return ['次','使用日','连续天','小时'].includes(value);
        if(field==='stackingAllowed')return ['yes','no'].includes(value);
        if(field==='schedule')return /^(?:全天可用|每天全天可用|不限使用时段)$/.test(value)||Compare.scheduleSpans(value,true).length>0;
        return field==='reservation';
      };
      if (!candidate || candidate.policy === '不适用' ||
          (manual?!validManual():!candidate.candidates.some(item => item.value === value)) || field === 'actualPrice') {
        throw new AgentError(manual?'请填写该字段的有效核对值。':'请选择有原文依据的字段。');
      }
      confirmation[field] = value;
      // A verified field supersedes any earlier scenario choice for that field.
      const related = {
        coverage: 'coverage', bonusCoverage: 'bonusCoverage', unit: 'redemption', total: 'visits',
        deduction: 'deduction', principal: 'principalCents', bonus: 'bonusCents',
        fixedEnd: 'validity', expiryDays: 'validity', validityMode: 'validity',
        bonusDays: 'bonusValidity', bonusEnd: 'bonusValidity', bonusValidity: 'bonusValidity',
      }[field];
      if (related) {
        delete answers[related];
        skipped = skipped.filter(key => key !== related);
      }
    }
    const review = session.source === 'demo' ? session.review : reviewFrom(session, confirmation);
    const activeGroup=session.recognition?.groups.find(g=>g.id===session.selectedGroupId);
    if(activeGroup)activeGroup.confirmedFields={...confirmation};
    const payload = analyzeWorkbench(review, {
      ...input, answers: Object.fromEntries(Object.entries(answers).map(([key, answer]) => [key, answer.label])),
      skipped, includeCostCurve: true,
    });
    if (review.unsupportedType) payload.questions = [];
    const confirmed = payload.analysis?.scenarios.every(item => item.result.status === 'calculated');
    const pending=review.recognitionPending??[];
    const groupingPending=activeGroup&&activeGroup.imageIds.length>1&&activeGroup.grouping!=='user_confirmed';
    if(groupingPending)payload.assumptions=[...(payload.assumptions??[]),'当前截图归组仍是系统建议，请核对各图片所属商品。'];
    if(pending.length){
      payload.assumptions=[...(payload.assumptions??[]),'部分识别字段仍需核实，当前结果仅供条件试算。'];
      payload.recognitionPending=pending;
    }
    const state = payload.questions.length ? 'ask' : confirmed&&!pending.length&&!groupingPending ? 'confirmed_result' : 'conditional_result';
    const reviewTag = session.source === 'agent' && payload.analysis ?
      fingerprint({ analysisId: session.analysisId, revision: session.revision + 1, input, review }) : null;
    const result = { ...payload, analysisId: session.analysisId, revision: session.revision + 1, reviewTag };
    sessions.save(session, { input, answers, skipped, confirmation, review, result,
      questions: result.questions, state, error: null });
  }

  function chooseGroup(session,groupId){
    const signature=group=>group?.imageIds.slice().sort().join(':');
    const previous=session.recognition?.groups.find(g=>g.id===session.selectedGroupId);
    session.groupConfirmations??={};
    if(previous)session.groupConfirmations[signature(previous)]={...session.confirmation};
    const group=session.recognition?.groups.find(g=>g.id===groupId);
    if(groupId&&!group)throw new AgentError('请选择当前分析中的套餐分组。');
    session.selectedGroupId=group?.id??null;
    session.selectedImageIds=group?.imageIds??[];
    session.candidates=group?.facts??[];
    session.blockedFields=group?.blockedFields??[];
    session.confirmation=group?{...session.groupConfirmations[signature(group)]}:{};
    session.answers={};session.skipped=[];session.review=null;session.questions=[];session.result=null;
  }

  async function identify(session, useDeepSeek, allowVisual = false, manualGroups = null) {
    if (session.processing) throw new AgentError('这份分析正在识别，请稍后刷新。', 409);
    session.processing = true;
    try {
      session.state = 'images';
      const images = await tools.read(session.images);
      if (!session.steps.some(item => item.tool === 'ocr')) step(session, 'ocr', '尝试读取 ' + images.length + ' 张截图的本地 OCR，'+
        images.filter(image=>!image.ocr?.lines?.length).length+' 张未读出有效文字');
      if(dependencies.recognizePackages){
        const previous=session.recognition;
        // Save confirmations by the exact group membership before any regrouping.
        if(previous&&session.selectedGroupId){
          const active=previous.groups.find(g=>g.id===session.selectedGroupId);
          session.groupConfirmations??={};
          if(active)session.groupConfirmations[active.imageIds.slice().sort().join(':')]={...session.confirmation};
        }
        session.recognition=await dependencies.recognizePackages(images,{useDeepSeek,allowVisual,manualGroups,previous});
        for(const group of session.recognition.groups)group.confirmedFields={...session.groupConfirmations?.[group.imageIds.slice().sort().join(':')]};
        step(session,'group','分出 '+session.recognition.groups.length+' 个套餐，'+session.recognition.unmatched.length+' 张截图归属待确认');
        const events=session.recognition.groups.flatMap(g=>g.events);
        step(session,'verification','已执行 '+events.reduce((sum,e)=>sum+e.attempts.length,0)+' 次识别工具复核，'+
          session.recognition.groups.flatMap(g=>g.issues).length+' 项条款仍需核实');
        session.selectedGroupId=null;
        const only=session.recognition.groups.length===1&&!session.recognition.unmatched.length?session.recognition.groups[0].id:null;
        chooseGroup(session,only);
        calculate(session);
        if(session.decisionTask&&dependencies.decisionService)sessions.save(session,{decisionTask:dependencies.decisionService.replan(session)});
        return snapshot(session);
      }
      if (!session.candidates) {
        const { candidates, provider, cacheHit, fallbackReason } = await tools.extractCandidates(images, useDeepSeek === true);
        session.candidates = candidates;
        const labels = { local: '本地提取', deepseek: 'DeepSeek 与本地提取', fallback: 'DeepSeek 调用失败，已用本地提取' };
        step(session, 'extract', (cacheHit?'已复用 AI 提取缓存':labels[provider]) + ' · ' + candidates.length + ' 条候选证据' +
          (fallbackReason?' · '+fallbackReason:''));
      }
      session.state = 'type_check';
      session.review = reviewFrom(session, session.confirmation);
      step(session, 'type_check', session.review.type ? '初步识别卡型' : '卡型待核对');
      session.state = 'policy_filter';
      step(session, 'policy_filter', '按卡型筛选字段并保留冲突');
      calculate(session);
    } catch (error) {
      sessions.save(session, { error: error.message });
    } finally {
      session.processing = false;
      sessions.flush();
    }
    return snapshot(session);
  }

  return {
    async create({ imageIds, demoId, input, useDeepSeek, allowVisual } = {}) {
      if (demoId !== undefined) {
        if (imageIds !== undefined || !Object.hasOwn(demoInput, demoId)) throw new AgentError('请选择有效的演示套餐。');
        const defaults = { ...demoInput[demoId], extraFees: '0', startDate: localDay.format(new Date()) };
        const session = sessions.create('demo', [], inputFor(input, { ...defaults, activationDate: defaults.startDate }));
        session.review = demoReview(demoId);
        step(session, 'demo', '读取合成演示');
        calculate(session);
        return snapshot(session);
      }
      if (!Array.isArray(imageIds) || imageIds.length < 1 || imageIds.length > 8 ||
          new Set(imageIds).size !== imageIds.length || imageIds.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) {
        throw new AgentError('请选择 1–8 张不同的截图。');
      }
      tools.imageRecords(imageIds);
      const session = sessions.create('agent', imageIds, inputFor(input));
      const run = () => identify(session, useDeepSeek,allowVisual===true);
      return dependencies.runTask ? dependencies.runTask(session.analysisId, run) : run();
    },
    read(id) { return snapshot(sessions.get(id)); },
    walletPlans(){
      return sessions.list().flatMap(session=>{
        const task=session.decisionTask,best=task?.result?.base?.best;
        if(!best)return [];
        const plans=(task.goal.walletIds??[]).map(cardId=>({cardId,updatedAt:task.updatedAt,
          dates:best.visitPlan.filter(v=>v.optionId==='wallet:'+cardId&&v.date).map(v=>v.date)}));
        if(session.cardId&&session.selectedGroupId&&best.items.some(item=>item.id===session.selectedGroupId)){
          plans.push({cardId:session.cardId,updatedAt:task.updatedAt,
            dates:best.visitPlan.filter(v=>v.optionId===session.selectedGroupId&&v.date).map(v=>v.date)});
        }
        return plans;
      });
    },
    async retry(id, { useDeepSeek,allowVisual } = {}) {
      const session = sessions.get(id);
      if (session.source !== 'agent' || !session.error) throw new AgentError('当前分析没有需要重试的识别步骤。', 409);
      return identify(session, useDeepSeek,allowVisual===true);
    },
    async regroup(id,{revision,groups,allowVisual=false}={}){
      const session=sessions.get(id);
      if(!session.recognition||session.processing||session.revision!==revision||session.cardId)throw new AgentError('当前分析已更新或不可重新分组。',409);
      if(!Array.isArray(groups)||groups.length>8||groups.some(g=>!Array.isArray(g)||!g.length||g.some(image=>!session.images.includes(image)))||
        new Set(groups.flat()).size!==groups.flat().length)throw new AgentError('分组中包含未知或重复截图。');
      return identify(session,false,allowVisual===true,groups);
    },
    selectGroup(id,{revision,groupId=null}={}){
      const session=sessions.get(id);
      if(!session.recognition||session.processing||session.revision!==revision||session.cardId)throw new AgentError('当前分析不可切换套餐。',409);
      chooseGroup(session,groupId);
      calculate(session);
      if(session.decisionTask&&dependencies.decisionService)sessions.save(session,{decisionTask:dependencies.decisionService.replan(session,'切换参与比较的套餐')});
      return snapshot(session);
    },
    async optimize(id,{revision,question='',patch={},useDeepSeek=false,dialogue=false}={}){
      const session=sessions.get(id);
      if(!dependencies.decisionService||!session.recognition||session.processing||session.revision!==revision)throw new AgentError('分析已变更，请重新读取后继续。',409);
      if(typeof question!=='string'||question.length>480||!object(patch))throw new AgentError('消费目标格式不正确。');
      session.processing=true;
      try{
        const work=async()=>dialogue&&question?
          dependencies.decisionService.dialogue(session,question,useDeepSeek):
          {decisionTask:await dependencies.decisionService.update(session,{question,patch,useDeepSeek})};
        const {turn,decisionTask}=await (dependencies.runTask?dependencies.runTask(id,work):work());
        session.processing=false;
        if(decisionTask)sessions.save(session,{decisionTask});
        return {...snapshot(session),turn};
      }finally{session.processing=false;}
    },
    async merchantReply(id,{revision,groupId,text='',imageIds=[],requestId,confirmMerchant=false}={}){
      const session=sessions.get(id);
      if(!dependencies.decisionService||!session.recognition||session.processing||session.revision!==revision)throw new AgentError('当前任务已更新，请重新读取。',409);
      if(typeof text!=='string'||text.length>1200||!Array.isArray(imageIds)||imageIds.length>3||
        new Set(imageIds).size!==imageIds.length||imageIds.some(id=>! /^[a-f0-9]{64}$/.test(id)))throw new AgentError('请提交不超过3张回复图或1200字回复。');
      if(!session.recognition.groups.some(g=>g.id===groupId))throw new AgentError('请选择回复适用的套餐。');
      if(imageIds.length&&confirmMerchant!==true)throw new AgentError('请确认上传的是商家针对该套餐的回复截图。');
      session.processing=true;
      try{
        const images=imageIds.length?await tools.read(imageIds):[];
        const evidence=images.flatMap(image=>(image.ocr?.lines??[]).map(line=>({imageId:image.id,lineId:line.id,quote:line.text,box:line.box})));
        const combined=[text.trim(),...evidence.map(item=>item.quote)].filter(Boolean).join('\n');
        if(!combined)throw new AgentError('没有读到商家回复，请补充文字或清晰截图。');
        const decisionTask=dependencies.decisionService.reply(session,{groupId,text:combined,evidence,requestId});
        session.processing=false;sessions.save(session,{decisionTask});
        return snapshot(session);
      }finally{session.processing=false;}
    },
    async ask(id, { question, history = [], useDeepSeek } = {}) {
      const session = sessions.get(id);
      if (!session.review) throw new AgentError('请先完成套餐识别。', 409);
      const validText = value => typeof value === 'string' && value.trim() && value.length <= 480;
      if (!validText(question) || !Array.isArray(history) || history.length > 3 || !history.every(validText)) {
        throw new AgentError('问题或上下文格式不正确。');
      }
      if (useDeepSeek !== true) return { provider: 'local', topics: null };
      try {
        const topics = await dependencies.selectTopics(question, history);
        return { provider: 'deepseek', topics };
      } catch {
        return { provider: 'fallback', topics: null };
      }
    },
    decision({ analysisId, revision, changes } = {}) {
      const session = sessions.get(analysisId);
      if (session.revision !== revision || session.processing || !session.review) {
        throw new AgentError('这份分析已有更新，请重新读取。', 409);
      }
      if (!object(changes) || Object.keys(changes).some(key => !['input', 'answer', 'skip', 'reopen', 'confirm','manualConfirm'].includes(key))) {
        throw new AgentError('不支持的分析变更。');
      }
      calculate(session, changes);
      if(session.decisionTask&&dependencies.decisionService)sessions.save(session,{decisionTask:dependencies.decisionService.replan(session,'用户核对或修改套餐信息')});
      return snapshot(session);
    },
    purchase(id) {
      const session = sessions.get(id);
      if (session.source !== 'agent' || !session.result?.analysis || !session.review.plan) {
        throw new AgentError('请从已上传截图的套餐分析进入办卡。');
      }
      if (session.cardId) throw new AgentError('这份分析已经登记办卡。', 409);
      const { review, analysis, reviewTag } = session.result;
      if(review.recognitionPending?.length)throw new AgentError('关键识别字段仍待核实，请确认购买事实后通过卡包登记。');
      const walletSource = { kind: 'agent', analysisId: id, imageIds: session.selectedImageIds??session.images,
        fields: review.fields, timeline: review.timeline };
      return { review: { ...review, walletSource }, analysis, reviewTag };
    },
    purchased(id, cardId) {
      // A successful wallet replay can outlive its in-memory draft.
      let session;
      try { session = sessions.get(id); } catch (error) {
        if (error.status !== 404) throw error;
        return;
      }
      sessions.save(session,{cardId,state:'wallet'});
    },
  };
}

module.exports = { createAgent };
