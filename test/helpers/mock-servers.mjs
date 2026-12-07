import { createHash } from 'node:crypto';
import http from 'node:http';

function decodeWsFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const masked = Boolean(buf[1] & 0x80);
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + len) return null;
  const mask = masked ? buf.subarray(offset, offset + 4) : null;
  offset += maskLen;
  const payload = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    payload[i] = masked ? (buf[offset + i] ^ mask[i & 3]) : buf[offset + i];
  }
  return { opcode, payload, totalLen: offset + len };
}

function encodeWsText(text) {
  const payload = Buffer.from(String(text), 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(payload.length, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.alloc(10);
  hdr[0] = 0x81;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([hdr, payload]);
}

export async function startMockLsServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      const method = String(req.url || '').split('/').pop() || '';
      const rec = { url: req.url, method, headers: req.headers, body };
      requests.push(rec);
      try {
        const out = await handler(rec, res);
        if (res.writableEnded) return;
        const status = out?.status ?? 200;
        const json = out?.body !== undefined ? out.body : out ?? {};
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      } catch (err) {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(err?.message || err) }));
        }
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    address: `127.0.0.1:${port}`,
    requests,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

export async function startMockCdpServer({
  browser = 'Chrome/130.0.0.0 Electron/34.0.0',
  targets = [],
  onRpc = null,
} = {}) {
  const sockets = new Set();
  let serverPort = 0;
  const server = http.createServer((req, res) => {
    const urlPath = String(req.url || '/');
    if (urlPath === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        Browser: browser,
        'User-Agent': 'Antigravity/2.38.0',
        webSocketDebuggerUrl: `ws://127.0.0.1:${serverPort}/devtools/browser/root`,
      }));
      return;
    }
    if (urlPath === '/json' || urlPath === '/json/list') {
      const list = (typeof targets === 'function' ? targets(serverPort) : targets).map(t => ({
        ...t,
        webSocketDebuggerUrl: t.webSocketDebuggerUrl || `ws://127.0.0.1:${serverPort}/devtools/page/${t.id}`,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(list));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const wsMagic = ['258EAFA5', 'E914', '47DA', '95CA', 'C5AB0DC85B11'].join('-');
    const accept = createHash('sha1')
      .update(`${key}${wsMagic}`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let pending = Buffer.alloc(0);
    socket.on('data', async chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length > 0) {
        const frame = decodeWsFrame(pending);
        if (!frame) break;
        pending = pending.subarray(frame.totalLen);
        if (frame.opcode === 0x8) {
          socket.end();
          return;
        }
        if (frame.opcode !== 0x1) continue;
        let msg;
        try {
          msg = JSON.parse(frame.payload.toString('utf8'));
        } catch {
          continue;
        }
        const sendEvent = (method, params) => {
          if (!socket.destroyed) socket.write(encodeWsText(JSON.stringify({ method, params })));
        };
        try {
          const result = onRpc
            ? await onRpc({ targetPath: req.url, id: msg.id, method: msg.method, params: msg.params || {}, sendEvent })
            : {};
          if (result !== undefined && !socket.destroyed) {
            socket.write(encodeWsText(JSON.stringify({ id: msg.id, result })));
          }
        } catch (err) {
          if (!socket.destroyed) {
            socket.write(encodeWsText(JSON.stringify({ id: msg.id, error: { message: String(err?.message || err) } })));
          }
        }
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  serverPort = server.address().port;
  return {
    port: serverPort,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
