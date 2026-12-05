'use strict';

const net = require('net');

/**
 * Redis RESP server for gist_db KV mode.
 *
 * Supports RESP2 (default) and a practical subset of RESP3 (HELLO 3), the most
 * common string/hash/list/set/sorted-set/key commands, MULTI/EXEC queues and
 * SCAN-style cursors (single page). Commands on one connection are executed
 * strictly in order (pipelining safe), and writes are coalesced by the shared
 * GistClient write batcher (see lib/client.js).
 */

class RespError {
  constructor(message) { this.message = String(message); }
}

const OK_REPLY = { __simple: 'OK' };
const NIL_ARRAY = { __nilArray: true };

function respSimple(s) { return '+' + String(s).replace(/[\r\n]/g, ' ') + '\r\n'; }
function respError(s) { return '-' + String(s).replace(/[\r\n]/g, ' ') + '\r\n'; }
function respInteger(n) { return ':' + Math.trunc(Number(n) || 0) + '\r\n'; }
function respBulk(v) {
  if (v === null || v === undefined) return '$-1\r\n';
  const s = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
  return '$' + s.length + '\r\n' + s.toString('utf8') + '\r\n';
}
function respDouble(n, proto) {
  const s = String(Number(n));
  return proto === 3 ? ',' + s + '\r\n' : respBulk(s);
}

function asBulkString(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object' && !Buffer.isBuffer(v)) return JSON.stringify(v);
  return String(v);
}

function encodeItem(v, proto) {
  if (v === null || v === undefined) return proto === 3 ? '_\r\n' : '$-1\r\n';
  if (v instanceof RespError) return respError(v.message);
  if (Buffer.isBuffer(v)) return respBulk(v);
  if (typeof v === 'boolean') return respInteger(v ? 1 : 0);
  if (typeof v === 'number') return respInteger(v);
  if (typeof v === 'string') return respBulk(v);
  if (Array.isArray(v)) return encodeArray(v, proto);
  return respBulk(JSON.stringify(v));
}

function encodeArray(arr, proto) {
  let out = '*' + arr.length + '\r\n';
  for (const v of arr) out += encodeItem(v, proto);
  return out;
}

function encodeRawArray(rawReplies) {
  return '*' + rawReplies.length + '\r\n' + rawReplies.join('');
}

function renderReply(result, cmd, state) {
  const proto = state ? state.proto : 2;
  if (result instanceof RespError) return respError(result.message);
  if (result === null || result === undefined) return proto === 3 ? '_\r\n' : '$-1\r\n';
  if (typeof result === 'object') {
    if (result.__rawResp !== undefined) return result.__rawResp;
    if (result.__simple !== undefined) return respSimple(result.__simple);
    if (result.__nilArray) return proto === 3 ? '_\r\n' : '*-1\r\n';
    if (result.__double !== undefined) return respDouble(result.__double, proto);
    if (result.__map !== undefined) {
      const entries = Object.entries(result.__map);
      if (proto === 3) {
        let out = '%' + entries.length + '\r\n';
        for (const [k, v] of entries) out += respBulk(k) + encodeItem(v, proto);
        return out;
      }
      const flat = [];
      for (const [k, v] of entries) { flat.push(k); flat.push(v); }
      return encodeArray(flat, proto);
    }
    if (result.__set !== undefined) {
      if (proto === 3) {
        let out = '~' + result.__set.length + '\r\n';
        for (const v of result.__set) out += encodeItem(v, proto);
        return out;
      }
      return encodeArray(result.__set, proto);
    }
  }
  if (typeof result === 'boolean') return respInteger(result ? 1 : 0);
  if (typeof result === 'number') return respInteger(result);
  if (typeof result === 'string') return respBulk(result);
  if (Array.isArray(result)) return encodeArray(result, proto);
  return respBulk(JSON.stringify(result));
}

function toRespError(err) {
  const msg = err && err.message ? err.message : String(err);
  if (/^(ERR|WRONGTYPE|NOAUTH|WRONGPASS|NOPERM|EXECABORT|MULTI|BUSY|OOM|READONLY|MOVED|ASK|CLUSTERDOWN|LOADING|MASTERDOWN|MISCONF|NOREPLICAS|NOPROTO)\b/.test(msg)) {
    return respError(msg);
  }
  return respError('ERR ' + msg);
}

class RespParser {
  constructor(onCommand) {
    this.buffer = Buffer.alloc(0);
    this.onCommand = onCommand;
  }
  feed(chunk) {
    this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    for (;;) {
      const res = this.tryParse(0);
      if (!res) break;
      this.buffer = this.buffer.slice(res.offset);
      if (res.value && res.value.type === 'array') {
        const parts = (res.value.items || []).map((it) => (it == null ? null : (Buffer.isBuffer(it) ? it.toString('utf8') : String(it))));
        this.onCommand(parts);
      } else if (res.value && res.value.type === 'inline') {
        const line = res.value.value;
        if (line) this.onCommand(line.split(/\s+/).filter((x) => x !== ''));
      }
    }
  }
  tryParse(offset) {
    if (offset >= this.buffer.length) return null;
    const prefix = String.fromCharCode(this.buffer[offset]);
    if (prefix === '*') return this.parseArray(offset);
    if (prefix === '$') return this.parseBulkString(offset);
    if (prefix === ':') return this.parseInteger(offset);
    if (prefix === '+' || prefix === '-' || prefix === ',' || prefix === '#') return this.parseLine(offset);
    if (prefix === '_') {
      if (this.buffer.length < offset + 3) return null;
      return { value: null, offset: offset + 3 };
    }
    return this.parseInline(offset);
  }
  findCrlf(offset) {
    return this.buffer.indexOf('\r\n', offset);
  }
  parseInteger(offset) {
    const end = this.findCrlf(offset + 1);
    if (end === -1) return null;
    const n = parseInt(this.buffer.slice(offset + 1, end).toString('utf8'), 10);
    return { value: n, offset: end + 2 };
  }
  parseLine(offset) {
    const end = this.findCrlf(offset + 1);
    if (end === -1) return null;
    return { value: this.buffer.slice(offset + 1, end).toString('utf8'), offset: end + 2 };
  }
  parseSimple(offset) { return this.parseLine(offset); }
  parseBulkString(offset) {
    const end = this.findCrlf(offset + 1);
    if (end === -1) return null;
    const len = parseInt(this.buffer.slice(offset + 1, end).toString('utf8'), 10);
    if (len === -1) return { value: null, offset: end + 2 };
    const start = end + 2;
    const finish = start + len;
    if (this.buffer.length < finish + 2) return null;
    return { value: this.buffer.slice(start, finish), offset: finish + 2 };
  }
  parseArray(offset) {
    const end = this.findCrlf(offset + 1);
    if (end === -1) return null;
    const count = parseInt(this.buffer.slice(offset + 1, end).toString('utf8'), 10);
    let pos = end + 2;
    if (count === -1) return { value: { type: 'array', items: null }, offset: pos };
    const items = [];
    for (let i = 0; i < count; i++) {
      const r = this.tryParse(pos);
      if (!r) return null;
      items.push(r.value);
      pos = r.offset;
    }
    return { value: { type: 'array', items }, offset: pos };
  }
  parseInline(offset) {
    const end = this.findCrlf(offset);
    if (end === -1) return null;
    const line = this.buffer.slice(offset, end).toString('utf8').trim();
    return { value: { type: 'inline', value: line }, offset: end + 2 };
  }
}

function toInt(v, def = 0) {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? def : n;
}

function toFloat(v) {
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

function parseExpireOpts(args, start) {
  const opts = {};
  for (let i = start; i < args.length; i++) {
    const o = String(args[i]).toUpperCase();
    if (o === 'NX') opts.nx = true;
    else if (o === 'XX') opts.xx = true;
    else if (o === 'GT') opts.gt = true;
    else if (o === 'LT') opts.lt = true;
  }
  return opts;
}

async function handleRedisCommand(engine, state, parts) {
  if (!parts || parts.length === 0) return new RespError('ERR empty command');
  const cmd = String(parts[0] || '').toUpperCase();
  const args = parts.slice(1);
  const dbName = state.db || 'default';

  const kv = (op, a = [], extra = {}) => engine.exec(Object.assign({ mode: 'kv', db: dbName, op, args: a }, extra));
  const arrStr = (arr) => (Array.isArray(arr) ? arr.map(asBulkString) : []);

  switch (cmd) {
    // ---------------- connection ----------------
    case 'PING':
      return args[0] != null ? asBulkString(args[0]) : respSimple('PONG');
    case 'ECHO':
      return args[0] != null ? asBulkString(args[0]) : '';
    case 'QUIT':
      return { __quit: true, reply: OK_REPLY };
    case 'AUTH':
      return OK_REPLY;
    case 'HELLO': {
      let proto = 2;
      let i = 0;
      if (args[0] !== undefined && /^\d+$/.test(String(args[0]))) { proto = Number(args[0]); i = 1; }
      if (proto !== 2 && proto !== 3) return new RespError('NOPROTO unsupported protocol version');
      for (; i < args.length; i++) {
        const o = String(args[i]).toUpperCase();
        if (o === 'AUTH' && i + 2 < args.length) {
          if (state.serverAuth && String(args[i + 2]) === String(state.serverAuth)) state.authed = true;
          else if (state.serverAuth) return new RespError('WRONGPASS invalid username-password pair or user is disabled.');
          i += 2;
        } else if (o === 'SETNAME' && i + 1 < args.length) {
          state.name = String(args[i + 1]);
          i += 1;
        }
      }
      state.proto = proto;
      return { __map: {
        server: 'redis',
        version: '7.0.0',
        proto,
        id: state.id,
        mode: 'standalone',
        role: 'master',
        modules: [],
      } };
    }
    case 'RESET':
      state.proto = 2;
      state.db = state.defaultDb || 'default';
      state.name = '';
      state.multi = false;
      state.queue = [];
      return { __simple: 'RESET' };
    case 'SELECT': {
      const n = String(args[0] != null ? args[0] : '0');
      state.db = n === '0' ? (state.defaultDb || 'default') : n;
      return OK_REPLY;
    }
    case 'USE': {
      state.db = args[0] != null ? String(args[0]) : state.db;
      return OK_REPLY;
    }
    case 'SWAPDB':
      return new RespError('ERR SWAPDB not supported');
    case 'CLIENT': {
      const sub = String(args[0] || '').toUpperCase();
      if (sub === 'ID') return state.id;
      if (sub === 'GETNAME') return state.name || null;
      if (sub === 'SETNAME') { state.name = args[1] != null ? String(args[1]) : ''; return OK_REPLY; }
      if (sub === 'INFO') return `id=${state.id} addr=${state.remote || ''} name=${state.name || ''} db=${dbName} resp=${state.proto}`;
      if (sub === 'LIST') return `id=${state.id} addr=${state.remote || ''} name=${state.name || ''} db=${dbName}`;
      return OK_REPLY;
    }
    case 'COMMAND': {
      const sub = String(args[0] || '').toUpperCase();
      if (sub === 'COUNT') return 140;
      if (sub === 'DOCS' || sub === 'INFO' || sub === 'GETKEYS') return [];
      return [];
    }
    case 'CONFIG': {
      const sub = String(args[0] || '').toUpperCase();
      if (sub === 'GET') {
        const params = {
          maxmemory: '0', 'maxmemory-policy': 'noeviction', appendonly: 'no',
          save: '', timeout: '0', databases: '16', notify_keyspace_events: '',
          tcp_keepalive: '300', 'proto-max-bulk-len': '536870912',
        };
        const pat = args[1] != null ? String(args[1]) : '*';
        const re = new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
        const out = {};
        for (const [k, v] of Object.entries(params)) if (re.test(k)) out[k] = v;
        return { __map: out };
      }
      if (sub === 'SET' || sub === 'RESETSTAT' || sub === 'REWRITE') return OK_REPLY;
      return [];
    }
    case 'INFO': {
      const stats = (engine.db && engine.db.client && engine.db.client.writeStatsSnapshot)
        ? engine.db.client.writeStatsSnapshot() : null;
      const lines = [
        '# Server',
        'redis_version:7.0.0',
        'gistdb_version:0.3.0',
        'redis_mode:standalone',
        'os:linux',
        'arch_bits:64',
        'process_id:' + process.pid,
        'tcp_port:' + (state.port || 0),
        'uptime_in_seconds:' + Math.floor(process.uptime()),
        '# Clients',
        'connected_clients:1',
        '# Memory',
        'used_memory:' + Math.round(process.memoryUsage().rss),
        '# Stats',
        'total_connections_received:1',
        'total_commands_processed:0',
        '# Keyspace',
      ];
      if (stats) {
        lines.push('# GistDB');
        lines.push('write_delay_ms:' + stats.delayMs);
        lines.push('write_calls:' + stats.calls);
        lines.push('write_batches:' + stats.batches);
        lines.push('write_coalesced:' + stats.coalesced);
        lines.push('write_pending:' + stats.pending);
        lines.push('write_errors:' + stats.errors);
      }
      try {
        const dbsize = await kv('dbsize');
        lines.push(`db0:keys=${dbsize},expires=0,avg_ttl=0`);
      } catch (_) {
        lines.push('db0:keys=0,expires=0,avg_ttl=0');
      }
      return { __rawResp: respBulk(lines.join('\r\n')) };
    }
    case 'DBSIZE': return Number(await kv('dbsize')) || 0;
    case 'FLUSHDB':
    case 'FLUSHALL':
      await kv('flushdb');
      return OK_REPLY;
    case 'TIME': {
      const now = Date.now();
      return [String(Math.floor(now / 1000)), String((now % 1000) * 1000)];
    }
    case 'LASTSAVE': return Math.floor(Date.now() / 1000);
    case 'ROLE': return ['master', 0, []];
    case 'WAIT': return 0;
    case 'SAVE':
    case 'BGSAVE':
    case 'BGREWRITEAOF':
      return { __simple: 'Background saving started' };
    case 'MEMORY': {
      const sub = String(args[0] || '').toUpperCase();
      if (sub === 'USAGE') {
        const v = await kv('get', [args[1]]);
        return v == null ? null : Buffer.byteLength(JSON.stringify(v));
      }
      if (sub === 'DOCTOR') return 'Hi Sam, this instance is empty or is using very little memory.';
      if (sub === 'STATS') return [];
      return OK_REPLY;
    }
    case 'ACL': {
      const sub = String(args[0] || '').toUpperCase();
      if (sub === 'WHOAMI') return state.user || 'default';
      if (sub === 'LIST') return ['user default on nopass ~* +@all'];
      if (sub === 'CAT') return ['keyspace', 'read', 'write', 'string', 'list', 'set', 'sortedset', 'hash', 'connection'];
      return OK_REPLY;
    }
    case 'CLUSTER': {
      const sub = String(args[0] || '').toUpperCase();
      if (sub === 'INFO') return 'cluster_enabled:0\r\ncluster_state:ok\r\ncluster_slots_assigned:16384\r\ncluster_known_nodes:1\r\ncluster_size:1';
      if (sub === 'MYID') return 'gistdb0000000000000000000000000000000000';
      if (sub === 'NODES') return 'gistdb0000000000000000000000000000000000 127.0.0.1:6379@16379 myself,master - 0 0 1 connected 0-16383';
      if (sub === 'SLOTS' || sub === 'SHARDS' || sub === 'REPLICAS') return [];
      return OK_REPLY;
    }
    case 'SLOWLOG':
    case 'LATENCY':
      return [];
    case 'OBJECT': {
      const sub = String(args[0] || '').toUpperCase();
      const key = args[1];
      if (sub === 'ENCODING') {
        const t = await kv('type', [key]);
        if (t === 'none') return null;
        if (t === 'list' || t === 'set' || t === 'zset') return 'listpack';
        if (t === 'hash') return 'listpack';
        return 'embstr';
      }
      if (sub === 'REFCOUNT') return 1;
      if (sub === 'IDLETIME' || sub === 'FREQ') return 0;
      return [];
    }
    case 'DEBUG':
      return OK_REPLY;
    case 'SHUTDOWN':
      return new RespError('ERR SHUTDOWN not supported by gistdb');
    case 'SUBSCRIBE':
    case 'PSUBSCRIBE':
    case 'UNSUBSCRIBE':
    case 'PUNSUBSCRIBE':
    case 'PUBLISH':
    case 'SPUBLISH':
      return new RespError('ERR pub/sub is not supported by gistdb');
    case 'MULTI':
      if (state.multi) return new RespError('ERR MULTI calls can not be nested');
      state.multi = true;
      state.queue = [];
      return OK_REPLY;
    case 'DISCARD':
      if (!state.multi) return new RespError('ERR DISCARD without MULTI');
      state.multi = false;
      state.queue = [];
      return OK_REPLY;
    case 'EXEC': {
      if (!state.multi) return new RespError('ERR EXEC without MULTI');
      const queue = state.queue || [];
      state.multi = false;
      state.queue = [];
      const replies = [];
      let failed = false;
      for (const q of queue) {
        try {
          const r = await handleRedisCommand(engine, state, q);
          if (r && r.__quit) { replies.push(respSimple('OK')); continue; }
          replies.push(renderReply(r, String(q[0] || ''), state));
        } catch (err) {
          failed = true;
          replies.push(toRespError(err));
        }
      }
      if (failed) { /* still reply with per-command errors, like Redis */ }
      return { __rawResp: encodeRawArray(replies) };
    }
    case 'WATCH':
    case 'UNWATCH':
      return OK_REPLY;

    // ---------------- keyspace ----------------
    case 'TYPE': {
      const t = await kv('type', [args[0]]);
      return { __simple: t };
    }
    case 'KEYS': return arrStr(await kv('keys', [args[0] || '*']));
    case 'RANDOMKEY': return asBulkString(await kv('randomkey'));
    case 'EXISTS': return Number(await kv('exists', [args])) || 0;
    case 'DEL':
    case 'UNLINK': return Number(await kv('del', [args])) || 0;
    case 'TOUCH': return Number(await kv('touch', [args])) || 0;
    case 'RENAME':
      await kv('rename', [args[0], args[1]]);
      return OK_REPLY;
    case 'RENAMENX': return Number(await kv('renamenx', [args[0], args[1]])) || 0;
    case 'COPY': {
      const opts = { replace: args.slice(2).some((a) => String(a).toUpperCase() === 'REPLACE') };
      return Number(await kv('copy', [args[0], args[1], opts])) || 0;
    }
    case 'EXPIRE': return Number(await kv('expire', [args[0], toInt(args[1]), parseExpireOpts(args, 2)])) || 0;
    case 'PEXPIRE': return Number(await kv('pexpire', [args[0], toInt(args[1]), parseExpireOpts(args, 2)])) || 0;
    case 'EXPIREAT': return Number(await kv('expireat', [args[0], toInt(args[1])])) || 0;
    case 'PEXPIREAT': return Number(await kv('pexpireat', [args[0], toInt(args[1])])) || 0;
    case 'TTL': return Number(await kv('ttl', [args[0]]));
    case 'PTTL': return Number(await kv('pttl', [args[0]]));
    case 'EXPIRETIME': return Number(await kv('expiretime', [args[0]]));
    case 'PEXPIRETIME': return Number(await kv('pexpiretime', [args[0]]));
    case 'PERSIST': return Number(await kv('persistKey', [args[0]])) || 0;
    case 'SCAN': {
      const pattern = (() => {
        for (let i = 1; i < args.length; i++) {
          if (String(args[i]).toUpperCase() === 'MATCH' && args[i + 1] != null) return String(args[++i]);
        }
        return '*';
      })();
      let keys = await kv('keys', [pattern]);
      for (let i = 1; i < args.length; i++) {
        if (String(args[i]).toUpperCase() === 'TYPE' && args[i + 1] != null) {
          const want = String(args[++i]).toLowerCase();
          const filtered = [];
          for (const k of keys) {
            const t = await kv('type', [k]);
            if (String(t).toLowerCase() === want) filtered.push(k);
          }
          keys = filtered;
        }
      }
      return ['0', arrStr(keys)];
    }

    // ---------------- strings ----------------
    case 'SET': {
      if (args.length < 2) return new RespError("ERR wrong number of arguments for 'set' command");
      const key = args[0];
      const value = args[1];
      const params = {};
      let wantGet = false;
      for (let i = 2; i < args.length; i++) {
        const o = String(args[i]).toUpperCase();
        if (o === 'EX' && args[i + 1] != null) params.ex = Number(args[++i]);
        else if (o === 'PX' && args[i + 1] != null) params.px = Number(args[++i]);
        else if (o === 'EXAT' && args[i + 1] != null) params.exat = Number(args[++i]);
        else if (o === 'PXAT' && args[i + 1] != null) params.pxat = Number(args[++i]);
        else if (o === 'NX') params.nx = true;
        else if (o === 'XX') params.xx = true;
        else if (o === 'KEEPTTL') params.keepttl = true;
        else if (o === 'GET') wantGet = true;
        else return new RespError('ERR syntax error');
      }
      let old = null;
      if (wantGet) old = asBulkString(await kv('get', [key]));
      const r = await kv('set', [key, value], { params });
      if (r === false || r === null) return wantGet ? old : null;
      return wantGet ? old : OK_REPLY;
    }
    case 'SETNX': return (await kv('set', [args[0], args[1]], { params: { nx: true } })) ? 1 : 0;
    case 'SETEX': {
      await kv('set', [args[0], args[2]], { params: { ex: toInt(args[1]) } });
      return OK_REPLY;
    }
    case 'PSETEX': {
      await kv('set', [args[0], args[2]], { params: { px: toInt(args[1]) } });
      return OK_REPLY;
    }
    case 'GET': return asBulkString(await kv('get', [args[0]]));
    case 'GETDEL': return asBulkString(await kv('getdel', [args[0]]));
    case 'GETSET': return asBulkString(await kv('getset', [args[0], args[1]]));
    case 'GETEX': {
      const opts = {};
      for (let i = 1; i < args.length; i++) {
        const o = String(args[i]).toUpperCase();
        if (o === 'PERSIST') opts.persist = true;
        else if (o === 'EX' && args[i + 1] != null) opts.ex = Number(args[++i]);
        else if (o === 'PX' && args[i + 1] != null) opts.px = Number(args[++i]);
        else if (o === 'EXAT' && args[i + 1] != null) opts.exat = Number(args[++i]);
        else if (o === 'PXAT' && args[i + 1] != null) opts.pxat = Number(args[++i]);
      }
      return asBulkString(await kv('getex', [args[0], opts]));
    }
    case 'MGET': return arrStr(await kv('mget', [args]));
    case 'MSET': {
      if (args.length % 2 !== 0) return new RespError("ERR wrong number of arguments for 'mset' command");
      const obj = {};
      for (let i = 0; i < args.length; i += 2) obj[args[i]] = args[i + 1];
      await kv('mset', [obj]);
      return OK_REPLY;
    }
    case 'MSETNX': {
      if (args.length % 2 !== 0) return new RespError("ERR wrong number of arguments for 'msetnx' command");
      const obj = {};
      for (let i = 0; i < args.length; i += 2) obj[args[i]] = args[i + 1];
      return Number(await kv('msetnx', [obj])) || 0;
    }
    case 'INCR': return Number(await kv('incr', [args[0]])) || 0;
    case 'DECR': return Number(await kv('decr', [args[0]])) || 0;
    case 'INCRBY': return Number(await kv('incrby', [args[0], toInt(args[1])])) || 0;
    case 'DECRBY': return Number(await kv('incrby', [args[0], -toInt(args[1])])) || 0;
    case 'INCRBYFLOAT': {
      const n = await kv('incrbyfloat', [args[0], Number(args[1])]);
      return { __double: Number(n) };
    }
    case 'APPEND': return Number(await kv('append', [args[0], args[1] || ''])) || 0;
    case 'STRLEN': return Number(await kv('strlen', [args[0]])) || 0;
    case 'GETRANGE':
    case 'SUBSTR': return asBulkString(await kv('getrange', [args[0], toInt(args[1]), toInt(args[2] != null ? args[2] : -1)]));
    case 'SETRANGE': return Number(await kv('setrange', [args[0], toInt(args[1]), args[2] || ''])) || 0;

    // ---------------- hashes ----------------
    case 'HSET':
    case 'HMSET': {
      if (args.length < 3 || (args.length - 1) % 2 !== 0) return new RespError(`ERR wrong number of arguments for '${cmd.toLowerCase()}' command`);
      const obj = {};
      for (let i = 1; i < args.length; i += 2) obj[args[i]] = args[i + 1];
      const added = Number(await kv('hsetmulti', [args[0], obj])) || 0;
      return cmd === 'HMSET' ? OK_REPLY : added;
    }
    case 'HSETNX': return Number(await kv('hsetnx', [args[0], args[1], args[2]])) || 0;
    case 'HGET': return asBulkString(await kv('hget', [args[0], args[1]]));
    case 'HMGET': return arrStr(await kv('hmget', [args[0], args.slice(1)]));
    case 'HGETALL': {
      const obj = await kv('hgetall', [args[0]]);
      const out = {};
      for (const [k, v] of Object.entries(obj || {})) out[k] = asBulkString(v);
      return { __map: out };
    }
    case 'HDEL': return Number(await kv('hdel', [args[0], args.slice(1)])) || 0;
    case 'HEXISTS': return Number(await kv('hexists', [args[0], args[1]])) || 0;
    case 'HLEN': return Number(await kv('hlen', [args[0]])) || 0;
    case 'HKEYS': return arrStr(await kv('hkeys', [args[0]]));
    case 'HVALS': return arrStr(await kv('hvals', [args[0]]));
    case 'HINCRBY': return Number(await kv('hincrby', [args[0], args[1], toInt(args[2])])) || 0;
    case 'HINCRBYFLOAT': return { __double: Number(await kv('hincrbyfloat', [args[0], args[1], Number(args[2])])) };
    case 'HRANDFIELD': {
      const r = await kv('hrandfield', [args[0], args[1] != null ? toInt(args[1]) : undefined]);
      return Array.isArray(r) ? arrStr(r) : asBulkString(r);
    }
    case 'HSCAN': {
      const obj = await kv('hgetall', [args[0]]);
      const flat = [];
      for (const [k, v] of Object.entries(obj || {})) { flat.push(k); flat.push(asBulkString(v)); }
      return ['0', flat];
    }

    // ---------------- lists ----------------
    case 'LPUSH':
    case 'RPUSH':
    case 'LPUSHX':
    case 'RPUSHX': {
      const op = cmd.startsWith('L') ? 'lpush' : 'rpush';
      if (cmd.endsWith('X')) {
        const t = await kv('type', [args[0]]);
        if (t === 'none') return 0;
      }
      return Number(await kv(op, [args[0], args.slice(1)])) || 0;
    }
    case 'LPOP':
    case 'RPOP': {
      const op = cmd === 'LPOP' ? 'lpop' : 'rpop';
      const count = args[1] != null ? toInt(args[1]) : undefined;
      const r = await kv(op, [args[0], count]);
      return Array.isArray(r) ? arrStr(r) : asBulkString(r);
    }
    case 'LLEN': return Number(await kv('llen', [args[0]])) || 0;
    case 'LRANGE': return arrStr(await kv('lrange', [args[0], toInt(args[1]), args[2] != null ? toInt(args[2]) : -1]));
    case 'LINDEX': return asBulkString(await kv('lindex', [args[0], toInt(args[1])]));
    case 'LSET':
      await kv('lset', [args[0], toInt(args[1]), args[2]]);
      return OK_REPLY;
    case 'LREM': return Number(await kv('lrem', [args[0], toInt(args[1]), args[2]])) || 0;
    case 'LTRIM':
      await kv('ltrim', [args[0], toInt(args[1]), args[2] != null ? toInt(args[2]) : -1]);
      return OK_REPLY;
    case 'LINSERT': return Number(await kv('linsert', [args[0], args[1], args[2], args[3]])) || 0;
    case 'RPOPLPUSH': return asBulkString(await kv('rpoplpush', [args[0], args[1]]));
    case 'LMOVE': return asBulkString(await kv('lmove', [args[0], args[1], args[2], args[3]]));
    case 'LPOS': {
      const opts = {};
      for (let i = 2; i < args.length; i++) {
        const o = String(args[i]).toUpperCase();
        if (o === 'RANK' && args[i + 1] != null) opts.rank = toInt(args[++i]);
        else if (o === 'COUNT' && args[i + 1] != null) opts.count = toInt(args[++i]);
      }
      const r = await kv('lpos', [args[0], args[1], opts]);
      return Array.isArray(r) ? r : r;
    }

    // ---------------- sets ----------------
    case 'SADD': return Number(await kv('sadd', [args[0], args.slice(1)])) || 0;
    case 'SREM': return Number(await kv('srem', [args[0], args.slice(1)])) || 0;
    case 'SMEMBERS': return { __set: arrStr(await kv('smembers', [args[0]])) };
    case 'SCARD': return Number(await kv('scard', [args[0]])) || 0;
    case 'SISMEMBER': return Number(await kv('sismember', [args[0], args[1]])) || 0;
    case 'SMISMEMBER': return (await kv('smismember', [args[0], args.slice(1)])).map((x) => Number(x) || 0);
    case 'SPOP': {
      const count = args[1] != null ? toInt(args[1]) : undefined;
      const r = await kv('spop', [args[0], count]);
      return Array.isArray(r) ? arrStr(r) : asBulkString(r);
    }
    case 'SRANDMEMBER': {
      const count = args[1] != null ? toInt(args[1]) : undefined;
      const r = await kv('srandmember', [args[0], count]);
      return Array.isArray(r) ? arrStr(r) : asBulkString(r);
    }
    case 'SINTER': return { __set: arrStr(await kv('sinter', [args])) };
    case 'SUNION': return { __set: arrStr(await kv('sunion', [args])) };
    case 'SDIFF': return { __set: arrStr(await kv('sdiff', [args])) };
    case 'SINTERSTORE': return Number(await kv('sinterstore', [args[0], args.slice(1)])) || 0;
    case 'SUNIONSTORE': return Number(await kv('sunionstore', [args[0], args.slice(1)])) || 0;
    case 'SDIFFSTORE': return Number(await kv('sdiffstore', [args[0], args.slice(1)])) || 0;
    case 'SMOVE': return Number(await kv('smove', [args[0], args[1], args[2]])) || 0;
    case 'SSCAN': return ['0', arrStr(await kv('smembers', [args[0]]))];

    // ---------------- sorted sets ----------------
    case 'ZADD': {
      let i = 1;
      let incr = false;
      const flags = { nx: false, xx: false, gt: false, lt: false, ch: false };
      while (i < args.length) {
        const o = String(args[i]).toUpperCase();
        if (o === 'NX') flags.nx = true;
        else if (o === 'XX') flags.xx = true;
        else if (o === 'GT') flags.gt = true;
        else if (o === 'LT') flags.lt = true;
        else if (o === 'CH') flags.ch = true;
        else if (o === 'INCR') incr = true;
        else break;
        i++;
      }
      const rest = args.slice(i);
      if ((rest.length % 2 !== 0) || rest.length === 0 || (incr && rest.length !== 2)) {
        return new RespError("ERR syntax error");
      }
      const pairs = [];
      for (let j = 0; j < rest.length; j += 2) {
        const score = toFloat(rest[j]);
        if (score === null) return new RespError('ERR value is not a valid float');
        pairs.push({ score, member: rest[j + 1] });
      }
      if (incr) {
        const key = args[0];
        const cur = await kv('zscore', [key, pairs[0].member]);
        if (flags.nx && cur !== null) return null;
        if (flags.xx && cur === null) return null;
        const next = (cur === null ? 0 : Number(cur)) + pairs[0].score;
        if (flags.gt && cur !== null && next <= Number(cur)) return null;
        if (flags.lt && cur !== null && next >= Number(cur)) return null;
        await kv('zadd', [key, [{ score: next, member: pairs[0].member }]]);
        return { __double: next };
      }
      if (flags.nx || flags.xx) {
        const filtered = [];
        for (const p of pairs) {
          const cur = await kv('zscore', [args[0], p.member]);
          if (flags.nx && cur !== null) continue;
          if (flags.xx && cur === null) continue;
          filtered.push(p);
        }
        if (filtered.length === 0) return 0;
        return Number(await kv('zadd', [args[0], filtered])) || 0;
      }
      return Number(await kv('zadd', [args[0], pairs])) || 0;
    }
    case 'ZSCORE': {
      const s = await kv('zscore', [args[0], args[1]]);
      return s === null ? null : { __double: Number(s) };
    }
    case 'ZCARD': return Number(await kv('zcard', [args[0]])) || 0;
    case 'ZREM': return Number(await kv('zrem', [args[0], args.slice(1)])) || 0;
    case 'ZINCRBY': {
      const n = await kv('zincrby', [args[0], Number(args[1]), args[2]]);
      return { __double: Number(n) };
    }
    case 'ZRANGE':
    case 'ZREVRANGE': {
      const withScores = args.slice(3).some((a) => String(a).toUpperCase() === 'WITHSCORES');
      const r = await kv('zrange', [args[0], toInt(args[1]), args[2] != null ? toInt(args[2]) : -1, { withScores, reverse: cmd === 'ZREVRANGE' }]);
      return arrStr(r);
    }
    case 'ZRANGEBYSCORE':
    case 'ZREVRANGEBYSCORE': {
      let min = args[1];
      let max = args[2];
      const opts = { withScores: false, reverse: cmd === 'ZREVRANGEBYSCORE' };
      if (cmd === 'ZREVRANGEBYSCORE') { min = args[2]; max = args[1]; }
      for (let i = 3; i < args.length; i++) {
        const o = String(args[i]).toUpperCase();
        if (o === 'WITHSCORES') opts.withScores = true;
        else if (o === 'LIMIT' && args[i + 2] != null) { opts.offset = toInt(args[i + 1]); opts.count = toInt(args[i + 2]); i += 2; }
      }
      return arrStr(await kv('zrangebyscore', [args[0], min, max, opts]));
    }
    case 'ZRANK': {
      const r = await kv('zrank', [args[0], args[1], false]);
      return r === null ? null : Number(r);
    }
    case 'ZREVRANK': {
      const r = await kv('zrank', [args[0], args[1], true]);
      return r === null ? null : Number(r);
    }
    case 'ZCOUNT': return Number(await kv('zcount', [args[0], args[1], args[2]])) || 0;
    case 'ZREMRANGEBYSCORE': return Number(await kv('zremrangebyscore', [args[0], args[1], args[2]])) || 0;
    case 'ZREMRANGEBYRANK': return Number(await kv('zremrangebyrank', [args[0], toInt(args[1]), args[2] != null ? toInt(args[2]) : -1])) || 0;
    case 'ZPOPMIN':
    case 'ZPOPMAX': {
      const count = args[1] != null ? toInt(args[1]) : 1;
      return arrStr(await kv(cmd === 'ZPOPMIN' ? 'zpopmin' : 'zpopmax', [args[0], count]));
    }
    case 'ZSCAN': {
      const key = args[0];
      const flat = await kv('zrange', [key, 0, -1, { withScores: true }]);
      return ['0', arrStr(flat)];
    }

    default:
      return new RespError(`ERR unknown command '${cmd.toLowerCase()}'`);
  }
}

function startRedisServer(engine, opts = {}) {
  const host = opts.host || '0.0.0.0';
  const port = Number(opts.port || opts.redisPort || 6379);
  const serverAuth = opts.auth || process.env.GISTDB_AUTH || '';
  const defaultDb = opts.defaultDb || 'default';

  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    const state = {
      id: (startRedisServer._connId = (startRedisServer._connId || 0) + 1),
      db: defaultDb,
      defaultDb,
      serverAuth,
      authed: !serverAuth,
      proto: 2,
      name: '',
      multi: false,
      queue: [],
      remote: socket.remoteAddress ? `${socket.remoteAddress}:${socket.remotePort}` : '',
      port: 0,
    };

    let chain = Promise.resolve();

    const processCommand = async (parts) => {
      const cmd = String(parts[0] || '').toUpperCase();

      // Authentication gate (Redis allows AUTH / HELLO / QUIT only).
      if (serverAuth && !state.authed) {
        if (cmd === 'AUTH') {
          const pass = parts.length >= 3 ? parts[2] : parts[1];
          if (String(pass == null ? '' : pass) === String(serverAuth)) {
            state.authed = true;
            socket.write(respSimple('OK'));
          } else {
            socket.write(respError('WRONGPASS invalid username-password pair or user is disabled.'));
          }
          return;
        }
        if (cmd === 'HELLO') {
          // Only allow HELLO when it carries valid AUTH credentials.
          let authed = false;
          for (let i = 0; i < parts.length; i++) {
            if (String(parts[i]).toUpperCase() === 'AUTH' && parts[i + 2] != null) {
              if (String(parts[i + 2]) === String(serverAuth)) { authed = true; state.authed = true; }
              break;
            }
          }
          if (!authed) { socket.write(respError('NOAUTH HELLO must be called with the client already authenticated, otherwise the HELLO <proto> AUTH <user> <pass> option can be used to authenticate the client and select the RESP protocol version at the same time')); return; }
          const hello = await handleRedisCommand(engine, state, parts);
          socket.write(renderReply(hello, 'HELLO', state));
          return;
        }
        if (cmd === 'QUIT') { socket.write(respSimple('OK')); try { socket.end(); } catch (_) {} return; }
        socket.write(respError('NOAUTH Authentication required.'));
        return;
      }

      // MULTI queueing: reply QUEUED without executing.
      if (state.multi && !['MULTI', 'EXEC', 'DISCARD', 'WATCH', 'UNWATCH', 'QUIT', 'RESET'].includes(cmd)) {
        state.queue.push(parts);
        socket.write(respSimple('QUEUED'));
        return;
      }

      let result;
      try {
        result = await handleRedisCommand(engine, state, parts);
      } catch (err) {
        socket.write(toRespError(err));
        return;
      }
      if (result && result.__quit) {
        socket.write(renderReply(result.reply !== undefined ? result.reply : OK_REPLY, cmd, state));
        try { socket.end(); } catch (_) {}
        return;
      }
      socket.write(renderReply(result, cmd, state));
    };

    const parser = new RespParser((parts) => {
      chain = chain.then(() => processCommand(parts)).catch((err) => {
        try { socket.write(toRespError(err)); } catch (_) {}
      });
    });

    socket.on('data', (chunk) => {
      try { parser.feed(chunk); } catch (_) {
        try { socket.write(respError('ERR protocol error')); } catch (_) {}
      }
    });
    socket.on('error', () => {});
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({ server, host: addr.address, port: addr.port, url: `redis://${addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address}:${addr.port}` });
    });
  });
}

module.exports = { startRedisServer, encodeResp: (v, proto = 2) => renderReply(v, '', { proto }), RespError };
