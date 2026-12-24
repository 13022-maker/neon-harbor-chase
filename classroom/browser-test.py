#!/usr/bin/env python3
"""Browser test for classroom mode + regressions (local only).

Starts classroom/server.js, then with Playwright Chromium:
  - teacher (desktop) creates a classroom room, student (phone) joins by
    room code, teacher starts, both see the remote player + ranking HUD,
    both finish, results show, teacher returns everyone to the lobby;
  - lobby/ranking layout matrix (portrait widths, short landscape, desktop)
    with a fake 48-player roster/ranking, measuring overflow/overlap;
  - entry button hidden on a non-localhost origin without ?class=1;
  - single-player regression and the existing 2-4 player friend room
    via the ?mpbc=1 BroadcastChannel transport.

Screenshots go to ~/workspace/your_files/neon-classroom-*.png.
Run:  PLAYWRIGHT_BROWSERS_PATH=~/workspace/tools/ms-playwright \
        ~/workspace/tools/muse-tools/.venv/bin/python classroom/browser-test.py
"""
import os
import re
import subprocess
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.expanduser("~/workspace/your_files")
PORT = 18787
BASE = f"http://127.0.0.1:{PORT}"

failures = []


def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f" — {detail}" if detail else ""))
    if not ok:
        failures.append(name)


def wait_js(page, expr, timeout=10000):
    page.wait_for_function(expr, timeout=timeout)


def main():
    env = dict(os.environ, PORT=str(PORT), HOST="127.0.0.1")
    server = subprocess.Popen(
        ["node", "classroom/server.js"], cwd=ROOT, env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    try:
        for _ in range(50):
            try:
                with urllib.request.urlopen(BASE + "/healthz", timeout=1) as r:
                    if r.status == 200:
                        break
            except Exception:
                time.sleep(0.2)
        else:
            raise RuntimeError("classroom server did not start")

        with sync_playwright() as pw:
            browser = pw.chromium.launch()
            errors = []

            def watch(page, label):
                page.on("pageerror", lambda e: errors.append(f"{label}: {e}"))
                page.on("console", lambda m: errors.append(f"{label} console: {m.text}")
                        if m.type == "error" else None)

            # ---- entry visibility on a public origin ----
            pub = browser.new_context(viewport={"width": 390, "height": 660})
            page = pub.new_page()
            watch(page, "public")
            html = open(os.path.join(ROOT, "index.html"), encoding="utf-8").read()
            page.route("https://example.test/**",
                       lambda route: route.fulfill(body=html, content_type="text/html"))
            page.goto("https://example.test/")
            page.wait_for_selector("#classroomBtn", state="attached")
            check("classroom entry hidden on public origin",
                  not page.is_visible("#classroomBtn"))
            page.goto("https://example.test/?class=1")
            page.wait_for_selector("#classroomBtn", state="visible")
            check("classroom entry shown with ?class=1", page.is_visible("#classroomBtn"))
            pub.close()

            # ---- teacher + student real flow ----
            tctx = browser.new_context(viewport={"width": 1280, "height": 720})
            teacher = tctx.new_page()
            watch(teacher, "teacher")
            teacher.goto(BASE + "/?class=1")
            spawn = teacher.evaluate("window.__game.classSpawnCheck()")
            check("48 spawn points valid", spawn["ok"] and spawn["count"] == 48,
                  f"perDistrict={spawn['perDistrict']} minDist={spawn['minDist']}")
            teacher.click("#classroomBtn")
            teacher.fill("#mpNameIn", "老師")
            teacher.click("#mpCreateBtn")
            wait_js(teacher, "document.querySelector('#mpLobby').classList.contains('on')")
            code = teacher.inner_text("#mpRoomCode").strip()
            check("teacher created room", bool(re.fullmatch(r"[A-Z0-9]{6}", code)), code)
            # QR/share URL must carry a LAN address, not 127.0.0.1, even
            # though the teacher opened the page via 127.0.0.1.
            wait_js(teacher,
                    "document.querySelector('#mpShareUrl').value.includes('class=1&room=')")
            share_url = teacher.input_value("#mpShareUrl")
            lan = teacher.evaluate("window.__game.classLanList.map(a=>a.address)")
            check("share URL uses LAN IP (not 127.0.0.1)",
                  "127.0.0.1" not in share_url and any(ip in share_url for ip in lan)
                  and share_url.endswith("?class=1&room=" + code),
                  share_url + f" lan={lan}")
            check("debug overlay hidden without ?debug=1",
                  not teacher.is_visible("#debugOv"))
            teacher.screenshot(path=f"{SHOTS}/neon-classroom-lobby-desktop.png")

            sctx = browser.new_context(viewport={"width": 390, "height": 660},
                                       has_touch=True, is_mobile=True)
            student = sctx.new_page()
            watch(student, "student")
            student.goto(f"{BASE}/?class=1&debug=1&room={code}")
            student.fill("#mpSeatIn", "01")
            student.fill("#mpNameIn", "學生甲")
            student.click("#mpJoinBtn")
            wait_js(student, "document.querySelector('#mpLobby').classList.contains('on')")
            wait_js(teacher, "window.__game.MP.roster.length===2")
            count_text = teacher.inner_text("#mpCount")
            check("lobby shows arrival count", "2 / 48" in count_text, count_text)
            student.screenshot(path=f"{SHOTS}/neon-classroom-lobby-portrait.png")

            teacher.click("#mpStartBtn")
            wait_js(teacher, "window.__game.mode==='play' && window.__game.MP.phase==='play'", 15000)
            wait_js(student, "window.__game.mode==='play' && window.__game.MP.phase==='play'", 15000)
            wait_js(teacher, "window.__game.MP.players.size>=1")
            wait_js(student, "window.__game.MP.players.size>=1")
            check("both sides see remote player", True)

            # Bring the student next to the teacher for label/rank shots.
            tpos = teacher.evaluate("({x:window.__game.P.x,y:window.__game.P.y})")
            student.evaluate(
                "([x,y])=>{const g=window.__game;g.P.x=x+90;g.P.y=y;g.P.cash=300;g.cam.x=g.P.x;g.cam.y=g.P.y}",
                [tpos["x"], tpos["y"]])
            teacher.evaluate("window.__game.P.cash=500")
            wait_js(teacher, "document.querySelector('#mpRankRows').textContent.includes('$500')")
            check("ranking hidden by default, R button shown",
                  not teacher.is_visible("#mpRank") and teacher.is_visible("#mpRankBtn")
                  and not student.is_visible("#mpRank") and student.is_visible("#mpRankBtn"))
            student.screenshot(path=f"{SHOTS}/neon-classroom-rank-hidden-portrait.png")
            teacher.click("#mpRankBtn")
            check("click R shows ranking", teacher.is_visible("#mpRank")
                  and teacher.get_attribute("#mpRankBtn", "aria-pressed") == "true")
            rank_text = teacher.inner_text("#mpRank")
            check("ranking HUD shows seat+name and cash",
                  "01 學生甲" in rank_text and "$500" in rank_text,
                  rank_text.replace("\n", " / "))
            student.keyboard.press("r")
            check("keyboard R shows ranking", student.is_visible("#mpRank"))
            student.wait_for_timeout(300)
            student.screenshot(path=f"{SHOTS}/neon-classroom-rank-shown-portrait.png")
            student.screenshot(path=f"{SHOTS}/neon-classroom-rank-portrait.png")
            student.keyboard.press("r")
            check("keyboard R hides ranking again", not student.is_visible("#mpRank"))
            student.keyboard.press("r")
            # Debug overlay (?debug=1): visible, fresh snapshot, no overlap.
            wait_js(student, "document.querySelector('#debugOv').textContent.includes('FPS')")
            dbg_text = student.inner_text("#debugOv")
            check("debug overlay shows connection/snapshot/FPS",
                  student.is_visible("#debugOv") and "快照" in dbg_text
                  and "房內" in dbg_text and "重連" in dbg_text,
                  dbg_text.replace("\n", " / "))
            student.screenshot(path=f"{SHOTS}/neon-classroom-debug-portrait.png")
            overlap_p = student.evaluate("""()=>{
              const ids=['mpRank','mpRankBtn','panel','runHud','pauseBtn','muteBtn','debugOv','bUse','bAlt','joyTip'];
              const rects=ids.map(id=>{const el=document.getElementById(id);
                const r=el.getBoundingClientRect();
                return{id,left:r.left,top:r.top,right:r.right,bottom:r.bottom,
                       visible:getComputedStyle(el).display!=='none'&&r.width>0}});
              const bad=[];
              for(let i=0;i<rects.length;i++)for(let j=i+1;j<rects.length;j++){
                const a=rects[i],b=rects[j];if(!a.visible||!b.visible)continue;
                const ox=Math.min(a.right,b.right)-Math.max(a.left,b.left);
                const oy=Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top);
                if(ox>2&&oy>2)bad.push(a.id+'x'+b.id);
              }
              return bad;
            }""")
            check("debug overlay no overlap (390x660)", not overlap_p, ",".join(overlap_p))
            student.set_viewport_size({"width": 844, "height": 390})
            student.wait_for_timeout(500)
            student.screenshot(path=f"{SHOTS}/neon-classroom-rank-landscape.png")
            student.screenshot(path=f"{SHOTS}/neon-classroom-rank-r-landscape.png")
            student.screenshot(path=f"{SHOTS}/neon-classroom-debug-landscape.png")
            overlap = student.evaluate("""()=>{
              const ids=['mpRank','mpRankBtn','panel','runHud','pauseBtn','muteBtn','debugOv','bUse','bAlt','joyTip'];
              const rects=ids.map(id=>{const el=document.getElementById(id);
                const r=el.getBoundingClientRect();
                return{id,left:r.left,top:r.top,right:r.right,bottom:r.bottom,
                       visible:getComputedStyle(el).display!=='none'&&r.width>0}});
              const bad=[];
              for(let i=0;i<rects.length;i++)for(let j=i+1;j<rects.length;j++){
                const a=rects[i],b=rects[j];if(!a.visible||!b.visible)continue;
                const ox=Math.min(a.right,b.right)-Math.max(a.left,b.left);
                const oy=Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top);
                if(ox>2&&oy>2)bad.push(a.id+'x'+b.id);
              }
              return bad;
            }""")
            check("ranking+debug HUD no overlap (844x390)", not overlap, ",".join(overlap))
            student.set_viewport_size({"width": 390, "height": 660})

            # Finish both, check results, teacher returns to lobby.
            teacher.evaluate("window.__game.gameOver('time')")
            student.evaluate("window.__game.gameOver('time')")
            wait_js(teacher, "document.querySelector('#mpResults').classList.contains('on')")
            wait_js(student, "document.querySelector('#mpResults').textContent.includes('冠軍')")
            results_text = student.inner_text("#mpResults")
            check("results show champion and both players",
                  "冠軍" in results_text and "學生甲" in results_text and "老師" in results_text,
                  results_text.replace("\n", " / ")[:160])
            student.screenshot(path=f"{SHOTS}/neon-classroom-results-portrait.png")
            teacher.click("#mpAgainBtn")
            wait_js(teacher, "window.__game.MP.phase==='lobby'")
            wait_js(student, "window.__game.MP.phase==='lobby'")
            check("teacher returned class to lobby", True)

            # ---- layout matrix with fake 48 roster + ranking ----
            teacher.evaluate("""()=>{
              const g=window.__game;
              g.MP.roster=Array.from({length:48},(_,i)=>({id:'s'+i,slot:i,
                seat:String(i).padStart(2,'0'),name:i===0?'老師':'學生'+i,
                color:'hsl('+(i*137.5%360)+' 72% 55%)',host:i===0,connected:i%9!==8,ready:i%3===0}));
              g.mpRenderLobby();
            }""")
            sizes = [(320, 568), (360, 640), (390, 660), (430, 740),
                     (600, 300), (800, 320), (844, 340), (844, 390),
                     (932, 360), (932, 430), (1280, 720)]
            matrix_bad = []
            for w, h in sizes:
                teacher.set_viewport_size({"width": w, "height": h})
                teacher.wait_for_timeout(180)
                m = teacher.evaluate("""()=>{
                  const card=document.querySelector('#mpOv .card');
                  const players=document.getElementById('mpPlayers');
                  const start=document.getElementById('mpStartBtn');
                  const cr=card.getBoundingClientRect(), pr=players.getBoundingClientRect();
                  return {
                    cardOverflowX: card.scrollWidth-card.clientWidth,
                    playersInCard: pr.left>=cr.left-1 && pr.right<=cr.right+1,
                    startVisible: start.getBoundingClientRect().width>0,
                    rosterItems: players.children.length,
                  };
                }""")
                if m["cardOverflowX"] > 1 or not m["playersInCard"] or m["rosterItems"] != 48:
                    matrix_bad.append(f"{w}x{h}:{m}")
                if (w, h) in [(320, 568), (600, 300)]:
                    teacher.screenshot(
                        path=f"{SHOTS}/neon-classroom-lobby48-{w}x{h}.png")
            check("48-player lobby layout matrix", not matrix_bad,
                  "; ".join(matrix_bad) or f"{len(sizes)} sizes ok")

            # Ranking HUD with 48 entries: compact top3 + self, tap expands to top5 + self.
            teacher.set_viewport_size({"width": 390, "height": 660})
            teacher.evaluate("""()=>{
              const g=window.__game;
              g.MP.players=new Map(g.MP.roster.slice(1).map((r,i)=>[r.id,
                {id:r.id,x:0,y:0,a:0,vx:0,vy:0,car:false,cc:'#888888',eq:[0,0,0,0,0],ct:-1,
                 cash:2000-i*10,stars:0,down:false,last:performance.now(),
                 name:r.name,color:r.color,slot:r.slot}]));
              g.P.cash=10; document.body.classList.add('mp','playing');
              document.body.classList.remove('rankOn'); g.mpRenderRank();
            }""")
            check("fake48 ranking hidden by default, R button visible",
                  not teacher.is_visible("#mpRank") and teacher.is_visible("#mpRankBtn"))
            teacher.evaluate("document.getElementById('mpRankBtn').click()")
            rank_rows = teacher.evaluate(
                "document.querySelectorAll('#mpRankRows .r').length")
            rank_text = teacher.inner_text("#mpRank")
            rank_w = teacher.evaluate(
                "document.getElementById('mpRank').getBoundingClientRect().width")
            check("ranking HUD compact top3+self", rank_rows == 4 and "（你）" in rank_text
                  and rank_w <= 390 * 0.37,
                  f"rows={rank_rows} width={rank_w:.0f}px")
            teacher.evaluate("document.getElementById('mpRank').click()")
            teacher.wait_for_timeout(150)
            rank_rows = teacher.evaluate(
                "document.querySelectorAll('#mpRankRows .r').length")
            check("ranking HUD tap expands to top5+self", rank_rows == 6,
                  f"rows={rank_rows}")
            teacher.evaluate("document.getElementById('mpRank').click()")
            teacher.wait_for_timeout(150)

            # ---- single-player regression ----
            solo = tctx.new_page()
            watch(solo, "solo")
            solo.goto(BASE + "/")
            solo.click("#startBtn")
            wait_js(solo, "window.__game.mode==='play'")
            solo.wait_for_timeout(800)
            check("single player still starts", solo.evaluate("window.__game.mode") == "play")
            check("single player has no R button", not solo.is_visible("#mpRankBtn"))

            # ---- friend room regression via BroadcastChannel ----
            fctx = browser.new_context(viewport={"width": 900, "height": 600})
            host = fctx.new_page()
            guest = fctx.new_page()
            watch(host, "friend-host")
            watch(guest, "friend-guest")
            host.goto(BASE + "/?mpbc=1")
            host.click("#mpBtn")
            host.fill("#mpNameIn", "房主")
            host.click("#mpCreateBtn")
            wait_js(host, "document.querySelector('#mpLobby').classList.contains('on')")
            fcode = host.inner_text("#mpRoomCode").strip()
            guest.goto(BASE + "/?mpbc=1")
            guest.click("#mpBtn")
            guest.fill("#mpNameIn", "客人")
            guest.fill("#mpCodeIn", fcode)
            guest.click("#mpJoinBtn")
            wait_js(host, "window.__game.MP.roster.length===2")
            host.click("#mpStartBtn")
            wait_js(host, "window.__game.mode==='play'", 15000)
            wait_js(guest, "window.__game.mode==='play'", 15000)
            wait_js(host, "window.__game.MP.players.size>=1")
            check("friend room ranking hidden by default", not host.is_visible("#mpRank")
                  and host.is_visible("#mpRankBtn"))
            host.keyboard.press("r")
            check("friend room keyboard R shows ranking", host.is_visible("#mpRank"))
            check("friend room (2-4) still works via mpbc", True, f"code={fcode}")

            check("no page errors", not errors, " | ".join(errors[:5]))
            browser.close()
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except Exception:
            server.kill()

    print("BROWSER TEST " + ("FAILED: " + ", ".join(failures) if failures else "ALL PASS"))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
