'use strict';

const fs = require('node:fs');
const path = require('node:path');
const E = require('../extract');
const { createOcrWorker, ocrTesseract } = require('../ocr-tesseract');
const { labels } = require('./labels.json');
const legacy = require('./legacy-baseline.json');
const project = require('../data/project.json');
const images = require('../data/images.json');
const directory = path.join(__dirname, 'work');
const useFullOcr = process.argv.includes('--ocr');

const mapping = {
  visitCount: 'total', activationDeadlineDays: 'purchaseDays', useDurationDays: 'expiryDays',
};
const normalize = text => String(text ?? '').normalize('NFKC').replace(/\s/g, '')
  .replace(/[‐‑‒–—~～]/g, '-').replace(/(?<=\d)[·．](?=\d)/g, '.');
const doc = id => images.find(image => image.id === id);
const filename = id => path.join(__dirname, '../data/images', doc(id).file);
const read = id => require('../data/ocr/' + id + '.json');
const matches = (label, text) => new RegExp(label.pattern).test(normalize(text));

function fieldResult(label, facts, old = false) {
  const field = old ? ({ purchaseValidityDays: 'purchaseDays', continuousDays: 'expiryDays' }[label.field] ?? mapping[label.field] ?? label.field) :
    mapping[label.field] ?? label.field;
  const candidates = facts.filter(fact => fact.imageId === label.imageId && fact.field === field);
  if (!candidates.length) return 'missing';
  const acceptable = candidate => {
    if (label.field === 'schedule') return matches(label, candidate.value);
    if (label.field === 'reservation') return matches(label, candidate.quote);
    if (label.field === 'visitCount' && old === false && !/次/.test(candidate.quote)) return false;
    return normalize(candidate.value) === normalize(label.value);
  };
  const good = candidates.filter(acceptable);
  // 单图包含两个有依据的期限时，保留两条候选。其它多值均需核对。
  if (good.length) {
    const other = candidates.filter(c => !acceptable(c) && !labels.some(l => l.imageId === label.imageId &&
      l.field === label.field && normalize(l.value) === normalize(c.value)));
    return other.length ? 'conflicting' : 'correct';
  }
  return 'wrong';
}

function groupMetrics(groups) {
  const pairs = list => {
    const result = new Set();
    for (const group of list) {
      const ids = [...new Set(group.imageIds ?? [])].sort();
      ids.forEach((id,index) => ids.slice(index+1).forEach(other => result.add(id+':'+other)));
    }
    return result;
  };
  const truth = pairs(project.groups), predicted = pairs(groups);
  const tp = [...predicted].filter(pair=>truth.has(pair)).length;
  return { groups:groups.length, truePairs:truth.size, suggestedPairs:predicted.size, correctPairs:tp,
    precision:predicted.size ? tp/predicted.size : null, recall:tp/truth.size,
    coveredImages:new Set(groups.flatMap(group=>group.imageIds ?? [])).size };
}

async function main() {
  fs.mkdirSync(directory,{recursive:true});
  const selected = [...new Set(labels.map(label=>label.imageId))];
  const cached = Object.fromEntries(selected.map(id=>[id,read(id)]));
  const improvedFacts = selected.flatMap(id=>E.extract({...doc(id),ocr:cached[id]}));
  const fresh = {};
  const crops = {};
  const errors = [];
  const timing = {};
  if (useFullOcr) {
    const worker = await createOcrWorker();
    try {
      for (const id of selected) {
        const file = path.join(directory,id+'.json');
        const start = Date.now();
        try {
          fresh[id] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) :
            await ocrTesseract(filename(id), { worker });
          timing[id] = fs.existsSync(file) ? null : Date.now()-start;
          if (!fs.existsSync(file)) fs.writeFileSync(file,JSON.stringify(fresh[id],null,2));
        } catch (error) { errors.push({imageId:id,stage:'full OCR',message:error.message}); }
        process.stdout.write('OCR '+id.slice(0,8)+' '+timing[id]+'ms\n');
      }
      for (const [index,label] of labels.entries()) {
        if (!label.cropDiagnostic) continue;
        const size = cached[label.imageId];
        const [x,y,w,h] = label.region;
        const rectangle = {left:Math.round(x*size.width),top:Math.round(y*size.height),
          width:Math.floor(w*size.width),height:Math.floor(h*size.height)};
        rectangle.width=Math.min(rectangle.width,size.width-rectangle.left);
        rectangle.height=Math.min(rectangle.height,size.height-rectangle.top);
        try {
          const result = await ocrTesseract(filename(label.imageId), {worker,rectangle,psm:'7'});
          crops[index] = { detected:result.lines.some(line=>matches(label,line.text)), text:result.lines.map(line=>line.text).join(' | ') };
        } catch (error) {errors.push({imageId:label.imageId,stage:'crop',message:error.message});}
      }
    } finally { await worker.terminate(); }
  }
  const tesseractFacts = Object.entries(fresh).flatMap(([id,ocr])=>E.extract({...doc(id),ocr}));
  const rows = labels.map((label,index)=>({
    ...label,
    oldOcrRead:cached[label.imageId].lines.some(l=>matches(label,l.text)),
    oldExtraction:fieldResult(label,legacy.facts,true),
    revisedExtraction:fieldResult(label,improvedFacts),
    tesseractRead:fresh[label.imageId] ? fresh[label.imageId].lines.some(l=>matches(label,l.text)) : null,
    tesseractExtraction:fresh[label.imageId] ? fieldResult(label,tesseractFacts) : null,
    crop:crops[index] ?? null,
  }));
  const summarize = rows => {
    const counts = key => Object.fromEntries(['correct','missing','wrong','conflicting'].map(value=>[value,rows.filter(row=>row[key]===value).length]));
    return {
      labelCount:rows.length, oldOcrRead:rows.filter(r=>r.oldOcrRead).length,
      oldExtraction:counts('oldExtraction'), revisedExtraction:counts('revisedExtraction'),
      tesseractEvaluated:rows.filter(r=>r.tesseractRead!==null).length,
      tesseractRead:rows.filter(r=>r.tesseractRead===true).length, tesseractExtraction:counts('tesseractExtraction'),
      cropEvaluated:rows.filter(r=>r.crop).length, cropRead:rows.filter(r=>r.crop?.detected).length,
    };
  };
  const report = { generatedAt:new Date().toISOString(), notes:[
    '仅对视觉标注的字段评分，原 OCR 采用旧版缓存。',
    '旧版购买后有效天数映射为旧 purchaseDays，仅比较文字候选，不能证明其语义正确。',
    '局部测试使用标注框作为已知位置，仅用于衡量局部识别潜力，不代表自动定位性能。',
    'grouping 以既有33组为参考，全115张图，不代表独立人工重新标注。',
    'OCR阶段无云端调用费用；耗时未计入 worker 初始化。已有二次识别缓存的耗时记为 null。'
  ], summary:summarize(rows), bySplit:Object.fromEntries(['development','validation','holdout'].map(split=>[split,summarize(rows.filter(row=>row.split===split))])),
  grouping:{oldSuggest:groupMetrics(legacy.groupSuggestions),oldComparison:groupMetrics(legacy.comparisonGroups)},
  timing,errors,rows };
  if(require.main!==module)return report;
  fs.writeFileSync(path.join(__dirname,'results.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({summary:report.summary,bySplit:report.bySplit,grouping:report.grouping,errors},null,2));
}
module.exports=main;
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1});
