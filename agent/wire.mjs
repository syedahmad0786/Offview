// Wire formats of the agent bridge.
// 1. Native messaging (browser <-> host, stdio): 4-byte little-endian length + UTF-8 JSON.
// 2. Local socket (CLI / MCP / SDK <-> host): one JSON object per line, after a mutual HMAC handshake so the
//    token itself never crosses the socket and a process squatting the pipe name cannot learn it:
//      host   -> {"type":"challenge","v":1,"nonce":<hex>}
//      client -> {"type":"auth","mac":HMAC(token,CLIENT_LABEL+":"+nonce),"cnonce":<hex>}
//      host   -> {"type":"ready","mac":HMAC(token,HOST_LABEL+":"+cnonce)}      (or {"type":"denied"} and close)
//      client -> {"type":"req","id":1,"req":{"cmd":"status","args":{},"agent":"claude-code"}}
//      host   -> {"type":"res","id":1,"res":{"v":1,"id":..,"ok":true,"result":{..}}}
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { constants } from 'node:buffer';
import { MEDIA_LIMITS } from '../extension/agent/media-protocol.js';

export function requestTimeoutMs(cmd, args) {
  if (cmd === 'stop' && args?.export?.walkthrough === true) {
    return MEDIA_LIMITS.walkthroughWaitMs + MEDIA_LIMITS.stillQueueMs + MEDIA_LIMITS.scanMs + 30000;
  }
  if (cmd === 'cloud.render') return args?.confirm === undefined ? 600000 : 3600000;
  // Clean: Studio describes each recording (up to 2 minutes each, extension/agent/owner-render.js claimMs) before the
  // owner's 90-second approval, all inside this one request
  if (cmd === 'owner.clean') return Math.min(50, Array.isArray(args?.ids) ? Math.max(1, args.ids.length) : 1) * 120000 + 90000 + 30000;
  return 120000;
}

export const MAX_LINE = 1024 * 1024;        // client -> host request line
export const MAX_TO_BROWSER = 1024 * 1024;  // Chrome's limit for one host -> browser message
export const MAX_REPLY_CHARS = Math.min(512 * 1024 * 1024, constants.MAX_STRING_LENGTH - MAX_LINE);

export function multipartReply(maxChars = MAX_REPLY_CHARS) {
  let count;
  let chars = 0;
  const parts = new Map();
  return {
    push({ i, n, data }, available = maxChars) {
      if (!Number.isSafeInteger(n) || n < 1 || n > 65536 ||
          !Number.isSafeInteger(i) || i < 0 || i >= n || typeof data !== 'string' ||
          (count !== undefined && count !== n) || parts.has(i)) {
        throw new Error('Invalid multipart response from the browser');
      }
      if (data.length > available || chars + data.length > maxChars) {
        throw new Error('Multipart response from the browser is too large');
      }
      count = n;
      chars += data.length;
      parts.set(i, data);
      if (parts.size !== count) return undefined;
      return Array.from({ length: count }, (_, index) => parts.get(index)).join('');
    },
    get chars() { return chars; },
  };
}

export function encodeNative(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

// Incremental decoder: push(chunk) returns the complete messages so far.
export function nativeDecoder(maxBytes = 256 * 1024 * 1024) {
  let buf = Buffer.alloc(0);
  return {
    push(chunk) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const out = [];
      while (buf.length >= 4) {
        const n = buf.readUInt32LE(0);
        if (n > maxBytes) throw new Error('native message too large: ' + n);
        if (buf.length < 4 + n) break;
        out.push(JSON.parse(buf.subarray(4, 4 + n).toString('utf8')));
        buf = buf.subarray(4 + n);
      }
      return out;
    },
  };
}

export function lineDecoder(onLine, maxLine = Infinity) {
  let pending = '';
  let bytes = 0;
  const decoder = new StringDecoder('utf8');
  return (chunk) => {
    for (let offset = 0; offset < chunk.length;) {
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      bytes += end - offset;
      if (bytes > (typeof maxLine === 'function' ? maxLine() : maxLine)) {
        pending = '';
        bytes = 0;
        decoder.end();
        throw new Error('line too long');
      }
      const slice = chunk.subarray(offset, end);
      if (newline === -1) {
        pending += decoder.write(slice);
        return;
      }
      const line = pending + decoder.end(slice);
      pending = '';
      bytes = 0;
      if (line.trim()) onLine(line);
      offset = end + 1;
    }
  };
}

export const nonce = () => crypto.randomBytes(16).toString('hex');
export const mac = (token, label, n) => crypto.createHmac('sha256', token).update(label + ':' + n).digest('hex');
export function macEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf16le'), Buffer.from(b, 'utf16le'));
}
