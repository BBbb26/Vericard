'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sanitizeVisionCandidates, createVisionExtract } = require('./vision-extract');
const { createRecognition, comparisonImages } = require('./recognition');
const Compare = require('./comparison');

function page(id, texts) {
  return { id: id.repeat(64).slice(0, 64), name: id + '.png', url: '/images/' + id + '.png',
    ocr: { width: 1000, height: 2000, lines: texts.map((text, index) => ({ id: index, text, box: { x: 30, y: 350 + index * 100, width: 680, height: 40 } })) } };
}

test('vision candidates are validated: value domains, truncated quotes and unknown fields are dropped', () => {
  const clean = sanitizeVisionCandidates([
    { field: 'price', value: '1096', quote: '折后¥1096' },
    { field: 'planType', value: '期限', quote: '极特惠季卡' },
    { field: 'total', value: '100', quote: '100小时' },
    { field: 'unit', value: '小时', quote: '100小时' },
    { field: 'purchaseLimit', value: 'unlimited', quote: '不限购' },
    { field: 'stackingAllowed', value: '否', quote: '不可叠加' },
    { field: 'purchaseValidityDays', value: '90', quote: '购买后90天内…' }, // 截断引文不采用
    { field: 'planType', value: '月卡', quote: '月卡' }, // 非法枚举
    { field: 'total', value: '100h', quote: '100h' }, // 非法数值
    { field: 'hack', value: '1', quote: 'x' }, // 未知字段
    { field: 'price', value: '1096', quote: '' }, // 缺引文
  ]);
  assert.deepEqual(clean.map(c => c.field + '=' + c.value), [
    'price=1096', 'planType=期限', 'total=100', 'unit=小时', 'purchaseLimit=unlimited', 'stackingAllowed=否',
  ]);
});

test('vision direct read feeds the primary channel and unblocks a package the rules could not price', async () => {
  const a = page('a', ['《秋季限时》极特惠季卡', '折后¥1O96', '购买后90天内有效']); // O 是 OCR 误读，规则抽不到价格
  const recognition = createRecognition({
    visionRead: async () => ({ model: 'mock-vision', cacheHit: false, candidates: [
      { field: 'planType', value: '期限', quote: '《秋季限时》极特惠季卡' },
      { field: 'price', value: '1096', quote: '折后¥1096' },
      { field: 'purchaseValidityDays', value: '90', quote: '购买后90天内有效' },
    ] }),
  });
  const out = await recognition.analyze([a], { allowVisual: true, manualGroups: [[a.id]] });
  const group = out.groups[0];
  assert(!group.blockedFields.includes('price'));
  assert(group.facts.some(f => f.sourceType === 'vision' && f.field === 'price' && f.value === '1096'));
  assert(group.events.some(e => e.status === 'candidate' && e.field === 'vision_direct'));
  assert.equal(Compare.draft(comparisonImages([a], out)).values.price, '1096');
});

test('vision direct read falls back to the local rule path when the gateway is unavailable', async () => {
  const a = page('a', ['《秋季限时》极特惠季卡', '折后¥1O96', '购买后90天内有效']);
  const recognition = createRecognition({
    visionRead: async () => { throw new Error('未配置 DEEPSEEK_API_KEY'); },
  });
  const out = await recognition.analyze([a], { allowVisual: true, manualGroups: [[a.id]] });
  const group = out.groups[0];
  assert(group.events.some(e => e.status === 'fallback' && e.field === 'vision_direct'));
  assert(group.blockedFields.includes('price')); // 规则路径照常保留"报价待核实"阻塞
  assert(!group.facts.some(f => f.sourceType === 'vision'));
});

test('vision direct read is skipped entirely without explicit user consent', async () => {
  let calls = 0;
  const recognition = createRecognition({
    visionRead: async () => { calls++; return { candidates: [] }; },
  });
  const a = page('a', ['《秋季限时》极特惠季卡', '折后¥1096', '购买后90天内有效']);
  await recognition.analyze([a], { allowVisual: false, manualGroups: [[a.id]] });
  assert.equal(calls, 0);
});

test('createVisionExtract sends one image with strict JSON validation and sanitizes the response', async () => {
  const sharp = require('sharp');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vericard-vision-'));
  const file = path.join(dir, 'sample.png');
  await sharp({ create: { width: 8, height: 8, channels: 3, background: '#ffffff' } }).png().toFile(file);
  let captured = null;
  const gateway = () => ({ call: async (messages, options) => {
    captured = { messages, options };
    return { json: { candidates: [
      { field: 'price', value: '12.5', quote: '¥12.5' },
      { field: 'planType', value: '乱写', quote: 'x' },
    ] }, model: 'mock-vision', cacheHit: false };
  } });
  try {
    const extractor = createVisionExtract({ fileFor: () => file, gateway });
    const reading = await extractor.read({ id: 'sample', ocr: {} });
    assert.equal(reading.candidates.length, 1);
    assert.equal(reading.candidates[0].field, 'price');
    assert.equal(captured.options.structured, true);
    assert.equal(captured.options.cache, true);
    assert.equal(typeof captured.options.validate, 'function');
    assert.equal(captured.options.validate({ candidates: [] }), true);
    assert.equal(captured.options.validate({ nope: 1 }), false);
    assert(captured.messages[0].content.some(part => part.type === 'image_url'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
