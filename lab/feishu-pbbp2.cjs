'use strict';

// Protobuf wire codec for Feishu / Lark pbbp2.Frame and pbbp2.Header, plus fragment reassembly.
// Pure Node module: no Electron or CLI imports.
const FRAME_METHOD_CONTROL = 0;
const FRAME_METHOD_DATA = 1;

function encodeVarint(value) {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  if (v < 0n) v = BigInt.asUintN(64, v);
  const bytes = [];
  while (v > 0x7fn) {
    bytes.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function decodeVarint(buf, offset) {
  let value = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7n;
    if (shift > 70n) throw new Error('Invalid protobuf varint');
  }
  throw new Error('Truncated protobuf varint');
}

function encodeTag(field, wireType) {
  return encodeVarint((field << 3) | wireType);
}

function encodeString(field, value, { required = false } = {}) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  if (!required && value === '') return Buffer.alloc(0);
  const data = Buffer.from(String(value), 'utf8');
  return Buffer.concat([encodeTag(field, 2), encodeVarint(data.length), data]);
}

function encodeBytes(field, value) {
  if (!value || !value.length) return Buffer.alloc(0);
  const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([encodeTag(field, 2), encodeVarint(data.length), data]);
}

function encodeUint64(field, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  const big = typeof value === 'bigint' ? value : BigInt(value);
  return Buffer.concat([encodeTag(field, 0), encodeVarint(big)]);
}

function encodeInt32(field, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  const num = Number(value) | 0;
  return Buffer.concat([encodeTag(field, 0), encodeVarint(num < 0 ? BigInt.asUintN(64, BigInt(num)) : BigInt(num))]);
}

function encodeHeader(header) {
  return Buffer.concat([
    encodeString(1, header?.key ?? '', { required: true }),
    encodeString(2, header?.value ?? '', { required: true }),
  ]);
}

function encodeFrame(frame = {}) {
  const parts = [];
  if (frame.SeqID !== undefined && frame.SeqID !== null) parts.push(encodeUint64(1, frame.SeqID));
  if (frame.LogID !== undefined && frame.LogID !== null) parts.push(encodeUint64(2, frame.LogID));
  if (frame.service !== undefined && frame.service !== null) parts.push(encodeInt32(3, frame.service));
  if (frame.method !== undefined && frame.method !== null) parts.push(encodeInt32(4, frame.method));
  if (Array.isArray(frame.headers)) {
    for (const header of frame.headers) {
      const body = encodeHeader(header);
      parts.push(Buffer.concat([encodeTag(5, 2), encodeVarint(body.length), body]));
    }
  }
  parts.push(encodeString(6, frame.payload_encoding));
  parts.push(encodeString(7, frame.payload_type));
  parts.push(encodeBytes(8, frame.payload));
  parts.push(encodeString(9, frame.LogIDNew));
  return Buffer.concat(parts);
}

function decodeHeader(buf) {
  let offset = 0;
  let key = '';
  let value = '';
  while (offset < buf.length) {
    const { value: tagBig, next } = decodeVarint(buf, offset);
    offset = next;
    const tag = Number(tagBig);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      const res = decodeVarint(buf, offset);
      offset = res.next;
    } else if (wire === 2) {
      const lenRes = decodeVarint(buf, offset);
      offset = lenRes.next;
      const len = Number(lenRes.value);
      if (!Number.isSafeInteger(len) || offset + len > buf.length) throw new Error('Truncated protobuf header');
      const text = buf.toString('utf8', offset, offset + len);
      offset += len;
      if (field === 1) key = text;
      else if (field === 2) value = text;
    } else if (wire === 1) {
      offset += 8;
    } else if (wire === 5) {
      offset += 4;
    } else {
      throw new Error('Unsupported protobuf wire type');
    }
  }
  return { key, value };
}

function decodeFrame(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  const frame = {
    SeqID: 0n,
    LogID: 0n,
    service: 0,
    method: 0,
    headers: [],
    payload_encoding: '',
    payload_type: '',
    payload: Buffer.alloc(0),
    LogIDNew: '',
  };
  let offset = 0;
  while (offset < buf.length) {
    const { value: tagBig, next } = decodeVarint(buf, offset);
    offset = next;
    const tag = Number(tagBig);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      const res = decodeVarint(buf, offset);
      offset = res.next;
      if (field === 1) frame.SeqID = res.value;
      else if (field === 2) frame.LogID = res.value;
      else if (field === 3) frame.service = Number(BigInt.asIntN(32, res.value));
      else if (field === 4) frame.method = Number(BigInt.asIntN(32, res.value));
    } else if (wire === 2) {
      const lenRes = decodeVarint(buf, offset);
      offset = lenRes.next;
      const len = Number(lenRes.value);
      if (!Number.isSafeInteger(len) || offset + len > buf.length) throw new Error('Truncated protobuf field');
      const sub = buf.subarray(offset, offset + len);
      offset += len;
      if (field === 5) frame.headers.push(decodeHeader(sub));
      else if (field === 6) frame.payload_encoding = sub.toString('utf8');
      else if (field === 7) frame.payload_type = sub.toString('utf8');
      else if (field === 8) frame.payload = Buffer.from(sub);
      else if (field === 9) frame.LogIDNew = sub.toString('utf8');
    } else if (wire === 1) {
      offset += 8;
    } else if (wire === 5) {
      offset += 4;
    } else {
      throw new Error('Unsupported protobuf wire type');
    }
  }
  return frame;
}

function headerMap(frame) {
  const map = Object.create(null);
  for (const header of frame?.headers || []) {
    if (header && typeof header.key === 'string') map[header.key] = header.value ?? '';
  }
  return map;
}

function createFragmentAssembler({ ttlMs = 15_000, maxPending = 64 } = {}) {
  const pending = new Map();

  function prune(at) {
    for (const [key, entry] of pending) {
      if (at - entry.createdAt > ttlMs) pending.delete(key);
    }
  }

  function push({ messageId, seq = 0, sum = 1, payload, now = Date.now() } = {}) {
    prune(now);
    const total = Number(sum) || 1;
    if (!messageId || total <= 1) return Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
    let entry = pending.get(messageId);
    if (!entry) {
      if (pending.size >= maxPending) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
      }
      entry = { createdAt: now, chunks: new Map() };
      pending.set(messageId, entry);
    }
    entry.chunks.set(Number(seq) || 0, Buffer.isBuffer(payload) ? payload : Buffer.from(payload || ''));
    if (entry.chunks.size < total) return null;
    const keys = [...entry.chunks.keys()].sort((a, b) => a - b);
    if (keys.length !== total || keys[total - 1] - keys[0] + 1 !== total) return null;
    pending.delete(messageId);
    return Buffer.concat(keys.map(key => entry.chunks.get(key)));
  }

  return { push, prune, pendingCount: () => pending.size };
}

module.exports = {
  FRAME_METHOD_CONTROL,
  FRAME_METHOD_DATA,
  encodeVarint,
  decodeVarint,
  encodeFrame,
  decodeFrame,
  headerMap,
  createFragmentAssembler,
};
