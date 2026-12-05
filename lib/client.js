'use strict';

const fs = require('fs');
const path = require('path');
const { parseCacheBust } = require('./utils');

const API_BASE = 'https://api.github.com';

class GistClient {
  constructor(opts = {}) {
    this.token = opts.token || process.env.GITHUB_TOKEN || process.env.GIST_TOKEN || '';
    this.owner = opts.owner || process.env.GITHUB_USER || process.env.GIST_OWNER || '';
    this.cacheBust = opts.cacheBust !== undefined ? opts.cacheBust : true;
    this.userAgent = opts.userAgent || 'gist-db/0.1.0';
    this.timeoutMs = opts.timeoutMs || 30000;
    this.indexPath = opts.indexPath
      ? path.resolve(opts.indexPath)
      : path.resolve(process.cwd(), '.gistdb-index.json');
    this.index = { version: 1, owner: this.owner || '', gists: {} };
    this._indexLoaded = false;

    // --- Write batching (debounce/coalesce) ---
    // Writes that target the same gist within `writeDelayMs` are merged into a
    // single GitHub PATCH call. 0 disables batching (flush immediately).
    const envDelay = process.env.GISTDB_WRITE_DELAY_MS;
    this.writeDelayMs = opts.writeDelayMs !== undefined
      ? Math.max(0, Number(opts.writeDelayMs) || 0)
      : Math.max(0, Number(envDelay !== undefined ? envDelay : 500) || 0);
    this.writeRetries = opts.writeRetries !== undefined ? Math.max(0, Number(opts.writeRetries) || 0) : 2;
    this.flushOnRead = opts.flushOnRead !== false;
    this._pendingWrites = new Map(); // name -> entry
    this.lastWriteError = null;
    this.onWriteError = typeof opts.onWriteError === 'function' ? opts.onWriteError : null;
    this.writeStats = { calls: 0, files: 0, batches: 0, coalesced: 0, errors: 0, bytes: 0 };
  }

  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  _writeEntry(name) {
    let entry = this._pendingWrites.get(name);
    if (!entry) {
      entry = { files: {}, timer: null, firstAt: 0, flushing: false, flushPromise: null, lastError: null };
      this._pendingWrites.set(name, entry);
    }
    return entry;
  }

  _scheduleWrite(name, entry) {
    if (entry.flushing || entry.timer) return;
    if (!entry.firstAt) entry.firstAt = Date.now();
    const elapsed = Date.now() - entry.firstAt;
    const delay = Math.max(0, this.writeDelayMs - elapsed);
    if (delay === 0) {
      setImmediate(() => { this._flushEntry(name).catch(() => {}); });
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this._flushEntry(name).catch(() => {});
    }, delay);
    if (entry.timer.unref) entry.timer.unref();
  }

  /**
   * Queue file contents for a batched PATCH. Resolves immediately (write-behind);
   * use flushWrites() to wait for actual upload.
   */
  _enqueueFiles(name, filesMap) {
    if (!this.token) {
      throw new Error('GITHUB_TOKEN/GIST_TOKEN is required for write operations (create/update/delete).');
    }
    const rec = this.getGistRecord(name);
    if (!rec || !rec.gistId) throw new Error(`Gist "${name}" not found in local index. Create it first.`);
    const entry = this._writeEntry(name);
    for (const [fname, content] of Object.entries(filesMap)) {
      entry.files[fname] = content;
      this.writeStats.files++;
      if (typeof content === 'string') this.writeStats.bytes += Buffer.byteLength(content);
    }
    this.writeStats.calls++;
    this._scheduleWrite(name, entry);
    return rec;
  }

  async _patchFiles(name, filesMap) {
    const rec = this.getGistRecord(name);
    if (!rec || !rec.gistId) throw new Error(`Gist "${name}" not found in local index. Create it first.`);
    const files = {};
    for (const [fname, content] of Object.entries(filesMap)) {
      files[fname] = content === null
        ? null
        : { content: typeof content === 'string' ? content : JSON.stringify(content, null, 2) };
    }
    const data = await this.apiRequest('PATCH', `/gists/${rec.gistId}`, { files });
    if (!rec.files) rec.files = {};
    for (const fname of Object.keys(filesMap)) {
      if (filesMap[fname] === null) { delete rec.files[fname]; continue; }
      const fd = (data.files || {})[fname];
      rec.files[fname] = { rawUrl: (fd && fd.raw_url) ? fd.raw_url : this._rawUrlFor(rec.gistId, fname) };
    }
    for (const [fname, fd] of Object.entries(data.files || {})) {
      if (fd && fd.raw_url) rec.files[fname] = { rawUrl: fd.raw_url };
    }
    this.setGistRecord(name, rec);
    return rec;
  }

  async _flushEntry(name) {
    const entry = this._pendingWrites.get(name);
    if (!entry) return null;
    if (entry.flushing) return entry.flushPromise;
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    const files = entry.files;
    entry.files = {};
    entry.firstAt = 0;
    if (Object.keys(files).length === 0) return null;

    entry.flushing = true;
    entry.flushPromise = (async () => {
      let attempt = 0;
      for (;;) {
        try {
          const rec = await this._patchFiles(name, files);
          this.writeStats.batches++;
          const delta = this.writeStats.calls - this.writeStats.batches;
          this.writeStats.coalesced = delta > 0 ? delta : 0;
          entry.lastError = null;
          this.lastWriteError = null;
          return rec;
        } catch (err) {
          attempt++;
          if (attempt > this.writeRetries) {
            this.writeStats.errors++;
            this.lastWriteError = err;
            entry.lastError = err;
            // Keep the failed content queued so a later flush can retry it.
            // Newer writes already queued win over the older snapshot.
            for (const [fname, content] of Object.entries(files)) {
              if (!Object.prototype.hasOwnProperty.call(entry.files, fname)) entry.files[fname] = content;
            }
            if (this.onWriteError) { try { this.onWriteError(err, name, files); } catch (_) {} }
            throw err;
          }
          await this._sleep(300 * attempt);
        }
      }
    })();

    try {
      return await entry.flushPromise;
    } finally {
      entry.flushing = false;
      entry.flushPromise = null;
      if (Object.keys(entry.files).length > 0) this._scheduleWrite(name, entry);
    }
  }

  pendingWriteCount(name) {
    if (name !== undefined) {
      const entry = this._pendingWrites.get(name);
      return entry ? Object.keys(entry.files).length : 0;
    }
    let n = 0;
    for (const entry of this._pendingWrites.values()) n += Object.keys(entry.files).length;
    return n;
  }

  writeStatsSnapshot() {
    return Object.assign({ pending: this.pendingWriteCount(), delayMs: this.writeDelayMs }, this.writeStats);
  }

  /** Force-flush queued writes (all gists, or one). Rejects if a flush failed. */
  async flushWrites(name) {
    const names = name !== undefined ? [name] : Array.from(this._pendingWrites.keys());
    let firstError = null;
    for (const n of names) {
      const entry = this._pendingWrites.get(n);
      if (!entry) continue;
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
      for (;;) {
        const pending = this._pendingWrites.get(n);
        if (!pending) break;
        if (pending.flushPromise) { await pending.flushPromise.catch(() => {}); }
        if (Object.keys(pending.files).length === 0) break;
        if (pending.timer) { clearTimeout(pending.timer); pending.timer = null; }
        try {
          await this._flushEntry(n);
        } catch (err) {
          if (!firstError) firstError = err;
          break; // do not spin on a persistently failing write
        }
      }
      if (entry.lastError && !firstError) firstError = entry.lastError;
    }
    if (firstError) throw firstError;
  }

  _ensureDir() {
    const dir = path.dirname(this.indexPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }

  loadIndex() {
    if (this._indexLoaded) return this.index;
    try {
      if (fs.existsSync(this.indexPath)) {
        const raw = fs.readFileSync(this.indexPath, 'utf8');
        const data = JSON.parse(raw);
        if (data && typeof data === 'object') {
          this.index = Object.assign({ version: 1, owner: '', gists: {} }, data);
        }
      }
    } catch (e) {
      // ignore corrupt index, start fresh in memory
    }
    if (!this.owner && this.index.owner) this.owner = this.index.owner;
    if (this.owner && !this.index.owner) this.index.owner = this.owner;
    this._indexLoaded = true;
    return this.index;
  }

  saveIndex() {
    this._ensureDir();
    if (this.owner) this.index.owner = this.owner;
    const tmp = this.indexPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.index, null, 2), 'utf8');
    fs.renameSync(tmp, this.indexPath);
  }

  async _fetch(url, options = {}, { raw = false } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const headers = Object.assign({}, options.headers || {});
      headers['User-Agent'] = this.userAgent;
      if (!raw) {
        headers['Accept'] = headers['Accept'] || 'application/vnd.github+json';
        headers['X-GitHub-Api-Version'] = '2022-11-28';
        if (this.token) headers['Authorization'] = `Bearer ${this.token}`;
      } else {
        // Raw content reads: avoid API. Do not send auth by default to keep it simple/cachable.
        // For private-secret raw URLs that require it, caller can pass headers.
        if (options.rawAuth && this.token) headers['Authorization'] = `token ${this.token}`;
      }
      const res = await fetch(url, Object.assign({}, options, { headers, signal: ctrl.signal }));
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async apiRequest(method, apiPath, body) {
    if (!this.token) {
      throw new Error('GITHUB_TOKEN/GIST_TOKEN is required for write operations (create/update/delete).');
    }
    const url = API_BASE + apiPath;
    const opts = { method, headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await this._fetch(url, opts, { raw: false });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (!res.ok) {
      const msg = data && data.message ? data.message : text;
      const err = new Error(`GitHub API ${method} ${apiPath} failed (${res.status}): ${msg}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  _rawUrlFor(gistId, filename) {
    const owner = this.owner || this.index.owner;
    if (!owner) throw new Error('owner is required to construct raw URL. Set options.owner or GITHUB_USER.');
    return `https://gist.githubusercontent.com/${owner}/${gistId}/raw/${encodeURIComponent(filename)}`;
  }

  getGistRecord(name) {
    this.loadIndex();
    return this.index.gists[name] || null;
  }

  setGistRecord(name, record) {
    this.loadIndex();
    this.index.gists[name] = Object.assign({}, this.index.gists[name] || {}, record, { updatedAt: new Date().toISOString() });
    this.saveIndex();
    return this.index.gists[name];
  }

  removeGistRecord(name) {
    this.loadIndex();
    delete this.index.gists[name];
    this.saveIndex();
  }

  async ensureOwner() {
    this.loadIndex();
    if (this.owner) return this.owner;
    // One-time API call to resolve owner if token is available.
    if (!this.token) throw new Error('owner is unknown. Provide options.owner/GITHUB_USER or a token to resolve it.');
    const me = await this.apiRequest('GET', '/user');
    this.owner = me && me.login ? me.login : '';
    this.index.owner = this.owner;
    this.saveIndex();
    return this.owner;
  }

  async createGist(name, filesMap, { description = '', isPublic = false } = {}) {
    await this.ensureOwner();
    const files = {};
    for (const [fname, content] of Object.entries(filesMap)) {
      files[fname] = { content: typeof content === 'string' ? content : JSON.stringify(content, null, 2) };
    }
    const data = await this.apiRequest('POST', '/gists', {
      description: description || `gist-db:${name}`,
      public: !!isPublic,
      files,
    });
    const record = {
      gistId: data.id,
      description: data.description || '',
      public: !!data.public,
      files: {},
    };
    for (const [fname, fdata] of Object.entries(data.files || {})) {
      // Store raw_url from response; also keep derivable form. raw_url may include commit hash.
      record.files[fname] = {
        rawUrl: fdata.raw_url || this._rawUrlFor(data.id, fname),
      };
    }
    this.setGistRecord(name, record);
    return record;
  }

  async ensureGist(name, filesMap, opts = {}) {
    const existing = this.getGistRecord(name);
    if (existing && existing.gistId) return existing;
    return this.createGist(name, filesMap, opts);
  }

  async writeFile(name, filename, contentString) {
    const content = typeof contentString === 'string' ? contentString : JSON.stringify(contentString, null, 2);
    return this._enqueueFiles(name, { [filename]: content });
  }

  async writeFiles(name, filesMap) {
    const files = {};
    for (const [fname, content] of Object.entries(filesMap)) {
      files[fname] = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    }
    return this._enqueueFiles(name, files);
  }

  async deleteFile(name, filename) {
    const rec = this._enqueueFiles(name, { [filename]: null });
    if (rec.files) delete rec.files[filename];
    return rec;
  }

  async deleteGist(name) {
    const rec = this.getGistRecord(name);
    if (!rec || !rec.gistId) return false;
    await this.flushWrites(name);
    await this.apiRequest('DELETE', `/gists/${rec.gistId}`);
    this._pendingWrites.delete(name);
    this.removeGistRecord(name);
    return true;
  }

  /**
   * Read file content via RAW URL (not GitHub REST API) to avoid API rate limits.
   * This is the core read path required by gist-db.
   */
  async readFile(name, filename, { cacheBust } = {}) {
    // A queued write already holds the freshest content: serve it directly so
    // reads never go backwards and coalescing is not broken by read-modify-write.
    const pendingEntry = this._pendingWrites.get(name);
    if (pendingEntry) {
      if (Object.prototype.hasOwnProperty.call(pendingEntry.files, filename)) {
        const pending = pendingEntry.files[filename];
        if (pending === null) {
          const err = new Error(`Raw read failed (404) for ${name}/${filename}: queued delete`);
          err.status = 404;
          throw err;
        }
        return typeof pending === 'string' ? pending : JSON.stringify(pending, null, 2);
      }
      // If a PATCH is in flight, wait for it before reading raw content.
      if (this.flushOnRead && pendingEntry.flushing && pendingEntry.flushPromise) {
        await pendingEntry.flushPromise.catch(() => {});
      }
    }
    const rec = this.getGistRecord(name);
    if (!rec || !rec.gistId) throw new Error(`Gist "${name}" not found in local index.`);
    let rawUrl = rec.files && rec.files[filename] && rec.files[filename].rawUrl;
    if (!rawUrl) {
      // Fallback: construct canonical latest raw URL without API lookup.
      if (this.owner || this.index.owner) {
        rawUrl = this._rawUrlFor(rec.gistId, filename);
      } else {
        throw new Error(`No raw URL for ${name}/${filename} and owner unknown.`);
      }
    }
    const useBust = cacheBust !== undefined ? cacheBust : this.cacheBust;
    const url = parseCacheBust(rawUrl, useBust);
    const res = await this._fetch(url, {}, { raw: true });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`Raw read failed (${res.status}) for ${name}/${filename}: ${text.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return await res.text();
  }

  async readJSON(name, filename, opts) {
    const text = await this.readFile(name, filename, opts);
    return JSON.parse(text);
  }
}

module.exports = { GistClient };
