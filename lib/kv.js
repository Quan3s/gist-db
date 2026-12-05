'use strict';

const { nowIso, deepClone } = require('./utils');

const DEFAULT_FILE = 'kv.json';

function isExpired(entry) {
  return entry && entry.expireAt && Date.now() > entry.expireAt;
}

function cleanExpired(state) {
  if (!state || !state.data) return;
  for (const [k, v] of Object.entries(state.data)) {
    if (isExpired(v)) delete state.data[k];
  }
}

class GistKV {
  /**
   * @param {import('./client').GistClient} client
   * @param {object} opts
   * @param {string} opts.name - logical gist/db name in local index
   * @param {string} [opts.file='kv.json'] - filename inside gist
   * @param {boolean} [opts.public=false] - gist visibility on create
   * @param {string} [opts.description]
   * @param {boolean} [opts.autoCreate=true]
   */
  constructor(client, opts = {}) {
    if (!client) throw new Error('GistClient is required');
    if (!opts.name) throw new Error('opts.name is required');
    this.client = client;
    this.name = opts.name;
    this.file = opts.file || DEFAULT_FILE;
    this.isPublic = !!opts.public;
    this.description = opts.description || `gist-db kv:${opts.name}`;
    this.autoCreate = opts.autoCreate !== false;
    this.state = null;
    this._loaded = false;
  }

  _emptyState() {
    return { v: 1, type: 'kv', data: {}, meta: { createdAt: nowIso(), updatedAt: nowIso() } };
  }

  async init() {
    const hadRecord = !!this.client.getGistRecord(this.name);
    await this.client.ensureGist(this.name, { [this.file]: JSON.stringify(this._emptyState(), null, 2) }, {
      description: this.description,
      isPublic: this.isPublic,
    });
    if (!hadRecord) {
      // Just created: raw content may not be available yet (404 for a moment).
      // Start from the empty state instead of racing the CDN.
      this.state = this._emptyState();
      this._loaded = true;
      return this;
    }
    await this.refresh();
    return this;
  }

  async refresh() {
    try {
      const data = await this.client.readJSON(this.name, this.file);
      this.state = data && data.type === 'kv' ? data : this._emptyState();
      if (!this.state.data) this.state.data = {};
    } catch (e) {
      if (this.autoCreate && String(e.message || '').includes('not found')) {
        await this.client.ensureGist(this.name, { [this.file]: JSON.stringify(this._emptyState(), null, 2) }, {
          description: this.description,
          isPublic: this.isPublic,
        });
        this.state = this._emptyState();
      } else if (e.status === 404) {
        // raw not found yet, maybe just created; start empty
        this.state = this._emptyState();
      } else {
        throw e;
      }
    }
    cleanExpired(this.state);
    this._loaded = true;
    return this.state;
  }

  async _ensureLoaded() {
    if (!this._loaded) await this.init();
  }

  async _persist() {
    this.state.meta = this.state.meta || {};
    this.state.meta.updatedAt = nowIso();
    cleanExpired(this.state);
    const content = JSON.stringify(this.state, null, 2);
    await this.client.writeFile(this.name, this.file, content);
  }

  _liveEntry(key) {
    const e = this.state.data[key];
    if (!e) return null;
    if (isExpired(e)) {
      delete this.state.data[key];
      return null;
    }
    return e;
  }

  // --- String / basic ---
  async set(key, value, opts = {}) {
    await this._ensureLoaded();
    const prev = this._liveEntry(key);
    const entry = { value: deepClone(value), type: typeof value === 'number' ? 'number' : (typeof value === 'string' ? 'string' : 'json'), expireAt: null };
    if (opts.nx && prev) return false;
    if (opts.xx && !prev) return false;
    if (opts.keepttl && prev) entry.expireAt = prev.expireAt || null;
    if (opts.ex != null) entry.expireAt = Date.now() + Number(opts.ex) * 1000;
    if (opts.px != null) entry.expireAt = Date.now() + Number(opts.px);
    if (opts.exat != null) entry.expireAt = Number(opts.exat) * 1000;
    if (opts.pxat != null) entry.expireAt = Number(opts.pxat);
    this.state.data[key] = entry;
    await this._persist();
    return opts.nx || opts.xx ? true : 'OK';
  }

  async get(key) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return null;
    return deepClone(e.value);
  }

  async del(...keys) {
    await this._ensureLoaded();
    let n = 0;
    for (const k of keys.flat()) {
      if (this.state.data[k] && !isExpired(this.state.data[k])) n++;
      if (this.state.data[k]) delete this.state.data[k];
    }
    await this._persist();
    return n;
  }

  async exists(...keys) {
    await this._ensureLoaded();
    let n = 0;
    for (const k of keys.flat()) if (this._liveEntry(k)) n++;
    return n;
  }

  async type(key) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    return e ? e.type : 'none';
  }

  async keys(pattern = '*') {
    await this._ensureLoaded();
    cleanExpired(this.state);
    const re = new RegExp('^' + String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
    return Object.keys(this.state.data).filter((k) => re.test(k)).sort();
  }

  async mget(...keys) {
    await this._ensureLoaded();
    return keys.flat().map((k) => {
      const e = this._liveEntry(k);
      return e ? deepClone(e.value) : null;
    });
  }

  async mset(obj) {
    await this._ensureLoaded();
    for (const [k, v] of Object.entries(obj)) {
      this.state.data[k] = { value: deepClone(v), type: typeof v === 'number' ? 'number' : (typeof v === 'string' ? 'string' : 'json'), expireAt: null };
    }
    await this._persist();
    return 'OK';
  }

  async incr(key) { return this.incrby(key, 1); }
  async decr(key) { return this.incrby(key, -1); }
  async incrby(key, delta) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    let val = e ? Number(e.value) : 0;
    if (!Number.isFinite(val)) throw new Error(`value for key "${key}" is not a number`);
    val += Number(delta);
    this.state.data[key] = { value: val, type: 'number', expireAt: e ? e.expireAt : null };
    await this._persist();
    return val;
  }

  async append(key, str) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    const prev = e ? String(e.value) : '';
    const next = prev + String(str);
    this.state.data[key] = { value: next, type: 'string', expireAt: e ? e.expireAt : null };
    await this._persist();
    return next.length;
  }

  async strlen(key) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    return e ? String(e.value).length : 0;
  }

  // --- Hash ---
  _ensureHash(key) {
    const e = this._liveEntry(key);
    if (!e) return { value: {}, type: 'hash', expireAt: null, isNew: true };
    if (e.type !== 'hash' || typeof e.value !== 'object' || Array.isArray(e.value)) {
      throw new Error(`WRONGTYPE: key "${key}" is not a hash`);
    }
    return e;
  }

  async hset(key, field, value) {
    await this._ensureLoaded();
    let e = this._ensureHash(key);
    if (e.isNew) { delete e.isNew; this.state.data[key] = e; }
    const isNewField = !(field in e.value);
    e.value[field] = deepClone(value);
    await this._persist();
    return isNewField ? 1 : 0;
  }

  async hget(key, field) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return null;
    if (e.type !== 'hash') throw new Error(`WRONGTYPE: key "${key}" is not a hash`);
    return field in e.value ? deepClone(e.value[field]) : null;
  }

  async hgetall(key) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return {};
    if (e.type !== 'hash') throw new Error(`WRONGTYPE: key "${key}" is not a hash`);
    return deepClone(e.value);
  }

  async hdel(key, ...fields) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 0;
    if (e.type !== 'hash') throw new Error(`WRONGTYPE: key "${key}" is not a hash`);
    let n = 0;
    for (const f of fields.flat()) { if (f in e.value) { delete e.value[f]; n++; } }
    await this._persist();
    return n;
  }

  async hexists(key, field) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 0;
    if (e.type !== 'hash') throw new Error(`WRONGTYPE: key "${key}" is not a hash`);
    return field in e.value ? 1 : 0;
  }

  async hkeys(key) {
    const obj = await this.hgetall(key);
    return Object.keys(obj);
  }

  async hvals(key) {
    const obj = await this.hgetall(key);
    return Object.values(obj);
  }

  // --- List ---
  _ensureList(key) {
    const e = this._liveEntry(key);
    if (!e) return { value: [], type: 'list', expireAt: null, isNew: true };
    if (e.type !== 'list' || !Array.isArray(e.value)) throw new Error(`WRONGTYPE: key "${key}" is not a list`);
    return e;
  }

  async lpush(key, ...values) {
    await this._ensureLoaded();
    let e = this._ensureList(key);
    if (e.isNew) { delete e.isNew; this.state.data[key] = e; }
    for (const v of values.flat()) e.value.unshift(deepClone(v));
    await this._persist();
    return e.value.length;
  }

  async rpush(key, ...values) {
    await this._ensureLoaded();
    let e = this._ensureList(key);
    if (e.isNew) { delete e.isNew; this.state.data[key] = e; }
    for (const v of values.flat()) e.value.push(deepClone(v));
    await this._persist();
    return e.value.length;
  }

  async lrange(key, start = 0, stop = -1) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return [];
    if (e.type !== 'list') throw new Error(`WRONGTYPE: key "${key}" is not a list`);
    const arr = e.value;
    const s = start < 0 ? Math.max(arr.length + start, 0) : start;
    const end = stop < 0 ? arr.length + stop : stop;
    return deepClone(arr.slice(s, end + 1));
  }

  async llen(key) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 0;
    if (e.type !== 'list') throw new Error(`WRONGTYPE: key "${key}" is not a list`);
    return e.value.length;
  }

  // --- Set ---
  _ensureSet(key) {
    const e = this._liveEntry(key);
    if (!e) return { value: [], type: 'set', expireAt: null, isNew: true };
    if (e.type !== 'set' || !Array.isArray(e.value)) throw new Error(`WRONGTYPE: key "${key}" is not a set`);
    return e;
  }

  async sadd(key, ...members) {
    await this._ensureLoaded();
    let e = this._ensureSet(key);
    if (e.isNew) { delete e.isNew; this.state.data[key] = e; }
    let added = 0;
    for (const m of members.flat()) {
      const s = JSON.stringify(m);
      if (!e.value.some((x) => JSON.stringify(x) === s)) { e.value.push(deepClone(m)); added++; }
    }
    await this._persist();
    return added;
  }

  async smembers(key) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return [];
    if (e.type !== 'set') throw new Error(`WRONGTYPE: key "${key}" is not a set`);
    return deepClone(e.value);
  }

  async srem(key, ...members) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 0;
    if (e.type !== 'set') throw new Error(`WRONGTYPE: key "${key}" is not a set`);
    let removed = 0;
    for (const m of members.flat()) {
      const s = JSON.stringify(m);
      const idx = e.value.findIndex((x) => JSON.stringify(x) === s);
      if (idx >= 0) { e.value.splice(idx, 1); removed++; }
    }
    await this._persist();
    return removed;
  }

  // --- Extended string ops ---
  async getset(key, value) {
    const old = await this.get(key);
    await this.set(key, value);
    return old;
  }

  async getdel(key) {
    const old = await this.get(key);
    if (old !== null) await this.del(key);
    return old;
  }

  async getex(key, opts = {}) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return null;
    if (opts.persist) e.expireAt = null;
    else if (opts.ex != null) e.expireAt = Date.now() + Number(opts.ex) * 1000;
    else if (opts.px != null) e.expireAt = Date.now() + Number(opts.px);
    else if (opts.exat != null) e.expireAt = Number(opts.exat) * 1000;
    else if (opts.pxat != null) e.expireAt = Number(opts.pxat);
    if (opts.persist || opts.ex != null || opts.px != null || opts.exat != null || opts.pxat != null) {
      await this._persist();
    }
    return deepClone(e.value);
  }

  async setnx(key, value) {
    return this.set(key, value, { nx: true });
  }

  async setex(key, seconds, value) {
    return this.set(key, value, { ex: seconds });
  }

  async psetex(key, ms, value) {
    return this.set(key, value, { px: ms });
  }

  async msetnx(obj) {
    await this._ensureLoaded();
    for (const k of Object.keys(obj)) if (this._liveEntry(k)) return 0;
    await this.mset(obj);
    return 1;
  }

  async incrbyfloat(key, delta) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    let val = e ? Number(e.value) : 0;
    if (!Number.isFinite(val)) throw new Error(`value for key "${key}" is not a number`);
    val += Number(delta);
    this.state.data[key] = { value: val, type: 'number', expireAt: e ? e.expireAt : null };
    await this._persist();
    return val;
  }

  async getrange(key, start, end) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return '';
    const s = String(e.value);
    let a = Number(start) || 0;
    let b = Number(end);
    if (a < 0) a = Math.max(s.length + a, 0);
    if (b < 0) b = s.length + b;
    if (Number.isNaN(b)) b = s.length - 1;
    if (b < 0 || a >= s.length || a > b) return '';
    return s.slice(a, b + 1);
  }

  async setrange(key, offset, value) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    const prev = e ? String(e.value) : '';
    const off = Math.max(0, Number(offset) || 0);
    const v = String(value == null ? '' : value);
    let next;
    if (off > prev.length) next = prev + '\u0000'.repeat(off - prev.length) + v;
    else next = prev.slice(0, off) + v + prev.slice(off + v.length);
    this.state.data[key] = { value: next, type: 'string', expireAt: e ? e.expireAt : null };
    await this._persist();
    return next.length;
  }

  async substr(key, start, end) {
    return this.getrange(key, start, end);
  }

  // --- Key ops ---
  async rename(src, dst) {
    await this._ensureLoaded();
    const e = this._liveEntry(src);
    if (!e) throw new Error('ERR no such key');
    this.state.data[dst] = e;
    delete this.state.data[src];
    await this._persist();
    return 'OK';
  }

  async renamenx(src, dst) {
    await this._ensureLoaded();
    const e = this._liveEntry(src);
    if (!e) throw new Error('ERR no such key');
    if (this._liveEntry(dst)) return 0;
    this.state.data[dst] = e;
    delete this.state.data[src];
    await this._persist();
    return 1;
  }

  async copy(src, dst, opts = {}) {
    await this._ensureLoaded();
    const e = this._liveEntry(src);
    if (!e) return 0;
    if (this._liveEntry(dst) && !opts.replace) return 0;
    this.state.data[dst] = deepClone(e);
    await this._persist();
    return 1;
  }

  async randomkey() {
    await this._ensureLoaded();
    cleanExpired(this.state);
    const keys = Object.keys(this.state.data);
    if (keys.length === 0) return null;
    return keys[Math.floor(Math.random() * keys.length)];
  }

  async touch(...keys) {
    return this.exists(...keys);
  }

  // --- List extras ---
  async lpop(key, count) {
    return this._listPop(key, 'left', count);
  }

  async rpop(key, count) {
    return this._listPop(key, 'right', count);
  }

  async _listPop(key, side, count) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return count === undefined ? null : [];
    if (e.type !== 'list') throw new Error(`WRONGTYPE: key "${key}" is not a list`);
    if (count === undefined) {
      const v = side === 'left' ? e.value.shift() : e.value.pop();
      await this._persist();
      return v === undefined ? null : v;
    }
    const n = Math.max(0, Number(count) || 0);
    const out = side === 'left' ? e.value.splice(0, n) : e.value.splice(Math.max(0, e.value.length - n), n).reverse();
    await this._persist();
    return out;
  }

  async lindex(key, index) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return null;
    if (e.type !== 'list') throw new Error(`WRONGTYPE: key "${key}" is not a list`);
    let i = Number(index) || 0;
    if (i < 0) i = e.value.length + i;
    return i >= 0 && i < e.value.length ? deepClone(e.value[i]) : null;
  }

  async lset(key, index, value) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) throw new Error('ERR no such key');
    if (e.type !== 'list') throw new Error(`WRONGTYPE: key "${key}" is not a list`);
    let i = Number(index) || 0;
    if (i < 0) i = e.value.length + i;
    if (i < 0 || i >= e.value.length) throw new Error('ERR index out of range');
    e.value[i] = deepClone(value);
    await this._persist();
    return 'OK';
  }

  async lrem(key, count, value) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 0;
    if (e.type !== 'list') throw new Error(`WRONGTYPE: key "${key}" is not a list`);
    const n = Number(count) || 0;
    const target = JSON.stringify(value);
    let removed = 0;
    if (n >= 0) {
      for (let i = 0; i < e.value.length && (n === 0 || removed < n);) {
        if (JSON.stringify(e.value[i]) === target) { e.value.splice(i, 1); removed++; }
        else i++;
      }
    } else {
      for (let i = e.value.length - 1; i >= 0 && removed < -n; i--) {
        if (JSON.stringify(e.value[i]) === target) { e.value.splice(i, 1); removed++; }
      }
    }
    await this._persist();
    return removed;
  }

  async ltrim(key, start, stop) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 'OK';
    if (e.type !== 'list') throw new Error(`WRONGTYPE: key "${key}" is not a list`);
    const len = e.value.length;
    let a = Number(start) || 0;
    let b = Number(stop);
    if (a < 0) a = Math.max(len + a, 0);
    if (b < 0) b = len + b;
    if (Number.isNaN(b)) b = len - 1;
    e.value = a > b || a >= len ? [] : e.value.slice(a, b + 1);
    await this._persist();
    return 'OK';
  }

  async linsert(key, where, pivot, value) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 0;
    if (e.type !== 'list') throw new Error(`WRONGTYPE: key "${key}" is not a list`);
    const idx = e.value.findIndex((v) => JSON.stringify(v) === JSON.stringify(pivot));
    if (idx < 0) return -1;
    const at = String(where).toUpperCase() === 'BEFORE' ? idx : idx + 1;
    e.value.splice(at, 0, deepClone(value));
    await this._persist();
    return e.value.length;
  }

  async rpoplpush(src, dst) {
    return this.lmove(src, dst, 'RIGHT', 'LEFT');
  }

  async lmove(src, dst, from, to) {
    await this._ensureLoaded();
    const e = this._liveEntry(src);
    if (!e) return null;
    if (e.type !== 'list') throw new Error(`WRONGTYPE: key "${src}" is not a list`);
    const v = String(from).toUpperCase() === 'LEFT' ? e.value.shift() : e.value.pop();
    if (v === undefined) return null;
    let d = this._liveEntry(dst);
    if (!d) { d = { value: [], type: 'list', expireAt: null }; this.state.data[dst] = d; }
    if (d.type !== 'list') throw new Error(`WRONGTYPE: key "${dst}" is not a list`);
    if (String(to).toUpperCase() === 'LEFT') d.value.unshift(v); else d.value.push(v);
    await this._persist();
    return v;
  }

  async lpos(key, value, opts = {}) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return opts.count ? [] : null;
    if (e.type !== 'list') throw new Error(`WRONGTYPE: key "${key}" is not a list`);
    const target = JSON.stringify(value);
    const rank = Number(opts.rank) || 1;
    const matches = [];
    if (rank >= 0) {
      let seen = 0;
      for (let i = 0; i < e.value.length; i++) {
        if (JSON.stringify(e.value[i]) === target) {
          seen++;
          if (seen >= rank) matches.push(i);
        }
      }
    } else {
      let seen = 0;
      for (let i = e.value.length - 1; i >= 0; i--) {
        if (JSON.stringify(e.value[i]) === target) {
          seen++;
          if (seen >= -rank) matches.push(i);
        }
      }
    }
    if (opts.count) return matches.slice(0, Number(opts.count));
    return matches.length ? matches[0] : null;
  }

  // --- Hash extras ---
  async hmget(key, fields) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return fields.map(() => null);
    if (e.type !== 'hash') throw new Error(`WRONGTYPE: key "${key}" is not a hash`);
    return fields.map((f) => (f in e.value ? deepClone(e.value[f]) : null));
  }

  async hsetmulti(key, obj) {
    await this._ensureLoaded();
    let e = this._ensureHash(key);
    if (e.isNew) { delete e.isNew; this.state.data[key] = e; }
    let added = 0;
    for (const [f, v] of Object.entries(obj)) {
      if (!(f in e.value)) added++;
      e.value[f] = deepClone(v);
    }
    await this._persist();
    return added;
  }

  async hsetnx(key, field, value) {
    await this._ensureLoaded();
    let e = this._ensureHash(key);
    if (e.isNew) { delete e.isNew; this.state.data[key] = e; }
    if (field in e.value) return 0;
    e.value[field] = deepClone(value);
    await this._persist();
    return 1;
  }

  async hincrby(key, field, delta) {
    await this._ensureLoaded();
    let e = this._ensureHash(key);
    if (e.isNew) { delete e.isNew; this.state.data[key] = e; }
    const prev = field in e.value ? Number(e.value[field]) : 0;
    if (!Number.isFinite(prev)) throw new Error('ERR hash value is not an integer');
    const val = prev + Number(delta);
    e.value[field] = val;
    await this._persist();
    return val;
  }

  async hincrbyfloat(key, field, delta) {
    return this.hincrby(key, field, delta);
  }

  async hlen(key) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 0;
    if (e.type !== 'hash') throw new Error(`WRONGTYPE: key "${key}" is not a hash`);
    return Object.keys(e.value).length;
  }

  async hrandfield(key, count) {
    const obj = await this.hgetall(key);
    const fields = Object.keys(obj);
    if (count === undefined) return fields.length ? fields[Math.floor(Math.random() * fields.length)] : null;
    const n = Math.abs(Number(count) || 0);
    if (fields.length === 0) return [];
    if (Number(count) < 0) {
      const out = [];
      for (let i = 0; i < n; i++) out.push(fields[Math.floor(Math.random() * fields.length)]);
      return out;
    }
    const shuffled = fields.slice().sort(() => Math.random() - 0.5);
    return shuffled.slice(0, n);
  }

  // --- Set extras ---
  async scard(key) {
    const m = await this.smembers(key);
    return m.length;
  }

  async sismember(key, member) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 0;
    if (e.type !== 'set') throw new Error(`WRONGTYPE: key "${key}" is not a set`);
    const s = JSON.stringify(member);
    return e.value.some((x) => JSON.stringify(x) === s) ? 1 : 0;
  }

  async smismember(key, members) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return members.map(() => 0);
    if (e.type !== 'set') throw new Error(`WRONGTYPE: key "${key}" is not a set`);
    return members.map((m) => (e.value.some((x) => JSON.stringify(x) === JSON.stringify(m)) ? 1 : 0));
  }

  async spop(key, count) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return count === undefined ? null : [];
    if (e.type !== 'set') throw new Error(`WRONGTYPE: key "${key}" is not a set`);
    if (count === undefined) {
      if (e.value.length === 0) return null;
      const i = Math.floor(Math.random() * e.value.length);
      const v = e.value.splice(i, 1)[0];
      await this._persist();
      return v;
    }
    const n = Math.max(0, Number(count) || 0);
    const out = [];
    while (out.length < n && e.value.length > 0) {
      out.push(e.value.splice(Math.floor(Math.random() * e.value.length), 1)[0]);
    }
    await this._persist();
    return out;
  }

  async srandmember(key, count) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return count === undefined ? null : [];
    if (e.type !== 'set') throw new Error(`WRONGTYPE: key "${key}" is not a set`);
    if (e.value.length === 0) return count === undefined ? null : [];
    if (count === undefined) return e.value[Math.floor(Math.random() * e.value.length)];
    const n = Math.abs(Number(count) || 0);
    if (Number(count) < 0) {
      const out = [];
      for (let i = 0; i < n; i++) out.push(e.value[Math.floor(Math.random() * e.value.length)]);
      return out;
    }
    return e.value.slice().sort(() => Math.random() - 0.5).slice(0, n);
  }

  async _setOp(keys, kind) {
    const sets = [];
    for (const k of keys) sets.push(await this.smembers(k));
    if (sets.length === 0) return [];
    const sig = (v) => JSON.stringify(v);
    if (kind === 'inter') return sets[0].filter((v) => sets.every((s) => s.some((x) => sig(x) === sig(v))));
    if (kind === 'union') {
      const seen = new Set(); const out = [];
      for (const s of sets) for (const v of s) if (!seen.has(sig(v))) { seen.add(sig(v)); out.push(v); }
      return out;
    }
    return sets[0].filter((v) => !sets.slice(1).some((s) => s.some((x) => sig(x) === sig(v))));
  }

  async sinter(...keys) { return this._setOp(keys.flat(), 'inter'); }
  async sunion(...keys) { return this._setOp(keys.flat(), 'union'); }
  async sdiff(...keys) { return this._setOp(keys.flat(), 'diff'); }

  async _setOpStore(dst, keys, kind) {
    const members = await this._setOp(keys, kind);
    await this._ensureLoaded();
    this.state.data[dst] = { value: deepClone(members), type: 'set', expireAt: null };
    await this._persist();
    return members.length;
  }

  async sinterstore(dst, ...keys) { return this._setOpStore(dst, keys.flat(), 'inter'); }
  async sunionstore(dst, ...keys) { return this._setOpStore(dst, keys.flat(), 'union'); }
  async sdiffstore(dst, ...keys) { return this._setOpStore(dst, keys.flat(), 'diff'); }

  async smove(src, dst, member) {
    await this._ensureLoaded();
    const e = this._liveEntry(src);
    if (!e) return 0;
    if (e.type !== 'set') throw new Error(`WRONGTYPE: key "${src}" is not a set`);
    const s = JSON.stringify(member);
    const idx = e.value.findIndex((x) => JSON.stringify(x) === s);
    if (idx < 0) return 0;
    e.value.splice(idx, 1);
    let d = this._liveEntry(dst);
    if (!d) { d = { value: [], type: 'set', expireAt: null }; this.state.data[dst] = d; }
    if (d.type !== 'set') throw new Error(`WRONGTYPE: key "${dst}" is not a set`);
    if (!d.value.some((x) => JSON.stringify(x) === s)) d.value.push(deepClone(member));
    await this._persist();
    return 1;
  }

  // --- Sorted set ---
  _zset(key) {
    const e = this._liveEntry(key);
    if (!e) return null;
    if (e.type !== 'zset' || !Array.isArray(e.value)) throw new Error(`WRONGTYPE: key "${key}" is not a sorted set`);
    return e;
  }

  _sortZset(e) {
    e.value.sort((a, b) => (a.score - b.score) || (a.member < b.member ? -1 : a.member > b.member ? 1 : 0));
  }

  async zadd(key, entries) {
    await this._ensureLoaded();
    let e = this._zset(key);
    if (!e) { e = { value: [], type: 'zset', expireAt: null }; this.state.data[key] = e; }
    let added = 0;
    for (const entry of entries) {
      const member = String(entry.member);
      const score = Number(entry.score);
      if (Number.isNaN(score)) throw new Error('ERR value is not a valid float');
      const idx = e.value.findIndex((x) => x.member === member);
      if (idx >= 0) e.value[idx].score = score;
      else { e.value.push({ member, score }); added++; }
    }
    this._sortZset(e);
    await this._persist();
    return added;
  }

  async zscore(key, member) {
    await this._ensureLoaded();
    const e = this._zset(key);
    if (!e) return null;
    const it = e.value.find((x) => x.member === String(member));
    return it ? it.score : null;
  }

  async zcard(key) {
    await this._ensureLoaded();
    const e = this._zset(key);
    return e ? e.value.length : 0;
  }

  async zrem(key, members) {
    await this._ensureLoaded();
    const e = this._zset(key);
    if (!e) return 0;
    const set = new Set(members.map(String));
    const before = e.value.length;
    e.value = e.value.filter((x) => !set.has(x.member));
    await this._persist();
    return before - e.value.length;
  }

  async zincrby(key, delta, member) {
    await this._ensureLoaded();
    let e = this._zset(key);
    if (!e) { e = { value: [], type: 'zset', expireAt: null }; this.state.data[key] = e; }
    const m = String(member);
    const it = e.value.find((x) => x.member === m);
    const score = (it ? it.score : 0) + Number(delta);
    if (Number.isNaN(score)) throw new Error('ERR value is not a valid float');
    if (it) it.score = score;
    else e.value.push({ member: m, score });
    this._sortZset(e);
    await this._persist();
    return score;
  }

  async zrank(key, member, reverse = false) {
    await this._ensureLoaded();
    const e = this._zset(key);
    if (!e) return null;
    const list = reverse ? e.value.slice().reverse() : e.value;
    const idx = list.findIndex((x) => x.member === String(member));
    return idx < 0 ? null : idx;
  }

  _scoreBound(v, isMin) {
    const s = String(v).trim();
    const excl = s.startsWith('(');
    const body = excl ? s.slice(1) : s;
    let n;
    if (/^[+-]?inf$/i.test(body)) n = body.toLowerCase().startsWith('-') ? -Infinity : Infinity;
    else n = Number(body);
    if (Number.isNaN(n)) throw new Error('ERR min or max is not a float');
    return { value: n, exclusive: excl, isMin };
  }

  _scoreInRange(score, min, max) {
    const aboveMin = min.exclusive ? score > min.value : score >= min.value;
    const belowMax = max.exclusive ? score < max.value : score <= max.value;
    return aboveMin && belowMax;
  }

  async zcount(key, min, max) {
    await this._ensureLoaded();
    const e = this._zset(key);
    if (!e) return 0;
    const lo = this._scoreBound(min, true);
    const hi = this._scoreBound(max, false);
    return e.value.filter((x) => this._scoreInRange(x.score, lo, hi)).length;
  }

  _rangeSlice(arr, start, stop) {
    const len = arr.length;
    let a = Number(start) || 0;
    let b = Number(stop);
    if (a < 0) a = Math.max(len + a, 0);
    if (b < 0) b = len + b;
    if (Number.isNaN(b)) b = len - 1;
    if (a > b || a >= len) return [];
    return arr.slice(a, b + 1);
  }

  async zrange(key, start, stop, opts = {}) {
    await this._ensureLoaded();
    const e = this._zset(key);
    if (!e) return [];
    const base = opts.reverse ? e.value.slice().reverse() : e.value;
    const slice = this._rangeSlice(base, start, stop);
    if (opts.withScores) {
      const out = [];
      for (const it of slice) { out.push(it.member); out.push(String(it.score)); }
      return out;
    }
    return slice.map((it) => it.member);
  }

  async zrangebyscore(key, min, max, opts = {}) {
    await this._ensureLoaded();
    const e = this._zset(key);
    if (!e) return [];
    const lo = this._scoreBound(min, true);
    const hi = this._scoreBound(max, false);
    let items = e.value.filter((x) => this._scoreInRange(x.score, lo, hi));
    if (opts.reverse) items = items.slice().reverse();
    if (opts.offset != null || opts.count != null) {
      const off = Math.max(0, Number(opts.offset) || 0);
      if (opts.count != null) items = items.slice(off, off + Math.max(0, Number(opts.count) || 0));
      else items = items.slice(off);
    }
    if (opts.withScores) {
      const out = [];
      for (const it of items) { out.push(it.member); out.push(String(it.score)); }
      return out;
    }
    return items.map((it) => it.member);
  }

  async zremrangebyscore(key, min, max) {
    await this._ensureLoaded();
    const e = this._zset(key);
    if (!e) return 0;
    const lo = this._scoreBound(min, true);
    const hi = this._scoreBound(max, false);
    const before = e.value.length;
    e.value = e.value.filter((x) => !this._scoreInRange(x.score, lo, hi));
    await this._persist();
    return before - e.value.length;
  }

  async zremrangebyrank(key, start, stop) {
    await this._ensureLoaded();
    const e = this._zset(key);
    if (!e) return 0;
    const remove = new Set(this._rangeSlice(e.value, start, stop).map((x) => x.member));
    const before = e.value.length;
    e.value = e.value.filter((x) => !remove.has(x.member));
    await this._persist();
    return before - e.value.length;
  }

  async zpopmin(key, count = 1) {
    return this._zpop(key, count, false);
  }

  async zpopmax(key, count = 1) {
    return this._zpop(key, count, true);
  }

  async _zpop(key, count, reverse) {
    await this._ensureLoaded();
    const e = this._zset(key);
    if (!e) return [];
    const n = Math.max(0, Number(count) || 0);
    const picked = reverse ? e.value.slice(-n).reverse() : e.value.slice(0, n);
    const set = new Set(picked.map((x) => x.member));
    e.value = e.value.filter((x) => !set.has(x.member));
    await this._persist();
    const out = [];
    for (const it of picked) { out.push(it.member); out.push(String(it.score)); }
    return out;
  }

  // --- Expiry / misc ---
  async expire(key, seconds, opts = {}) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 0;
    const was = e.expireAt;
    const next = Date.now() + Number(seconds) * 1000;
    if (opts.nx && was) return 0;
    if (opts.xx && !was) return 0;
    if (opts.gt && was && next <= was) return 0;
    if (opts.lt && was && next >= was) return 0;
    e.expireAt = next;
    await this._persist();
    return 1;
  }

  async pexpire(key, ms, opts = {}) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 0;
    const was = e.expireAt;
    let next = Date.now() + Number(ms);
    if (opts.nx && was) return 0;
    if (opts.xx && !was) return 0;
    if (opts.gt && was && next <= was) return 0;
    if (opts.lt && was && next >= was) return 0;
    e.expireAt = next;
    await this._persist();
    return 1;
  }

  async expireat(key, ts) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 0;
    e.expireAt = Number(ts) * 1000;
    await this._persist();
    return 1;
  }

  async pexpireat(key, msTs) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e) return 0;
    e.expireAt = Number(msTs);
    await this._persist();
    return 1;
  }

  async pttl(key) {
    await this._ensureLoaded();
    const e = this.state.data[key];
    if (!e || isExpired(e)) return -2;
    if (!e.expireAt) return -1;
    return Math.max(0, e.expireAt - Date.now());
  }

  async expiretime(key) {
    await this._ensureLoaded();
    const e = this.state.data[key];
    if (!e || isExpired(e) || !e.expireAt) return -1;
    return Math.floor(e.expireAt / 1000);
  }

  async pexpiretime(key) {
    await this._ensureLoaded();
    const e = this.state.data[key];
    if (!e || isExpired(e) || !e.expireAt) return -1;
    return e.expireAt;
  }

  async ttl(key) {
    await this._ensureLoaded();
    const e = this.state.data[key];
    if (!e || isExpired(e)) return -2;
    if (!e.expireAt) return -1;
    return Math.ceil((e.expireAt - Date.now()) / 1000);
  }

  /** Wait for queued gist writes for this database to finish. */
  async flush() {
    if (this.client && typeof this.client.flushWrites === 'function') {
      await this.client.flushWrites(this.name);
    }
  }

  async persistKey(key) {
    await this._ensureLoaded();
    const e = this._liveEntry(key);
    if (!e || !e.expireAt) return 0;
    e.expireAt = null;
    await this._persist();
    return 1;
  }

  async dbsize() {
    await this._ensureLoaded();
    cleanExpired(this.state);
    return Object.keys(this.state.data).length;
  }

  async flushdb() {
    await this._ensureLoaded();
    this.state.data = {};
    await this._persist();
    return 'OK';
  }

  async info() {
    await this._ensureLoaded();
    cleanExpired(this.state);
    return {
      name: this.name,
      file: this.file,
      keys: Object.keys(this.state.data).length,
      meta: deepClone(this.state.meta || {}),
      gist: this.client.getGistRecord(this.name),
    };
  }
}

module.exports = { GistKV };
