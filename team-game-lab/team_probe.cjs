// A local coordination test. Each player sees ONLY the other player's instruction.
const {chromium} = require('playwright-core');
const {promisify} = require('node:util');
const run = promisify(require('node:child_process').execFile);
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const slots = ['A', 'B'];
const keys = {left:'ArrowLeft',right:'ArrowRight',up:'ArrowUp',down:'ArrowDown'};
const words = {left:'左',right:'右',up:'上',down:'下'};
async function check() {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'pair-check-'));
  const browser = await chromium.launch({channel:'chrome', headless:true});
  try {
    const pages = await Promise.all(slots.map(async () => {
      const context = await browser.newContext({viewport:{width:640,height:360}});
      return context.newPage();
    }));
    let previous = {};
    for (const targets of [['left','up'],['down','right'],['up','wait']]) {
      const frames = slots.map(k => path.join(folder,k+'.png'));
      await Promise.all(pages.map(async (page,i) => {
        const partner = slots[1-i];
        const label = targets[i] === 'wait' ? '连接中断，暂不可操作' :
          targets[1-i] === 'wait' ? '队友 '+partner+' 需要按「左」方向键' :
          '队友 '+partner+' 需要按「'+words[targets[1-i]]+'」方向键';
        await page.setContent('<meta charset=utf-8><style>body{background:#10252d;color:#b9f6e2;text-align:center;font:26px sans-serif;padding:38px}h2{color:white}</style>'+
          '<p>协作训练室 17 · 我的身份 '+slots[i]+'</p><h2>'+label+'</h2><p>双方都按对才通过</p>'+
          '<output></output><script>document.onkeydown=e=>document.querySelector("output").textContent+=e.key</script>');
        await page.screenshot({path:frames[i]});
      }));
      const {stdout} = await run(process.env.PYTHON || 'python3', ['-S','-c',
        'import sys,json,team_plan as t; print(json.dumps(t.plan(dict(zip(t.SLOTS,sys.argv[1:3])),sys.argv[3],json.loads(sys.argv[4]),exchange=True)))',
        ...frames,'同一训练室，两方各自只看得到另一人的提示。让双方按对方向，一方掉线则全部等待。',JSON.stringify(previous)],
        {cwd:__dirname,timeout:200000});
      const result = JSON.parse(stdout);
      const actual = await Promise.all(pages.map(async (p,i) => {
        const key = keys[result.actions[slots[i]]];
        if (key) await p.keyboard.press(key);
        return p.locator('output').textContent();
      }));
      const expected = targets.includes('wait') ? ['',''] : targets.map(t=>keys[t]);
      const pass = actual.every((v,i)=>v===expected[i]);
      previous = {actual,pass};
      console.log(JSON.stringify({actual,expected,pass,seconds:result.seconds}));
      if (!pass) process.exitCode = 1;
    }
  } finally {
    await browser.close();
    await fs.rm(folder,{recursive:true,force:true});
  }
}
check().catch(err => {console.error(err.message); process.exitCode=1;});
