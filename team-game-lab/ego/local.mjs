// Fast path for the bundled pages. Observe only visible cells, rendered pixels
// and the HUD. All input goes through Ego Lite, never through game internals.
export function observe(game) {
  const read = id => Number(document.getElementById(id).textContent);
  if (game === 'dock') {
    const center = selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return [rect.x + rect.width/2, rect.y + rect.height/2];
    };
    return {score:read('score'), start:center('#ship'), end:center('#port'),
      msg:read('score') === 8 ? '全部停靠完成' : ''};
  }
  const msg = document.querySelector('#msg')?.textContent || '';
  const cells = [...document.querySelectorAll('#grid .c')];
  if (game === 'lights') {
    return { score: read('lit'), cursor: cells.findIndex(c => c.matches('.cur')),
      lit: cells.flatMap((c, i) => c.matches('.on') ? [i] : []), msg };
  }
  if (game === 'mine') {
    return { score: read('safe'), msg, board: cells.map(c =>
      c.matches('.open') ? Number(c.textContent) : null) };
  }
  const canvas = document.querySelector('canvas');
  const {width: w, height: h} = canvas;
  const box = canvas.getBoundingClientRect();
  const pixels = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  if (game === 'runner') {
    const danger = Array(5).fill(w);
    let lane = -1;
    for (let i = 0; i < 5; i++) {
      const y = Math.floor((i + .5) * h / 5);
      for (let x = 0; x < w; x += 3) {
        const offset = 4 * (y * w + x);
        if (pixels[offset] === 76 && pixels[offset + 1] === 201) lane = i;
        if (pixels[offset] === 255 && pixels[offset + 1] === 93 && x > 62)
          danger[i] = Math.min(danger[i], x);
      }
    }
    return {score: read('dist'), lane, danger, msg: lane < 0 ? 'CRASH' : ''};
  }
  // Midpoints of wide cyan spans stay inside a disc even for overlapping targets.
  const targets = [];
  for (let y = 0; y < h; y += 4) {
    let start = -1;
    for (let x = 0; x < w; x++) {
      const k = 4 * (y * w + x);
      if (pixels[k] === 34 && pixels[k + 1] === 211 && pixels[k + 2] === 238) {
        if (start < 0) start = x;
      } else if (start >= 0) {
        const cx = (start + x) / 2;
        if (x - start >= 44 && targets.every(t => Math.hypot(t.cx - cx, t.y - y) > 45))
          targets.push({cx, y, point: [box.left + cx * box.width / w, box.top + y * box.height / h]});
        start = -1;
      }
    }
  }
  return {score: read(game === 'coord' ? 'hits' : 'score'), targets,
    msg: game === 'target' && !read('time') ? 'TIME UP' : ''};
}

const row = n => Math.floor(n / 5);
const distance = (a,b) => Math.abs(row(a)-row(b)) + Math.abs(a%5-b%5);

function mineChoice(board) {
  const risks = board.map((cell, i) => {
    if (cell !== null) return Infinity;
    let risk = .2;
    for (let j = 0; j < board.length; j++) {
      if (board[j] === null) continue;
      const near = k => Math.max(Math.abs(row(j)-row(k)), Math.abs(j%5-k%5)) === 1;
      if (!near(i)) continue;
      if (!board[j]) return 0;
      const hidden = board.filter((v,k) => v === null && near(k)).length;
      risk = Math.max(risk, board[j] / hidden);
    }
    return risk;
  });
  return risks.indexOf(Math.min(...risks));
}

export async function play(page, cfg) {
  const game = cfg.name;
  await page.goto(cfg.url);
  await page.snapshot();
  let state = await page.evaluate(observe, game);
  const initial = state.score;
  if (cfg.trace) {
    const size = await page.evaluate(()=>[innerWidth,innerHeight]);
    await page.mouse.move(Math.floor(size[0]/2),Math.floor(size[1]/2),{label:'Start cursor'});
    console.log('VIEW '+JSON.stringify(size));
  }
  let steps = 0, inputs = 0, verified = 0;
  const keyboard = ['runner', 'lights'].includes(game);
  for (; steps < cfg.steps && !state.msg; steps++) {
    let action = null;
    const frame = cfg.trace && cfg.trace+'/'+steps+'.png';
    if (frame) {
      await page.screenshot({path:frame});
      state = await page.evaluate(observe,game);
      if (state.msg) break;
    }
    const before = state;
    const started = Date.now();
    if (game === 'dock') {
      const [x,y] = state.start;
      const [tx,ty] = state.end;
      await page.mouse.move(Math.round(x),Math.round(y),{label:'Locate the spaceship'});
      action = {drag:[Math.round(x),Math.round(y),Math.round(tx),Math.round(ty)]};
      await page.mouse.down();
      try {
        for (let i=1; i<=12; i++) {
          await page.mouse.move(Math.round(x+(tx-x)*i/12), Math.round(y+(ty-y)*i/12),
            {label:'Drag spaceship to dock'});
        }
      } finally {
        await page.mouse.up();
      }
    } else if (game === 'lights') {
      const from = state.cursor;
      const to = state.lit.sort((a,b) => distance(a,from)-distance(b,from))[0];
      if (from < 0 || to == null) throw Error('未识别到棋盘');
      const key = from === to ? 'Space' : row(from) !== row(to)
        ? (from < to ? 'ArrowDown' : 'ArrowUp') : (from < to ? 'ArrowRight' : 'ArrowLeft');
      action = {key};
      await page.keyboard.press(key);
    } else if (game === 'mine') {
      const index = mineChoice(state.board);
      const selector = '.c[data-i="' + index + '"]';
      if (frame) {
        const click = await page.evaluate(sel => {
          const r = document.querySelector(sel).getBoundingClientRect();
          return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)];
        },selector);
        action = {click,index};
        await page.mouse.click(...click,{label:'Select cell'});
      } else await page.click(selector);
    } else if (game === 'runner') {
      const {lane, danger} = state;
      if (danger[lane] < 250) {
        const best = [lane-1, lane+1].filter(i => i >= 0 && i < 5)
          .sort((a,b) => danger[b] - danger[a])[0];
        if (danger[best] > danger[lane]) {
          action = {key:best < lane ? 'ArrowUp' : 'ArrowDown'};
          await page.keyboard.press(action.key);
          inputs++;
        }
      }
      // Advance by rendered frames, independent of display refresh frequency.
      await page.evaluate(() => new Promise(resolve => {
        let left = 9;
        const tick = () => --left ? requestAnimationFrame(tick) : resolve(true);
        requestAnimationFrame(tick);
      }));
    } else {
      if (!state.targets.length) throw Error('画布内没有可见目标');
      const [x,y] = state.targets[steps % state.targets.length].point;
      action = {click:[Math.round(x),Math.round(y)]};
      await page.mouse.click(Math.round(x), Math.round(y), {label: 'Click visible game target'});
    }
    if (game !== 'runner') inputs++;
    if (game === 'target') {
      // The click updates the HUD immediately but the next frame paints the new disc.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() =>
        requestAnimationFrame(() => resolve(true)))));
    }
    state = await page.evaluate(observe, game);
    if (frame) {
      const elapsedMs = Date.now()-started;
      await page.screenshot({path:cfg.trace+'/'+steps+'-after.png'});
      console.log('TRACE '+JSON.stringify({step:steps,before,action,after:state,elapsedMs}));
    }
    if (state.score !== before.score || state.cursor !== before.cursor || state.msg) verified++;
    console.log('[Ego Lite] ' + game + '  ' + (steps+1) + '/' + cfg.steps + '  ' + state.score);
  }
  return {game, steps, inputs, verified, initial, score: state.score,
    channel: game === 'dock' ? 'drag' : keyboard ? 'keyboard' : 'pointer', stopped: state.msg || 'steps',
    scoreLabel: {dock:'停靠', lights:'剩余灯', mine:'安全格', runner:'距离', coord:'命中', target:'得分'}[game]};
}
