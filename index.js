// relay-entry optimized: VLESS-WS (early-data) -> pooled TCP to UR edge
// -> HTTP CONNECT (Proxy-Authorization username=token) -> target.
// Env: PORT, UUID, WS_PATH=/ws-jp, UR_HOST, UR_PORT, UR_TOKEN,
//      PRE_PROXY (optional), POOL_SIZE=3, PIPELINE=1
const http = require('http');
const https = require('https');
const net = require('net');
const dns = require('dns').promises;
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const UUID_BUF = Buffer.from((process.env.UUID || '').replace(/-/g, ''), 'hex');
const WS_PATH = process.env.WS_PATH || '/ws-jp';
const UR_HOST = process.env.UR_HOST || '';
const UR_PORT = parseInt(process.env.UR_PORT || '7124', 10);
const UR_TOKEN = process.env.UR_TOKEN || '';
const POOL_SIZE = Math.max(0, parseInt(process.env.POOL_SIZE || '3', 10));
const PIPELINE = process.env.PIPELINE !== '0';
if (UUID_BUF.length !== 16 || !UR_HOST || !UR_TOKEN) {
  console.error('missing UUID / UR_HOST / UR_TOKEN env'); process.exit(1);
}
const DBG = process.env.DEBUG ? (...a) => console.error('[dbg]', ...a) : () => {};
const AUTH = 'Basic ' + Buffer.from(UR_TOKEN + ':').toString('base64');
const PRE = process.env.PRE_PROXY ? new URL(process.env.PRE_PROXY) : null;

// ---- DNS cache (UR edge / pre-proxy host -> IP, refresh 5 min) ----
const dnsCache = new Map();
async function resolveCached(host) {
  if (net.isIP(host)) return host;
  const hit = dnsCache.get(host);
  if (hit && Date.now() - hit.at < 300000) return hit.ip;
  try {
    const { address } = await dns.lookup(host, { family: 4 });
    dnsCache.set(host, { ip: address, at: Date.now() });
    return address;
  } catch { return host; }
}

// ---- warm TCP pool to UR edge (saves TCP handshake RTT per request) ----
const pool = [];
let pooling = false;
function tune(sock) {
  try { sock.setNoDelay(true); sock.setKeepAlive(true, 15000); } catch {}
  return sock;
}
async function dialEdge() {
  const host = PRE ? PRE.hostname : UR_HOST;
  const port = PRE ? parseInt(PRE.port || '3128', 10) : UR_PORT;
  const ip = await resolveCached(host);
  return new Promise((resolve, reject) => {
    const sock = tune(net.connect(port, ip));
    sock.once('error', reject);
    sock.once('connect', () => {
      sock.removeListener('error', reject);
      if (!PRE) return resolve(sock);
      const pauth = PRE.username
        ? `Proxy-Authorization: Basic ${Buffer.from(decodeURIComponent(PRE.username) + ':' + decodeURIComponent(PRE.password)).toString('base64')}\r\n` : '';
      sock.write(`CONNECT ${UR_HOST}:${UR_PORT} HTTP/1.1\r\nHost: ${UR_HOST}:${UR_PORT}\r\n${pauth}\r\n`);
      let buf = Buffer.alloc(0);
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        sock.removeListener('data', onData);
        if (!/^HTTP\/1\.[01] 200/.test(buf.subarray(0, idx).toString('latin1'))) {
          sock.destroy(); return reject(new Error('pre-proxy refused'));
        }
        const tail = buf.subarray(idx + 4);
        if (tail.length) sock.unshift(tail);
        resolve(sock);
      };
      sock.on('data', onData);
    });
  });
}
async function refillPool() {
  if (pooling) return; pooling = true;
  while (pool.length < POOL_SIZE) {
    try {
      const sock = await dialEdge();
      sock._born = Date.now();
      sock.once('error', () => removeFromPool(sock));
      sock.once('close', () => removeFromPool(sock));
      pool.push(sock);
    } catch (e) { DBG('pool dial fail', e.message); break; }
  }
  pooling = false;
}
function removeFromPool(sock) {
  const i = pool.indexOf(sock); if (i >= 0) pool.splice(i, 1);
}
async function getEdge() {
  while (pool.length) {
    const sock = pool.shift();
    if (!sock.destroyed && Date.now() - sock._born < 60000) {
      refillPool(); return sock;
    }
    sock.destroy();
  }
  refillPool();
  return dialEdge();
}
refillPool();
setInterval(refillPool, 20000).unref();

// ---- HTTP / health / keepalive ----
const server = http.createServer((req, res) => {
  tune(req.socket);
  if (req.url === '/healthz' || req.url === '/ping') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    return res.end('ok');
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><title>Notes</title><h1>Notes</h1><p>Personal notes service.</p>');
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
// Self-ping public domain to reduce Railway free-tier sleep.
const PUBLIC_DOMAIN = process.env.RAILWAY_PUBLIC_DOMAIN || process.env.PUBLIC_DOMAIN;
if (PUBLIC_DOMAIN) {
  setInterval(() => {
    https.get(`https://${PUBLIC_DOMAIN}/healthz`, (r) => r.resume()).on('error', () => {});
  }, 240000).unref();
}

const wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  handleProtocols: (protocols) => protocols[0] || false, // echo early-data protocol
});
server.on('upgrade', (req, socket, head) => {
  tune(socket);
  let pathname;
  try { pathname = new URL(req.url, 'http://x').pathname; } catch { socket.destroy(); return; }
  if (pathname !== WS_PATH) { socket.destroy(); return; }
  // WebSocket early data: first packet base64url in Sec-WebSocket-Protocol
  let early = null;
  const proto = req.headers['sec-websocket-protocol'];
  if (proto) {
    try {
      const first = String(proto).split(',')[0].trim();
      if (first.length > 20) early = Buffer.from(first, 'base64url');
    } catch {}
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, early));
});

function parseVless(buf) {
  if (buf.length < 24 || buf[0] !== 0) return null;
  if (!buf.subarray(1, 17).equals(UUID_BUF)) return null;
  let i = 17 + 1 + buf[17];
  if (buf.length < i + 4 || buf[i] !== 1) return null;
  i += 1;
  const port = buf.readUInt16BE(i); i += 2;
  const atyp = buf[i]; i += 1;
  let host;
  if (atyp === 1) { host = `${buf[i]}.${buf[i+1]}.${buf[i+2]}.${buf[i+3]}`; i += 4; }
  else if (atyp === 2) { const l = buf[i]; i += 1; host = buf.subarray(i, i + l).toString(); i += l; }
  else if (atyp === 3) {
    const parts = [];
    for (let k = 0; k < 8; k++) parts.push(buf.readUInt16BE(i + k * 2).toString(16));
    host = parts.join(':'); i += 16;
  } else return null;
  return { host, port, rest: buf.subarray(i) };
}

wss.on('connection', (ws, req, early) => {
  if (ws._socket) tune(ws._socket);
  let upstream = null;
  let pending = Buffer.alloc(0);
  let headerDone = false;
  let connected = false;
  const queue = [];

  async function start(parsed) {
    headerDone = true;
    const { host, port, rest } = parsed;
    if (rest.length) queue.push(Buffer.from(rest));
    // Optimistic VLESS response: client can start TLS immediately,
    // payload is queued/pipelined to upstream below.
    if (ws.readyState === 1) ws.send(Buffer.from([0, 0]));
    try { upstream = await getEdge(); }
    catch (e) { DBG('dial fail', e.message); try { ws.close(); } catch {} return; }
    if (ws.readyState !== 1) { upstream.destroy(); return; }
    tune(upstream);
    upstream.setTimeout(45000, () => upstream.destroy());
    let resp = Buffer.alloc(0);
    upstream.on('data', (d) => {
      if (!connected) {
        resp = resp.length ? Buffer.concat([resp, d]) : d;
        const idx = resp.indexOf('\r\n\r\n');
        if (idx === -1) { if (resp.length > 8192) upstream.destroy(); return; }
        if (!/^HTTP\/1\.[01] 200/.test(resp.subarray(0, idx).toString('latin1'))) {
          upstream.destroy(); try { ws.close(); } catch {} return;
        }
        connected = true;
        upstream.setTimeout(0);
        if (!PIPELINE) { for (const q of queue) upstream.write(q); queue.length = 0; }
        const tail = resp.subarray(idx + 4);
        if (tail.length && ws.readyState === 1) ws.send(tail);
        return;
      }
      if (ws.readyState === 1) ws.send(d);
    });
    upstream.on('error', (e) => { DBG('up err', e.message); try { ws.close(); } catch {} });
    upstream.on('close', () => { try { ws.close(); } catch {} });
    // CONNECT + (pipelined payload in same write, saves one RTT)
    const connectReq = Buffer.from(
      `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n` +
      `Proxy-Authorization: ${AUTH}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    if (PIPELINE && queue.length) {
      upstream.write(Buffer.concat([connectReq, ...queue]));
      queue.length = 0;
    } else {
      upstream.write(connectReq);
    }
  }

  function onData(buf) {
    if (headerDone) {
      if (upstream && (connected || PIPELINE)) upstream.write(buf);
      else queue.push(buf);
      return;
    }
    pending = pending.length ? Buffer.concat([pending, buf]) : buf;
    const parsed = parseVless(pending);
    if (!parsed) { if (pending.length > 4096) ws.close(); return; }
    start(parsed);
  }
  ws.on('message', (data) => onData(Buffer.isBuffer(data) ? data : Buffer.from(data)));
  if (early && early.length) onData(early);
  ws.on('close', () => { if (upstream) upstream.destroy(); });
  ws.on('error', () => { if (upstream) upstream.destroy(); });
});

server.listen(PORT, () => console.log('relay listening on', PORT));
