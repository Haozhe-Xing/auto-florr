'use strict';
// Offscreen DDA over the bot's loaded world. No client window or network listener.
const fs = require('fs'), path = require('path'), os = require('os');
const {PNG} = require('pngjs');
const Zip = require('adm-zip');
const jar = new Zip(path.join(os.homedir(), '.minecraft/versions/26.1/26.1.jar'));
const images = new Map();
function texture(name, top) {
  const key = name + top;
  if (images.has(key)) return images.get(key);
  const names = name === 'grass_block' ? [top ? 'grass_block_top':'grass_block_side'] :
    name === 'water' ? ['water_still'] : [top ? name+'_top' : name, name, name+'_side','stone'];
  for (const n of names) {
    const bytes = jar.readFile('assets/minecraft/textures/block/'+n+'.png');
    if (!bytes) continue;
    const img = PNG.sync.read(bytes);
    const tint = name.includes('leaves') || n==='grass_block_top' ? [.46,.82,.29] :
      name==='water' ? [.2,.47,1] : [1,1,1];
    for(let i=0;i<img.data.length;i+=4)
      for(let k=0;k<3;k++) img.data[i+k]*=tint[k];
    images.set(key,img);
    return img;
  }
  throw Error('Missing block texture '+name);
}
module.exports = function render(bot,file) {
  const W=640,H=360, frame=new PNG({width:W,height:H}), buf=frame.data;
  const {position,yaw,pitch}=bot.entity;
  const origin=position.offset(0,bot.entity.eyeHeight || 1.62,0);
  const {x:ox,y:oy,z:oz}=origin;
  const sy=Math.sin(yaw),cy=Math.cos(yaw),sp=Math.sin(pitch),cp=Math.cos(pitch);
  const cache=new Map(), probe=origin.clone();
  function block(x,y,z) {
    const key=(x-Math.floor(ox))*65536+(y-Math.floor(oy))*256+z-Math.floor(oz);
    if(cache.has(key)) return cache.get(key);
    probe.set(x,y,z);
    const b=bot.blockAt(probe,false);
    const value=b && (b.boundingBox==='block'||b.name==='water') ? b.name:null;
    cache.set(key,value);
    return value;
  }
  if(!bot.blockAt(position)) throw Error('等待区块加载');
  function sample(i,dx,dy,dz) {
    let x=Math.floor(ox),y=Math.floor(oy),z=Math.floor(oz);
    const sx=dx<0?-1:1,sy=dy<0?-1:1,sz=dz<0?-1:1;
    const ax=1/Math.abs(dx),ay=1/Math.abs(dy),az=1/Math.abs(dz);
    let tx=(dx<0?ox-x:x+1-ox)*ax,ty=(dy<0?oy-y:y+1-oy)*ay,tz=(dz<0?oz-z:z+1-oz)*az;
    let t=0,face;
    while(true) {
      if(tx<ty && tx<tz){x+=sx;t=tx;tx+=ax;face=0;}
      else if(ty<tz){y+=sy;t=ty;ty+=ay;face=1;}
      else {z+=sz;t=tz;tz+=az;face=2;}
      if(t>42) break;
      const n=block(x,y,z);
      if(!n) continue;
      const img=texture(n,face===1), w=img.width;
      const u=face===0?oz+t*dz:ox+t*dx, v=face===1?oz+t*dz:-oy-t*dy;
      const j=4*(Math.floor((v-Math.floor(v))*w)*w+Math.floor((u-Math.floor(u))*w));
      if(img.data[j+3]<80) continue;
      const light=(face===1?(dy<0?1:.6):face===0?.78:.9);
      for(let k=0;k<3;k++) buf[i+k]=img.data[j+k]*light;
      return;
    }
    buf[i]=133;buf[i+1]=192;buf[i+2]=251;
  }
  for(let row=0;row<H;row++) for(let col=0;col<W;col++){
    const i=4*(row*W+col),u=(col+.5-W/2)*1.4/H,v=(H/2-row-.5)*1.4/H;
    sample(i,-sy*(cp-v*sp)+cy*u,sp+cp*v,-cy*(cp-v*sp)-sy*u);
    buf[i+3]=255;
    if((row===H/2&&Math.abs(col-W/2)<6)||(col===W/2&&Math.abs(row-H/2)<6))
      for(let k=0;k<3;k++) buf[i+k]=255-buf[i+k];
  }
  fs.writeFileSync(file,PNG.sync.write(frame));
};
