'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');

const requestContext = new AsyncLocalStorage();
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const id = () => crypto.randomBytes(24).toString('hex');
const day = () => new Date().toISOString().slice(0, 10);

function numberSetting(env, key, fallback, integer = false) {
  const value = env[key] === undefined || env[key] === '' ? fallback : Number(env[key]);
  if (value === null) return null;
  if (!Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value))) {
    throw new Error('模型配置无效：' + key);
  }
  return value;
}

function settings(env = process.env) {
  return {
    enabled: env.KDZ_MODEL_ENABLED !== '0',
    siteCalls: numberSetting(env, 'KDZ_MODEL_SITE_DAILY_CALLS', 100, true),
    userCalls: numberSetting(env, 'KDZ_MODEL_USER_DAILY_CALLS', 12, true),
    taskCalls: numberSetting(env, 'KDZ_MODEL_TASK_CALLS', 6, true),
    siteTokens: numberSetting(env, 'KDZ_MODEL_SITE_DAILY_TOKENS', 500000, true),
    timeoutMs: numberSetting(env, 'KDZ_MODEL_TIMEOUT_MS', 20000, true),
    cacheHours: numberSetting(env, 'KDZ_MODEL_CACHE_HOURS', 168),
    dailyYuan: numberSetting(env, 'KDZ_MODEL_DAILY_YUAN', null),
    inputRate: numberSetting(env, 'KDZ_MODEL_INPUT_YUAN_PER_MILLION', null),
    outputRate: numberSetting(env, 'KDZ_MODEL_OUTPUT_YUAN_PER_MILLION', null),
  };
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { days: {} };
    throw new Error('模型用量记录不可读，已暂停云端调用');
  }
}

function atomicSave(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + id() + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 });
  try { fs.renameSync(temporary, file); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

function parseJson(content) {
  const text = String(content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('模型未返回 JSON');
  return JSON.parse(text.slice(start, end + 1));
}

function withModelContext(context, work) {
  return requestContext.run(context, work);
}

function withModelTask(task, work) {
  const context = requestContext.getStore();
  return withModelContext({ actor: context?.actor ?? 'local', task }, work);
}

function withModelRequest(req, res, work) {
  const cookie = (req.headers.cookie ?? '').match(/(?:^|;\s*)kdz_model_scope=([a-f0-9]{48})(?:;|$)/);
  const actor = cookie?.[1] ?? id();
  if (!cookie) {
    res.setHeader('Set-Cookie', 'kdz_model_scope=' + actor + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000' +
      (req.socket.encrypted || process.env.KDZ_PUBLIC === '1' ? '; Secure' : ''));
  }
  const session = String(req.url ?? '').match(/^\/api\/agent\/sessions\/([a-f0-9-]{36})(?:\/|$)/);
  return withModelContext({ actor, task: session?.[1] ?? id() }, work);
}

function createModelGateway({ directory, config = settings(), fetchImpl = fetch, now = day } = {}) {
  const root = directory ?? path.join(process.env.KDZ_DATA_DIR ? path.resolve(process.env.KDZ_DATA_DIR) : path.join(__dirname, process.env.KDZ_PUBLIC==='1'?'runtime-data':'data'), 'model');
  const ledger = path.join(root, 'usage.json');
  const events = path.join(root, 'events.jsonl');
  const pending = new Map();
  let state;
  function load() {
    if (!state) {
      state = readState(ledger);
      if (!state.days || typeof state.days !== 'object') throw new Error('模型用量记录不可读，已暂停云端调用');
    }
    return state;
  }
  function bucket(date) {
    const data = load();
    return data.days[date] ??= { calls: 0, tokens: 0, yuan: 0, users: {}, tasks: {} };
  }
  function persist() { atomicSave(ledger, load()); }
  function log(event) {
    fs.mkdirSync(root, { recursive: true });
    fs.appendFileSync(events, JSON.stringify({ time: new Date().toISOString(), ...event }) + '\n', { mode: 0o600 });
  }
  function estimateYuan(input, output) {
    if (config.inputRate === null || config.outputRate === null) return null;
    return (input * config.inputRate + output * config.outputRate) / 1000000;
  }
  function available(apiKey = process.env.DEEPSEEK_API_KEY) {
    return config.enabled && Boolean(String(apiKey ?? '').trim());
  }
  function cacheRead(file) {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value.expires > Date.now()) return value.result;
    } catch { /* 缓存缺失或损坏时重新请求 */ }
    return null;
  }

  async function call(messages, options = {}) {
    const apiKey = String(options.apiKey ?? process.env.DEEPSEEK_API_KEY ?? '').trim();
    if (!config.enabled) throw new Error('云端模型已停用');
    if (!apiKey) throw new Error('未配置 DEEPSEEK_API_KEY');
    const context = requestContext.getStore() ?? { actor: 'local', task: id() };
    const actor = hash(context.actor);
    const task = hash(context.actor + '/' + context.task);
    const baseUrl = String(options.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').replace(/\/$/, '');
    const requestedModel = options.model ?? process.env.DEEPSEEK_MODEL ?? 'deepseek-flash';
    const model = baseUrl === 'https://api.deepseek.com' && requestedModel === 'deepseek-chat' ? 'deepseek-flash' : requestedModel;
    const maxTokens = options.maxTokens ?? 2000;
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > 8192) throw new Error('模型输出限制无效');
    const payload = { model, messages, temperature: 0, max_tokens: maxTokens, stream: false,
      ...(options.structured ? { response_format: { type: 'json_object' }, thinking: { type: 'disabled' } } : {}) };
    const serialized = JSON.stringify(payload);
    const cacheKey = hash(JSON.stringify([baseUrl, model, options.cacheContext, serialized]));
    const cacheFile = path.join(root, 'cache', actor, cacheKey + '.json');
    const allowCache = options.cache === true && config.cacheHours > 0;
    const sharedKey = actor + '/' + cacheKey;
    if (allowCache) {
      const cached = cacheRead(cacheFile);
      if (cached && (!options.validate || options.validate(cached.json))) {
        log({ actor, task, model, outcome: 'cache_hit', inputTokens: 0, outputTokens: 0, estimatedYuan: 0 });
        return { ...cached, usage: null, cacheHit: true };
      }
      if (pending.has(sharedKey)) {
        const result = await pending.get(sharedKey);
        log({ actor, task, model, outcome: 'coalesced', inputTokens: 0, outputTokens: 0, estimatedYuan: 0 });
        return { ...result, usage: null, cacheHit: true };
      }
    }
    if(options.cacheOnly===true)throw new Error('识别缓存不存在，未发起云端请求');

    const date = now();
    const budget = bucket(date);
    // UTF-8 字节加协议余量作为文本输入的保守预算估计，实际记账使用服务端返回的 usage。
    let imageCount = 0;
    const textPayload = { ...payload, messages: messages.map(message => ({
      ...message, content:Array.isArray(message.content) ? message.content.map(part=>{
        if(part.type==='image_url'){
          imageCount++;
          return {type:'image_url'};
        }
        return part;
      }) : message.content,
    })) };
    if(imageCount>8 || Buffer.byteLength(serialized,'utf8')>12*1024*1024) throw new Error('模型图片请求超过本地容量限制');
    // DeepSeek Flash 官方视觉文档给出每张图至多 1024 token。
    const inputReserve = Buffer.byteLength(JSON.stringify(textPayload), 'utf8') + 1024 + imageCount*1024;
    const tokenReserve = inputReserve + maxTokens;
    const yuanReserve = estimateYuan(inputReserve, maxTokens);
    if (config.dailyYuan !== null && yuanReserve === null) throw new Error('已启用费用限额但未配置模型单价');
    if (budget.calls >= config.siteCalls || (budget.users[actor] ?? 0) >= config.userCalls ||
        (budget.tasks[task] ?? 0) >= config.taskCalls || budget.tokens + tokenReserve > config.siteTokens ||
        (config.dailyYuan !== null && budget.yuan + yuanReserve > config.dailyYuan)) {
      log({ actor, task, model, outcome: 'quota_exceeded' });
      throw new Error('云端模型调用额度已达上限');
    }
    budget.calls++;
    budget.users[actor] = (budget.users[actor] ?? 0) + 1;
    budget.tasks[task] = (budget.tasks[task] ?? 0) + 1;
    budget.tokens += tokenReserve;
    budget.yuan += yuanReserve ?? 0;
    // 先持久化额度占用，再发请求。进程异常退出时仍按保守预留额记账。
    persist();
    const started = Date.now();
    const work = (async () => {
      const controller = new AbortController();
      const configured = Number(options.timeoutMs ?? process.env.DEEPSEEK_TIMEOUT_MS ?? config.timeoutMs);
      const timeoutMs = Math.max(1, Math.min(config.timeoutMs, Number.isFinite(configured) ? configured : config.timeoutMs));
      let timer;
      let usage = null;
      let outcome = 'failure';
      try {
        const response = await Promise.race([
          (async () => {
            const reply = await (options.fetchImpl ?? fetchImpl)(baseUrl + '/chat/completions', {
              method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
              body: serialized, signal: controller.signal,
            });
            if (!reply.ok) throw new Error('模型请求失败（HTTP ' + reply.status + '）');
            return reply.json();
          })(),
          new Promise((_, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(new Error('模型请求超时')); }, timeoutMs);
          }),
        ]);
        usage = response?.usage ?? null;
        const json = parseJson(response?.choices?.[0]?.message?.content);
        if (options.validate && !options.validate(json)) throw new Error('模型返回结构不完整');
        const result = { json, usage, model, cacheHit: false };
        if (allowCache) atomicSave(cacheFile, { expires: Date.now() + config.cacheHours * 3600000, result });
        outcome = 'success';
        return result;
      } catch (error) {
        outcome = error.message === '模型请求超时' ? 'timeout' : 'failure';
        // 不传播供应商返回正文，避免将用户数据或密钥写入日志。
        if (error.message?.startsWith('模型')) throw error;
        throw new Error('模型调用失败');
      } finally {
        clearTimeout(timer);
        const input = usage?.prompt_tokens;
        const output = usage?.completion_tokens;
        const measurable = Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0;
        const actualYuan = measurable ? estimateYuan(input, output) : null;
        // 失败请求若无用量仍保留预算占用，不假定免费。
        if (measurable) {
          budget.tokens += input + output - tokenReserve;
          budget.yuan += (actualYuan ?? 0) - (yuanReserve ?? 0);
        }
        persist();
        log({ actor, task, model, outcome, elapsedMs: Date.now() - started,
          inputTokens: measurable ? input : null, outputTokens: measurable ? output : null,
          estimatedYuan: actualYuan, reservedYuan: yuanReserve });
      }
    })();
    if (allowCache) pending.set(sharedKey, work);
    try { return await work; }
    finally { if (allowCache) pending.delete(sharedKey); }
  }
  return { call, available };
}

let gateway;
function defaultGateway() {
  return gateway ??= createModelGateway();
}

module.exports = { createModelGateway, defaultGateway, settings, withModelContext, withModelRequest, withModelTask };
