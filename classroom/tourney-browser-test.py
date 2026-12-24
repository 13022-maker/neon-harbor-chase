#!/usr/bin/env python3
"""Browser test for tournament mode (local only).

Teacher (desktop) + 8 students (one phone portrait, rest small desktop)
run a shortened single/single tournament end to end:
create room -> tourney mode -> single/single -> random group -> start ->
hearts badge during play -> break results -> final -> podium.
Screenshots: ~/workspace/your_files/neon-tourney-*.png
Run: PLAYWRIGHT_BROWSERS_PATH=~/workspace/tools/ms-playwright \
        ~/workspace/tools/muse-tools/.venv/bin/python classroom/tourney-browser-test.py
"""
import os
import subprocess
import time
import urllib.request

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.expanduser("~/workspace/your_files")
PORT = 18788
BASE = f"http://127.0.0.1:{PORT}"

failures = []


def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f" — {detail}" if detail else ""))
    if not ok:
        failures.append(name)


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

            # Teacher creates the classroom room.
            tctx = browser.new_context(viewport={"width": 1280, "height": 800})
            teacher = tctx.new_page()
            watch(teacher, "teacher")
            teacher.goto(BASE + "/?class=1")
            teacher.wait_for_selector("#classroomBtn")
            teacher.click("#classroomBtn")
            teacher.fill("#mpNameIn", "老師")
            teacher.click("#mpCreateBtn")
            teacher.wait_for_function("window.__game.MP.active && window.__game.MP.host && window.__game.MP.code.length===6")
            code = teacher.evaluate("window.__game.MP.code")
            check("teacher created room", len(code) == 6, code)

            # 8 students join (first one phone portrait).
            students = []
            for i in range(1, 9):
                vp = {"width": 390, "height": 844} if i == 1 else {"width": 800, "height": 600}
                ctx = browser.new_context(viewport=vp)
                page = ctx.new_page()
                watch(page, f"student{i}")
                page.goto(BASE + "/?class=1&room=" + code)
                page.wait_for_selector("#mpSeatIn")
                page.fill("#mpSeatIn", f"{i:02d}")
                page.fill("#mpNameIn", f"學生{i}")
                page.click("#mpJoinBtn")
                page.wait_for_function("window.__game.MP.active && !window.__game.MP.host")
                # Distinct fixed cash so rankings never tie while idle.
                page.evaluate(f"setInterval(()=>{{window.__game.P.cash={2000 - i * 100}}},400)")
                students.append(page)
            teacher.wait_for_function("window.__game.MP.roster.length===9")
            check("8 students joined", True, "roster=9 incl teacher")

            # Teacher picks tourney mode, single/single, shortens rounds for the test.
            teacher.click("#tModeTourney")
            teacher.wait_for_function("window.__game.MP.tourney && window.__game.MP.tourney.stage==='setup'")
            teacher.click("#tGroupLivesSeg button[data-lives='1']")
            teacher.click("#tFinalLivesSeg button[data-lives='1']")
            teacher.evaluate("window.__game.classSend({type:'tConfig',on:true,matchSec:5,breakSec:3,countSec:1})")
            teacher.wait_for_function(
                "window.__game.MP.tourney.groupLives===1 && window.__game.MP.tourney.finalLives===1 && window.__game.MP.tourney.matchSec===5")
            est = teacher.inner_text("#tEstimate")
            check("estimate shows single/single ~14 min", "14" in est, est)

            teacher.click("#tGroupBtn")
            teacher.wait_for_function("window.__game.MP.tourney.stage==='groups' && window.__game.MP.tourney.groups.length===1")
            grp = teacher.evaluate("window.__game.MP.tourney.groups[0].members.length")
            check("random group of 8", grp == 8, f"members={grp}")
            students[0].wait_for_function("window.__game.MP.tourney && window.__game.MP.tourney.stage==='groups'")
            info = students[0].inner_text("#tInfo")
            check("student sees own group", "第 1 組" in info, info)
            teacher.evaluate("document.getElementById('mpTourney').scrollIntoView()")
            teacher.wait_for_timeout(300)
            teacher.screenshot(path=os.path.join(SHOTS, "neon-tourney-teacher-groups.png"))

            # Start: students play, teacher spectates/hosts.
            teacher.click("#tStartBtn")
            students[0].wait_for_function("window.__game.MP.phase==='play' && document.body.classList.contains('playing')",
                                         timeout=10000)
            badge = students[0].evaluate(
                "(()=>{const b=document.getElementById('tHearts');"
                "const r=b.getBoundingClientRect();"
                "const rank=document.getElementById('mpRankBtn').getBoundingClientRect();"
                "return {text:b.textContent,display:getComputedStyle(b).display,"
                "overlap:!(r.bottom<rank.top||r.top>rank.bottom||r.right<rank.left||r.left>rank.right),"
                "rankVisible:document.body.classList.contains('rankOn')}})()")
            check("hearts badge visible, rank hidden by default, no overlap with R button",
                  badge["display"] == "block" and "♥" in badge["text"]
                  and not badge["overlap"] and not badge["rankVisible"], str(badge))
            students[0].screenshot(path=os.path.join(SHOTS, "neon-tourney-student-hearts.png"))
            check("teacher spectates (host panel, not playing)",
                  teacher.evaluate("window.__game.MP.tSpectate===true && !document.body.classList.contains('playing')"))

            # Break results after round 1 (single: 8 -> 4).
            teacher.wait_for_function(
                "window.__game.MP.tourney.lastRound && window.__game.MP.tourney.groups[0].alive===4", timeout=20000)
            check("round 1 break: 4 alive", True)
            students[0].wait_for_function("window.__game.MP.phase==='break'", timeout=10000)
            brk = students[0].inner_text("#tBreak")
            check("student break results show losses", "淘汰" in brk, brk.replace("\n", " ")[:90])

            # Run to podium: round 2 (4->2), final (2->champion).
            teacher.wait_for_function("window.__game.MP.tourney.stage==='podium'", timeout=60000)
            podium = teacher.evaluate("window.__game.MP.tourney.podium")
            check("podium with champion", podium and podium["champion"] is not None
                  and len(podium["order"]) == 2, str(podium))
            teacher.evaluate("document.getElementById('mpTourney').scrollIntoView()")
            teacher.wait_for_timeout(300)
            teacher.screenshot(path=os.path.join(SHOTS, "neon-tourney-podium.png"))
            students[0].wait_for_function("window.__game.MP.tourney.stage==='podium'", timeout=10000)
            pod_text = students[0].inner_text("#tPodium")
            check("student sees podium", "冠軍" in pod_text, pod_text.replace("\n", " ")[:80])

            # Phone layout: no horizontal overflow on the tourney panel.
            overflow = students[0].evaluate(
                "document.documentElement.scrollWidth - document.documentElement.clientWidth")
            check("phone portrait no horizontal overflow", overflow <= 0, f"overflow={overflow}px")
            check("no page errors", not errors, "; ".join(errors[:3]))
            browser.close()
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except Exception:
            server.kill()
    print("TOURNEY BROWSER TEST " + ("FAILED (" + str(len(failures)) + ")" if failures else "ALL PASS"))
    raise SystemExit(1 if failures else 0)


if __name__ == "__main__":
    main()
