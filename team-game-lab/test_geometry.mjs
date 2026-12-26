import assert from 'node:assert/strict';
import {pickCanvas, canvasPoint, pixelPoint} from './ego/geometry.mjs';

const canvas = {x:378,y:259,w:640,h:360,cw:640,ch:360};
const ad = {x:0,y:0,w:900,h:750,cw:300,ch:250};
assert.equal(pickCanvas({viewport:{w:1396,h:865},canvases:[ad,canvas]}),canvas);
assert.deepEqual(canvasPoint(canvas,{x:160,y:90}),[538,349]);
const stretched = {...canvas,cw:320,ch:270};
const point = canvasPoint(stretched,{x:160,y:90});
assert.deepEqual(point,[458,326.5]);
assert.deepEqual(pixelPoint(stretched,...point),[160,90]);
