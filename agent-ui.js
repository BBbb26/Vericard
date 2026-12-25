// 职责：对话页（agent.html）UI 总线——对话回合渲染、方案详情（planSheet）、
// 识别结果与试算展示、登记入口接线。计算逻辑共享 window.KDZCompare（comparison.js），
// 不在此文件重复实现；与 comparison-ui.js 的界面层各管一页，收敛计划见优化实施方案第四步。
'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const { request, money, today } = window.KDZWallet;
  const Compare = window.KDZCompare;
  const Issues = window.VericardIssues;
  const IssueUI = window.VericardIssueUI;
  const storageKey = 'kdz-agent-analysis';
  const questionsKey = 'kdz-agent-questions';
  const modelPreferenceKey = 'kdz-agent-use-deepseek';
  const homePrompt = $('agentPrompt').placeholder;
  const planIds = {
    serviceId: 'agentService', referencePrice: 'agentPrice', startDate: 'agentStart',
    activationDate: 'agentActivation', extraFees: 'agentFees',
  };
  const summaryFields = {
    planType: '卡型', price: '截图报价（元）', total: '权益数量', principal: '充值本金（元）',
    bonus: '赠送金额（元）', coverage: '适用范围',
  };
  let current;
  let comparison;
  let packages = [];
  let purchaseLimits = {};
  let previewVisits;
  let previewDays;
  let savedPreview;
  let chat = [];
  let pendingQuestion = '';
  let busy = false;
  let uploadController;
  let showingPlan=false;
  let threadPosition=0;
  let followLatest=true;
  const timeline=$('conversation');
  let threadWidth=0,threadHeight=0;
  timeline.addEventListener('scroll',()=>{
    if(!showingPlan&&!timeline.hidden&&timeline.clientWidth===threadWidth&&timeline.clientHeight===threadHeight)followLatest=timeline.scrollHeight-timeline.clientHeight-timeline.scrollTop<36;
  },{passive:true});
  const resizeThread=new ResizeObserver(()=>{
    threadWidth=timeline.clientWidth;threadHeight=timeline.clientHeight;
    if(followLatest&&!showingPlan&&!timeline.hidden)timeline.scrollTop=timeline.scrollHeight;
  });
  resizeThread.observe(timeline);

  function node(tag, label, className) {
    const element = document.createElement(tag);
    if (label !== undefined) element.textContent = label;
    if (className) element.className = className;
    return element;
  }

  function action(label, handler, className = 'secondary') {
    const button = node('button', label, className);
    button.type = 'button';
    button.addEventListener('click', handler);
    return button;
  }

  function link(label, href, className) {
    const anchor = node('a', label, className);
    anchor.href = href;
    return anchor;
  }

  function setStatus(message, tone = 'success') {
    const status = $('agentStatus');
    status.dataset.state = tone;
    status.textContent = message;
  }

  function endpoint(id) {
    return '/api/agent/sessions/' + encodeURIComponent(id);
  }

  function remember(id) {
    try { if (id) sessionStorage.setItem(storageKey, id); else sessionStorage.removeItem(storageKey); } catch {}
    const url = new URL(location.href);
    if (id) url.searchParams.set('analysisId', id); else url.searchParams.delete('analysisId');
    history.replaceState(null, '', url);
  }

  function initialId() {
    const queryId = new URLSearchParams(location.search).get('analysisId');
    try { return queryId || sessionStorage.getItem(storageKey); } catch { return queryId; }
  }

  function restoreChat(id) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(questionsKey));
      if (saved?.id === id && Array.isArray(saved.chat)) {
        purchaseLimits = saved.purchaseLimits ?? null;
        savedPreview = saved.preview;
        return saved.chat.slice(-12);
      }
    } catch {}
    return [];
  }

  function revealLatestMessage() {
    const thread=$('conversation');
    followLatest=true;
    if(showingPlan)return;
    const last=Array.from(thread.querySelectorAll('.agent-chat-answer')).at(-1);
    thread.scrollTop=thread.scrollHeight;
    if(last&&!pendingQuestion){
      const offset=last.getBoundingClientRect().top-thread.getBoundingClientRect().top;
      if(offset<0){thread.scrollTop+=offset-6;followLatest=false;}
    }
  }

  async function recordQuestion(question, useDeepSeek, opening = false) {
    if (!question) return;
    if(current?.recognition){
      const previous=current.decisionTask;
      pendingQuestion=question;
      render();
      revealLatestMessage();
      try{
        const followUp=chat.at(-1)?.priceFollowUp;
        const amount=question.normalize('NFKC').replace(/\s/g,'');
        const priceReply=followUp&&/^(?:\d+(?:\.\d{1,2})?|[零一二两三四五六七八九十百千]+)(?:元|块钱?)?$/.test(amount);
        const input=priceReply?'单次'+amount.replace(/块钱?$/,'元').replace(/元?$/,'元')+followUp.suffix:question;
        const session=await request(endpoint(current.analysisId)+'/optimize',{
          revision:current.revision,question:input,dialogue:true,useDeepSeek
        });
        const {turn={},decisionTask:task}=session;
        current=session;
        if(task?.result?.base?.visits)previewVisits=task.result.base.visits;
        let answer;
        if(turn.valueAnswer)answer=turn.valueAnswer;
        else if(turn.option)answer=Compare.optionAnswer(turn.option,money);
        else if(turn.preview)answer=Compare.previewAnswer(turn.preview,previous,money,turn.sentence);
        else if(turn.clarify)answer=turn.clarify;
        else if(turn.topics)answer=answerQuestion(question,turn.topics,null,false);
        else if(turn.recap){
          const g=task?.goal??{};
          const facts=[g.visits&&!g.inferredVisits&&(g.visitRange?.join('–')||g.visits)+' 次',g.frequency&&'每周 '+g.frequency+' 次',g.days&& !g.inferredWeeks && (g.days===g.weeks*7?g.weeks+' 周':g.days+' 天'),g.start&&g.start+' 开始',Compare.arrivalLabel(g),
            g.weekdays?.length&&g.weekdays.map(i=>'周'+'日一二三四五六'[i]).join('、'),g.minutes&&'每次 '+g.minutes+' 分钟',
            g.budgetCents!=null&&'预算 '+money(g.budgetCents),g.singlePriceCents!=null&&'单次 '+money(g.singlePriceCents),
            g.allowMix!=null&&(g.allowMix?'允许搭配':'只买一种')].filter(Boolean);
          answer=facts.length?'当前计划为 '+facts.join('，')+'。':'还没有记录使用计划。';
          if(g.inferredWeeks)answer+='按这个频率，预计需要 '+g.weeks+' 周。';
          if(g.inferredVisits)answer+='按这个频率，预计共去 '+g.visits+' 次。';
        }else if(!task)answer='告诉我预计去几次，我就能开始比较。';
        else if(turn.explain)answer=Compare.decisionReason(task,money)||Compare.decisionAnswer(task,null,money);
        else answer=Compare.decisionAnswer(task,previous,money,turn.sentence,turn.defer);
        if(turn.clarify&&chat.at(-1)?.clarifying&&chat.at(-1).question===question){
          answer='原计划已保留。你可以只说要改的那一项，例如“总共12次”“晚上7点”或“预算400元”，也可以在方案详情里直接修改。';
        }
        const risks=(turn.preview??task)?.result?.warnings?.filter(text=>answer.split('\n').includes(text))??[];
        chat=[...chat,{question,answer,risks,priceFollowUp:turn.priceFollowUp,provider:turn.provider??'local',opening,clarifying:!!turn.clarify,previewOnly:!!turn.preview||!!turn.valueAnswer,preview:!!turn.preview,value:!!turn.valueAnswer,awaiting:!!task?.questions?.length&&task?.version!==previous?.version}].slice(-12);
      }catch(error){
        chat=[...chat,{question,answer:'没能更新计划。'+error.message,provider:'fallback',opening}].slice(-12);
      }finally{pendingQuestion='';saveChat();}
      return;
    }
    const previousPlan = packages.length ? chat.findLast(turn => turn.plan)?.plan : null;
    const newPlan = packages.length ? Compare.parseVisitPlan(question, previousPlan ?? {}) : null;
    const purchase = packages.length ? Compare.parsePurchaseLimits(question, packages) : { limits: {}, ambiguous: false };
    const purchaseChanged = Object.keys(purchase.limits).length > 0;
    purchaseLimits ??= {};
    Object.assign(purchaseLimits, purchase.limits);
    if (opening && comparison && !newPlan && !purchaseChanged && !purchase.ambiguous) {
      chat = [{ question, opening }, ...chat.filter(turn => !turn.opening)].slice(0, 12);
      saveChat();
      return;
    }
    let selection = { provider: 'local', topics: null };
    if (useDeepSeek && current?.review) {
      pendingQuestion = question;
      render();
      revealLatestMessage();
      try {
        selection = await request(endpoint(current.analysisId) + '/ask', {
          question, useDeepSeek: true, history: chat.slice(-3).map(turn => turn.question),
        });
      } catch {
        selection = { provider: 'fallback', topics: null };
      } finally {
        pendingQuestion = '';
      }
    }
    if (newPlan) applyPlanPreview(newPlan);
    const plan = newPlan ?? previousPlan;
    const updated = Boolean(newPlan || purchaseChanged);
    const response = !comparison && Object.keys(purchaseLimits).length && (updated || /划算|怎么买|怎么选|要买几张|需要买几张/.test(question))
      ? answerPlan(plan)
      : answerQuestion(question, selection.topics ?? [], plan, updated);
    const answer = purchase.ambiguous
      ? '请告诉我是哪一个套餐可以多买，避免把张数套到另一款卡上。' + (newPlan ? '\n' + response : '')
      : response;
    chat = [...chat, { question, answer, provider: selection.provider, opening, ...(newPlan ? { plan: newPlan } : {}) }].slice(-12);
    saveChat();
  }

  function saveChat() {
    if (current) {
      const preview = comparison ? { visits: previewVisits, days: previewDays } : null;
      try { sessionStorage.setItem(questionsKey, JSON.stringify({ id: current.analysisId, chat, purchaseLimits, preview })); } catch {}
    }
  }

  function useSelectedModel() {
    const input = $('agentDeepSeek');
    return !input.disabled && input.checked;
  }

  function fieldText(key, missing) {
    const field = current.review.fields[key];
    if (field?.policy === '需要确认') {
      const values = [...new Set(field.candidates.map(item => item.value))];
      return values.length ? '截图中有不同口径：' + values.join('、') + '。' : '截图中的条款有冲突，仍待核对。';
    }
    if (!field?.value) return missing;
    const prefix = field.policy === '已确认' ? '已确认：' : '截图提取，待核对：';
    return prefix + field.value + '。';
  }

  function answerQuestion(question, topics, plan, updatedPlan) {
    if (!topics.length && current?.decisionTask && /划算|值得|更省|买哪个|怎么选|试算/.test(question)) return Compare.decisionAnswer(current.decisionTask,null,money);
    if (comparison) return answerComparison(question, topics, plan, updatedPlan);
    if (topics.includes('coverage')&&packages.length===1&&/几点|时段|工作日|周末|上午|下午|晚上|点|能用|可以用|营业|\d:\d/.test(question))return hoursAnswer(packages[0],question);
    if (!current?.review) return current?.recognition?'截图已读取。请先确认截图归属或选择一个套餐，再继续核对和试算。':'请先上传你要分析的套餐截图。商品页、有效期和使用须知可以一起上传，我会结合原文回答。';
    const { review, result, questions } = current;
    const parts = [];
    if (topics.includes('refund') || /退[款费钱卡]|能[不否]能退|能退|可退|退吗|退么/.test(question)) {
      const refund = review.fields.refund;
      const evidence = [...new Set(refund?.candidates.map(item => item.quote).filter(Boolean))].slice(0, 3);
      parts.push(evidence.length
        ? '截图里的退款原文：' + evidence.join(' / ') + '。能否退款及具体金额仍待核实。'
        : '截图没有可用的退款条款，能否退款及金额待商家确认。');
    }
    if (topics.includes('validity') || /有效期|到期|过期|多久|核销期限|核销截止/.test(question)) {
      const dates = review.timeline;
      const first = dates?.firstRedemptionDays ? '购买后 ' + dates.firstRedemptionDays + ' 天内' : '资料未提供';
      const expiry = dates?.expiryDate ?? (dates?.expiryDays ? '核销后 ' + dates.expiryDays + ' 天' : '资料未提供');
      const conflicting = (review.conflicts ?? []).some(key => ['purchaseDays', 'purchaseValidityDays', 'continuousDays', 'fixedStart', 'fixedEnd', 'expiryDays', 'validityMode'].includes(key));
      if (dates?.purchaseValidityDays?.length) parts.push(Compare.validityQuestion(dates.purchaseValidityDays));
      if (dates?.continuousDays?.length) parts.push('连续使用 '+dates.continuousDays.join(' / ')+' 天，起算点待确认。');
      if(!dates?.purchaseValidityDays?.length||dates?.expiryDays||dates?.expiryDate||dates?.firstRedemptionDays)parts.push(conflicting
        ? '截图里的期限口径有冲突。可以展开「条款原文」核对，先不要按单一日期安排。'
        : '最晚第一次使用时间为' + first + '，开始使用后能用多久：' + expiry + '。');
    }
    if (topics.includes('price') || /多少[钱元]|价[格钱]|报价|售价/.test(question)) parts.push(fieldText('price', '截图暂未识别到可用报价。'));
    if (topics.includes('coverage') || /适用|覆盖|门店|通用|哪些项目|哪里.{0,3}用/.test(question)) {
      parts.push(fieldText('coverage', '截图暂未识别到明确的适用范围。'));
    }
    if (topics.includes('conflicts') || /冲突|矛盾|确认什么|还缺什么/.test(question)) {
      const labels = (review.conflicts ?? []).map(key => review.fields[key]?.label).filter(Boolean);
      if (labels.length) parts.push('需要核对的冲突项有 ' + labels.join('、') + '。');
      if (questions.length) parts.push('当前待回答：' + questions.map(item => item.title).join('、') + '。');
      if (!labels.length && !questions.length) parts.push('这份分析当前没有待回答的问题。可展开原文核对条款。');
    }
    if (topics.includes('value') || /划算|值不值|值得|便宜|省钱|试算|买不买/.test(question)) {
      const base = result?.analysis?.scenarios.find(item => item.input.id === 'base')?.result;
      const branches = (result?.ranges ?? []).flatMap(range => range.branches)
        .map(branch => ({ label: branch.label, cash: branch.outcomes.find(item => item.id === 'base')?.cash }))
        .filter(branch => branch.cash != null);
      if (base?.cash.totalCents != null && base.payAsYouGoCents != null) {
        parts.push('按当前计划，预付方案 ' + money(base.cash.totalCents) + '，按次购买 ' + money(base.payAsYouGoCents) +
          (base.status === 'conditional' ? '。这是条件试算。' : '。'));
      } else if (branches.length) {
        const comparison = branches.map(branch => branch.label + ' ' + money(branch.cash)).join('；');
        parts.push('按当前计划的条件试算：' + comparison +
          (base?.payAsYouGoCents != null ? '。按次基准 ' + money(base.payAsYouGoCents) : '') + '。');
      } else {
        parts.push('目前缺少可比较的条件。填写单次参考价和计划次数，再查看现有追问。');
      }
    }
    return parts.length ? parts.join('\n') : '我可以根据这次分析回答报价、期限、适用范围、退款条款和试算问题。可以问「这张卡什么时候到期」或「按现在的计划划算吗」。';
  }

  function riskLabel(risks){
    const kinds=[];
    if(risks.some(t=>/期限|天|到期/.test(t)))kinds.push('有效期');
    if(risks.some(t=>/退|手续费/.test(t)))kinds.push('退款规则');
    return kinds.length?'买前核对'+kinds.join('和'):'购买提醒';
  }

  function answerBubble({ answer='', provider, risks=[], preview, value }) {
    const reply = node('div', undefined, 'agent-reply agent-chat-answer');
    const heading = node('div', undefined, 'agent-reply-heading');
    heading.append(node('span', 'Vericard', 'agent-speaker'));
    if(preview)heading.append(node('span','临时试算 · 不影响正式方案','agent-source-tag agent-preview-tag'));
    else if(value)heading.append(node('span','即时评估 · 按当前正式计划','agent-source-tag agent-eval-tag'));
    if(provider==='fallback')heading.append(node('small','云端未响应，已转本地处理','muted'));
    reply.append(heading);
    const lines=answer.split('\n').filter(line=>line&&!risks.includes(line));
    for(const [i,line] of lines.entries()){
      const p=node('p');
      for(const part of line.split(/(¥[\d,]+(?:\.\d{1,2})?|\d+\/\d+ 次)/g)){
        if(i===0&&/^(¥|\d+\/)/.test(part))p.append(node('strong',part));
        else p.append(part);
      }
      if(line==='这次只做试算，原计划没有改动。')p.className='muted trial-note';
      reply.append(p);
    }
    if(risks.length){
      const notes=node('details',undefined,'chat-risks');
      notes.append(node('summary',riskLabel(risks)));
      for(const text of risks)notes.append(node('p',text));
      reply.append(notes);
    }
    return reply;
  }

  function renderChat(conversation) {
    for (const turn of chat) {
      if (turn.opening)continue;
      if(turn.question)conversation.append(node('p', turn.question, 'agent-user'));
      conversation.append(answerBubble(turn));
    }
    if (pendingQuestion) {
      const reply = node('div', undefined, 'agent-reply agent-chat-answer');
      const status = node('p', '正在理解你的问题…', 'state-line');
      status.dataset.state = 'loading';
      reply.append(status);
      conversation.append(node('p', pendingQuestion, 'agent-user'), reply);
    }
  }

  function privacyState(){
    const modes=[];
    if(useSelectedModel())modes.push('DeepSeek 对话');
    if($('agentOcrCloud').checked)modes.push('截图文字');
    if($('agentVision').checked)modes.push('云端读图');
    $('privacyState').textContent=modes.length?modes.join(' · '):'仅本地分析';
  }

  function showPlan(open,target){
    const thread=$('conversation');
    if(open&&!showingPlan)threadPosition=thread.scrollTop;
    showingPlan=open;
    $('agentMain').classList.toggle('is-reviewing',open);
    $('planSheet').hidden=!open;
    $('planToggle').setAttribute('aria-expanded',String(open));
    $('planToggleLabel').textContent=open?'返回对话':'方案详情';
    if(open){
      const sheet=$('planSheet');
      sheet.scrollTop=0;
      sheet.focus({preventScroll:true});
      if(target){
        target.open=true;
        target.scrollIntoView({block:'start'});
        target.querySelector('summary')?.focus({preventScroll:true});
      }
    }else thread.scrollTop=followLatest?thread.scrollHeight:threadPosition;
  }

  function taskOverview(task){
    const goal=task.goal,base=task.result?.base,best=base?.best;
    const facts=[
      goal.visits&&(goal.inferredVisits?'预计 ':'')+(goal.visitRange?.join('–')||goal.visits)+' 次',
      Compare.arrivalLabel(goal),
      goal.frequency&&'每周 '+goal.frequency+' 次',
      goal.budgetCents!=null&&'预算 '+money(goal.budgetCents)
    ].filter(Boolean);
    const title=facts.join(' · ')||'已读入 '+current.recognition.groups.length+' 个套餐';
    const parts=best?[Compare.planName(best)||'暂无可用方案',money(best.cost)]:[];
    if(best?.missing)parts.push('还差 '+best.missing+' 次');
    if(best?.notes.some(n=>n.includes('可用时段待确认')))parts.push('时段待确认');
    if(task.result?.pendingValidity)parts.push('有效期待确认');
    else if(parts.length===2&&task.result?.warnings?.length)parts.push('有购买提醒');
    $('planName').textContent=title;
    const status=parts.slice(2);
    $('planMeta').replaceChildren(node('span',parts.slice(0,2).join(' · ')||'查看截图和条款'));
    if(status.length)$('planMeta').append(node('span',status.join(' · '),'plan-flag'));
    $('planToggle').title=title;
  }

  function finishTaskView(thread,reply,oldScroll){
    const task=current.decisionTask;
    if(!task||!current.recognition){
      renderChat(thread);
      thread.scrollTop=oldScroll;
      return;
    }
    const sheet=$('planSheet');
    sheet.replaceChildren(reply);
    taskOverview(task);
    const opening=chat.find(t=>t.opening);
    if(opening?.answer)thread.append(answerBubble(opening));
    if(!chat.length&&!pendingQuestion){
      const answer=Compare.decisionAnswer(task,null,money);
      thread.append(answerBubble({answer,risks:(task.result?.warnings??[]).filter(t=>answer.split('\n').includes(t))}));
    }
    renderChat(thread);
    if(!pendingQuestion){
      const q=task.questions?.[0];
      const options=node('div',undefined,'agent-shortcuts');
      const send=value=>{
        if(busy)return;
        const prompt=$('agentPrompt');
        if(prompt.value.trim()||$('agentFiles').files.length){
          setStatus('请先发送或清空正在编辑的内容。','warning');
          prompt.focus();return;
        }
        prompt.value=value;
        $('agentForm').requestSubmit();
      };
      if(q&&(!chat.at(-1)?.clarifying||q.key==='materials')&&!chat.at(-1)?.previewOnly){
        let values=[];
        if(q.key==='mix'||q.key.startsWith('limit:'))values=['可以','不可以'];
        if(q.key==='single')values=['没有单次'];
        if(['mix','minutes','single','arrival','weekdays'].includes(q.key)||q.key.startsWith('limit:'))values.push('暂时不知道');
        if(values.length&&chat.length&&(!chat.at(-1).awaiting||!chat.at(-1).answer?.includes('？'))){
          const context={arrival:'到店时间',weekdays:'到访日期',minutes:'停留时长',single:'单次价格'};
          options.append(node('p',context[q.key]?'待补充 · '+context[q.key]:q.text,'shortcut-context'));
        }
        for(const value of values)options.append(action(value,()=>send(value)));
        if(q.key==='materials')options.append(action('核对截图',()=>showPlan(true,sheet.querySelector('.recognition-panel'))));
      }
      const edit=sheet.querySelector('.plan-editor'),enroll=sheet.querySelector('.plan-enroll');
      if(edit)options.append(action('修改计划',()=>showPlan(true,edit)));
      if(enroll&&!q)options.append(action('我已购买',()=>showPlan(true,enroll)));
      if(options.childElementCount)thread.append(options);
    }
    thread.scrollTop=oldScroll;
  }

  function renderBadges() {
    const recognized = $('agentRecognized');
    const pending = $('agentPending');
    const count = current?.decisionTask?.questions?.length ?? (comparison ? rankedIssues(scenarioSummary(previewVisits), previewVisits).filter(issue => !issue.deferred).length :
      (current?.questions.length ?? 0));
    recognized.hidden = !comparison && !current?.review?.type;
    recognized.querySelector('span').textContent = current?.source === 'demo' ? '次卡示例' :
      '已识别 ' + (comparison?.offers.length ?? 1) + ' 个套餐';
    pending.hidden = count === 0;
    pending.querySelector('span').textContent = comparison ? count + ' 项条款待核对' : count + ' 个待确认问题';
    $('agentBadges').hidden = recognized.hidden && pending.hidden;
  }

  function renderAttachments() {
    const list = $('agentAttachments');
    const files = [...$('agentFiles').files];
    const entries = files.map((file, index) => {
      const item = node('li');
      const remove = action('×', () => {
        const remaining = new DataTransfer();
        files.forEach((entry, i) => { if (i !== index) remaining.items.add(entry); });
        $('agentFiles').files = remaining.files;
        renderAttachments();
        const buttons = list.querySelectorAll('button');
        (buttons[Math.min(index, buttons.length - 1)] ?? $('agentChoose')).focus();
      }, 'ghost');
      remove.setAttribute('aria-label', '移除截图 ' + file.name);
      const preview = node('img');
      preview.alt = '';
      const url = URL.createObjectURL(file);
      const release = () => URL.revokeObjectURL(url);
      preview.onload = release;
      preview.onerror = () => { preview.hidden = true; release(); };
      preview.src = url;
      item.append(preview, node('span', file.name), remove);
      return item;
    });
    list.replaceChildren(...entries);
    list.hidden = entries.length === 0;
    $('agentUpload').querySelector('span').textContent = current && !files.length ? '发送' : '开始分析';
  }

  function collectPlan() {
    const inputs = Object.fromEntries(Object.entries(planIds).map(([key, id]) => [key, $(id).value]));
    return { ...inputs, scenarios: { base: { count: $('agentCount').value, everyDays: $('agentGap').value } } };
  }

  function fillPlan(input) {
    for (const [key, id] of Object.entries(planIds)) $(id).value = input?.[key] ?? (key === 'startDate' ? today() : '');
    $('agentCount').value = input?.scenarios?.base?.count ?? 6;
    $('agentGap').value = input?.scenarios?.base?.everyDays ?? 7;
  }

  function card(parent, heading, className = '') {
    const panel = node('section', undefined, 'agent-card ' + className);
    panel.append(node('h2', heading));
    parent.append(panel);
    return panel;
  }

  function facts(parent, items) {
    const dl = node('dl', undefined, 'agent-facts');
    for (const [key, value] of items) {
      const item = node('div');
      item.append(node('dt', key), node('dd', value));
      dl.append(item);
    }
    parent.append(dl);
  }

  function renderEvidence(parent, session) {
    const review = session.review;
    const shown = Object.entries(review.fields).filter(([, field]) => field.candidates.length && field.policy !== '不适用');
    if (!shown.length) return;
    const details = node('details', undefined, 'agent-card agent-evidence');
    details.id = 'evidence';
    details.open = location.hash === '#evidence';
    details.append(node('summary', '查看条款原文和字段状态'));
    const terms = node('ul');
    for (const [key, field] of shown) {
      const row = node('li');
      row.append(node('strong', field.label), node('p', field.policy + (field.value ? ' · ' + field.value : ''), 'muted'));
      const seen = new Set();
      for (const item of field.candidates.slice(0, 5)) {
        if (seen.has(item.value)) continue;
        seen.add(item.value);
        const image = session.images.find(image => image.id === item.imageId);
        row.append(node('p', item.quote));
        if (image) row.append(link('查看截图 · ' + image.name, image.url));
        if (session.source === 'agent' && field.policy !== '已确认' && !['actualPrice', 'refund'].includes(key)) {
          row.append(action('确认此条款 · ' + item.value, () => {
            const accepted = window.confirm('确认这条内容适用于当前套餐？\n' + item.quote);
            if (accepted) update({ confirm: { field: key, value: item.value } });
          }));
        }
      }
      terms.append(row);
    }
    details.append(terms);
    parent.append(details);
  }

  function renderCostBars(panel, base, ranges) {
    const entries = [];
    if (base.cash.totalCents != null) entries.push(['预付方案', base.cash.totalCents]);
    else for (const range of ranges) {
      for (const branch of range.branches) {
        const cash = branch.outcomes.find(item => item.id === 'base')?.cash;
        if (cash != null) entries.push([branch.label, cash]);
      }
    }
    if (base.payAsYouGoCents != null) entries.push(['按次基准', base.payAsYouGoCents]);
    if (entries.length < 2) {
      for (const [label, value] of entries) panel.append(node('p', label + ' ' + money(value)));
      return;
    }
    const chart = node('ul', undefined, 'agent-cost-bars');
    chart.setAttribute('aria-label', '正常情景支出对比');
    const ceiling = Math.max(1, ...entries.map(([, value]) => value));
    for (const [label, value] of entries) {
      const row = node('li');
      const line = node('div', undefined, 'agent-cost-line');
      line.append(node('span', label), node('strong', money(value)));
      const track = node('div', undefined, 'agent-cost-track');
      track.setAttribute('aria-hidden', 'true');
      const fill = node('span');
      fill.style.width = (value / ceiling * 100) + '%';
      track.append(fill);
      row.append(line, track);
      chart.append(row);
    }
    panel.append(chart);
  }


  const termLabels = {
    purchase: '购买后有效期', duration: '使用期限', weekday: '周一至周五', weekend: '周六、周日',
    daily: '每天最长使用', reserve: '预约要求', refund: '退款口径', fee: '退款手续费',
  };

  function term(offer, key, unknown = '未识别') {
    const values = (offer.evidence[key] ?? []).map(item => item.value);
    if (values.length > 1) return values.join(' / ') + '（待核对）';
    return values[0] ?? unknown;
  }

  function hoursAnswer(offer,question){
    const time=Compare.parseArrivalQuestion(question);
    const check=(key,arrival)=>{
      const value=term(offer,key,'');
      if(!value)return '截图未写明';
      const span=/^(\d\d:\d\d)[–—~-](\d\d:\d\d)$/.exec(value);
      if(!span||!arrival)return value;
      return (arrival>=span[1]&&arrival<span[2]?'在可用时段内':'不在可用时段内')+'（'+value+'）';
    };
    const work=check('weekday',time?.workdays??time?.time),weekend=check('weekend',time?.weekends??time?.time);
    if(work===weekend)return work==='截图未写明'?'截图没有写明可用时段。':'每天'+work+'。';
    return '工作日'+work+'，周末'+weekend+'。';
  }

  function benefits(offer) {
    if (offer.type === 'visits' && offer.units) return offer.units + ' 次';
    if (offer.type === 'single') return '1 次';
    if (offer.type === 'period' && offer.duration) {
      return (offer.evidence.duration?.some(item => /连续/.test(item.quote)) ? '连续 ' : '') + offer.duration + ' 天';
    }
    return Compare.labels[offer.type] ?? '未识别';
  }

  function comparisonIntro() {
    const visits = comparison.offers.find(offer => offer.type === 'visits');
    const period = comparison.offers.find(offer => offer.type === 'period');
    const split = visits && period
      ? visits.shortName + '可分次使用，' + period.shortName + '按期限使用。'
      : '可以先对照每个套餐的权益和适用条件。';
    const weekdayDiffers = new Set(comparison.offers.map(offer => term(offer, 'weekday', '')).filter(Boolean)).size > 1;
    return '这批截图可分成 ' + comparison.offers.length + ' 个套餐。' + split +
      (weekdayDiffers ? '工作日可用时段也不同。先确认你通常几点去，再看实际到访成本。' : '再按你的实际用量看成本。');
  }

  function comparisonHref() {
    return '/comparison.html?' + new URLSearchParams({ analysisId: current.analysisId });
  }

  function renderPackageCards(parent) {
    const cards = node('div', undefined, 'agent-package-grid');
    for (const offer of comparison.offers) {
      const tile = node('article', undefined, 'agent-package');
      tile.append(node('h3', offer.shortName + (offer.version ? ' · ' + offer.version : '')), node('p', offer.price === null ? '价格待确认' : money(offer.price), 'agent-package-price'));
      if (offer.detail) tile.append(node('p', offer.detail, 'muted'));
      let metric = benefits(offer);
      if (offer.price !== null && offer.type === 'visits' && offer.units) {
        metric = money(Math.round(offer.price / offer.units)) + '/次 · 按 ' + offer.units + ' 次用满';
      }
      if (offer.price !== null && offer.type === 'period' && offer.duration) {
        metric = money(Math.round(offer.price / offer.duration)) + '/天 · 按 ' + offer.duration + ' 天每天使用';
      }
      tile.append(node('p', metric, 'agent-package-metric'));
      cards.append(tile);
    }
    parent.append(cards);
  }

  function renderTermTable(parent) {
    const frame = node('div', undefined, 'agent-compare-table-frame');
    frame.tabIndex = 0;
    const table = node('table', undefined, 'agent-compare-table');
    table.setAttribute('aria-label', '套餐条款对照');
    const head = table.createTHead().insertRow();
    for (const title of ['对比项', ...comparison.offers.map(offer => offer.shortName)]) {
      const cell = node('th', title);
      cell.scope = 'col';
      head.append(cell);
    }
    const rows = table.createTBody();
    const fields = [['使用额度', benefits], ...['purchase', 'weekday', 'weekend', 'daily', 'reserve'].map(key =>
      [termLabels[key], offer => term(offer, key)])];
    for (const [label, format] of fields) {
      const row = rows.insertRow();
      const cell = node('th', label);
      cell.scope = 'row';
      row.append(cell, ...comparison.offers.map(offer => node('td', format(offer))));
    }
    frame.append(table);
    parent.append(frame);
  }

  function previewHorizon(visits) {
    return previewDays ?? (comparison?.horizon && Math.max(comparison.horizon, visits));
  }

  function scenarioSummary(visits, horizon = previewHorizon(visits)) {
    const rows = packages.map(offer => {
      const limit = purchaseLimits[offer.images[0].id];
      const row = Compare.packagePreview(offer, visits, horizon, limit);
      const alternative = Compare.purchaseAlternative(offer, visits, horizon, limit);
      let durationScenario;
      if (!row && offer.type === 'period' && horizon && !offer.duration) {
        for (const candidate of offer.evidence.duration ?? []) {
          const days = Number.parseInt(candidate.value, 10);
          const result = Compare.packagePreview({ ...offer, duration: days }, visits, horizon);
          if (result?.missing === 0 && (!durationScenario || days < durationScenario.days)) durationScenario = { days, row: result };
        }
      }
      return { offer, row, alternative, durationScenario };
    });
    const complete = rows.filter(item => item.row?.missing === 0).sort((a, b) => a.row.paid - b.row.paid);
    const short = rows.filter(item => item.row?.missing > 0).map(({ offer, row, alternative }) =>
      offer.shortName + '按当前条件还差 ' + row.missing + ' 次' + (alternative ? '，可查看多份条件试算' : ''));
    let recommendation = '';
    if (complete.length > 1 && complete[0].row.paid < complete[1].row.paid) {
      recommendation = '如果这 ' + visits + ' 次都符合日期和时段，' + complete[0].offer.shortName + '的试算支出更低。';
    } else if (complete.length === 1 && short.length) {
      recommendation = complete[0].offer.shortName + '按当前条件可覆盖计划。' + short.join('；') + '。';
    } else if (short.length) {
      recommendation = short.join('，') + '。';
    }
    if(comparison?.unmatched.length||rows.some(item=>!item.row&&item.offer.recognitionBlocked?.length))recommendation='仍有可能改变选择的截图或识别疑点，先核对后再确定购买方案。';
    return { rows, complete, recommendation };
  }

  function answerPlan(plan) {
    const caps = packages.flatMap(offer => {
      const requested = purchaseLimits[offer.images[0].id];
      if (!requested) return [];
      if (offer.stackingBlocked && requested > 1) {
        return [offer.shortName + '的截图写有同款不可叠加，本次按一份试算。'];
      }
      if (offer.limit > 0 && requested > offer.limit) {
        return [offer.shortName + '的截图限购 ' + offer.limit + ' 份，和你提供的 ' + requested + ' 份有出入，先按截图限购试算。'];
      }
      return ['按你提供的条件，' + offer.shortName + '最多购买 ' + requested + ' 份。'];
    });
    if (plan?.conflicting) return '你提到的用量有不同口径。请确认每周几次、持续几周，或者直接告诉我总共去几次。';
    if (!plan?.visits) {
      const question = plan?.frequency ? '已按每周 ' + plan.frequency + ' 次记录。你准备持续几周？' :
        plan?.weeks ? '已按连续 ' + plan.weeks + ' 周记录。你每周准备去几次？' :
          '你计划总共去几次？也可以告诉我每周频率和持续周数。';
      return [...caps, question].join(' ');
    }
    const { visits, weeks, frequency, days } = plan;
    if (days && visits > days) return '这段计划有 ' + visits + ' 次到访、' + days + ' 天。请确认是否同一天会去多次，再核对卡券的扣次方式。';
    const planned = frequency && weeks
      ? '每周 ' + frequency + ' 次，连续 ' + weeks + ' 周，共 ' + visits + ' 次。'
      : '按你计划的 ' + visits + ' 次比较。';
    const horizon = days ?? (comparison?.horizon && Math.max(visits, comparison.horizon));
    const { rows, recommendation } = scenarioSummary(visits, horizon);
    const details = rows.map(({ offer, row, alternative }) => {
      if (!row) {
        if (offer.type === 'period' && offer.duration && horizon > offer.duration) {
          return offer.shortName + '的 ' + offer.duration + ' 天使用期限覆盖不了这 ' + horizon + ' 天的计划。';
        }
        return offer.shortName + '的价格、时长或有效期条件不足，暂不能完整比较。';
      }
      const purchase = row.quantity + ' 份' + offer.shortName + '共 ' + money(row.paid);
      const coverage = '，可覆盖 ' + row.covered + '/' + visits + ' 次';
      const remainder = offer.type === 'visits' ? '，' + row.quota + ' 次权益中剩 ' + row.left + ' 次' : '';
      const branch = alternative ? ' 若可买并合用 ' + alternative.quantity + ' 份，' + money(alternative.paid) +
        ' 可覆盖全部 ' + visits + ' 次。' : '';
      return purchase + coverage + remainder + '。' + branch;
    });
    return [planned, ...caps, ...details, recommendation || '按到访日期和时段符合条款试算。'].join(' ');
  }

  function applyPlanPreview(plan) {
    if (!comparison || !plan?.visits || (plan.days && plan.visits > plan.days)) return;
    previewVisits = plan.visits;
    previewDays = plan.days ?? null;
  }

  function renderComparisonPreview(parent, updateIssues) {
    const horizonDays = previewHorizon(previewVisits);
    const sample = scenarioSummary(previewVisits, horizonDays);
    if (!sample.rows.some(item => item.row)) {
      updateIssues(sample, previewVisits);
      return;
    }
    parent.append(node('h2', '实际使用成本'));
    const preview = node('section', undefined, 'agent-compare-preview');
    const caption = node('label');
    caption.htmlFor = 'agentCompareVisits';
    caption.tabIndex = -1;
    const slider = node('input');
    Object.assign(slider, { type: 'range', id: 'agentCompareVisits', min: '1', max: String(Math.min(Math.max(comparison.maximum, previewVisits), horizonDays ?? Infinity)), step: '1', value: String(previewVisits) });
    const grid = node('div', undefined, 'agent-preview-grid');
    const note = node('p', undefined, 'agent-compare-note');
    const refresh = () => {
      const count = Number(slider.value);
      previewVisits = count;
      const horizon = horizonDays ? horizonDays + ' 天内' : '';
      caption.textContent = '假设' + horizon + '到访 ' + count + ' 天';
      const summary = scenarioSummary(count, horizonDays);
      grid.replaceChildren(...summary.rows.map(({ offer, row, alternative }) => {
        const item = node('div');
        item.append(node('p', offer.shortName, 'muted'));
        if (!row) item.append(node('strong', '条件不足'));
        else {
          item.append(node('strong', money(row.perVisit) + '/到访日'),
            node('p', row.quantity + ' 份 · ' + money(row.paid) + ' · 可覆盖 ' + row.covered + '/' + count + ' 天', 'muted'));
          if (row.missing) {
            const gap = alternative ? '按一份条件，还差 ' : '按当前条件，还差 ';
            item.append(node('p', gap + row.missing + ' 天', 'agent-cost-gap'));
          }
          const key = offer.images[0].id;
          if (alternative) {
            const branch = node('div', undefined, 'agent-stack-trial');
            const label = '若能买并合用 ' + alternative.quantity + ' 份，' + money(alternative.paid) +
              ' 可覆盖 ' + alternative.covered + '/' + count + ' 天。';
            branch.append(node('strong', label), node('p', '是否允许同一人多买并合用，仍需向商家核实。', 'muted'),
              action('按此条件试算', () => {
                purchaseLimits[key] = alternative.quantity;
                saveChat();
                refresh();
                caption.focus({ preventScroll: true });
              }));
            item.append(branch);
          } else if (Object.hasOwn(purchaseLimits, key) && !offer.stackingBlocked && ['visits','single'].includes(offer.type)) {
            item.append(node('p', '购卡份数按当前试算条件，以商家条款为准。', 'muted'),
              action('移除这项试算条件', () => {
                delete purchaseLimits[key];
                saveChat();
                refresh();
                caption.focus({ preventScroll: true });
              }, 'ghost'));
          }
        }
        return item;
      }));
      note.textContent = summary.recommendation || '具体能否覆盖，要按你的到访日期与时段核对。';
      updateIssues(summary, count);
      renderBadges();
    };
    slider.addEventListener('input', refresh);
    slider.addEventListener('change', saveChat);
    refresh();
    preview.append(caption, slider, grid,
      node('p', '按每个到访日使用一次。已知购买上限和已选试算条件会计入结果，未计额外补买费用。', 'muted'), note);
    parent.append(preview);
  }

  function rankedIssues(summary, count) {
    return Issues.rank(comparison.issues, summary, count, comparison.histories);
  }

  async function requestIssues(input) {
    const target = comparison;
    const result = await request(endpoint(current.analysisId) + '/issues', input);
    if (target !== comparison || result.history.length < target.historyCount) return;
    const histories = Object.create(null);
    for (const event of result.history) (histories[event.issueId] ??= []).push(event);
    Object.assign(target, { issues: result.issues, histories, historyCount: result.history.length,
      rules: result.rules, historyError: '' });
    if(result.session){
      current=result.session;
      // The old issue panel can finish its save callback before the new workbench renders.
      setTimeout(async()=>{comparison=undefined;await loadComparison(current);render();},0);
    }
  }

  function answerComparison(question, topics, plan, updatedPlan) {
    const lines = [];
    if (updatedPlan || topics.includes('value') || !topics.length && /划算|值得|更省|买哪个|选哪个|怎么选|哪[个款].{0,6}合适/.test(question)) {
      lines.push(answerPlan(plan));
    }
    const named=comparison.offers.filter(offer=>offer.shortName&&question.includes(offer.shortName));
    const collect = format => lines.push(...(named.length?named:comparison.offers).map(offer => offer.shortName + ' · ' + format(offer)));
    if (topics.includes('refund') || /退款|能退|可退/.test(question)) {
      collect(offer => term(offer, 'refund', '退款口径待确认') + '。' + term(offer, 'fee', ''));
    }
    if (topics.includes('validity') || /有效期|过期|到期/.test(question)) {
      collect(offer => {
        const group=current.recognition?.groups.find(g=>g.imageIds.includes(offer.images[0]?.id));
        const issue=group&&Compare.activeIssues(group).find(i=>i.field==='purchaseValidityDays'&&i.kind==='conflict');
        const purchase=term(offer,'purchase',''),duration=term(offer,'duration','');
        if(issue)return Compare.issueText(group,issue).split('请问')[0]+(duration?'另有“连续使用 '+duration+'”的说明。':'')+'请核对本次订单适用的期限。';
        return [purchase?'购买后 '+purchase+'内有效。':'',
          duration?'使用期限为 '+duration+'。':''].join('')||'截图没有写明有效期。';
      });
    }
    if (topics.includes('coverage') || !topics.length && /白天|晚上|周末|时段|工作日|营业时间|中午|下午|点|能用|可以用/.test(question)) {
      collect(offer=>hoursAnswer(offer,question));
    }
    if (topics.includes('price') || /多少[钱元]|报价|价格/.test(question)) {
      collect(offer => offer.price === null ? '价格待确认。' : money(offer.price) + '。');
    }
    if (topics.includes('conflicts') || /冲突|矛盾|还缺什么/.test(question)) {
      const visits = plan?.visits ?? previewVisits;
      const issues = rankedIssues(scenarioSummary(visits, plan?.days ?? previewHorizon(visits)), visits).filter(issue => !issue.deferred);
      lines.push(issues.length ? '当前优先核对：' +
        issues.slice(0, 2).map(issue => issue.offerName + '的' + issue.title).join('、') + '。' : '当前截图未发现需要优先核对的疑点。');
    }
    return lines.length ? lines.join('\n') : comparisonIntro();
  }

  async function loadComparison(session) {
    if (session.source !== 'agent' || (!session.review&&!session.recognition) || !session.images.length) return;
    try {
      const { images, grouping } = await request(endpoint(session.analysisId) + '/comparison');
      const byId = new Map(images.map(image => [image.id, image]));
      const ordered = session.images.map(image => byId.get(image.id)).filter(Boolean);
      const grouped = grouping ? {groups:grouping.groups.map(ids=>ids.map(id=>byId.get(id)).filter(Boolean)),unmatched:grouping.unmatched.map(id=>byId.get(id)).filter(Boolean),inferred:grouping.inferred} : Compare.groupPackages(ordered);
      const displayedGroups=session.selectedGroupId&&session.recognition?grouped.groups.filter(group=>session.recognition.groups.find(g=>g.id===session.selectedGroupId)?.imageIds.includes(group[0]?.id)):grouped.groups;
      packages = displayedGroups.map((images, index) => {
        const offer = Compare.packageSummary(images);
        return { ...offer, shortName: offer.shortName || '方案 ' + (index + 1) };
      });
      const offers = packages;
      const horizon = Math.min(60, ...offers.filter(offer => offer.type === 'period' && offer.duration).map(offer => offer.duration));
      const hasHorizon = offers.some(offer => offer.type === 'period' && offer.duration);
      const maximum = hasHorizon ? horizon : Math.min(60, Math.max(15, ...offers.map(offer => offer.units ?? 0)));
      if (offers.length > 1 && !session.selectedGroupId) comparison = { offers, horizon: hasHorizon ? horizon : null, maximum, ...grouped,
        issues: Issues.catalog(offers), histories: Object.create(null), historyCount: 0, rules: [], historyError: '' };
      previewVisits = Math.max(1, Math.round(maximum * .4));
      previewDays = null;
      const recoverLimits = purchaseLimits === null;
      purchaseLimits ??= {};
      let recoveredPlan;
      let changed = recoverLimits;
      chat = chat.map(turn => {
        if (session.decisionTask) return turn;
        const plan = turn.plan ?? Compare.parseVisitPlan(turn.question, recoveredPlan ?? {});
        if (plan) recoveredPlan = plan;
        const purchase = recoverLimits ? Compare.parsePurchaseLimits(turn.question, offers) : null;
        const recoveredPurchase = Object.keys(purchase?.limits ?? {}).length > 0;
        if (recoveredPurchase) Object.assign(purchaseLimits, purchase.limits);
        if ((!plan || turn.plan) && !recoveredPurchase) return turn;
        changed = true;
        if (comparison || Object.keys(purchaseLimits).length) {
          return { ...turn, ...(plan ? { plan } : {}), answer: answerPlan(recoveredPlan) };
        }
        return { ...turn, plan };
      });
      applyPlanPreview(recoveredPlan);
      if (comparison && Number.isInteger(savedPreview?.visits) && savedPreview.visits > 0 &&
          (!savedPreview.days || savedPreview.visits <= savedPreview.days)) {
        previewVisits = savedPreview.visits;
        previewDays = savedPreview.days ?? null;
      }
      if(session.decisionTask?.result?.base) previewVisits=session.decisionTask.result.base.visits;
      if (changed) saveChat();
      if (comparison) {
        try { await requestIssues({ action: 'sync' }); }
        catch { comparison.historyError = '暂时无法加载历史疑点，仍可查看本次试算。'; }
      }
    } catch {
      // The original single-package view is still available if supporting evidence cannot load.
    }
  }

  function renderComparison(parent) {
    parent.classList.add('agent-comparison');
    if(current.decisionTask){
      const details=node('details');
      details.append(node('summary','查看套餐原文与条款对比'));
      parent.append(details);
      parent=details;
    }else parent.append(node('p', comparisonIntro(), 'agent-compare-lead'), node('h2', '套餐对比'));
    renderPackageCards(parent);
    renderTermTable(parent);
    if (comparison.inferred || comparison.unmatched.length) {
      const parts = [];
      if (comparison.inferred) parts.push(comparison.inferred + ' 张条款页按上传顺序暂归入相邻套餐');
      if (comparison.unmatched.length) parts.push(comparison.unmatched.length + ' 张截图暂未分组');
      parent.append(node('p', parts.join('，') + '，请在对比面板核对。', 'muted'));
    }
    const { panel, update } = IssueUI.create({ state: comparison, send: requestIssues,
      onChange: renderBadges, node, action, link });
    if(current.decisionTask) update(scenarioSummary(previewVisits),previewVisits);
    else renderComparisonPreview(parent, update);
    parent.append(panel);
    if(current.decisionTask){
      parent.append(link('进入多套餐对比',comparisonHref(),'button'));
      return;
    }
    parent.append(node('h2', '时段与条款补充核对'));
    const schedules = comparison.offers.filter(offer => offer.evidence.weekday?.length === 1)
      .sort((a, b) => term(a, 'weekday').localeCompare(term(b, 'weekday')));
    if (schedules.length === 2 && term(schedules[0], 'weekday').slice(0, 5) < term(schedules[1], 'weekday').slice(0, 5)) {
      const earlier = schedules[0];
      const later = schedules[1];
      parent.append(node('p', '需要在工作日较早到店，可以先看' + earlier.shortName + '。' +
        later.shortName + '工作日从 ' + term(later, 'weekday').slice(0, 5) + ' 开始可用。两种套餐都符合时段时，再按预计到访天数比较。'));
    } else {
      parent.append(node('p', '先确认每份套餐能覆盖你的到访日期、时段和次数，再比较所需支出。'));
    }
    if (!chat.findLast(turn => turn.plan)?.plan.visits) {
      parent.append(node('p', '你计划总共去几次，通常在什么时段？', 'agent-compare-followup'));
    }
    const links = node('div', undefined, 'agent-actions');
    links.append(link('进入多套餐对比', comparisonHref(), 'button'),
      action('继续提问', () => $('agentPrompt').focus()));
    parent.append(links);
  }

  function render() {
    const conversation = $('conversation');
    const scrollTop = conversation.scrollTop;
    const hasTask=Boolean(current?.recognition&&current?.decisionTask);
    $('planBar').hidden=!hasTask;
    $('agentMain').classList.toggle('has-task',hasTask);
    if(!hasTask){
      $('planSheet').replaceChildren();
      if(showingPlan)showPlan(false);
    }
    privacyState();
    conversation.replaceChildren();
    conversation.hidden = !current && !chat.length;
    $('agentPrompt').placeholder = conversation.hidden ? homePrompt : '继续提问或调整计划…';
    $('agentMain').classList.toggle('has-chat', !conversation.hidden);
    const composer = $('agentForm');
    if (conversation.hidden && conversation.previousElementSibling !== composer) conversation.before(composer);
    if (!conversation.hidden && conversation.nextElementSibling !== composer) conversation.after(composer);
    $('agentReset').hidden = !current && !chat.length;
    const materialsBlocked = current?.decisionTask?.questions?.[0]?.key === 'materials';
    $('agentRetry').hidden = !current?.error && !materialsBlocked;
    $('agentRecalculate').hidden = !current?.result;
    $('agentPlan').hidden = !current||hasTask||Boolean(comparison);
    for(const element of $('agentPlan').querySelectorAll('input'))element.disabled=$('agentPlan').hidden;
    $('agentDemo').hidden = !conversation.hidden;
    renderBadges();
    renderAttachments();
    if (!current) {
      renderChat(conversation);
      return;
    }
    let reply = node('div', undefined, 'agent-reply');
    if(!hasTask)reply.append(node('span', 'Vericard', 'agent-speaker'));
    conversation.append(reply);
    const userMessage = current.source === 'demo' ? '体验次卡示例' : '已上传 ' + current.images.length + ' 张截图';
    const opening = chat.find(turn => turn.opening);
    const uploadBubble = node('div', undefined, 'agent-user');
    uploadBubble.append(node('p', userMessage));
    if (comparison&&!hasTask) {
      const thumbs = node('div', undefined, 'agent-compare-thumbnails');
      for (const [index, image] of current.images.entries()) {
        const anchor = link(undefined, image.url);
        const preview = node('img');
        preview.src = image.url;
        preview.alt = '上传截图 ' + (index + 1);
        preview.loading = 'lazy';
        anchor.append(preview);
        thumbs.append(anchor);
      }
      uploadBubble.prepend(thumbs);
    }
    if (opening) {
      uploadBubble.append(node('p', opening.question));
      if (opening.answer&&!hasTask) reply.replaceChildren(answerBubble(opening));
    }
    conversation.prepend(uploadBubble);
    renderDecisionTask(reply,current);
    renderRecognition(reply,current);
    if (comparison) {
      $('agentRecalculate').hidden = true;
      renderComparison(reply);
      finishTaskView(conversation,reply,scrollTop);
      return;
    }
    const mainReply=reply;
    if(hasTask){
      const details=node('details');details.append(node('summary','单卡条款与独立试算'));reply.append(details);reply=details;
    }
    if (current.error) reply.append(node('p', '识别没有完成：' + current.error));
    const review = current.review;
    if (review) {
      const summary = card(reply, review.name, 'agent-summary');
      const list = Object.entries(summaryFields).flatMap(([key, label]) => {
        const field = review.fields[key];
        if (!field || field.policy === '不适用' || (!field.value && !field.candidates.length)) return [];
        return [[label, field.value ? field.value + (field.policy === '已提取' ? ' · 待确认' : '') : '存在冲突']];
      });
      const dates = review.timeline;
      if (dates?.purchaseValidityDays?.length) list.push(['购买后有效',Compare.validityQuestion(dates.purchaseValidityDays)]);
      if (dates?.continuousDays?.length) list.push(['连续使用',dates.continuousDays.join(' / ')+' 天 · 起算待核对']);
      if (dates?.firstRedemptionDays) list.push(['最晚第一次使用', '购买后 ' + dates.firstRedemptionDays + ' 天内']);
      if (dates?.expiryDate || dates?.expiryDays) {
        list.push(['权益到期', dates.expiryDate ?? '核销后 ' + dates.expiryDays + ' 天']);
      }
      facts(summary, list.length ? list : [['套餐字段', '当前资料未提供可用字段']]);
      if (review.unsupportedType) {
        summary.append(node('p', review.unsupportedType), link('打开多套餐比较', '/comparison.html'));
      }
      if (review.conflicts?.length) {
        const conflicts = node('details', undefined, 'agent-card agent-evidence');
        conflicts.append(node('summary', '查看 ' + review.conflicts.length + ' 项条款冲突'));
        reply.append(conflicts);
        for (const key of review.conflicts) {
          const field = review.fields[key];
          const title = node('h3', field.label);
          conflicts.append(title);
          for (const item of field.candidates.slice(0, 4)) {
            const image = current.images.find(image => image.id === item.imageId);
            conflicts.append(node('p', item.quote));
            if (image) conflicts.append(link('查看这张截图', image.url, 'agent-conflict-link'));
          }
        }
      }

    }
    for (const question of current.questions.filter(q=>!current.decisionTask||!['referencePriceCents','activationDate','extraFeesCents'].includes(q.key))) {
      const panel = card(reply, question.title);
      const choices = node('div', undefined, 'agent-actions');
      for (const branch of question.branches) {
        choices.append(action(branch.label, () => update({ answer: { key: question.key, label: branch.label } })));
      }
      if (['referencePriceCents', 'activationDate', 'extraFeesCents'].includes(question.key)) {
        choices.append(action('填写使用计划', () => { $('agentPlan').open = true; $('agentService').focus(); }));
      }
      choices.append(action('暂不清楚', () => update({ skip: question.key })));
      panel.append(choices);
    }
    for (const answer of Object.values(current.answers)) reply.append(node('p', answer.label, 'agent-user'));
    if (current.skipped.length) reply.append(node('p', '暂不清楚，先看可试算结果。', 'agent-user'));
    const result = current.result;
    const base = result?.analysis?.scenarios.find(item => item.input.id === 'base')?.result;
    if (base) {
      const panel = card(reply, '正常情景试算', 'agent-result');
      if (base.cash.totalCents == null) panel.append(node('p', result.ranges?.length
        ? '先看不同条款口径下的支出。' : '条件未齐，请核对条款或补充使用计划。'));
      renderCostBars(panel, base, result.ranges ?? []);
      panel.append(node('p', '退款金额待核实。', 'muted'));
      if (result.assumptions?.length) {
        const assumptions = node('details');
        const list = node('ul');
        result.assumptions.forEach(value => list.append(node('li', value)));
        assumptions.append(node('summary', '查看试算前提'), list);
        panel.append(assumptions);
      }
    }
    if (review) renderEvidence(reply, current);
    const steps = [...current.steps, ...(result?.steps ?? [])];
    if (steps.length) {
      const detail = node('details', undefined, 'agent-card');
      const list = node('ol');
      steps.forEach(step => list.append(node('li', step.result)));
      detail.append(node('summary', '查看分析步骤'), list);
      reply.append(detail);
    }
    const links = node('div', undefined, 'agent-actions');
    if (result) links.append(link('进入消费看板', '/decision.html?' + new URLSearchParams({ analysisId: current.analysisId }), 'button'));
    if (current.cardId&&!hasTask) links.append(link('查看已登记卡片', '/wallet.html?card=' + encodeURIComponent(current.cardId), 'button secondary'));
    if (current.source === 'agent' && review) {
      links.append(link('进入多套餐对比', '/comparison.html?' + new URLSearchParams({ analysisId: current.analysisId }), 'button secondary'));
    }
    if (result&&!hasTask) links.append(action('继续提问', () => $('agentPrompt').focus()));
    if (links.childNodes.length) reply.append(links);
    finishTaskView(conversation,mainReply,scrollTop);
  }

  const recognitionLabel=field=>field==='image'?'截图质量':window.KDZExtract?.labels[field]??field;
  function regionPreview(image,region){
    if(!image||!region||region.width<1||region.height<1)return null;
    const canvas=node('canvas',undefined,'agent-region-preview');
    canvas.setAttribute('role','img');canvas.setAttribute('aria-label','本次复核所用的原图区域');
    const scale=Math.min(2,640/region.width);
    canvas.width=Math.max(1,Math.round(region.width*scale));canvas.height=Math.max(1,Math.round(region.height*scale));
    const source=new Image();
    source.onload=()=>{
      const context=canvas.getContext('2d');
      context?.drawImage(source,region.left,region.top,region.width,region.height,0,0,canvas.width,canvas.height);
    };
    source.onerror=()=>{canvas.hidden=true;};
    source.src=image.url;
    return canvas;
  }
  function renderRecognition(parent,session){
    const recognition=session.recognition;
    if(!recognition)return;
    const panel=node('details',undefined,'agent-card recognition-panel');
    panel.append(node('summary','核对截图和使用规则（'+recognition.groups.length+' 个套餐）'));
    panel.open=Boolean(recognition.unmatched.length || !recognition.groups.length || session.decisionTask?.questions?.[0]?.key==='materials');
    parent.append(panel);
    panel.append(node('p',recognition.groups.length+' 个套餐 · '+recognition.unmatched.length+' 张归属待确认 · '+recognition.localRegions+' 处局部重读'));
    for(const group of recognition.groups){
      const entry=node('div',undefined,'agent-card');
      entry.append(node('strong',group.name),node('p',group.imageIds.length+' 张截图 · '+(group.grouping==='user_confirmed'?'已确认归属':'建议归组')  ,'muted'));
      const thumbs=node('div',undefined,'agent-compare-thumbnails');
      for(const id of group.imageIds){
        const img=session.images.find(i=>i.id===id);if(!img)continue;
        const a=link(undefined,img.url);const preview=node('img');preview.src=img.url;preview.alt=img.name;preview.loading='lazy';a.append(preview);thumbs.append(a);
      }
      entry.append(thumbs);
      if(session.selectedGroupId!==group.id)entry.append(action('单独分析此套餐',()=>run('正在切换套餐…',()=>request(endpoint(session.analysisId)+'/select-group',{revision:current.revision,groupId:group.id}))));
      const blocked=group.blockedFields.filter(field=>!Object.hasOwn(group.confirmedFields??{},field));
      if(blocked.length)entry.append(node('p','仍需确认：'+blocked.map(recognitionLabel).join('、'),'muted'));
      const details=node('details');
      const events=group.events??[];
      details.open=false;
      details.append(node('summary','识别核验记录（'+events.length+' 次疑点处理）'));
      for(const event of events){
        const row=node('div',undefined,'agent-card');
        row.append(node('strong',recognitionLabel(event.field??'条款理解')),node('p',event.reason));
        if(event.original)row.append(node('p','首次读取：'+event.original,'muted'));
        for(const attempt of event.attempts)row.append(node('p',attempt.tool+' · '+(attempt.outcome==='failed'?'失败':attempt.outcome==='unknown'?'未读清':attempt.values?.join(' / ')||'已完成')+(attempt.cacheHit?' · 缓存':'')+(attempt.reason?' · '+attempt.reason:'')));
        row.append(node('p',event.status==='corroborated'?'两路识别一致，仍待用户确认':event.status==='candidate'?'本地重新读取，保留候选':'待复核'));
        const img=session.images.find(i=>i.id===event.imageId);
        const preview=regionPreview(img,event.region);
        if(preview)row.append(preview);
        if(img)row.append(link('查看原图',img.url));
        details.append(row);
      }
      if(events.length)entry.append(details);
      const issues=node('details');issues.open=group.id===session.selectedGroupId||group.blockedFields.length>0;
      const unique=[...new Map([...Compare.activeIssues(group)].reverse().map(issue=>[Compare.issueText(group,issue),issue])).entries()].reverse();
      if(unique.length)issues.append(node('summary','购买前问商家（'+unique.length+'）'));
      for(const [message,issue] of unique){
        const row=node('div',undefined,'agent-card');
        row.append(node('p',message));
        if(Object.hasOwn(group.confirmedFields??{},issue.field))row.append(node('p','用户核对值：'+group.confirmedFields[issue.field],'muted'));
        if(issue.candidates?.length)for(const value of issue.candidates.slice(0,5)){
          row.append(node('p',String(value.value)+' · '+(value.quote??''),'muted'));
        }
        const source=session.images.find(i=>i.id===issue.imageId);
        if(source)row.append(link('查看疑点原图',source.url));
        if(issue.kind!=='meaning'&&session.selectedGroupId===group.id&&['price','total','purchaseLimit','dailyPurchaseLimit','purchaseValidityDays','purchaseDays','expiryDays','continuousDays','planType','unit','schedule','reservation','stackingAllowed'].includes(issue.field)&&
          session.review?.fields[issue.field]?.verification!=='用户核对'&&session.review?.fields[issue.field]?.policy!=='不适用'){
          const input=node('input');input.type='text';input.placeholder=issue.field==='stackingAllowed'?'yes / no':issue.field==='planType'?'次数 / 期限 / 储值 / 时长':'填写你已核实的值';
          input.maxLength=200;
          const label=node('label',recognitionLabel(issue.field));label.append(input);row.append(label);
          row.append(action('采用我的核对值',()=>{if(input.value.trim())update({manualConfirm:{field:issue.field,value:input.value.trim()}});}));
        }
        issues.append(row);
      }
      if(unique.length)entry.append(issues);
      panel.append(entry);
    }

    const assignment=node('details');assignment.open=recognition.unmatched.length>0;
    assignment.append(node('summary','调整截图归属'));
    const selectors=[];
    for(const img of session.images){
      const row=node('div',undefined,'agent-actions');
      const a=link(img.name||'截图',img.url);
      const select=node('select');select.setAttribute('aria-label','截图 '+img.name+' 的归属');
      const unknown=node('option','暂未归属');unknown.value='';select.append(unknown);
      recognition.groups.forEach((g,index)=>{const item=node('option',g.name);item.value='g'+index;select.append(item);});
      for(let index=0;index<session.images.length;index++){const item=node('option','新套餐 '+(index+1));item.value='new'+index;select.append(item);}
      const groupIndex=recognition.groups.findIndex(g=>g.imageIds.includes(img.id));
      select.value=groupIndex>=0?'g'+groupIndex:'';
      selectors.push({id:img.id,select});
      row.append(a,select);assignment.append(row);
      const reason=recognition.reasons?.[img.id]?.reason;
      if(reason)assignment.append(node('p',reason,'muted'));
    }
    assignment.append(action('确认分组并重新核验',()=>{
      const mapped=new Map();
      for(const {id,select} of selectors){if(!select.value)continue;if(!mapped.has(select.value))mapped.set(select.value,[]);mapped.get(select.value).push(id);}
      run('正在核验调整后的分组…',()=>request(endpoint(session.analysisId)+'/regroup',{revision:current.revision,groups:[...mapped.values()],allowVisual:$('agentVision').checked}));
    }));
    panel.append(assignment);
  }

  function renderDecisionTask(parent,session){
    if(!session.recognition)return;
    const task=session.decisionTask;
    const panel=node('section',undefined,'agent-card task-details');parent.append(panel);
    if(session.selectedGroupId&&session.recognition.groups.length>1&&!session.cardId){
      panel.append(node('p','目前只看 '+session.recognition.groups.find(g=>g.id===session.selectedGroupId)?.name),action('比较全部套餐',()=>run('正在重新比较…',()=>request(endpoint(session.analysisId)+'/select-group',{revision:current.revision,groupId:null}))));
    }
    if(!task){
      panel.append(node('p','告诉我预计使用几次、到访时段、预算，我会搜索购买组合。'));
      return;
    }
    const goal=task.goal??{},result=task.result,base=result?.base,best=base?.best;
    const describe=plan=>Compare.planName(plan)||'暂不购买';
    if(best){
      const summary=card(panel,describe(best),'agent-result decision-summary');
      const stats=node('dl',undefined,'decision-stats');
      function stat(title,text){
        const col=node('div');
        col.append(node('dt',title),node('dd',text));stats.append(col);
      }
      const owned=best.items.some(i=>i.existing&&i.covered);
      stat(owned?'新增支出':best.missing?'已覆盖费用':'预计支出',money(best.cost));
      stat('预计可用',best.covered+' / '+base.visits+' 次');
      if(best.missing)stat('还差',best.missing+' 次');
      else if(owned)stat('已有权益',best.items.filter(i=>i.existing).reduce((n,i)=>n+i.covered,0)+' 次');
      else if(best.covered)stat('平均每次',money(Math.round(best.cost/best.covered)));
      summary.append(stats);
      const assumptions=[];
      if(!goal.arrivals&&result.assumptions?.some(a=>a.includes('19:00')))assumptions.push('暂按 19:00 到店');
      if(result.pendingValidity)assumptions.push('有效期待确认');
      if(best.notes.some(n=>n.includes('可用时段待确认')))assumptions.push('时段暂按可用计算');
      if(base.truncated)assumptions.push('仅列出已试算的方案');
      if(assumptions.length)summary.append(node('p',assumptions.join(' · '),'decision-caution'));
      const bill=node('dl',undefined,'plan-bill');
      for(const item of best.items){
        if(item.existing&&!item.covered)continue;
        const line=node('div');
        line.append(node('dt',Compare.planName({items:[item]})),node('dd',money(item.cost)));
        bill.append(line);
      }
      if(bill.childElementCount>1){
        const split=node('details');split.append(node('summary','费用明细'),bill);summary.append(split);
      }
      const reason=Compare.decisionReason(task,money);
      if(reason&&!result.value?.summary?.length)summary.append(node('p',reason,'plan-saving'));
      else if(result.value?.summary?.length)summary.append(node('p',result.value.summary.join(' '),'plan-saving'));
      const position=node('div',undefined,'decision-comparisons');
      summary.append(position);
      if(result.warnings?.length){
        const risks=node('details',undefined,'decision-risks');
        risks.append(node('summary',riskLabel(result.warnings)));
        for(const text of result.warnings)risks.append(node('p',text,'plan-warning'));
        summary.append(risks);
      }
      if(result.value?.details?.length){
        const value=node('details',undefined,'plan-value');
        value.append(node('summary','使用率与回本次数'));
        for(const text of result.value.details){
          if(!result.value.summary.includes(text)&&text!==reason)value.append(node('p',text));
        }
        if(value.childElementCount>1)summary.append(value);
      }
      const riskSection=summary.querySelector('.decision-risks');
      const ask=node(riskSection?'section':'details',undefined,'merchant-questions');
      ask.append(node(riskSection?'h3':'summary','买前可以这样问商家'));
      for(const item of best.items){
        const group=session.recognition.groups.find(g=>g.id===item.id);
        if(!group)continue;
        const questions=[...new Set(Compare.activeIssues(group).filter(i=>i.kind==='conflict').map(i=>Compare.issueText(group,i)))];
        const title=item.name.split(/[〖【]/)[0];
        const refund=result.warnings?.find(text=>text.startsWith(title)&&/退|手续费/.test(text.slice(title.length)));
        if(refund&&!questions.some(text=>/退|手续费/.test(text))){
          questions.push(refund.includes('手续费')?'如果没用完，剩余金额能退多少？手续费怎么算？':'用过一次后，剩下没用的部分还能退款吗？');
        }
        if(best.items.length===1&&best.notes.some(n=>n.includes('可用时段待确认'))){
          const arrival=Compare.arrivalLabel(goal);
          questions.unshift(arrival?'我通常 '+arrival+' 到店，这个时间可以用吗？':'工作日和周末分别几点可以用？');
        }
        if(questions.length)ask.append(node('p',(best.items.length>1?item.name+'\n':'')+questions.join('\n')));
      }
      if(ask.childElementCount>1)(riskSection??summary).append(ask);
      const notes=[...new Set([...(result.assumptions??[]),...(best.notes??[])])];
      if(notes.length){const d=node('details');d.append(node('summary','试算前提（'+notes.length+'）'));for(const note of notes)d.append(node('p',note,'muted'));summary.append(d);}
      const calendar=node('details');calendar.append(node('summary','每天用哪张卡'));
      const list=node('ol');
      for(const visit of best.visitPlan)list.append(node('li',[visit.date,visit.time,visit.optionName??'尚未覆盖'].filter(Boolean).join(' · ')));
      calendar.append(list);summary.append(calendar);
      const comparisons=[best,...(base.alternatives??[])].filter(a=>a.items.length&&describe(a)!=='暂不购买');
      if(comparisons.length>1){
        const d=node('details');d.open=true;
        d.append(node('summary','比较费用与可用次数'));
        const highest=Math.max(1,...comparisons.map(a=>a.cost));
        for(const a of comparisons){
          const row=node('div',undefined,'plan-comparison'+(a===best?' is-selected':'')+(a.missing?' is-partial':''));
          const label=node('div');
          label.append(node('span',(a===best?'当前 · ':'')+describe(a)),node('strong',money(a.cost)));
          const bar=node('progress');bar.max=highest;bar.value=a.cost;bar.setAttribute('aria-hidden','true');
          const notes=[a.covered+'/'+base.visits+' 次'+(a.missing?'，还差 '+a.missing+' 次':'')];
          if(a.notes.some(n=>n.includes('可用时段待确认')))notes.push('时段待确认');
          if(a.items.some(item=>{
            const group=session.recognition.groups.find(g=>g.id===item.id);
            return group&&Compare.activeIssues(group).some(i=>i.field==='purchaseValidityDays'&&i.kind==='conflict');
          }))notes.push('有效期待确认');
          row.append(label,bar,node('small',notes.join(' · '),'muted'));
          d.append(row);
        }
        position.append(d);
      }else position.remove();
    }
    if(session.cardId){
      panel.append(link('查看已登记的卡','/wallet.html?card='+encodeURIComponent(session.cardId),'button secondary'));
    }else if(best && session.source==='agent'){
      const enroll=node('details',undefined,'plan-enroll');
      enroll.append(node('summary','我已购买，登记到卡包'));
      enroll.append(node('p','购前试算不会自动入账，确认实际付款后在这里登记。请按实际订单逐张登记。确认到期日后，系统会在到期前 14 天内提示剩余次数。','muted'));
      for(const item of best.items){
        if(item.existing)continue;
        const group=session.recognition.groups.find(g=>g.id===item.id);
        const source=group&&packages.find(p=>p.images.length===group.imageIds.length&&p.images.every(i=>group.imageIds.includes(i.id)));
        if(!source)continue;
        const values=Compare.draft(source.images).values;
        if(!['visits','period','hours','single'].includes(values.type))continue;
        const dates=values.type==='visits'&&item.quantity===1?best.visitPlan.filter(v=>v.optionId===item.id&&v.date).map(v=>v.date):[];
        enroll.append(action('登记 '+item.name,()=>{
          const offer={...values,name:item.name};
          if(group.issues.some(i=>i.field==='continuousDays'&&i.kind==='meaning')){
            offer.validity='';offer.days='';
          }
          window.KDZWalletEnroll.open({offer,images:source.images,offerId:item.id,plannedDates:dates});
        }));
      }
      if(enroll.childElementCount>2)panel.append(enroll);
    }
    if(result?.scenarios?.length){
      const section=node('details');section.append(node('summary','不同条件下的方案'));panel.append(section);
      for(const scenario of result.scenarios){
        if(!scenario.result.best)continue;
        section.append(node('p',scenario.label+' · '+describe(scenario.result.best)+' · '+money(scenario.result.best.cost)+' · '+scenario.result.best.covered+'/'+scenario.result.visits+'次'));
      }
    }
    for(const question of (task.questions??[]).slice(0,1)){
      const section=card(panel,'下一步');
      section.append(node('p',question.text));
      if(question.impact&&!['arrival','weekdays','minutes'].includes(question.key))section.append(node('small','若该条件成立：'+question.impact.covered+'次覆盖，支出 '+money(question.impact.cost)));
      if(!question.key.startsWith('merchant:')&&!['wallet','materials'].includes(question.key))section.append(action('在对话中回答',()=>{showPlan(false);$('agentPrompt').focus();}));
    }
    if(task.questions?.length>1){
      const more=node('details');
      more.append(node('summary','其他待核实事项（'+(task.questions.length-1)+'）'));
      for(const item of task.questions.slice(1))more.append(node('p',item.text));
      panel.append(more);
    }
    if(result?.unavailable?.length){
      const d=node('details');d.append(node('summary','未参加计算的套餐（'+result.unavailable.length+'）'));
      for(const item of result.unavailable)d.append(node('p',item.name+'：'+item.reason));panel.append(d);
    }
    const edit=node('details',undefined,'plan-editor');edit.append(node('summary','修改消费计划'));edit.open=task.questions?.[0]?.key==='wallet';
    const controls=node('div',undefined,'agent-inputs');
    function field(label,type,value,placeholder=''){
      const wrapper=node('label',label);const input=node('input');input.type=type;input.value=value??'';input.placeholder=placeholder;wrapper.append(input);controls.append(wrapper);return input;
    }
    const visits=field(goal.inferredVisits?'总到访次数（推算）':'总到访次数','number',goal.visits),weeks=field(goal.inferredWeeks?'计划周数（推算）':'计划周数','number',goal.weeks),duration=field('每次停留分钟','number',goal.minutes);
    const budget=field('预算（元）','number',goal.budgetCents==null?'':goal.budgetCents/100),single=field('已知单次价格（元）','number',goal.singlePriceCents==null?'':goal.singlePriceCents/100);
    const start=field('计划开始日','date',goal.start),work=field('工作日到访','time',goal.arrivals?.workdays??goal.arrivals?.time),weekend=field('周末到访','time',goal.arrivals?.weekends??goal.arrivals?.time);
    const weekdayRow=node('div',undefined,'agent-actions');const days=[];
    ['日','一','二','三','四','五','六'].forEach((label,i)=>{const wrapper=node('label','周'+label);const box=node('input');box.type='checkbox';box.checked=goal.weekdays?.includes(i)??false;wrapper.prepend(box);weekdayRow.append(wrapper);days.push(box);});
    const mix=node('select');for(const [value,label] of [['','混合购买待核对'],['yes','同一消费需求下允许混合购买'],['no','只比较单一套餐']]){const option=node('option',label);option.value=value;mix.append(option);}
    mix.value=goal.allowMix===true?'yes':goal.allowMix===false?'no':'';
    const walletBox=node('input');walletBox.type='checkbox';walletBox.checked=goal.wantsExisting===true;const walletLabel=node('label','查询并考虑卡包已有权益');walletLabel.prepend(walletBox);
    edit.append(controls,weekdayRow,mix,walletLabel,node('p','只勾选与你本次计划适用相同门店和服务的已有权益。','muted'));
    const walletInputs=[];
    for(const item of result?.walletChoices??[]){
      const box=node('input');box.type='checkbox';box.checked=goal.walletIds?.includes(item.id)??false;
      const label=node('label',item.name+' · 剩余'+item.remaining+'次'+(item.endDate?' · '+item.endDate+'到期':''));label.prepend(box);edit.append(label);walletInputs.push({id:item.id,box});
    }
    edit.append(action('重新制定购买方案',()=>{
      const numeric=(input,scale=1)=>input.value===''?null:Math.round(Number(input.value)*scale);
      const weekdays=days.flatMap((box,i)=>box.checked?[i]:[]);
      const arrivals=work.value&&work.value===weekend.value?{time:work.value}:work.value||weekend.value?{...(work.value?{workdays:work.value}:{}),...(weekend.value?{weekends:weekend.value}:{})}:null;
      const patch={visits:numeric(visits),weeks:numeric(weeks),days:weeks.value?null:goal.days??null,minutes:numeric(duration),budgetCents:numeric(budget,100),
        singlePriceCents:numeric(single,100),weekdays,frequency:weekdays.length||(goal.weekdays?.length?null:goal.frequency??null),start:start.value||null,arrivals,arrivalExamples:null,
        allowMix:mix.value?mix.value==='yes':null,wantsExisting:walletBox.checked,walletIds:walletBox.checked?walletInputs.filter(x=>x.box.checked).map(x=>x.id):[],planConflict:false};
      // Send changes only. An unrelated edit must not turn a forecast into a fixed constraint.
      for(const key of Object.keys(patch)){
        const fallback=['weekdays','walletIds'].includes(key)?[]:key==='wantsExisting'?false:null;
        if(JSON.stringify(patch[key])===JSON.stringify(goal[key]??fallback))delete patch[key];
      }
      if(!Object.hasOwn(patch,'weeks'))delete patch.days;
      else patch.days=patch.weeks?patch.weeks*7:null;
      if(!Object.hasOwn(patch,'arrivals'))delete patch.arrivalExamples;
      if(!Object.hasOwn(patch,'weekdays'))delete patch.frequency;
      run('正在重新搜索购买组合…',()=>request(endpoint(current.analysisId)+'/optimize',{revision:current.revision,patch}));
    }));
    const enrollSection=panel.querySelector('.plan-enroll');
    if(enrollSection)panel.insertBefore(edit,enrollSection);
    else panel.append(edit);
    const merchant=node('details');merchant.append(node('summary','补充商家回复并重算'));
    const target=node('select');target.setAttribute('aria-label','商家回复适用套餐');
    for(const group of session.recognition.groups){const option=node('option',group.name);option.value=group.id;target.append(option);}
    if(session.selectedGroupId)target.value=session.selectedGroupId;
    const reply=node('textarea');reply.rows=3;reply.maxLength=1200;reply.placeholder='例如：每人限购一张，不能续购。';
    const files=node('input');files.type='file';files.accept='image/png,image/jpeg';files.multiple=true;
    const attestation=node('input');attestation.type='checkbox';const attestationLabel=node('label','我已核实上传图片中的回复来自该套餐商家');attestationLabel.prepend(attestation);
    merchant.append(node('p','选择商家回复实际针对的套餐，可填写原文或上传最多3张回复截图。','muted'),target,reply,files,attestationLabel);
    merchant.append(action('读取回复并重新决策',()=>{
      const groupId=target.value,text=reply.value.trim(),selected=[...files.files];
      if(!groupId||(!text&&!selected.length)||selected.length>3||selected.length&&!attestation.checked){setStatus('请选择套餐，填写回复或上传并确认最多3张商家回复截图。','error');return;}
      run('正在读取商家回复并重算…',async()=>{
        const ids=[];
        for(const file of selected){const uploaded=await request('/api/upload',{name:file.name,base64:await readFile(file)});ids.push(uploaded.id);}
        return request(endpoint(current.analysisId)+'/merchant-reply',{revision:current.revision,groupId,text,imageIds:ids,requestId:crypto.randomUUID(),confirmMerchant:attestation.checked});
      });
    }));
    for(const event of (task.replyHistory??[]).slice(-5))merchant.append(node('p',(event.status==='applied'?'已采用':'待核对')+' · '+event.reason+' · '+event.text.slice(0,180),'muted'));
    panel.append(merchant);
    if(task.history?.length){
      const history=node('details');history.append(node('summary','决策变化记录'));
      for(const entry of task.history){
        const format=value=>value?money(value.cost)+' / '+value.covered+'次':'尚无方案';
        history.append(node('p',entry.reason+' · '+format(entry.previous)+' → '+format(entry.current)));
      }
      panel.append(history);
    }
    const trace=node('details');trace.append(node('summary','查看这次怎么算的'));
    for(const step of task.steps??[])trace.append(node('p',step.detail));
    panel.append(trace);
  }

  async function apply(session, question, useDeepSeek) {
    const previous=current?.decisionTask;
    const isNewAnalysis = current?.analysisId !== session.analysisId;
    const groupingSignature=value=>JSON.stringify([value?.selectedGroupId,value?.recognition?.groups.map(g=>[g.imageIds,g.blockedFields,g.events.length,g.confirmedFields]),value?.recognition?.unmatched,value?.decisionTask?.merchant]);
    const needsComparison = isNewAnalysis || current?.error || groupingSignature(current)!==groupingSignature(session);
    if (isNewAnalysis) {
      packages = [];
      purchaseLimits = {};
      savedPreview = null;
      chat = restoreChat(session.analysisId);
    }
    current = session;
    if(isNewAnalysis)$('agentVision').checked=false;
    if (needsComparison) {
      comparison = undefined;
      await loadComparison(session);
    }
    remember(session.analysisId);
    fillPlan(session.input);
    await recordQuestion(question, useDeepSeek, isNewAnalysis && session.source === 'agent');
    if(!question&&current.recognition&&current.decisionTask?.policyVersion!==3&&current.recognition.groups.length){
      try{current=await request(endpoint(current.analysisId)+'/optimize',{revision:current.revision,question:''});}catch{}
    }
    const changed=!isNewAnalysis&&!question&&current.decisionTask&&current.decisionTask.version!==previous?.version;
    if(changed){
      chat=[...chat,{answer:'已更新方案。'+Compare.decisionAnswer(current.decisionTask,previous,money),
        awaiting:!!current.decisionTask.questions?.length,provider:'local'}].slice(-12);
      saveChat();
    }
    render();
    if(changed&&showingPlan)showPlan(false);
    if (question||isNewAnalysis||changed) revealLatestMessage();
    if (session.error) setStatus(session.error, 'error');
  }

  function lockComposer(locked) {
    $('agentComposer').inert = locked;
    $('agentForm').querySelector('.agent-tools').inert = locked;
    $('conversation').inert = locked;
    $('planBar').inert=locked;
    $('planSheet').inert=locked;
  }

  async function run(message, operation, question = '', useDeepSeek = false) {
    if (busy) return;
    busy = true;
    lockComposer(true);
    setStatus(message, 'loading');
    try {
      await apply(await operation(), question, useDeepSeek);
      if (!current.error) setStatus('');
    } catch (error) {
      setStatus(error.name === 'AbortError' ? '已停止等待。可用已选截图再次分析。' : error.message,
        error.name === 'AbortError' ? 'warning' : 'error');
      if (error.status === 409 && current) {
        try { await apply(await request(endpoint(current.analysisId))); } catch {}
      }
    } finally {
      busy = false;
      lockComposer(false);
    }
  }

  function update(changes) {
    if (!current) return;
    run('正在更新分析…', () => request('/api/agent/decision', {
      analysisId: current.analysisId, revision: current.revision, changes,
    }));
  }

  function readFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(Error('无法读取截图 ' + file.name));
      reader.readAsDataURL(file);
    });
  }

  $('planToggle').addEventListener('click',()=>showPlan(!showingPlan));
  $('planSheet').addEventListener('keydown',e=>{
    if(e.key==='Escape'){showPlan(false);$('planToggle').focus();}
  });
  document.querySelectorAll('[data-example]').forEach(button=>button.addEventListener('click',()=>{
    const prompt=$('agentPrompt');
    if(!prompt.value.trim()||prompt.value===prompt.dataset.example){
      prompt.value=prompt.dataset.example=button.dataset.example;
    }
    prompt.focus();
  }));
  $('agentVision').addEventListener('change',privacyState);
  $('agentDeepSeek').addEventListener('change',privacyState);
  $('agentOcrCloud').addEventListener('change',privacyState);
  $('agentCancel').addEventListener('click', () => uploadController?.abort());
  $('agentChoose').addEventListener('click', () => $('agentFiles').click());
  $('agentFocus')?.addEventListener('click', () => $('agentPrompt').focus());
  $('agentFiles').addEventListener('change', renderAttachments);
  $('agentPrompt').addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    $('agentForm').requestSubmit();
  });

  $('agentForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const files = [...$('agentFiles').files];
    const question = $('agentPrompt').value.trim();
    if(showingPlan)showPlan(false);
    $('agentPrivacy').open=false;
    if (!files.length) {
      if (!question) {
        setStatus('上传套餐截图，或输入一个问题。', 'warning');
        $('agentPrompt').focus();
        return;
      }
      const useDeepSeek = useSelectedModel();
      $('agentPrompt').value = '';
      setStatus('');
      busy = true;
      lockComposer(true);
      try {
        await recordQuestion(question, useDeepSeek);
        render();
        revealLatestMessage();
      } finally {
        busy = false;
        lockComposer(false);
      }
      return;
    }
    if (files.length > 8 || files.some(file => file.size > 12 * 1024 * 1024)) {
      setStatus('请选择 1–8 张截图，每张不超过 12 MB。', 'error');
      return;
    }
    if (!$('agentPlan').hidden&&!$('agentForm').reportValidity()) return;
    const firstQuestion = question || (!current ? chat.at(-1)?.question : '');
    const input = $('agentPlan').hidden?{}:collectPlan();
    const useDeepSeek = useSelectedModel();
    uploadController = new AbortController();
    $('agentCancel').hidden = false;
    try {
      await run('正在读取截图…', async () => {
        const { signal } = uploadController;
        const ids = new Set();
        for (const [index, file] of files.entries()) {
          setStatus('正在上传截图 ' + (index + 1) + ' / ' + files.length + '…', 'loading');
          const image = await request('/api/upload', { name: file.name, base64: await readFile(file) }, signal);
          ids.add(image.id);
        }
        setStatus('正在识别截图、整理套餐和检查条款…', 'loading');
        const session = await request('/api/agent/sessions', { imageIds: [...ids], input, useDeepSeek:$('agentOcrCloud').checked, allowVisual:$('agentVision').checked }, signal);
        $('agentCancel').hidden = true;
        if (!session.error) {
          $('agentFiles').value = '';
          $('agentPrompt').value = '';
          $('agentPlan').open = false;
        }
        return session;
      }, firstQuestion, useDeepSeek);
    } finally {
      $('agentCancel').hidden = true;
      uploadController = undefined;
    }
  });
  $('agentDemo').addEventListener('click', () => run('正在读取示例…', () => request('/api/agent/sessions', { demoId: 'visits' })));
  $('agentRetry').addEventListener('click', () => {
    const useDeepSeek = $('agentOcrCloud').checked;
    run('正在重试识别…', () => request(endpoint(current.analysisId) + '/retry', { useDeepSeek,allowVisual:$('agentVision').checked }));
  });
  $('agentRecalculate').addEventListener('click', () => {
    if ($('agentForm').reportValidity()) update({ input: collectPlan() });
  });
  $('agentReset').addEventListener('click', () => {
    current = undefined;
    comparison = undefined;
    packages = [];
    purchaseLimits = {};
    chat = [];
    try { sessionStorage.removeItem(questionsKey); } catch {}
    remember(null);
    fillPlan();
    $('agentFiles').value = '';
    $('agentPrompt').value = '';
    $('agentPlan').open = false;
    $('agentPrivacy').open=false;
    $('agentVision').checked=false;
    render();
    setStatus('');
    $('agentPrompt').focus();
  });
  const modelToggle = $('agentDeepSeek');
  function restoreModelPreference() {
    try { modelToggle.checked = localStorage.getItem(modelPreferenceKey) !== 'false'; }
    catch { modelToggle.checked=true; }
  }
  modelToggle.addEventListener('change', () => {
    try { localStorage.setItem(modelPreferenceKey, String(modelToggle.checked)); } catch {}
  });
  window.addEventListener('storage', event => {
    if (event.key === modelPreferenceKey && !modelToggle.disabled){restoreModelPreference();privacyState();}
  });
  request('/api/agent/capabilities').then(({ deepseek }) => {
    if (!deepseek){privacyState();return;}
    restoreModelPreference();
    modelToggle.disabled = false;
    $('agentOcrCloud').disabled=false;
    $('agentVision').disabled=false;
    $('agentModelLabel').textContent = '用 DeepSeek 理解脱敏消息和当前计划，服务不可用时自动转本地';privacyState();
  }).catch(privacyState);
  fillPlan();
  const id = initialId();
  if (id) run('正在恢复本次分析…', async () => {
    try { return await request(endpoint(id)); }
    catch (error) { if (error.status === 404) remember(null); throw error; }
  });
})();
