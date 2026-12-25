'use strict';

// 同一套餐的原文候选与采用值分别保存。旧版字段名只在映射边界使用。
const mapping = {
  merchant:'merchant', title:'title', store:'store', activityVersion:'activityVersion',
  price:'price', listPrice:'listPrice', actualPrice:'actualPrice', planType:'planType',
  total:'quantity', unit:'unit', purchaseDeadline:'purchaseDeadline',
  purchaseDays:'activationDeadlineDays', activationDeadlineDate:'activationDeadlineDate',
  purchaseValidityDays:'purchaseValidityDays', expiryDays:'useDurationDays',
  continuousDays:'continuousDays', fixedStart:'fixedStart', fixedEnd:'fixedEnd',
  validityMode:'validityMode', purchaseLimit:'purchaseLimit', dailyPurchaseLimit:'dailyPurchaseLimit',
  perUseVoucherLimit:'perUseVoucherLimit', stackingAllowed:'stackingAllowed',
  schedule:'schedule', reservation:'reservation', coverage:'coverage',
  principal:'principal', bonus:'bonus', refund:'refund', restrictions:'restrictions',
};
const multiple = new Set(['refund','restrictions','schedule']);

function normalizeValue(key, value) {
  const text = String(value ?? '').normalize('NFKC').trim();
  if (!text) return null;
  if (['price','listPrice','actualPrice','principal','bonus'].includes(key)) {
    if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return null;
    const amount = Number(text);
    return Number.isSafeInteger(Math.round(amount*100)) ? String(amount) : null;
  }
  if (['quantity','activationDeadlineDays','purchaseValidityDays','useDurationDays','continuousDays',
    'purchaseLimit','dailyPurchaseLimit','perUseVoucherLimit'].includes(key)) {
    if (key === 'purchaseLimit' && text === 'unlimited') return text;
    return /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) && Number(text)>0 ? String(Number(text)) : null;
  }
  if (key === 'stackingAllowed') return ['yes','no'].includes(text) ? text : null;
  return text;
}

function evidenceRecord(candidate) {
  return {
    imageId:candidate.imageId ?? null,
    lineId:candidate.sourceLineId ?? candidate.lineId ?? null,
    quote:candidate.quote ?? null,
    box:candidate.box ?? null,
    source:candidate.sourceType ?? 'unknown',
    method:candidate.method ?? null,
    scope:candidate.scope ?? null,
  };
}

function buildPackageEvidence(candidates = [], fields = {}, options = {}) {
  const result = {};
  for (const [legacyKey,key] of Object.entries(mapping)) {
    const distinct = new Map();
    for (const candidate of candidates.filter(candidate=>candidate.field===legacyKey)) {
      const value = normalizeValue(key,candidate.value);
      const evidence = evidenceRecord(candidate);
      if (value===null || !evidence.quote || evidence.lineId===null) continue;
      if (!distinct.has(value)) distinct.set(value,[]);
      const entries=distinct.get(value);
      if (!entries.some(item=>item.imageId===evidence.imageId && item.lineId===evidence.lineId && item.quote===evidence.quote)) {
        entries.push(evidence);
      }
    }
    const alternatives=[...distinct].map(([value,evidence])=>({ value,evidence }));
    const saved=fields[legacyKey];
    const verified = saved?.status==='用户核对' || saved?.verification==='用户核对';
    const confirmed = verified ? normalizeValue(key,saved.value) : null;
    const state = confirmed!==null ? 'confirmed' : alternatives.length===0 ? 'missing' :
      alternatives.length>1 && !multiple.has(key) ? 'conflicting' : 'candidate';
    result[key] = {
      state,
      // 自动提取永远仅为候选。消费者确认的值与新证据并存。
      value:confirmed,
      candidates:alternatives,
      hasNewConflict:confirmed!==null && alternatives.some(item=>item.value!==confirmed),
    };
  }
  return {
    schemaVersion:2,
    packageId:options.packageId ?? null,
    imageIds:[...new Set(options.imageIds ?? candidates.map(candidate=>candidate.imageId).filter(Boolean))],
    grouping:options.grouping ?? 'unverified',
    fields:result,
  };
}

function migrateLegacyGroup(group) {
  const fields={...group.fields};
  const preserved={...group.legacyFields};
  let changed=false;
  const moves=[
    ['purchaseDays','purchaseValidityDays',/购买(?:之)?后\d+天(?:内)?有效/,/首次核销|首次验券|激活|开卡/],
    ['expiryDays','continuousDays',/连续(?:使用)?\d+天/,/(?:核销|验券|激活|开卡)(?:之)?后/],
  ];
  for(const [oldKey,newKey,oldMeaning,explicitMeaning] of moves){
    const item=fields[oldKey];
    if(!item || item.status==='用户核对')continue;
    const sources=[...(item.evidence??[]),...(item.originalCandidates??[])];
    const quotes=sources.map(source=>String(source.quote??'').normalize('NFKC').replace(/\s/g,''));
    if(!quotes.length || !quotes.every(quote=>oldMeaning.test(quote)&&!explicitMeaning.test(quote)))continue;
    preserved[oldKey]=item;
    if(!fields[newKey]?.value){
      const convert=list=>(list??[]).map(candidate=>({...candidate,field:newKey}));
      fields[newKey]={...item,evidence:convert(item.evidence),originalCandidates:convert(item.originalCandidates),migratedFrom:oldKey};
    }
    delete fields[oldKey];
    changed=true;
  }
  return changed?{...group,fields,legacyFields:preserved}:group;
}

module.exports={buildPackageEvidence,migrateLegacyGroup};
