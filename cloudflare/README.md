# 《霓港追逐》教室模式 — Cloudflare 雲端部署版

手機點連結就能測的版本：Cloudflare Worker 提供遊戲頁面，Durable
Object（一房一個物件，依 6 碼房號路由）承載 48 人教室房，8 Hz
全班快照廣播。房間規則與本機版共用 `../classroom/room.js`，沒有
分叉邏輯；本機 Node 伺服器（`../classroom/server.js`）仍可離線用。

部署後學生開的網址（老師投影 QR 即可，QR 自動帶房號）：

```
https://neon-harbor-classroom.<你的 workers.dev 子網域>.workers.dev/?class=1
```

## 架構

- `src/worker.js` — Worker 入口＋`ClassroomDurableObject`。
  - `GET /`、`/index.html`：遊戲頁（`index.html` 以 Wrangler Text
    rule 打包進 Worker；只暴露這個檔與 `og.png`，repo 其他檔案
    不公開）。
  - `GET /ws?room=CODE&create=1`：老師建房。房號由老師端產生，
    Durable Object 以 `idFromName(CODE)` 選定；碰撞（房間已存在）
    回 `reject {error:'room_exists'}`，客戶端自動換碼重試（最多 8 次）。
  - `GET /ws?room=CODE`：學生加入／token 重連。
  - `GET /healthz`、`GET /classroom-info`：部署檢查。
- 快照計時器只在倒數／對局／結算階段跑；房間無人連線 30 分鐘或
  建立滿 4 小時由 alarm 清理。
- 不用 Hibernation API：用一般 `accept()`，物件在房間開啟期間常駐
  記憶體，學生姓名／座號只存在記憶體、永不寫入持久儲存（唯一用到
  的 storage API 是 `setAlarm`）。房間結束／過期即全部丟棄。

## 免費額度（Workers Free）

課堂用量遠低於免費額度，不需要綁付款方式：

- Requests：免費 100,000／日。傳入 WebSocket 訊息以 20 則計
  1 request、傳出不計費。一局 48 人、8 Hz、90 秒約 34,560 則
  傳入訊息 ≈ 1,728 requests。
- Durable Objects duration：免費 13,000 GB-s／日。物件以 128 MB
  計，一間房開 1 小時 ≈ 460 GB-s，約可開 28 間房-小時／日。
- 超過免費額度時操作會失敗（不會自動扣款）；要提高上限才需要
  升級付費方案，部署前請再確認當下方案條款。

## 本地模擬驗證（不需帳號）

```bash
cd cloudflare
npx wrangler dev --local --port 8788     # 終端機 1：本地模擬 Worker+DO
node test/cloud-bot-test.js              # 終端機 2：48 機器人全流程
# 或 npm run dev / npm run test:local（需先 npm install 裝 wrangler）
```

機器人測試涵蓋：頁面與 health 端點、repo 原始碼未暴露、老師建房、
房號碰撞回 `room_exists`、加入不存在的房被拒、48 人加入、第 49 人
被拒、開始、8 Hz 全班快照、中途斷線重連回原 slot、遲到拒絕、
48 份結算、回等待室。

## 部署步驟（帳號擁有者連接 Cloudflare 後）

前置：Cloudflare 帳號（免費方案即可，不綁付款）、本機 Node 22+。

```bash
cd cloudflare
npm install            # 安裝 wrangler（devDependency）
npx wrangler login     # 瀏覽器授權登入（或用已連接的 Cloudflare 連接器）
npx wrangler deploy    # 部署 Worker + Durable Object（SQLite migration v1）
```

部署輸出會給 `https://neon-harbor-classroom.<子網域>.workers.dev`。
部署後立刻驗證（不要只看部署成功訊息）：

```bash
curl https://neon-harbor-classroom.<子網域>.workers.dev/healthz
CLASS_CLOUD_URL=https://neon-harbor-classroom.<子網域>.workers.dev \
  node test/cloud-bot-test.js
```

兩者通過後，再用手機開 `/?class=1` 建房、另一台掃 QR 加入實測
一局，才算上線完成。之後每次改 `index.html` 或 `classroom/room.js`
都要重新 `npx wrangler deploy`（頁面是打包進 Worker 的）。

注意：這條部署線與 Vercel 正式站
（https://neon-harbor-chase.vercel.app）互相獨立；推 GitHub `main`
只會更新 Vercel，不會更新 Cloudflare 教室版，反之亦然。

## 下線／刪除

```bash
cd cloudflare
npx wrangler delete    # 刪除 Worker（含 Durable Object 類別與資料）
```

刪除後 workers.dev 網址立即失效；進行中的教室房會斷線。只想暫停
公開入口時，也可以先在 Cloudflare 主控台停用 workers.dev 路由。

## 安全與限制

- 公開網址、房號即入場券、無帳號驗證：任何人拿到房號都能加入，
  房號只公布給班上同學。老師可鎖房、移出學生。
- 防護：WebSocket 只接受同源 Origin；訊息上限 16 KB；單一連線
  40 則／秒上限；未在 10 秒內加入的連線會被關閉；建房與連線
  有 per-IP 速率限制（已考慮全班共用學校 NAT 的量）。
- 分數仍由客戶端回報，伺服器只做範圍／頻率／距離／結算一次等
  基本檢查，不是競賽級防作弊。
- 路人／民車／警車／現金拾取仍各端生成不同步（與本機版一致）。
- 全員斷線後房間保留至閒置逾時（30 分鐘）或物件被回收；老師
  單獨斷線、學生還在線時房間必定存活，老師重連回房主身分。
- 免費方案的 workers.dev 子網域是公開的；要自訂網域需另行設定
  （可能涉及網域購買，須經帳號擁有者同意）。
