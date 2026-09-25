// Probe for readable game state on window — determines whether a pure-script
// bot is possible or whether decisions must come from screenshots.
const task = await taskSpace(3);
const page = task.page("p1");

const probe = await page.evaluate(() => {
  const interesting = [];
  for (const k of Object.keys(window)) {
    if (/game|florr|m28|M28|player|flower|world|entit|state|socket|scene|render|bot/i.test(k)) {
      interesting.push(k);
    }
  }
  // Also look for a canvas-attached engine object or a websocket instance.
  const canvas = document.querySelector("canvas");
  return {
    totalWindowKeys: Object.keys(window).length,
    interesting: interesting.slice(0, 80),
    canvasProps: canvas ? Object.keys(canvas).slice(0, 40) : null,
  };
});

console.log(JSON.stringify(probe, null, 2));
