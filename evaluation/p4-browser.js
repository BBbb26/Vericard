'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('../node_modules/.dialog-check/node_modules/playwright-core');
const {createServer}=require('../server');
const groups=require('../data/project.json').groups.filter(g=>['review-18','review-19','review-20'].includes(g.id));
const files=groups.flatMap(g=>g.imageIds).map(id=>{
  const file=path.join(__dirname,'../data/images',require('../data/images.json').find(i=>i.id===id).file);
  assert.equal(require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex'),id);
  assert(fs.existsSync(path.join(__dirname,'../data/ocr',id+'.json')));
  return file;
});
const tmp=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'vericard-p4-'));
const server=createServer(0,{sessionFile:path.join(tmp,'sessions.json'),walletFile:path.join(tmp,'wallet.json')});
server.listen(0,'127.0.0.1',async()=>{
 let browser;
 try{
  browser=await chromium.launch({channel:'msedge',headless:true});
  const page=await browser.newPage({viewport:{width:390,height:844}});
  const errors=[],turns=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(12000);
  await page.addInitScript(()=>localStorage.setItem('kdz-agent-use-deepseek','false'));
  await page.goto('http://127.0.0.1:'+server.address().port+'/');
  const el=s=>page.locator(s);
  await page.setInputFiles('#agentFiles',files);
  assert.equal(files.length,8);
  const t=Date.now();
  await el('#agentUpload').click();
  await el('#planBar').waitFor({timeout:75000});
  await el('#agentPrompt:enabled').waitFor();
  const uploadMs=Date.now()-t;
  console.log('upload',uploadMs,await el('#planToggle').innerText());
  assert.match(await el('#planToggle').innerText(),/3 个套餐/);
  async function say(q,pattern){
    await page.fill('#agentPrompt',q);
    const wait=page.waitForResponse(r=>r.url().endsWith('/optimize'));
    const start=Date.now();
    await page.press('#agentPrompt','Enter');
    const resp=await wait;
    assert.equal(resp.request().postDataJSON().useDeepSeek,false);
    const res=await resp.json();
    await el('#agentPrompt:enabled').waitFor();
    const answer=await el('.agent-chat-answer').last().innerText();
    console.log(q,answer.slice(0,70));
    assert.match(answer,pattern);
    turns.push({q,ms:Date.now()-start});
    return res.decisionTask.goal;
  }
  const initial=await say('十一次',/359.*几点到店/s);
  assert.deepEqual(await say('我如果去十五次呢',/15 次.*23.93.*没有改动/s),initial);
  await say('时间还没定',/先留空/);
  await say('下午两点',/439/);
  await say('30元',/259/);
  await say('可以',/259/);
  await el('#planToggle').click();
  assert.match(await el('.decision-stats').innerText(),/259.*11 \/ 11/s);
  await page.keyboard.press('Escape');
  await page.reload();
  await el('#planBar').waitFor();
  assert.match(await el('#planToggle').innerText(),/259/);
  await say('改成五次',/150.*先不办卡/s);
  assert.deepEqual(errors,[]);
  const report={files:files.length,uploadMs,turns,restored:true,cloud:false};
  fs.writeFileSync(path.join(__dirname,'p4-browser.json'),JSON.stringify(report,null,2));
  console.log(report);
 }catch(e){console.error(e.message);process.exitCode=1;}
 finally{await browser?.close();server.close();fs.rmSync(tmp,{recursive:true,force:true});}
});
