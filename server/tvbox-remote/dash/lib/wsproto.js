// Minimal RFC 6455 WebSocket framing (server accept + client connect), Node built-ins only.
'use strict';
const crypto = require('crypto');
const net = require('net');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { text: 1, binary: 2, close: 8, ping: 9, pong: 10 };

function encode(payload, opcode, masked) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const len = data.length;
  const head = [0x80 | opcode];
  let ext = Buffer.alloc(0);
  if (len < 126) head.push((masked ? 0x80 : 0) | len);
  else if (len < 65536) { head.push((masked ? 0x80 : 0) | 126); ext = Buffer.alloc(2); ext.writeUInt16BE(len); }
  else { head.push((masked ? 0x80 : 0) | 127); ext = Buffer.alloc(8); ext.writeBigUInt64BE(BigInt(len)); }
  if (!masked) return Buffer.concat([Buffer.from(head), ext, data]);
  const mask = crypto.randomBytes(4);
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) out[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([Buffer.from(head), ext, mask, out]);
}

// Feeds raw socket bytes, calls onFrame(opcode, payload) for each complete (unfragmented) frame.
function parser(onFrame) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      let len = buf[1] & 127;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const masked = (buf[1] & 0x80) !== 0;
      const maskOff = off;
      if (masked) off += 4;
      if (buf.length < off + len) return;
      let payload = buf.subarray(off, off + len);
      if (masked) {
        const m = buf.subarray(maskOff, maskOff + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < len; i++) payload[i] ^= m[i & 3];
      }
      const op = buf[0] & 15;
      buf = buf.subarray(off + len);
      onFrame(op, payload);
    }
  };
}

// Server side: complete the handshake on an HTTP upgrade and return a small connection object.
function accept(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return null; }
  const acceptKey = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey}\r\n\r\n`);
  socket.setNoDelay(true);
  const conn = {
    onmessage: null, onclose: null,
    send: (text) => { if (!socket.destroyed) socket.write(encode(text, OP.text, false)); },
    close: () => socket.destroy(),
  };
  socket.on('data', parser((op, payload) => {
    if (op === OP.text && conn.onmessage) conn.onmessage(payload.toString());
    else if (op === OP.ping) socket.write(encode(payload, OP.pong, false));
    else if (op === OP.close) socket.destroy();
  }));
  socket.on('close', () => conn.onclose && conn.onclose());
  socket.on('error', () => socket.destroy());
  return conn;
}

// Client side: connect to ws://host:port/path; resolves with { socket, send(buf), onframe }.
function connect(host, port, path = '/', timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host);
    const key = crypto.randomBytes(16).toString('base64');
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('WebSocket connect timeout')); }, timeoutMs);
    let head = Buffer.alloc(0);
    let feed = null;
    const conn = {
      socket, onframe: null,
      send: (buf) => socket.write(encode(buf, OP.binary, true)),
    };
    socket.setNoDelay(true);
    socket.on('connect', () => socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    socket.on('data', (d) => {
      if (feed) return feed(d);
      head = Buffer.concat([head, d]);
      const i = head.indexOf('\r\n\r\n');
      if (i < 0) return;
      clearTimeout(timer);
      if (!/^HTTP\/1\.1 101/.test(head.toString('latin1', 0, 12))) { socket.destroy(); return reject(new Error('WebSocket upgrade refused')); }
      feed = parser((op, payload) => {
        if (op === OP.ping) socket.write(encode(payload, OP.pong, true));
        else if (op === OP.close) socket.destroy();
        else if (conn.onframe) conn.onframe(op, payload);
      });
      resolve(conn);
      const rest = head.subarray(i + 4);
      if (rest.length) feed(rest);
    });
    socket.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

module.exports = { accept, connect, encode, OP };
