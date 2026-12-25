'use strict';

const { randomUUID } = require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');

class AgentError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function createSessions({ clock = Date.now, ttl = 2 * 60 * 60 * 1000, capacity = 32, file=null } = {}) {
  const entries = new Map();
  if(file){
    try{
      const saved=JSON.parse(fs.readFileSync(file,'utf8'));
      if(saved.version!==1||!Array.isArray(saved.sessions))throw Error('invalid sessions');
      for(const session of saved.sessions){
        if(session.processing){session.processing=false;session.error='上次识别被中断，可以重新尝试。';}
        entries.set(session.analysisId,session);
      }
    }catch(error){if(error.code!=='ENOENT')throw new AgentError('历史分析任务文件无法读取，请保留原文件。',500);}
  }
  function persist(){
    if(!file)return;
    fs.mkdirSync(path.dirname(file),{recursive:true});
    const temp=file+'.tmp';
    fs.writeFileSync(temp,JSON.stringify({version:1,sessions:[...entries.values()]}));
    fs.renameSync(temp,file);
  }

  function prune() {
    const now = clock();
    for (const [id, session] of entries) {
      if (!session.processing && now - session.touchedAt >= ttl) entries.delete(id);
    }
  }

  function get(id) {
    prune();
    const session = entries.get(id);
    if (!session) throw new AgentError('这份分析已失效，请返回对话重新开始。', 404);
    session.touchedAt = clock();
    return session;
  }

  function create(source, images, input) {
    prune();
    if (entries.size >= capacity) {
      const idle = [...entries.values()].filter(session => !session.processing);
      idle.sort((a, b) => a.touchedAt - b.touchedAt);
      if (!idle.length) throw new AgentError('正在处理其他截图，请稍后再试。', 503);
      entries.delete(idle[0].analysisId);
    }
    const now = clock();
    const session = {
      schemaVersion: 1, analysisId: randomUUID(), source, state: 'idle', revision: 0,
      images, review: null, input, questions: [], answers: {}, skipped: [],
      result: null, steps: [], cardId: null, createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(), touchedAt: now,
      candidates: null, confirmation: {}, processing: false, error: null,
    };
    entries.set(session.analysisId, session);
    persist();
    return session;
  }

  function save(session, changes) {
    const now = clock();
    Object.assign(session, changes, {
      revision: session.revision + 1, updatedAt: new Date(now).toISOString(), touchedAt: now,
    });
    persist();
  }

  return { create, get, save, flush:persist, list:()=>{prune();return [...entries.values()];} };
}

module.exports = { AgentError, createSessions };
