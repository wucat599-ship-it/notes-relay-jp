// relay-entry (adapted from Jonnyhlkw/free-home-line relay-entry, MIT)
// VLESS-over-WebSocket entry -> plain TCP to UR edge -> HTTP CONNECT
// with Proxy-Authorization (username=token, empty password) -> target.
// Env: PORT, UUID, WS_PATH (default /ws-jp), UR_HOST, UR_PORT, UR_TOKEN
const http = require('http');
const net = require('net');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const UUID = (process.env.UUID || '').toLowerCase();
const WS_PATH = process.env.WS_PATH || '/ws-jp';
const UR_HOST = process.env.UR_HOST || '';
const UR_PORT = parseInt(process.env.UR_PORT || '7124', 10);
const UR_TOKEN = process.env.UR_TOKEN || '';
if (!UUID || !UR_HOST || !UR_TOKEN) {
  console.error('missing UUID / UR_HOST / UR_TOKEN env');
  process.exit(1);
}
const DBG = process.env.DEBUG ? (...a)=>console.error('[dbg]',...a) : ()=>{};
const AUTH = 'Basic ' + Buffer.from(UR_TOKEN + ':').toString('base64');

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><title>Notes</title><h1>Notes</h1><p>Personal notes service.</p>');
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://x').pathname; } catch { socket.destroy(); return; }
  if (pathname !== WS_PATH) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

// Parse VLESS header. Returns {host, port, rest} or null.
function parseVless(buf) {
  if (buf.length < 24) return null;
  if (buf[0] !== 0) return null; // version
  const uuid = [...buf.subarray(1, 17)].map(b => b.toString(16).padStart(2, '0')).join('');
  const fmt = `${uuid.slice(0,8)}-${uuid.slice(8,12)}-${uuid.slice(12,16)}-${uuid.slice(16,20)}-${uuid.slice(20)}`;
  if (fmt !== UUID) return null;
  let i = 17;
  const addonLen = buf[i]; i += 1 + addonLen;
  if (buf.length < i + 4) return null;
  const cmd = buf[i]; i += 1;
  if (cmd !== 1) return null; // TCP only
  const port = buf.readUInt16BE(i); i += 2;
  const atyp = buf[i]; i += 1;
  let host;
  if (atyp === 1) { host = [...buf.subarray(i, i + 4)].join('.'); i += 4; }
  else if (atyp === 2) { const l = buf[i]; i += 1; host = buf.subarray(i, i + l).toString(); i += l; }
  else if (atyp === 3) {
    const parts = [];
    for (let k = 0; k < 8; k++) parts.push(buf.readUInt16BE(i + k * 2).toString(16));
    host = parts.join(':'); i += 16;
  } else return null;
  return { host, port, rest: buf.subarray(i) };
}

wss.on('connection', (ws) => {
  let upstream = null;
  let pending = Buffer.alloc(0);
  let headerDone = false;
  const queue = [];
  ws.on('message', (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (headerDone) {
      if (upstream && upstream.writable) upstream.write(buf);
      else queue.push(buf);
      return;
    }
    pending = Buffer.concat([pending, buf]);
    const parsed = parseVless(pending);
    if (!parsed) {
      if (pending.length > 4096) ws.close();
      return;
    }
    headerDone = true; DBG('vless ok', parsed.host, parsed.port);
    const { host, port, rest } = parsed;
    if (rest.length) queue.push(Buffer.from(rest));
    // Optional PRE_PROXY=http://user:pass@host:port — chain CONNECT to UR edge
    // through it first (needed where direct TCP egress is restricted).
    const pre = process.env.PRE_PROXY ? new URL(process.env.PRE_PROXY) : null;
    const dialTarget = () => {
      upstream.write(
        `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n` +
        `Proxy-Authorization: ${AUTH}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    };
    if (pre) {
      upstream = net.connect(parseInt(pre.port || '3128', 10), pre.hostname, () => {
        const pauth = pre.username
          ? `Proxy-Authorization: Basic ${Buffer.from(decodeURIComponent(pre.username) + ':' + decodeURIComponent(pre.password)).toString('base64')}\r\n` : '';
        upstream.write(`CONNECT ${UR_HOST}:${UR_PORT} HTTP/1.1\r\nHost: ${UR_HOST}:${UR_PORT}\r\n${pauth}\r\n`);
      });
      let preResp = Buffer.alloc(0);
      const preHandler = (d) => {
        preResp = Buffer.concat([preResp, d]);
        const idx = preResp.indexOf('\r\n\r\n');
        if (idx === -1) return;
        upstream.removeListener('data', preHandler);
        DBG('pre resp', preResp.subarray(0,60).toString()); if (!/^HTTP\/1\.[01] 200/.test(preResp.subarray(0, idx).toString('latin1'))) {
          upstream.destroy(); ws.close(); return;
        }
        attachUpstream();
        dialTarget();
        const tail = preResp.subarray(idx + 4);
        if (tail.length) upstream.emit('data', tail);
      };
      upstream.on('data', preHandler);
      upstream.on('error', () => { try { ws.close(); } catch {} });
    } else {
      upstream = net.connect(UR_PORT, UR_HOST, dialTarget);
      attachUpstream();
    }
    function attachUpstream() {
    upstream.setTimeout(45000, () => upstream.destroy());
    let resp = Buffer.alloc(0);
    let connected = false;
    upstream.on('data', (d) => {
      if (!connected) {
        resp = Buffer.concat([resp, d]);
        const idx = resp.indexOf('\r\n\r\n');
        if (idx === -1) { if (resp.length > 8192) upstream.destroy(); return; }
        const head = resp.subarray(0, idx).toString('latin1'); DBG('ur resp', head.split('\r\n')[0]);
        if (!/^HTTP\/1\.[01] 200/.test(head)) { upstream.destroy(); ws.close(); return; }
        connected = true;
        upstream.setTimeout(0);
        ws.send(Buffer.from([0, 0])); // VLESS response header
        for (const q of queue) upstream.write(q);
        queue.length = 0;
        const tail = resp.subarray(idx + 4);
        if (tail.length && ws.readyState === 1) ws.send(tail);
        return;
      }
      if (ws.readyState === 1) ws.send(d);
    });
    upstream.on('error', (e) => { DBG('up err', e.message); try { ws.close(); } catch {} });
    upstream.on('close', () => { try { ws.close(); } catch {} });
    }
  });
  ws.on('close', () => { if (upstream) upstream.destroy(); });
  ws.on('error', () => { if (upstream) upstream.destroy(); });
});

server.listen(PORT, () => console.log('relay listening on', PORT));
