// The browser receives bounded actions only. It has no model configuration.
const aliases = {Left:'ArrowLeft',Right:'ArrowRight',Up:'ArrowUp',Down:'ArrowDown',' ':'Space'};
const allowed = /^(?:[a-zA-Z0-9]|Arrow(?:Up|Down|Left|Right)|Space|Enter)$/;
const unsafe = 'a[href],form,input,textarea,select,[contenteditable],iframe';
const clamp = (n, size) => Math.max(0, Math.min(size - 1, Math.round(n)));

export async function perform(page, request) {
  if (request.url) {
    await page.goto(request.url, {timeout:45000});
    await page.snapshot();
  }
  const view = await page.evaluate(() => ({
    w:innerWidth, h:innerHeight, origin:location.origin,
    editing:!!document.activeElement?.closest('form,input,textarea,select,[contenteditable],iframe,a[href]'),
    password:!!document.querySelector('input[type=password]')
  }));
  if (view.password || view.editing || view.origin !== request.origin)
    throw Error('页面已跳转、出现密码框或焦点进入表单，已停止');
  let [x,y] = request.cursor || [view.w/2,view.h/2];
  const applied = [], ignored = [];
  const action = request.action || {};
  const move = async (px,py) => {
    x = clamp(px,view.w); y = clamp(py,view.h);
    await page.mouse.move(x,y,{label:'Move game pointer'});
  };
  const checkPoint = async () => {
    const ok = await page.evaluate(({x,y,unsafe,origin}) => {
      if (location.origin !== origin || document.querySelector("input[type=password]")) return false;
      const el = document.elementFromPoint(x,y);
      return el && !el.closest(unsafe);
    }, {x,y,unsafe,origin:request.origin});
    if (!ok) throw Error('目标不在可操作的游戏区域');
  };
  if (action.point) {
    const position = ([u,v]) => [u*view.w/1000,v*view.h/1000];
    await move(...position(action.point));
    await checkPoint();
    if (action.end) {
      const start = [x,y], end = position(action.end);
      await page.mouse.down();
      try {
        for(let i=1;i<=12;i++)
          await move(start[0]+(end[0]-start[0])*i/12,start[1]+(end[1]-start[1])*i/12);
      } finally { await page.mouse.up(); }
      applied.push('drag');
    } else {
      await page.mouse.click(x,y,{label:'Click game target'});
      applied.push('LB');
    }
  } else {
    const {dx=0,dy=0} = action.mouse || {};
    if (Number.isFinite(dx) && Number.isFinite(dy) && (dx || dy)) {
      await move(x+dx,y+dy);
      applied.push('move');
    }
    let previous = new Set();
    for (const slice of (action.keys_33ms || []).slice(0,6)) {
      const keys = new Set(Array.isArray(slice) ? slice.slice(0,5) : []);
      for (const key of keys) {
        if (!action.sequence && previous.has(key)) continue;
        if (key === 'LB') {
          await checkPoint();
          await page.mouse.click(Math.round(x),Math.round(y),{label:'Click inside game'});
        } else if (typeof key === 'string' && allowed.test(aliases[key] || key)) {
          const safe = await page.evaluate(({origin,unsafe}) => location.origin === origin &&
            !document.querySelector('input[type=password]') && !document.activeElement?.closest(unsafe),
            {origin:request.origin,unsafe});
          if (!safe) throw Error('键盘焦点已离开游戏');
          await page.keyboard.press(aliases[key] || key);
        } else { ignored.push(key); continue; }
        applied.push(key);
      }
      previous = keys;
    }
  }
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() =>
    requestAnimationFrame(() => resolve(true)))));
  const state = await page.evaluate(() => {
    const hud = document.body.innerText.trim().slice(0,600);
    const points = [...document.querySelectorAll('canvas,button,[role=button],[draggable=true],[aria-label]')]
      .filter(el => el.clientWidth && el.clientHeight).slice(0,20).map(el=>{
        const b = el.getBoundingClientRect();
        const name = el.getAttribute('aria-label') || el.innerText || el.tagName;
        return [name.trim().slice(0,32),...[b.x,b.y,b.width,b.height].map((v,i)=>
          Math.round(v*1000/(i%2 ? innerHeight : innerWidth)))];
      });
    // Visual anchors for absolute gestures: observable DOM boxes and compact
    // solid regions on a 2D canvas. No reads of game scripts or hidden state.
    const targets = points.map(([name,x,y,w,h]) => [name, Math.round(x+w/2), Math.round(y+h/2)]);
    for (const c of [...document.querySelectorAll('canvas')].slice(0,3)) {
      const b = c.getBoundingClientRect();
      if (!b.width || !b.height) continue;
      const preview = document.createElement('canvas');
      preview.width=160; preview.height=100;
      const ctx = preview.getContext('2d');
      let rgb;
      try {
        ctx.drawImage(c,0,0,160,100);
        rgb=ctx.getImageData(0,0,160,100).data;
      } catch { continue; }
      const seen = new Uint8Array(16000);
      for(let n=0;n<16000 && targets.length<32;n++){
        if(seen[n] || rgb[4*n+3]<200) continue;
        const open=[n];
        seen[n]=1;
        let count=0,x=0,y=0;
        while(open.length){
          const i=open.pop();
          x+=i%160; y+=Math.floor(i/160); count++;
          for(const j of [i-160,i+160,i-1,i+1]){
            if(j<0 || j>=16000 || seen[j] || Math.abs(i%160-j%160)>1) continue;
            if([0,1,2,3].some(k=>Math.abs(rgb[j*4+k]-rgb[n*4+k])>10)) continue;
            open.push(j); seen[j]=1;
          }
        }
        if(count>=15 && count<1600){
          targets.push(['rgb('+rgb.slice(4*n,4*n+3).join(',')+')',
            Math.round((b.x+(x/count+.5)*b.width/160)*1000/innerWidth),
            Math.round((b.y+(y/count+.5)*b.height/100)*1000/innerHeight)]);
        }
      }
    }
    // Only visible, unobscured CSS grid cells. Never read game variables or data attributes.
    const grids=[];
    for(const g of [...document.querySelectorAll('main,section,div')].slice(0,240)){
      if(!['grid','inline-grid'].includes(getComputedStyle(g).display) ||
         g.children.length<4 || g.children.length>100)continue;
      const cells=[],colors=[];
      for(const c of g.children){
        const b=c.getBoundingClientRect(), x=b.x+b.width/2,y=b.y+b.height/2;
        if(b.width<8 || b.height<8 || !c.contains(document.elementFromPoint(x,y)) ||
           !c.checkVisibility({opacityProperty:true,visibilityProperty:true}))continue;
        const style=getComputedStyle(c);
        const color=[style.backgroundColor,style.outlineColor,style.outlineWidth,style.borderTopColor].join('/');
        if(!colors.includes(color))colors.push(color);
        const text=c.innerText.trim().slice(0,6);
        cells.push([Math.round(x*1000/innerWidth),Math.round(y*1000/innerHeight),colors.indexOf(color),text]);
      }
      if(cells.length!==g.children.length)continue;
      const xs=[...new Set(cells.map(c=>c[0]))].sort((a,b)=>a-b);
      const ys=[...new Set(cells.map(c=>c[1]))].sort((a,b)=>a-b);
      if(xs.length<2||ys.length<2||xs.length*ys.length!==cells.length)continue;
      const rows=ys.map(y=>xs.map(x=>cells.find(c=>c[0]===x&&c[1]===y)).map(c=>c?(c[3]||String.fromCharCode(65+c[2])):'?'));
      grids.push({xs,ys,rows});
      break;
    }
    return {hud, points, targets, grids, origin:location.origin, viewport:[innerWidth,innerHeight],
      blocked:!!document.querySelector('input[type=password]')};
  });
  if (state.origin !== request.origin || state.blocked) throw Error('页面发生跳转或要求登录');
  await page.screenshot({path:request.frame});
  return {...state,cursor:[x,y],applied,ignored};
}
