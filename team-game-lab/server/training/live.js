(()=>{
const card=document.createElement('section')
card.className='card survival'
card.innerHTML=`<header><strong>Minecraft · 生存训练</strong><span id="phase"></span><small id="age"></small></header>
<div class="svgrid"><a target="_blank" rel="noopener" title="打开原图"><img alt="等待游戏画面"></a><div>
<small id="mission"></small><h3 id="objective"></h3><p id="vitals"></p><p id="coords"></p><p id="inventory"></p></div></div>
<div class="svbar"></div><details><summary>动作、成就与资源</summary><p id="moves"></p><p id="adv"></p><p id="resource"></p><p id="session"></p></details><footer></footer>`
document.getElementById('heroCard').after(card)
const el=k=>card.querySelector(k),put=(k,v)=>el(k).textContent=v
const clock=t=>t?new Date(t*1000).toLocaleTimeString('zh-CN',{hour12:false}):'—'
let prev=''
async function update(){
 const abort=new AbortController(), timer=setTimeout(()=>abort.abort(),6000)
 try{
 const res=await fetch('/api/training',{cache:'no-store',signal:abort.signal})
 if(!res.ok)throw Error()
 const d=await res.json()
 if(!d.run){card.hidden=true;return}
 card.hidden=false
 put('#phase',d.status)
 card.dataset.ok=String(d.status==='运行中'||d.status==='已击败末影龙')
 put('#age','画面 '+clock(d.ts)+(d.ts?' · '+Math.max(0,Math.round(Date.now()/1000-d.ts))+' 秒前':''))
 const url='/api/training/'+d.run+'/'+d.frame+'.png'
 if(url!==prev){
   prev=url
   el('a').href=url
   const img=el('img')
   img.onerror=()=>{prev='';img.alt='画面暂不可用'}
   if(d.frame)img.src=url;else img.removeAttribute('src')
 }
 put('#mission',d.mission||'生存目标 · 击败末影龙')
 put('#objective',d.version?'V'+d.version+'  '+d.task:'等待 Qwen 规划')
 put('#vitals','生命 '+(d.hp??'—')+' / 20　饥饿 '+(d.food??'—')+' / 20')
 put('#coords','XYZ　'+(d.pos?['x','y','z'].map(k=>d.pos[k].toFixed(1)).join('  /  '):'—'))
 put('#inventory','背包　'+(d.items.map(([k,n])=>k+' ×'+n).join('、')||(d.ts?'空':'—')))
 put('.svbar', '累计 '+d.total+' 步　 · 　最近 '+d.n+' 步中 '+d.idle+' 步空动作　 · 　成就 '+(d.achievements?.length??'—'))
 put('#moves','最近输入　'+(d.actions.length?JSON.stringify(d.actions[0]):'无')+(d.reason?'　结束原因 '+d.reason:''))
 put('#adv','已完成　'+(d.achievements?.join('、')??'等待存档更新'))
 put('#resource','训练目录 '+d.used+' MiB · 磁盘可用 '+d.free+' GiB · 训练进程 '+d.rss+' MiB（共享模型另计） · 内存压力 '+(d.pressure===1?'正常':'需关注'))
 put('#session',d.run+' · 独立世界 · 仅查看')
 put('footer','DeepSeek 监管　'+clock(d.reviewAt)+'　'+(d.review||'等待审核结果'))
 }catch(e){card.hidden=false;card.dataset.ok='false';put('#phase','连接中断');put('#age','当前为上次数据')}
 finally{clearTimeout(timer);setTimeout(update,3000)}
}
update()
})()
