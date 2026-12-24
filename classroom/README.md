# 《霓港追逐》教室模式（48 人，本機原型）

全班最多 48 人（老師＋47 位學生，或 48 位學生由老師另開裝置主持）同一局
90 秒通緝令。現有單人與 2–4 人 PeerJS 朋友房完全保留；教室模式是另外的
入口，只在本機（localhost）或網址帶 `?class=1` 時顯示，未部署的公開版
不會出現不能用的入口。

## 啟動

需要 Node（伺服器零依賴，只用內建 `http`/`crypto`；機器人壓測與預檢
用全域 WebSocket client，需要 Node 22+，已在 Node 24 驗證）。

**真機小測（8–12 台）**：先跑預檢，再連點一鍵啟動腳本，照
`REAL-DEVICE-TEST.md` 的 20 分鐘流程走。

```bash
node classroom/preflight.js        # Node/連接埠/區網 IP/自我連線預檢
# Mac 連點 classroom/start-classroom.command
# Windows 連點 classroom/start-classroom.bat
# 兩者皆以 HOST=0.0.0.0 PORT=8787 啟動並自動開老師建房頁
```

手動啟動（只在本機看畫面）：

```bash
cd neon-harbor-chase-work
node classroom/server.js
# 老師建房：http://127.0.0.1:8787/?class=1
```

1. 老師開上面的網址 →「🏫 教室模式」→「老師建立教室房」。
2. 投影畫面上的 QR code 或 6 碼房號；學生掃 QR（連結帶
   `?class=1&room=房號`）或手動輸入房號，填座號＋姓名加入。
3. 等待室顯示到齊人數（x/48）與格狀名單；老師可鎖定房間、移出學生，
   按「開始」後全班倒數 3 秒同步開局。
4. 結算後學生按「回等待室等老師」表示已準備；老師按「回等待室再戰」
   把全班帶回等待室再開下一局。

同一個 Wi-Fi 讓學生連老師電腦（僅限信任的本機網路）：一鍵啟動腳本
已用 `HOST=0.0.0.0`；手動等效指令：

```bash
HOST=0.0.0.0 PORT=8787 node classroom/server.js
```

老師即使從 127.0.0.1 開頁建房，等待室的 QR 與「學生加入網址」也會
自動改用伺服器回報的區網 IP（`GET /classroom-info`），學生掃碼就能
連；有多張網卡時等待室可下拉選擇位址。連接埠被占用時伺服器會印出
換 `PORT` 的方法並結束。

診斷：網址加 `&debug=1` 顯示連線/快照新鮮度/人數/FPS/重連次數；
伺服器主控台有時間戳事件 log 與 30 秒摘要；`GET /classroom-stats`
回傳房間/連線/訊息/流量統計（不含姓名）。

注意：房號就是入場券，沒有帳號驗證；不要把 `HOST=0.0.0.0` 的伺服器
暴露到公開網路。正式上線前應改走雲端房間伺服器（見下方）並加房間
建立權限。

## 架構

- `room.js` — 房間規則（名單、鎖定、踢除、倒數、開始、結算、回等待室、
  斷線保留座位、狀態驗證與頻率限制、8 Hz 全班快照）。不依賴 Node API，
  之後可原封不動搬進 Cloudflare Durable Object（一房一個物件）。
- `server.js` — 傳輸層：靜態提供 `index.html`、手寫 RFC 6455 WebSocket
  framing（零依賴）、房間碼/token 產生、事件投遞、快照計時器。
- `index.html` — 客戶端沿用既有多人狀態機，新增教室傳輸；48 色以
  golden-angle HSL 依 slot 產生（轉 hex 相容既有繪圖），48 個出生點分散
  九大街區道路旁、每人旁邊一台車，名字標籤只顯示 520 單位內的玩家，
  排名 HUD 只顯示前 5 名＋自己，結算顯示前 10 名＋自己（老師端完整
  可捲動名單）。

同步內容：玩家位置／角度／速度／開車狀態／現金／星等（8 Hz 精簡狀態，
伺服器收集後 8 Hz 廣播一份全班快照，不是逐人轉發）、車色／裝備／車級
（改變時才送 profile）、互撞搶現金、即時排名、結算。
**不同步**：路人、民車、警車、現金拾取仍各端生成（與 2–4 人版一致），
所以各端看到的車流與現金不同；正式比賽或發獎前需再做共用種子與
伺服器判定拾取。

斷線重連：加入時伺服器發 token，客戶端存在 `sessionStorage`；重新整理
或短暫斷線（自動重連 30 秒）會回到原 slot，不重複佔位。老師斷線房間
不結束，老師重連回房主身分；老師明確離開則房主轉給最早加入的玩家。
對局中遲到（無 token）會被拒絕並提示等下一局；第 49 人被拒絕並提示
房間已滿。

伺服器基本檢查：座標／速度／現金／星等範圍夾限、狀態頻率限制
（<90 ms 的狀態丟棄）、互撞 2 秒冷卻且雙方距離需在 200 單位內、
結算只收一次、訊息大小上限 64 KB。不是競賽級防作弊（分數仍由客戶端
回報），課堂娛樂足夠。

## 協定（JSON over WebSocket，`/ws?room=房號`）

連線前先以 query 路由房間（Cloudflare Durable Object 需在 upgrade 前
知道房號，本機伺服器接受同一格式）：老師產生 6 碼房號後連
`/ws?room=CODE&create=1` 並送 `create`（帶 `code`）；學生連
`/ws?room=CODE` 送 `join`。建房碰撞回 `reject {error:'room_exists'}`，
客戶端自動換碼重試。無 query 的舊客戶端仍可連（伺服器代產生房號）。

客戶端 → 伺服器：

| type | 說明 |
|---|---|
| `create` | 老師建房 `{code, name, seat}`（code 為老師端產生的房號） |
| `join` | 學生加入／重連 `{code, name, seat, token?}` |
| `state` | 8 Hz 精簡狀態 `{x,y,a,vx,vy,car,cash,stars,down,cc?,eq?,ct?}`（車色裝備只在改變時附帶） |
| `hit` | 互撞 `{to:'s<slot>', speed}`，伺服器驗距離與冷卻後轉交 |
| `final` | 結算 `{kept, kind}`，只收一次 |
| `ready` | 結算後回等待室表示已準備 |
| `lock` / `kick` / `start` / `lobby` | 老師控制（鎖定／移出 `{slot}`／開始 `{seed,daily}`／全班回等待室） |
| `leave` / `ping` | 明確離開（釋放座位）／心跳 |

伺服器 → 客戶端：

| type | 說明 |
|---|---|
| `welcome` | 加入成功 `{code,token,id,slot,seat,name,color,host,phase,roster,profiles,...}`；重連時附目前階段，進行中可直接回到比賽 |
| `reject` | 加入被拒（房滿／鎖定／對局中／找不到房）附原因 |
| `roster` | 名單更新 `{phase,locked,count,cap,roster[]}` |
| `start` | 倒數開始 `{startAt,seed,key,name,target,mult,dur,roster}` |
| `snapshot` | 8 Hz 全班快照 `{seq,t,players:[[slot,x,y,a,vx,vy,car,cash,stars,down],...]}` |
| `profile` | 某玩家車色／裝備／車級改變 |
| `hit` / `final` / `results` | 互撞通知／單人結算／全班結算完成（含 missing） |
| `lobby` / `notice` / `kicked` / `pong` | 回等待室／系統提示／被移出／心跳回覆 |

## 賽事模式（隨機分組單／雙淘汰，2026-12-22 本機原型）

老師建房後在等待室下方選「賽事模式」：組內賽與決賽可分別選單淘汰 ♥
或雙淘汰 ♥♥（預設雙／雙，切換顯示預估總時間），按「隨機分組」把學生
分成每組 4–8 人（組距 ≤1，可重抽），鎖定後「開賽」。各組同時打 90 秒
大亂鬥：前半名安全、後半名記 1 敗（同分跨線不記敗），敗場達上限淘汰
轉觀戰；剩 2 人晉級，12 人決賽同規則打到冠軍，頒獎畫面顯示冠軍＋前 3
＋各組冠軍。場間 20 秒結算（排名／記敗／淘汰／心數）倒數自動下一場；
老師可暫停下一場、本場不算（還原心數重打）、直接進決賽。架構沿用單一
房間狀態機（`room.js`），伺服器依組別過濾 snapshot 與 hit（只看得到、
撞得到同組；決賽池互通），各組出生點分街區；斷線重連回原組原心數，
遲到者未開打補最少人組、開打後觀戰。測試可由老師端 tConfig 縮短
matchSec/breakSec/countSec，正式預設 90＋20＋3 秒不變。

## 驗證（全部本機）

```bash
node classroom/preflight.js
# 預檢：Node 版本、8787 連接埠、區網 IP、臨時伺服器自我連線。

node classroom/bot-test.js
# 48 個 WebSocket 機器人加入同一房、49 人被拒、鎖定拒絕、10 秒 8Hz 對局、
# 中途斷線重連回原 slot、遲到拒絕、互撞路由、48 份結算、重複結算忽略、
# 老師回等待室、老師斷線重連回房主；輸出快照間隔與流量量測。

PLAYWRIGHT_BROWSERS_PATH=~/workspace/tools/ms-playwright \
  ~/workspace/tools/muse-tools/.venv/bin/python classroom/browser-test.py
# 老師（桌機）＋學生（手機）真實流程、48 人等待室版面矩陣
# （320/360/390/430 直向、600x300 等矮橫向、桌機）、排名 HUD 重疊檢查、
# 公開來源隱藏入口、單人與 2–4 人朋友房回歸。截圖存 ~/workspace/your_files/。

node classroom/tourney-test.js
# 賽事單元（分組尺寸表、單淘汰 8→4→2、雙淘汰心數、同分跨線、暫停/本場
# 不算、跨組 hit 拒絕）＋48 機器人完整賽事兩輪（雙/雙、單/單，縮短場次
# 跑到頒獎，記錄各組場次與換算正式 90 秒總時間）。

PLAYWRIGHT_BROWSERS_PATH=~/workspace/tools/ms-playwright \
  ~/workspace/tools/muse-tools/.venv/bin/python classroom/tourney-browser-test.py
# 老師＋8 學生賽事流程（選賽制→分組→開賽→心數徽章→結算→決賽→頒獎），
# 截圖 neon-tourney-*.png 存 ~/workspace/your_files/。
```

2026-12-22 本機量測（48 機器人、10 秒對局）：快照中位間隔 122 ms、
平均快照 1,834 B；每位學生下載約 17 KB/s、上傳約 0.8 KB/s，伺服器
總送出約 0.83 MB/s。真 48 台裝置、學校 Wi-Fi 與雲端部署尚未驗證。

## Cloudflare 雲端版（手機點連結就能測）

`../cloudflare/` 是部署版：Worker 提供遊戲頁面，Durable Object
（一房一物件）重用本目錄的 `room.js`，協定與本機版相同。本地模擬、
免費額度、部署與下線步驟見 `../cloudflare/README.md`。部署需帳號
擁有者先連接 Cloudflare；未部署前手機仍可用本機版（老師電腦開
伺服器、手機掃 QR）。
