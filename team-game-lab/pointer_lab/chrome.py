"""Replay cached predictions without loading models. Requires Playwright and Chrome."""
import json
from pathlib import Path

from playwright.sync_api import sync_playwright
from limits import check
from score import GAMES, score

ARENA = Path(__file__).with_name("arena.html").resolve().as_uri()


def replay(page, arm, split):
    actions = json.loads(Path(arm + ".json").read_text())
    folder = Path(arm + "_" + split)
    folder.mkdir(exist_ok=True)
    for game in GAMES:
        check()
        file = game + ".json"
        rows = json.loads((Path(split) / file).read_text())
        seed = int(rows[0]["index"].split("-")[1])
        w, h = rows[0]["size"]
        page.set_viewport_size(dict(width=w, height=h))
        page.goto(f"{ARENA}?game={game}&seed={seed}")
        # Align the field center to the recorded viewport across OS font metrics.
        page.evaluate(
            """([x,y]) => {
          const el = document.querySelector('#field'), r = el.getBoundingClientRect();
          el.style.transform = 'translate('+(x-Math.round(r.x+r.width/2))+'px,'+
            (y-Math.round(r.y+r.height/2))+'px)';
        }""",
            rows[0]["origin"],
        )
        for i, row in enumerate(rows):
            if i:
                page.keyboard.press("n")
            idx = row["index"]
            x, y = row["origin"]
            page.mouse.move(x, y)
            page.screenshot(path=folder / (idx + ".png"))
            before = int(page.locator("#score").inner_text())
            cmd = actions[idx]
            if cmd:
                drag = game == "harbor" and cmd["press"]
                if drag:
                    page.mouse.down()
                try:
                    for s in range(1, 5):
                        page.mouse.move(
                            round(x + (cmd["x"] - x) * s / 4),
                            round(y + (cmd["y"] - y) * s / 4),
                        )
                    if cmd["press"] and not drag:
                        page.mouse.click(cmd["x"], cmd["y"])
                finally:
                    if drag:
                        page.mouse.up()
            after = int(page.locator("#score").inner_text())
            target = page.evaluate(
                """() => {
              const r=document.querySelector('#goal')?.getBoundingClientRect();
              return r ? [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2),Math.round(r.width)] : null;
            }"""
            )
            row.update(
                target=target,
                command=cmd,
                before=before,
                after=after,
                hit=after == before + 1,
            )
        (folder / file).write_text(json.dumps(rows))
        print(arm, split, game, sum(r["hit"] for r in rows), flush=True)


if __name__ == "__main__":
    check()
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", headless=True)
        try:
            page = browser.new_page()
            for arm in ("base", "head", "merger"):
                for split in ("eval", "blank"):
                    replay(page, arm, split)
        finally:
            browser.close()
    results = {
        arm: score(arm, paired_browser=True) for arm in ("base", "head", "merger")
    }
    Path("metrics.json").write_text(json.dumps(results, indent=2))
    print(results)
