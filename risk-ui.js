'use strict';
(() => {
  const panel=document.getElementById('walletRiskAlerts');
  if(!panel)return;
  let reading=false;
  function node(tag,text){
    const element=document.createElement(tag);
    if(text!==undefined)element.textContent=text;
    return element;
  }
  async function refresh(){
    if(reading||document.hidden)return;
    reading=true;
    try{
      const state=await window.KDZWallet.request('/api/wallet/risks');
      panel.replaceChildren();
      panel.hidden=!state.alerts.length;
      if(panel.hidden)return;
      panel.append(node('h2','权益使用提醒'));
      for(const alert of state.alerts){
        const entry=node('article');
        const title=node('strong',alert.name+' · '+(alert.daysLeft<0?'已到期':alert.daysLeft===0?'今天到期':'还剩 '+alert.daysLeft+' 天'));
        entry.append(title,node('p',alert.message));
        if(alert.remainingVisits!==null){
          const used=alert.method==='scheduled'?' · 计划再用 '+Math.min(alert.planned,alert.remainingVisits)+' 次':'';
          entry.append(node('p','剩余 '+alert.remainingVisits+' 次'+used+' · '+alert.deadline+' 到期'));
        }
        if(alert.estimatedCostCents!==null&&alert.unplanned>0)entry.append(node('p','按买卡时的单价，这些次数约值 '+KDZWallet.money(alert.estimatedCostCents)+'，实际能退多少请问商家。'));
        if(alert.unplanned>0)entry.append(node('p',alert.daysLeft<0?'可以问商家：“没用完的次数能退吗？”':'可以问商家：“我还有 '+alert.unplanned+' 次可能用不完，能延长使用期限吗？”'));
        const detail=node('a','查看权益详情');detail.href='/wallet.html?card='+encodeURIComponent(alert.cardId);entry.append(detail);
        panel.append(entry);
      }
    }catch{
      // Temporary networking failures keep any earlier alert visible.
    }finally{reading=false;}
  }
  refresh();
  setInterval(refresh,60000);
  window.addEventListener('focus',refresh);
  document.addEventListener('visibilitychange',refresh);
})();
