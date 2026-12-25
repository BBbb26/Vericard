'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createModelGateway, settings, withModelContext, withModelTask } = require('./model-gateway');
const { extractPackage } = require('./ai-extract');

const messages = [{ role: 'user', content: '套餐售价229元' }];
const options = { apiKey: 'test-only-secret', cache: true, cacheContext: { imageIds: ['abc'], version: 2 } };
const response = () => ({
  ok: true,
  json: async () => ({
    choices: [{ message: { content: '{"candidates":[]}' } }],
    usage: { prompt_tokens: 100, completion_tokens: 25 },
  }),
});

function fixture(t, overrides = {}, implementation = async () => response()) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vericard-gateway-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let requests = 0;
  const config = { ...settings({}), ...overrides };
  const make = () => createModelGateway({ directory, config, fetchImpl: (...args) => { requests++; return implementation(...args); } });
  const gateway = make();
  const call = (actor, task, extra = {}) => withModelContext({ actor, task }, () => gateway.call(messages, { ...options, ...extra }));
  const read = name => fs.readFileSync(path.join(directory, name), 'utf8');
  return { gateway, make, call, read, requests: () => requests };
}

test('cache is scoped to browser, input and extraction version; concurrent duplicates coalesce', async t => {
  const f = fixture(t);
  const results = await Promise.all([f.call('alice','a'), f.call('alice','a')]);
  assert.equal(f.requests(), 1);
  assert.equal(results.filter(r => r.cacheHit).length, 1);
  assert.equal((await f.call('alice','b')).cacheHit, true);
  assert.equal((await f.call('bob','a')).cacheHit, false);
  assert.equal((await f.call('alice','b', { cacheContext: { imageIds: ['other'], version: 2 } })).cacheHit, false);
  assert.equal(f.requests(), 3);
  assert(!f.read('events.jsonl').includes('test-only-secret'));
  assert(!f.read('events.jsonl').includes('套餐售价'));
});

test('per task, visitor and site quotas count failed attempts and survive reopening gateway', async t => {
  const f = fixture(t, { taskCalls: 1, userCalls: 2, siteCalls: 3 });
  const uncached = { cache: false };
  await f.call('alice','a',uncached);
  await assert.rejects(f.call('alice','a',uncached), /额度/);
  await f.call('alice','b',uncached);
  await assert.rejects(f.call('alice','c',uncached), /额度/);
  await f.call('bob','a',uncached);
  await assert.rejects(f.call('carol','a',uncached), /额度/);
  await assert.rejects(withModelContext({actor:'d',task:'new'}, () => f.make().call(messages, { ...options, cache:false })), /额度/);
  assert.equal(f.requests(), 3);
});

test('model disabled and missing key make no remote calls', async t => {
  const f = fixture(t, { enabled:false });
  assert.equal(f.gateway.available('key'), false);
  await assert.rejects(f.call('a','a'), /停用/);
  const other = fixture(t);
  await assert.rejects(other.call('a','a',{apiKey:''}), /未配置/);
  assert.equal(f.requests()+other.requests(), 0);
});

test('timeout still spends call quota, preserves reservation, logs no raw response', async t => {
  const f = fixture(t, { timeoutMs:10, taskCalls:1 }, () => new Promise(() => {}));
  await assert.rejects(f.call('a','a'), /超时/);
  await assert.rejects(f.call('a','a'), /额度/);
  const event = JSON.parse(f.read('events.jsonl').split('\n')[0]);
  assert.equal(event.outcome, 'timeout');
  assert.equal(event.inputTokens, null);
  assert.equal(f.requests(), 1);
});

test('yuan budget requires prices and settles actual usage with known prices', async t => {
  const missing = fixture(t, { dailyYuan:1 });
  await assert.rejects(missing.call('a','a'), /单价/);
  const f = fixture(t, { dailyYuan:1, inputRate:1, outputRate:2 });
  await f.call('a','a');
  const event = JSON.parse(f.read('events.jsonl').split('\n')[0]);
  assert.equal(event.estimatedYuan, 0.00015);
  const used = Object.values(JSON.parse(f.read('usage.json')).days)[0];
  assert.equal(used.tokens, 125);
  assert(Math.abs(used.yuan - 0.00015) < 1e-10);
  assert.equal(f.requests(), 1);
});

test('task context remains the same when session route is resumed', async t => {
  const f = fixture(t, { taskCalls:1 });
  await withModelContext({actor:'alice',task:'request'}, () => withModelTask('session', () =>
    f.gateway.call(messages,{...options,cache:false})));
  await assert.rejects(f.call('alice','session',{cache:false}), /额度/);
});

test('provider unavailable or quota exhausted falls back to usable local extraction', async t => {
  const f=fixture(t,{siteCalls:0});
  const data={text:'10次卡\n折后¥229\n购买后90天内有效'};
  const result=await withModelContext({actor:'alice',task:'a'},()=>extractPackage(data,{
    gateway:f.gateway,apiKey:'test-only',mode:'deepseek',structured:true,
  }));
  assert.equal(result.fallback,true);
  assert.equal(result.cacheHit,false);
  assert.equal(result.priceCents,22900);
  assert.equal(result.packageEvidence.fields.purchaseValidityDays.candidates[0].value,'90');
  assert.equal(result.packageEvidence.fields.activationDeadlineDays.state,'missing');
  assert.equal(f.requests(),0);
});
