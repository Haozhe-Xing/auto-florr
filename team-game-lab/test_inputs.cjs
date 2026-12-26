const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const events=[];
const bot={
 entity:{yaw:0,pitch:0}, look:(x,y)=>events.push(['look',x,y]),
 setControlState:(key,value)=>{if(value) events.push(key);},
 clearControlStates:()=>events.push('released'),
 entityAtCursor:()=>null,blockAtCursor:()=>null,swingArm:()=>events.push('swing')
};
const src=fs.readFileSync(__dirname+'/mc_bridge.js','utf8');
const ctx={require:n=>n==='mineflayer'?{createBot:()=>bot}:require(n),bot,setTimeout};
const run=vm.runInNewContext(src.slice(src.indexOf('const mapping ='),src.indexOf('function worldState'))+'\nfunction clampPitch(v){return v;}\nexecute',ctx);
(async()=>{
 const idle=await run({keys_33ms:[[],[],[],[],[],[]]});
 assert.equal(idle.idle,true);
 assert.deepEqual(events.splice(0),['released']);
 await run({keys_33ms:[['W'],[],['Space'],['LB'],[],['A']]});
 assert.deepEqual(events.splice(0),['forward','jump','swing','left','released']);
 await run({mouse:{dx:7,dy:-3}});
 assert.equal(events[0][0],'look');
 assert(events[0][1]<0 && events[0][2]>0);
 console.log('OK: idle, timed input, release, aiming');
})().catch(e=>{console.error(e);process.exitCode=1});
