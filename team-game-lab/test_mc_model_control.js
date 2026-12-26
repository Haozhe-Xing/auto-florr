'use strict';
// 不依赖 Mineflayer 安装，真实执行桥接命令分发和切片计时，模拟机器人及 stdin/stdout。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

class Vec3 {
  constructor(x, y, z) { Object.assign(this, { x, y, z }); }
  offset(x, y, z) { return new Vec3(this.x + x, this.y + y, this.z + z); }
  floored() { return this; }
  equals(v) { return this.x === v.x && this.y === v.y && this.z === v.z; }
}

const logs = [], keys = {}, replies = [];
const block = { position: new Vec3(1, 64, -2), name: 'oak_log', face: 1 };
const bot = Object.assign(new EventEmitter(), {
  entity: { position: new Vec3(1, 64, 0), yaw: 0, pitch: 0, eyeHeight: 1.62 },
  heldItem: { name: 'dirt' }, registry: { blocksByName: { dirt: {} } },
  world: { raycast: () => block },
  blockAt: () => ({ name: 'air' }),
  pathfinder: { goal: {}, stop() { logs.push('stop'); }, setGoal(g) { this.goal = g; } },
  setControlState(k, v) { if (v) logs.push(k); keys[k] = v; },
  clearControlStates() { for (const k in keys) keys[k] = false; },
  look(yaw, pitch) { Object.assign(this.entity, { yaw, pitch }); },
  setQuickBarSlot(i) { this.quickBarSlot = i; },
  swingArm() { logs.push('swing'); },
  async _placeBlockWithOptions(b, face) { logs.push('place:' + face.y); },
  canDigBlock: () => true, digTime: () => 2000,
  async dig() { logs.push('dig'); },
});

const context = vm.createContext({
  setTimeout, clearTimeout, console: { error() {} }, Date,
  process: Object.assign(new EventEmitter(), { argv: [], env: {}, stdout: {
    write: s => replies.push(JSON.parse(s)) } }),
  require(name) {
    if (name === 'mineflayer') return { createBot: () => bot };
    if (name === 'vec3') return Vec3;
    if (name === 'readline') return { createInterface: () => new EventEmitter() };
    if (name === 'fs') return { readFileSync: () => '{}' };
    if (name === 'prismarine-viewer' || name === 'mineflayer-pathfinder') throw Error('optional');
    return require(name);
  },
});
vm.runInContext(fs.readFileSync(path.join(__dirname, 'mc_bridge.js'), 'utf8'), context);
bot.emit('spawn');
const action = (keys, mouse = {}) => context.handle({ type: 'model', keys, dx: 0, dy: 0, wheel: 0, ...mouse });

async function exercise() {
  await action([['w'], ['a'], ['lb'], ['rb'], ['two'], ['mb']], { dx: 1, dy: 1 });
  assert.equal(bot.pathfinder.goal, null);
  assert.deepEqual(logs, ['stop', 'forward', 'left', 'swing', 'place:1']);
  assert.equal(Object.values(keys).some(Boolean), false);
  assert.equal(bot.quickBarSlot, 1);
  assert.ok(bot.entity.yaw < 0 && bot.entity.pitch < 0);
  assert.match(replies.at(-1).issues[0], /mb/);
  const hold = Array(6).fill(['lb']);
  await action(hold);
  assert.equal(replies.at(-1).dug, 'oak_log');
  block.position.y--;
  await action(hold);
  assert.equal(logs.filter(x => x === 'dig').length, 1, '禁止挖掘脚下支撑');
  block.position.y++;
  const run = action([['w'], ['d']]);
  await context.handle({ type: 'pause' });
  await run;
  assert.ok(!logs.includes('right'));
  assert.ok(!keys.forward);
  assert.match(replies.at(-1).reason, /已取消/);
  // 挖掘中途停止必须主动调用 stopDigging，不能等下一个模型动作才松开。
  let started, abort;
  const digging = new Promise(resolve => { started = resolve; });
  bot.dig = target => new Promise((_, reject) => {
    bot.targetDigBlock = target;
    abort = reject;
    started();
  });
  bot.stopDigging = () => { bot.targetDigBlock = null; abort(Error('dig aborted')); };
  const mining = action(hold);
  await digging;
  await context.handle({ type: 'pause' });
  await mining;
  assert.equal(bot.targetDigBlock, null);
  assert.match(replies.at(-1).reason, /dig aborted/);
  bot.pathfinder.goal = {};
  bot.blockAt = () => null;
  let now = 0;
  context.Date = { now: () => (now += 9000) };
  await context.handle({ type: 'explore' });
  assert.match(replies.at(-1).message, /world_not_ready/);
  assert.equal(bot.pathfinder.goal, null);
}
exercise().catch(e => { console.error(e); process.exitCode = 1; });
