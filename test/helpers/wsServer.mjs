// 最小 WebSocket 测试服务端（RFC6455 子集：文本帧 + 关闭 + 握手）。
// 用于 src/cloudRelay 的单测 / 本地 mock hub 联调，避免给项目加 ws 依赖。
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(text, opcode = 0x1) {
  const payload = Buffer.from(String(text), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export class TestWsConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.open = true;
    this.readyState = 1;
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }

  _closed() {
    if (!this.open) return;
    this.open = false;
    this.readyState = 3;
    this.emit('close');
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        len = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + len) return;
      const mask = masked ? this.buffer.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + len));
      this.buffer = this.buffer.subarray(offset + len);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      if (opcode === 0x8) {
        try { this.socket.write(encodeFrame('', 0x8)); } catch {}
        this.close();
        return;
      }
      if (opcode === 0x9) {
        // ping -> pong
        try { this.socket.write(encodeFrame(payload.toString('utf8'), 0xa)); } catch {}
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2) {
        this.emit('message', payload.toString('utf8'));
      }
    }
  }

  send(text) {
    if (!this.open) return false;
    try {
      this.socket.write(encodeFrame(text, 0x1));
      return true;
    } catch {
      return false;
    }
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.readyState = 2;
    try { this.socket.end(); } catch {}
    this.socket.destroy();
  }

  terminate() {
    this.close();
  }
}

/**
 * @param {object} opts
 * @param {(req: http.IncomingMessage) => any} opts.authorize 返回真值=放行（作为 device 信息），否则回 401
 * @param {(conn: TestWsConnection, req: http.IncomingMessage, device: any) => void} opts.onConnection
 * @param {(req) => void} [opts.onRequest] 记录所有 HTTP 请求（非 upgrade）
 */
export function createTestWsServer({ authorize = () => true, onConnection, onRequest } = {}) {
  const connections = new Set();
  let upgradeAttempts = 0;
  const server = http.createServer((req, res) => {
    const handled = onRequest?.(req, res);
    if (handled === true) return;
    if (!res.writableEnded) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"message":"not found"}');
    }
  });

  server.on('upgrade', (req, socket) => {
    upgradeAttempts += 1;
    const device = authorize(req);
    if (!device) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"message":"unauthorized"}');
      socket.destroy();
      return;
    }
    const key = String(req.headers['sec-websocket-key'] || '');
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'));
    const conn = new TestWsConnection(socket);
    connections.add(conn);
    conn.on('close', () => connections.delete(conn));
    onConnection?.(conn, req, device);
  });

  return {
    server,
    connections,
    get upgradeAttempts() { return upgradeAttempts; },
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    })),
    close: () => new Promise((resolve) => {
      for (const c of connections) c.terminate();
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
