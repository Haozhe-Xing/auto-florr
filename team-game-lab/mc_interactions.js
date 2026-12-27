'use strict';

// One model-selected interaction per request. No background policy.
module.exports = function interactions(bot) {
  let recipeCache, resources;
  function table() {
    return bot.findBlock({matching:bot.registry.blocksByName.crafting_table.id,maxDistance:4});
  }

  function placement() {
    const p=bot.entity.position.floored();
    for (const dy of [0,-1,1]) for (const r of [1,2]) {
      for (let x=-r;x<=r;x++) for (let z=-r;z<=r;z++) {
        if (Math.max(Math.abs(x),Math.abs(z))!==r) continue;
        const floor=bot.blockAt(p.offset(x,dy-1,z));
        if (floor?.boundingBox==='block' && bot.blockAt(p.offset(x,dy,z))?.name==='air'
            && bot.canSeeBlock(floor)) return floor;
      }
    }
  }

  function itemOptions() {
    const options=[];
    const floor=placement();
    for (const name of new Set(bot.inventory.items().map(item=>item.name))) {
      if (floor && bot.registry.blocksByName[name])
        options.push({kind:'place',name,at:floor.position});
      if (bot.registry.foodsByName[name]) options.push({kind:'eat',name});
      if (bot.heldItem?.name!==name) options.push({kind:'equip',name});
      for (const [suffix,slot] of Object.entries({helmet:'head',chestplate:'torso',leggings:'legs',boots:'feet',shield:'off-hand'}))
        if (name.endsWith(suffix)) options.push({kind:'wear',name,slot});
    }
    return options;
  }

  function craftOptions() {
    const stock=bot.inventory.items().map(i=>[i.type,i.count,i.metadata]);
    if (!stock.length) return [];
    const station=table();
    const key=JSON.stringify([stock,!!station]);
    if (key!==recipeCache?.key) {
      const options=[];
      for (const id of Object.keys(bot.registry.recipes || {}).map(Number)) {
        const recipe=bot.recipesFor(id,null,1,station)[0];
        if (!recipe) continue;
        const cost=recipe.delta.filter(d=>d.count<0).map(d=>bot.registry.items[d.id].name+'×'+(-d.count));
        options.push({kind:'craft',table:recipe.requiresTable,name:bot.registry.items[id].name,cost,count:recipe.result.count});
      }
      recipeCache={key,options};
    }
    return recipeCache.options;
  }

  // Compute possible uses from the installed game's recipe data, including modded items.
  const uses=new Map();
  for (const recipes of Object.values(bot.registry.recipes || {})) {
    for (const recipe of recipes) {
      const ids=new Set(recipe.ingredients || recipe.inShape?.flat() || []);
      if (ids.size!==1) continue;
      const ingredient=bot.registry.items[[...ids][0]]?.name;
      const output=bot.registry.items[recipe.result.id]?.name;
      if (!ingredient || !output) continue;
      if (!uses.has(ingredient)) uses.set(ingredient,new Set());
      uses.get(ingredient).add(output);
    }
  }

  function actions() {
    const p=bot.entity.position;
    const targets=new Map();
    function add(block) {
      if (!block?.diggable || block.boundingBox!=='block' || !block.canHarvest(bot.heldItem?.type ?? null)) return;
      const at=block.position;
      if (at.y<p.floored().y && at.x===Math.floor(p.x) && at.z===Math.floor(p.z)) return;
      const distance=Math.round(p.distanceTo(at.offset(.5,.5,.5))*10)/10;
      const visible=distance<5 && bot.canDigBlock(block) && bot.canSeeBlock(block);
      const prior=targets.get(block.name);
      if (prior && (prior.visible && !visible || prior.visible===visible && prior.distance<=distance)) return;
      targets.set(block.name,{kind:'gather',name:block.name,at,distance,visible,
                              uses:[...(uses.get(block.name)||[])]});
    }
    for (let x=-3;x<=3;x++) for (let y=0;y<=3;y++) for (let z=-3;z<=3;z++)
      add(bot.blockAt(p.floored().offset(x,y,z)));
    if (!resources || p.distanceTo(resources.origin)>8 || Date.now()-resources.time>45000) {
      const ids=bot.registry.blocksArray.filter(b=>/_(log|stem)$/.test(b.name)).map(b=>b.id);
      resources={origin:p.clone(),time:Date.now(),spots:bot.findBlocks({matching:ids,maxDistance:80,count:256})};
    }
    for (const at of resources.spots) add(bot.blockAt(at));
    return [...craftOptions(),...targets.values(),...itemOptions()];
  }

  async function approach(goal) {
    if (!bot.pathfinder) {
      const {pathfinder,Movements}=require('mineflayer-pathfinder');
      bot.loadPlugin(pathfinder);
      const moves=new Movements(bot);
      bot.pathfinder.setMovements(moves);
    }
    const timer=setTimeout(()=>bot.pathfinder.setGoal(null),12000);
    try { await bot.pathfinder.goto(goal); }
    finally {
      clearTimeout(timer);
      bot.pathfinder.setGoal(null);
      bot.clearControlStates();
      if (bot.targetDigBlock) bot.stopDigging();
    }
  }

  async function perform(option) {

    const {kind,name,at}=option;
    if (['place','equip','wear','eat'].includes(kind)) {
      const item=bot.inventory.items().find(i=>i.name===name);
      if (!item) throw Error('item no longer available');
      await bot.equip(item,option.slot || 'hand');
      if (kind==='eat') await bot.consume();
      if (kind==='place') {
        await bot.placeBlock(bot.blockAt(at),at.scaled(0).offset(0,1,0));
        await bot.waitForTicks(5);
        if (bot.blockAt(at.offset(0,1,0))?.boundingBox==='empty' && bot.blockAt(at.offset(0,1,0))?.name==='air')
          throw Error('placement unconfirmed');
      }
      return kind;
    }
    if (kind==='craft') {
      const station=option.table ? table() : null;
      const recipe=bot.recipesFor(bot.registry.itemsByName[name].id,null,1,station)[0];
      if (!recipe) throw Error('recipe no longer available');
      await bot.craft(recipe,1,recipe.requiresTable ? station : null);
      return 'crafted';
    }
    const {goals}=require('mineflayer-pathfinder');
    let block=bot.blockAt(at);
    if (block?.name!==name) throw Error('target changed');
    if (!bot.canDigBlock(block) || !bot.canSeeBlock(block))
      await approach(new goals.GoalLookAtBlock(at,bot.world,{reach:4}));
    block=bot.blockAt(at);
    if (block?.name!==name || !bot.canDigBlock(block) || !bot.canSeeBlock(block))
      throw Error('target not in reach');
    if (bot.entity.position.floored().offset(0,-1,0).equals(at)) throw Error('standing on target');
    const timer=setTimeout(()=>bot.stopDigging(),8500);
    try { await bot.dig(block,true,'raycast'); }
    finally { clearTimeout(timer); }

    await bot.waitForTicks(12);
    if (bot.blockAt(at)?.name===name) throw Error('block unchanged');
    const drop=bot.nearestEntity(e=>e.name==='item' && e.position.distanceTo(at)<2.5);
    if (drop) {
      const d=drop.position.floored();
      await approach(new goals.GoalNear(d.x,d.y,d.z,1));
      await bot.waitForTicks(10);
    }
    return 'block changed';
  }

  return {actions,perform,table};
};
