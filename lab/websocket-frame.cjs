'use strict';

// RFC 6455 WebSocket connection framing and state machine. Pure Node module.
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

class ProxyWebSocket extends EventEmitter {
  constructor(socket, { maxMessageBytes = 32 * 1024 * 1024, responseHeaders = new Headers(), protocol = '' } = {}) {
    super();
    this.socket = socket;
    this.responseHeaders = responseHeaders;
    this.protocol = String(protocol || '').split(',')[0].trim();
    this._maxMessageBytes = maxMessageBytes;
    this._state = OPEN;
    this._buffer = Buffer.alloc(0);
    this._fragments = null;
    this._fragmentOpcode = 0;
    this._fragmentBytes = 0;
    this._started = false;
    this._closeEmitted = false;
    this._closeTimer = null;
    this._destroyTimer = null;
    this._localCloseCode = undefined;
    this._localCloseReason = '';
  }

  get readyState() {
    return this._state;
  }

  _start(head, earlyError) {
    if (this._started) return;
    this._started = true;
    if (this._state === CLOSED) return;
    this.socket.on('data', chunk => this._onData(chunk));
    this.socket.on('end', () => this._onSocketClose());
    this.socket.on('close', () => this._onSocketClose());
    this.socket.on('error', error => this._onSocketError(error));
    this.socket.resume();
    if (earlyError) this._onSocketError(earlyError);
    if (head && head.length) this._onData(head);
    if (this.socket.destroyed || this.socket.readableEnded) this._onSocketClose();
  }

  _writeFrame(opcode, payload) {
    if (this.socket.destroyed || !this.socket.writable) return false;
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
    if (opcode >= 0x8 && data.length > 125) throw new RangeError('Control frame payload exceeds 125 bytes');
    const mask = crypto.randomBytes(4);
    const length = data.length;
    let header;
    if (length < 126) {
      header = Buffer.allocUnsafe(6);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | length;
      mask.copy(header, 2);
    } else if (length <= 0xffff) {
      header = Buffer.allocUnsafe(8);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(length, 2);
      mask.copy(header, 4);
    } else {
      header = Buffer.allocUnsafe(14);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(length), 2);
      mask.copy(header, 10);
    }
    const masked = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) masked[i] = data[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([header, masked]));
    return true;
  }

  _sendData(opcode, payload) {
    if (this._state !== OPEN) {
      throw Object.assign(new Error('WebSocket is not open'), { code: 'ECONNRESET', transientStream: true });
    }
    if (!this._writeFrame(opcode, payload)) {
      this._onSocketClose(1006, '');
      throw Object.assign(new Error('WebSocket socket is not writable'), { code: 'ECONNRESET', transientStream: true });
    }
  }

  sendText(text) {
    this._sendData(0x1, Buffer.from(String(text), 'utf8'));
  }

  sendBinary(data) {
    this._sendData(0x2, Buffer.isBuffer(data) ? data : Buffer.from(data));
  }

  ping(data = '') {
    if (this._state !== OPEN) return;
    this._writeFrame(0x9, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
  }

  pong(data = '') {
    if (this._state !== OPEN && this._state !== CLOSING) return;
    this._writeFrame(0xa, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
  }

  close(code = 1000, reason = '') {
    if (this._state >= CLOSING) return;
    this._state = CLOSING;
    this._localCloseCode = code ?? 1000;
    this._localCloseReason = String(reason || '');
    const reasonBuf = Buffer.from(this._localCloseReason, 'utf8').subarray(0, 123);
    let payload;
    if (code === undefined || code === null) {
      payload = Buffer.alloc(0);
    } else {
      payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
    }
    try { this._writeFrame(0x8, payload); } catch { /* ignore */ }
    this.socket.end();
    this._armForceClose();
  }

  terminate() {
    this._state = CLOSED;
    this._clearCloseTimer();
    this.socket.destroy();
    this._onSocketClose(1006, '');
  }

  _armForceClose() {
    if (this._closeTimer) return;
    this._closeTimer = setTimeout(() => {
      this._closeTimer = null;
      this.socket.destroy();
      this._onSocketClose(this._localCloseCode ?? 1006, this._localCloseReason);
    }, 2000);
    this._closeTimer.unref?.();
  }

  _clearCloseTimer() {
    if (!this._closeTimer) return;
    clearTimeout(this._closeTimer);
    this._closeTimer = null;
  }

  _armSocketDestroy() {
    if (this._destroyTimer || this.socket.destroyed) return;
    const clear = () => {
      if (!this._destroyTimer) return;
      clearTimeout(this._destroyTimer);
      this._destroyTimer = null;
    };
    this.socket.once('close', clear);
    this._destroyTimer = setTimeout(() => {
      this._destroyTimer = null;
      this.socket.off('close', clear);
      if (!this.socket.destroyed) this.socket.destroy();
    }, 2000);
    this._destroyTimer.unref?.();
  }

  _protocolError(message, code = 1002) {
    if (this._closeEmitted || this._state === CLOSED) return;
    this._state = CLOSED;
    try {
      const payload = Buffer.allocUnsafe(2);
      payload.writeUInt16BE(code, 0);
      this._writeFrame(0x8, payload);
    } catch { /* ignore */ }
    if (this.listenerCount('error')) {
      this.emit('error', Object.assign(new Error(message), { code: 'WS_PROTOCOL_ERROR' }));
    }
    this.socket.destroy();
    this._onSocketClose(code, message);
  }

  _onData(chunk) {
    if (this._state === CLOSED || !chunk?.length) return;
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;
    this._parseFrames();
  }

  _parseFrames() {
    while (this._buffer.length >= 2 && this._state !== CLOSED) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      if ((b0 & 0x70) !== 0) return this._protocolError('Unexpected RSV bits');
      const opcode = b0 & 0x0f;
      if ((b1 & 0x80) !== 0) return this._protocolError('Server frames must not be masked');
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this._buffer.length < 4) return;
        length = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this._buffer.length < 10) return;
        const big = this._buffer.readBigUInt64BE(2);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return this._protocolError('Frame length too large', 1009);
        length = Number(big);
        offset = 10;
      }
      if (opcode >= 0x8 && (!fin || length > 125)) return this._protocolError('Invalid control frame');
      if (length > this._maxMessageBytes) return this._protocolError('Message too large', 1009);
      if (this._buffer.length < offset + length) return;
      const payload = this._buffer.subarray(offset, offset + length);
      this._buffer = this._buffer.subarray(offset + length);
      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      if (payload.length === 1) return this._protocolError('Invalid close frame payload');
      let code = 1005;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8');
      }
      if (this._state === OPEN) {
        try {
          const reply = Buffer.allocUnsafe(2);
          reply.writeUInt16BE(code === 1005 ? 1000 : code, 0);
          this._state = CLOSING;
          this._writeFrame(0x8, reply);
        } catch { /* ignore */ }
      }
      this._state = CLOSED;
      this.socket.end();
      this._onSocketClose(code === 1005 ? undefined : code, reason);
      if (!this.socket.destroyed) this._armSocketDestroy();
      return;
    }
    if (this._state !== OPEN) return;
    if (opcode === 0x9) {
      try { this._writeFrame(0xa, payload); } catch { /* ignore */ }
      this.emit('ping', payload);
      return;
    }
    if (opcode === 0xa) {
      this.emit('pong', payload);
      return;
    }
    if (opcode === 0x0) {
      if (!this._fragments) return this._protocolError('Unexpected continuation frame');
      this._fragmentBytes += payload.length;
      if (this._fragmentBytes > this._maxMessageBytes) return this._protocolError('Message too large', 1009);
      this._fragments.push(Buffer.from(payload));
      if (!fin) return;
      const data = Buffer.concat(this._fragments);
      const op = this._fragmentOpcode;
      this._fragments = null;
      this._fragmentOpcode = 0;
      this._fragmentBytes = 0;
      return this._emitMessage(op, data);
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (this._fragments) return this._protocolError('Unexpected data frame during fragmentation');
      if (fin) return this._emitMessage(opcode, payload);
      this._fragments = [Buffer.from(payload)];
      this._fragmentOpcode = opcode;
      this._fragmentBytes = payload.length;
      return;
    }
    return this._protocolError(`Unsupported opcode ${opcode}`);
  }

  _emitMessage(opcode, payload) {
    if (this._state !== OPEN) return;
    if (opcode === 0x1) this.emit('message', payload.toString('utf8'), false);
    else this.emit('message', payload, true);
  }

  _onSocketError(error) {
    if (this._closeEmitted) return;
    if (this.listenerCount('error')) this.emit('error', error);
  }

  _onSocketClose(code, reason) {
    this._clearCloseTimer();
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this._state = CLOSED;
    let finalCode = code;
    let finalReason = reason;
    if (finalCode === undefined || finalCode === 1005 || (finalCode === 1006 && this._localCloseCode !== undefined)) {
      finalCode = this._localCloseCode ?? (finalCode ?? 1006);
      if (!finalReason) finalReason = this._localCloseReason;
    }
    this.emit('close', finalCode, finalReason || '');
  }
}

module.exports = { ProxyWebSocket, OPEN, CLOSING, CLOSED };
