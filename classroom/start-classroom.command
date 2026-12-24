#!/bin/bash
# 《霓港追逐》教室模式一鍵啟動（macOS：連點兩下執行）
# 以 HOST=0.0.0.0 PORT=8787 啟動本機伺服器，讓同一 Wi-Fi 的學生裝置
# 連老師電腦。只在信任的區網使用；測完按 Ctrl+C 關閉，不要做 port forwarding。
cd "$(dirname "$0")/.." || exit 1

PORT="${PORT:-8787}"
HOST="${HOST:-0.0.0.0}"
export PORT HOST

if ! command -v node >/dev/null 2>&1; then
  echo "找不到 Node.js，教室伺服器需要 Node 才能啟動。"
  echo "請到 https://nodejs.org 下載安裝 LTS 版（建議 22 以上），裝好後再連點這個檔案。"
  echo "按 Enter 關閉視窗。"
  read -r _
  exit 1
fi

echo "Node 版本：$(node -v)"
echo "啟動教室伺服器（HOST=$HOST PORT=$PORT）…"
echo "老師建房網址：http://127.0.0.1:$PORT/?class=1"
echo "學生加入網址會顯示在等待室 QR 下方（區網 IP），投影給全班掃碼即可。"
echo "若跳出防火牆詢問，請允許 Node 接受連入連線（私人網路）。"
echo "結束小測：回到這個視窗按 Ctrl+C。"
echo ""

# 延遲 1 秒自動開老師建房頁（伺服器起不來時頁面會顯示連不上，看本視窗訊息）
( sleep 1; open "http://127.0.0.1:$PORT/?class=1" >/dev/null 2>&1 ) &

node classroom/server.js
status=$?
if [ $status -ne 0 ]; then
  echo ""
  echo "伺服器沒有成功啟動（結束碼 $status）。常見原因：連接埠 $PORT 已被占用。"
  echo "換連接埠：在終端機執行 PORT=8788 ./classroom/start-classroom.command"
  echo "按 Enter 關閉視窗。"
  read -r _
fi
exit $status
