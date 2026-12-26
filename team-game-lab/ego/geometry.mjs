// Read the same visible canvas for inference and input, even on wide displays.
export function pickCanvas(scan) {
  const {w,h} = scan.viewport;
  return scan.canvases.filter(c => c.cw > 340 && c.ch >= 180 &&
    c.x < w && c.y < h && c.x+c.cw > 0 && c.y+c.ch > 0)
    .sort((a,b) => b.cw*b.ch - a.cw*a.ch)[0] || null;
}

export function canvasPoint(c, point) {
  return [c.x + point.x*c.cw/c.w, c.y + point.y*c.ch/c.h];
}

export function pixelPoint(c, x, y) {
  return [Math.round((x-c.x)*c.w/c.cw), Math.round((y-c.y)*c.h/c.ch)];
}
