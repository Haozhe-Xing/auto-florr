const fs=require('fs'),vm=require('vm'),assert=require('assert/strict')
const m=require('../map.json'),key=a=>Object.keys(m).find(k=>m[k]===a)
const s=fs.readFileSync(__dirname+'/mc_bridge.js','utf8')
const calls=[]
const bot={deactivateItem(){},inventory:{slots:Array(46).fill(null),inventoryStart:9,hotbarStart:36},setControlState(k,v){if(v)calls.push(k)},clearControlStates(){},clickWindow(...args){calls.push(args)},closeWindow(){calls.push('close')},blockAtCursor(){return {name:'mock'}},entityAtCursor(){},canDigBlock(){return true},dig(b){this.targetDigBlock=b;return Promise.resolve()},stopDigging(){this.targetDigBlock=null}}
const api=vm.runInNewContext(s.slice(s.indexOf('const controls='),s.indexOf('function worldState'))+'\n;({execute,ui,release})',{bot,setTimeout,clearTimeout})
const send=(k,mouse={})=>api.execute({keys_33ms:[[key(k)],[]],mouse},m)
;(async()=>{
 await send('inventory');assert(api.ui().open)
 await send('primary',{dx:-265,dy:-30});assert.deepEqual(calls.pop(),[9,0,0])
 await send('secondary');assert.deepEqual(calls.pop(),[9,1,0])
 await send('close');assert(!api.ui().open)
 await send('forward');assert.equal(calls.pop(),'forward')
 await api.execute({keys_33ms:Array(6).fill([key('primary')])},m);assert(bot.targetDigBlock)
 await api.execute({keys_33ms:[[]]},m);assert(!bot.targetDigBlock)
 assert((await api.execute({keys_33ms:[['invalid']]},m)).idle)
 console.log('PASS inventory clicks close movement hold release unknown');process.exit(0)
})().catch(e=>{console.error(e);process.exit(1)})
