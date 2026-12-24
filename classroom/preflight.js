'use strict';
/*
 * Preflight check before a real-device classroom test.
 *
 *   node classroom/preflight.js            # checks PORT (default 8787)
 *   PORT=8788 node classroom/preflight.js
 *
 * Verifies: Node version, port availability, LAN IPv4 addresses, and a
 * live self-test (temporary server + HTTP /classroom-info + WebSocket
 * create-room round trip, then shutdown). Prints PASS/WARN/FAIL lines
 * and exits non-zero on any FAIL. Zero dependencies; the WebSocket
 * client uses the global WebSocket (Node 22+).
 */
const http = require('http');
const net = require('net');
const { createClassroomServer, lanAddresses } = require('./server');

const PORT = Number(process.env.PORT || 8787);
let failures = 0;
let warnings = 0;

function report(level, name, detail) {
  console.log(level + ' ' + name + (detail ? ' — ' + detail : ''));
  if (level === 'FAIL') failures++;
  if (level === 'WARN') warnings++;
}

function checkNode() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 22) {
    report('PASS', 'Node 版本', process.version + '（伺服器與自我連線測試皆可）');
  } else if (major >= 18) {
    report('WARN', 'Node 版本', process.version + '；伺服器可跑，但自我連線測試需要 Node 22+ 的全域 WebSocket，建議升級 LTS');
  } else {
    report('FAIL', 'Node 版本', process.version + ' 太舊，請到 https://nodejs.org 安裝 LTS（22 以上）');
  }
  return major;
}

function checkPort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        report('FAIL', '連接埠 ' + port,
          '已被占用（教室伺服器可能已在執行）。先關掉舊的，或換連接埠：PORT=8788 node classroom/preflight.js');
      } else {
        report('FAIL', '連接埠 ' + port, err.message);
      }
      resolve(false);
    });
    srv.listen(port, '0.0.0.0', () => {
      srv.close(() => {
        report('PASS', '連接埠 ' + port, '可用');
        resolve(true);
      });
    });
  });
}

function checkLan() {
  const lan = lanAddresses();
  if (!lan.length) {
    report('WARN', '區網 IPv4',
      '找不到。老師電腦可能沒連 Wi-Fi／有線網路，學生裝置將連不到；先連上教室網路再測');
    return lan;
  }
  report('PASS', '區網 IPv4',
    lan.map((a) => a.address + '（' + a.iface + '）').join('、') +
    '；學生加入網址會用第一個：http://' + lan[0].address + ':' + PORT + '/?class=1');
  return lan;
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

async function selfTest(lan) {
  const { server } = createClassroomServer({ log: false });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', resolve);
  });
  const port = server.address().port;
  try {
    const info = await httpGet('http://127.0.0.1:' + port + '/classroom-info');
    const parsed = JSON.parse(info.body);
    if (info.status === 200 && parsed.ok && Array.isArray(parsed.lan)) {
      report('PASS', '臨時伺服器 /classroom-info',
        '回傳 ' + parsed.lan.length + ' 個區網位址');
    } else {
      report('FAIL', '臨時伺服器 /classroom-info', 'status ' + info.status);
    }

    if (lan.length) {
      try {
        const viaLan = await httpGet('http://' + lan[0].address + ':' + port + '/healthz');
        if (viaLan.status === 200) {
          report('PASS', '區網位址連通', 'http://' + lan[0].address + ':' + port + ' 可達（本機自連）');
        } else {
          report('WARN', '區網位址連通', 'status ' + viaLan.status + '；檢查防火牆是否允許 Node');
        }
      } catch (e) {
        report('WARN', '區網位址連通',
          '本機自連 ' + lan[0].address + ' 失敗（' + (e.code||e.message) + '）；不代表學生連不到，但請確認防火牆允許 Node 私人網路連入，並以第一台學生裝置實測為準');
      }
    }

    if (typeof WebSocket === 'undefined') {
      report('WARN', 'WebSocket 自我連線', '此 Node 無全域 WebSocket（需 22+），跳過');
      return;
    }
    const welcome = await new Promise((resolve, reject) => {
      const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws?room=PR3FLT&create=1');
      const timer = setTimeout(() => reject(new Error('timeout')), 5000);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'create', code: 'PR3FLT', name: '預檢', seat: '' }));
      ws.onmessage = (ev) => {
        clearTimeout(timer);
        try { ws.close(); } catch (e) { /* done */ }
        resolve(JSON.parse(ev.data));
      };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('websocket error')); };
    });
    if (welcome.type === 'welcome' && /^[A-Z0-9]{6}$/.test(welcome.code || '')) {
      report('PASS', 'WebSocket 自我連線', '建房成功，房號 ' + welcome.code);
    } else {
      report('FAIL', 'WebSocket 自我連線', '意外回覆 ' + JSON.stringify(welcome).slice(0, 120));
    }
  } catch (e) {
    report('FAIL', '臨時伺服器自我測試', e.message);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

(async () => {
  console.log('《霓港追逐》教室模式預檢（連接埠 ' + PORT + '）');
  checkNode();
  await checkPort(PORT);
  const lan = checkLan();
  await selfTest(lan);
  console.log('');
  if (failures) {
    console.log('PREFLIGHT FAIL（' + failures + ' 項失敗、' + warnings + ' 項警告）：先修上面的 FAIL 再開始小測。');
    process.exit(1);
  }
  console.log('PREFLIGHT PASS' + (warnings ? '（有 ' + warnings + ' 項警告，小測前看一下）' : '') +
    '：下一步用一鍵啟動腳本（classroom/start-classroom.command 或 .bat）開伺服器，老師建房投影 QR。');
})();
