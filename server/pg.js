'use strict';

const net = require('net');
const crypto = require('crypto');

function readCString(buf, offset) {
  let end = offset;
  while (end < buf.length && buf[end] !== 0) end++;
  if (end >= buf.length) return null;
  return { value: buf.slice(offset, end).toString('utf8'), offset: end + 1 };
}

function writeInt32(n) { const b = Buffer.alloc(4); b.writeInt32BE(n | 0, 0); return b; }
function writeInt16(n) { const b = Buffer.alloc(2); b.writeInt16BE(n | 0, 0); return b; }

function msg(type, payload) {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const len = Buffer.alloc(4);
  len.writeInt32BE(p.length + 4, 0);
  if (type) return Buffer.concat([Buffer.from(type), len, p]);
  return Buffer.concat([len, p]);
}

function authenticationOk() { return msg('R', writeInt32(0)); }
function authenticationCleartext() { return msg('R', writeInt32(3)); }
function readyForQuery(status = 'I') { return msg('Z', Buffer.from(status)); }
function parameterStatus(name, value) {
  return msg('S', Buffer.concat([Buffer.from(name, 'utf8'), Buffer.from([0]), Buffer.from(value, 'utf8'), Buffer.from([0])]));
}
function backendKeyData(pid, secret) { return msg('K', Buffer.concat([writeInt32(pid), writeInt32(secret)])); }
function parseComplete() { return msg('1', Buffer.alloc(0)); }
function bindComplete() { return msg('2', Buffer.alloc(0)); }
function closeComplete() { return msg('3', Buffer.alloc(0)); }
function noData() { return msg('n', Buffer.alloc(0)); }
function emptyQueryResponse() { return msg('I', Buffer.alloc(0)); }
function portalSuspended() { return msg('s', Buffer.alloc(0)); }
function rowDescription(cols, rows) {
  const bufs = [writeInt16(cols.length)];
  for (const col of cols) {
    bufs.push(Buffer.from(String(col), 'utf8'), Buffer.from([0]));
    bufs.push(writeInt32(0)); // table oid
    bufs.push(writeInt16(0)); // col attr num
    bufs.push(writeInt32(25)); // text oid
    bufs.push(writeInt16(-1)); // typlen
    bufs.push(writeInt32(-1)); // typmod
    bufs.push(writeInt16(0));  // text format
  }
  return msg('T', Buffer.concat(bufs));
}
function dataRow(rowObj, cols) {
  const bufs = [writeInt16(cols.length)];
  for (const col of cols) {
    const val = rowObj && rowObj[col] != null ? String(rowObj[col]) : null;
    if (val === null) {
      bufs.push(writeInt32(-1));
    } else {
      const vb = Buffer.from(val, 'utf8');
      bufs.push(writeInt32(vb.length), vb);
    }
  }
  return msg('D', Buffer.concat(bufs));
}
function commandComplete(tag) { return msg('C', Buffer.concat([Buffer.from(String(tag), 'utf8'), Buffer.from([0])])); }
function errorResponse(message) {
  const parts = [];
  parts.push(Buffer.from('S'), Buffer.from('ERROR', 'utf8'), Buffer.from([0]));
  parts.push(Buffer.from('C'), Buffer.from('XX000', 'utf8'), Buffer.from([0]));
  parts.push(Buffer.from('M'), Buffer.from(String(message), 'utf8'), Buffer.from([0]));
  parts.push(Buffer.from([0]));
  return msg('E', Buffer.concat(parts));
}
function noticeResponse(message) {
  const parts = [];
  parts.push(Buffer.from('S'), Buffer.from('NOTICE', 'utf8'), Buffer.from([0]));
  parts.push(Buffer.from('M'), Buffer.from(String(message), 'utf8'), Buffer.from([0]));
  parts.push(Buffer.from([0]));
  return msg('N', Buffer.concat(parts));
}

function getColumnsFromRows(rows) {
  const set = new Set();
  const cols = [];
  for (const r of rows) {
    if (r && typeof r === 'object' && !Array.isArray(r)) {
      for (const k of Object.keys(r)) { if (!set.has(k)) { set.add(k); cols.push(k); } }
    }
  }
  return cols;
}

function normalizeSql(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

async function tryCatalogQuery(engine, state, sql) {
  const s = normalizeSql(sql);
  if (/^select\s+pg_catalog\.version\(\s*\)/i.test(s) || /^select\s+version\(\s*\)/i.test(s)) {
    return { rows: [{ version: 'PostgreSQL 14.0 (gistdb 0.3.0) on x86_64-linux, compatible subset' }] };
  }
  if (/^select\s+current_database\(\s*\)/i.test(s)) return { rows: [{ current_database: state.db || 'default' }] };
  if (/^select\s+current_schema/i.test(s)) return { rows: [{ current_schema: 'public' }] };
  if (/^select\s+(current_user|session_user|user)\b/i.test(s)) return { rows: [{ current_user: state.user || 'gistdb' }] };
  if (/^show\s+server_version/i.test(s)) return { rows: [{ server_version: '14.0 (gistdb)' }] };
  if (/^show\s+server_encoding/i.test(s)) return { rows: [{ server_encoding: 'UTF8' }] };
  if (/^show\s+client_encoding/i.test(s)) return { rows: [{ client_encoding: 'UTF8' }] };
  if (/^show\s+time\s*zone/i.test(s) || /^show\s+timezone/i.test(s)) return { rows: [{ TimeZone: 'UTC' }] };
  if (/^show\s+date_style/i.test(s)) return { rows: [{ DateStyle: 'ISO, MDY' }] };
  if (/^show\s+search_path/i.test(s)) return { rows: [{ search_path: '"$user", public' }] };
  if (/^show\s+standard_conforming_strings/i.test(s)) return { rows: [{ standard_conforming_strings: 'on' }] };
  if (/^show\s+is_superuser/i.test(s)) return { rows: [{ is_superuser: 'on' }] };
  if (/^set\s+/i.test(s) || /^reset\s+/i.test(s) || /^discard\s+/i.test(s)) return { tag: 'SET', rows: null };
  if (/^(begin|start\s+transaction)/i.test(s)) { state.txStatus = 'T'; return { tag: 'BEGIN', rows: null }; }
  if (/^commit|^end\b/i.test(s)) { state.txStatus = 'I'; return { tag: 'COMMIT', rows: null }; }
  if (/^rollback|^abort/i.test(s)) { state.txStatus = 'I'; return { tag: 'ROLLBACK', rows: null }; }
  if (/^select\s+1(\s+as\s+\w+)?$/i.test(s)) {
    const m = s.match(/^select\s+1\s+as\s+(\w+)/i);
    const col = m ? m[1] : '?column?';
    const row = {}; row[col] = 1;
    return { rows: [row] };
  }
  // list tables via engine
  if (/pg_catalog\.pg_tables/i.test(s.toLowerCase()) || /information_schema\.tables/i.test(s.toLowerCase())) {
    let tables = [];
    try { tables = await engine.exec({ mode: 'table', db: state.db, op: 'listTables' }); } catch (_) {}
    const rows = (tables || []).map(t => ({ schemaname: 'public', tablename: t, table_schema: 'public', table_name: t, table_type: 'BASE TABLE' }));
    return { rows };
  }
  if (/information_schema\.columns/i.test(s.toLowerCase()) || /pg_attribute/i.test(s.toLowerCase())) {
    const m = s.match(/table_name\s*=\s*'([^']+)'/i);
    if (m) {
      try {
        const schema = await engine.exec({ mode: 'table', db: state.db, op: 'describe', params: { table: m[1] } });
        const rows = (schema.columns || []).map((c, i) => ({ table_name: m[1], column_name: c.name, ordinal_position: i + 1, data_type: c.type || 'text', is_nullable: c.notNull ? 'NO' : 'YES' }));
        return { rows };
      } catch (_) { return { rows: [] }; }
    }
    return { rows: [] };
  }
  return null;
}

function inferCommandTag(sql, result) {
  const s = String(sql || '').trim().toUpperCase();
  if (s.startsWith('SELECT') || s.startsWith('WITH') || s.startsWith('TABLE') || s.startsWith('VALUES') || s.startsWith('SHOW')) {
    const n = Array.isArray(result) ? result.length : (result && result.rows ? result.rows.length : 0);
    return `SELECT ${n}`;
  }
  if (s.startsWith('INSERT')) return `INSERT 0 1`;
  if (s.startsWith('UPDATE')) return `UPDATE 0`;
  if (s.startsWith('DELETE')) return `DELETE 0`;
  if (s.startsWith('CREATE TABLE')) return 'CREATE TABLE';
  if (s.startsWith('DROP TABLE')) return 'DROP TABLE';
  if (s.startsWith('BEGIN') || s.startsWith('START')) return 'BEGIN';
  if (s.startsWith('COMMIT') || s.startsWith('END')) return 'COMMIT';
  if (s.startsWith('ROLLBACK')) return 'ROLLBACK';
  if (s.startsWith('SET')) return 'SET';
  return 'OK';
}


function evalSimpleExpr(expr) {
  let e = String(expr || '').trim();
  // strip outer parens
  while (e.startsWith('(') && e.endsWith(')')) { const inner = e.slice(1,-1).trim(); if (inner) { e = inner; } else break; }
  // cast: expr::type
  const cast = e.match(/^(.+?)::([A-Za-z_ ]+)$/);
  if (cast) { e = cast[1].trim(); }
  if (/^null$/i.test(e)) return null;
  if (/^true$/i.test(e)) return true;
  if (/^false$/i.test(e)) return false;
  if (/^-?\d+$/.test(e)) { const n = parseInt(e,10); return Number.isSafeInteger(n) ? n : e; }
  if (/^-?\d+\.\d+$/.test(e)) return parseFloat(e);
  const sm = e.match(/^'(.*)'$/s);
  if (sm) return sm[1].replace(/''/g, "'");
  // current_database(), current_user etc handled earlier, but just in case
  return undefined; // unknown
}

function evalSimpleSelect(sql) {
  const m = String(sql||'').match(/^select\s+(.+)$/is);
  if (!m) return null;
  let rest = m[1].trim();
  // remove trailing semicolon
  rest = rest.replace(/;\s*$/, '');
  // split by comma at top level
  const parts = [];
  let cur='', depth=0, inSQ=false;
  for (let i=0;i<rest.length;i++) {
    const ch=rest[i];
    if (ch==="'" ) { inSQ=!inSQ; cur+=ch; continue; }
    if (!inSQ) { if(ch==='(') depth++; if(ch===')') depth--; if(ch===',' && depth===0){ parts.push(cur.trim()); cur=''; continue; } }
    cur+=ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  const row = {};
  for (let i=0;i<parts.length;i++) {
    let p = parts[i];
    // alias: expr AS name or expr name
    let alias = null;
    const am = p.match(/^(.+?)\s+as\s+\"?([A-Za-z_][A-Za-z0-9_]*)\"?$/is);
    if (am) { p = am[1].trim(); alias = am[2]; }
    else {
      const am2 = p.match(/^(.+?)\s+\"?([A-Za-z_][A-Za-z0-9_]*)\"?$/is);
      if (am2 && !/^'.*'$/.test(am2[1].trim()) && !/^-?\d/.test(am2[1].trim()) && !/^(true|false|null)$/i.test(am2[1].trim())) {
        // be careful not to misparse - only if right side looks like simple alias and left is complex
        // skip ambiguous
      }
    }
    if (!alias) {
      // derive from expression
      const simple = p.replace(/::[A-Za-z_ ]+/g,'').trim();
      const idm = simple.match(/^\"?([A-Za-z_][A-Za-z0-9_]*)\"?$/);
      alias = idm ? idm[1] : '?column?';
    }
    const val = evalSimpleExpr(p);
    if (val === undefined) return null; // can't evaluate - fall back to engine
    row[alias] = val;
  }
  return { row };
}
async function executeSql(engine, state, sql, params = []) {
  let trimmed = String(sql || '').trim();
  if (!trimmed) return { empty: true };
  // replace $1..$n
  if (params && params.length) {
    trimmed = trimmed.replace(/\$(\d+)/g, (_, n) => {
      const idx = parseInt(n, 10) - 1;
      if (idx < 0 || idx >= params.length) return 'NULL';
      const v = params[idx];
      if (v === null || v === undefined) return 'NULL';
      if (typeof v === 'number' && isFinite(v)) return String(v);
      if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
      if (typeof v === 'object') return `'${JSON.stringify(v).replace(/'/g, "''")}'`;
      return `'${String(v).replace(/'/g, "''")}'`;
    });
  }
  const catalog = await tryCatalogQuery(engine, state, trimmed);
  if (catalog) {
    return { rows: catalog.rows || null, tag: catalog.tag || inferCommandTag(trimmed, catalog.rows) };
  }
  // Simple SELECT without FROM - evaluate as literal row (params already substituted)
  if (/^select\s+/i.test(trimmed) && !/\bfrom\b/i.test(trimmed) && !/\binto\b/i.test(trimmed)) {
    const lit = evalSimpleSelect(trimmed);
    if (lit) return { rows: [lit.row], tag: 'SELECT 1' };
  }
  const result = await engine.exec({ mode: 'table', db: state.db, op: 'query', sql: trimmed });
  if (Array.isArray(result)) return { rows: result, tag: inferCommandTag(trimmed, result) };
  if (result && Array.isArray(result.rows)) return { rows: result.rows, tag: inferCommandTag(trimmed, result.rows) };
  return { rows: null, tag: inferCommandTag(trimmed, result) };
}

function splitSqlStatements(sql) {
  const out = [];
  let cur = '';
  let inSQ = false, inDQ = false, inLC = false, inBC = false, dollar = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i], nx = sql[i + 1];
    if (inLC) { if (ch === '\n') inLC = false; cur += ch; continue; }
    if (inBC) { if (ch === '*' && nx === '/') { inBC = false; cur += '*/'; i++; continue; } cur += ch; continue; }
    if (dollar) { if (sql.startsWith(dollar, i)) { cur += dollar; i += dollar.length - 1; dollar = null; continue; } cur += ch; continue; }
    if (ch === "'" && !inDQ) { inSQ = !inSQ; cur += ch; continue; }
    if (ch === '"' && !inSQ) { inDQ = !inDQ; cur += ch; continue; }
    if (!inSQ && !inDQ) {
      if (ch === '-' && nx === '-') { inLC = true; cur += ch; continue; }
      if (ch === '/' && nx === '*') { inBC = true; cur += '/*'; i++; continue; }
      if (ch === '$') { const m = sql.slice(i).match(/^\$[A-Za-z_0-9]*\$/); if (m) { dollar = m[0]; cur += dollar; i += dollar.length - 1; continue; } }
      if (ch === ';') { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function startPgServer(engine, opts = {}) {
  const host = opts.host || '0.0.0.0';
  const port = Number(opts.port || opts.pgPort || 5432);
  const serverAuth = opts.auth || process.env.GISTDB_AUTH || '';
  const defaultDb = opts.defaultDb || 'default';

  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    let buffer = Buffer.alloc(0);
    let started = false;
    const state = {
      db: defaultDb, user: 'gistdb', authed: !serverAuth,
      pid: process.pid & 0x7fffffff,
      secret: crypto.randomInt(1, 0x7fffffff),
      txStatus: 'I',
      prepared: new Map(), // name -> { sql, paramOids }
      portals: new Map(),  // name -> { sql, paramValues, resultFormats, rows, cols, cursor, tag, done }
    };

    const send = (...bufs) => { try { for (const b of bufs) if (b) socket.write(b); } catch (_) {} };
    const sendReady = () => send(readyForQuery(state.txStatus));
    const sendErr = (message, code) => send(errorResponse(message));

    const finishAuth = () => {
      state.authed = true;
      send(
        authenticationOk(),
        parameterStatus('server_version', '14.0 (gistdb)'),
        parameterStatus('server_encoding', 'UTF8'),
        parameterStatus('client_encoding', 'UTF8'),
        parameterStatus('DateStyle', 'ISO, MDY'),
        parameterStatus('TimeZone', 'UTC'),
        parameterStatus('integer_datetimes', 'on'),
        parameterStatus('standard_conforming_strings', 'on'),
        parameterStatus('is_superuser', 'on'),
        parameterStatus('session_authorization', state.user || 'gistdb'),
        backendKeyData(state.pid, state.secret),
        readyForQuery(state.txStatus),
      );
    };

    const handleStartup = () => {
      if (buffer.length < 4) return false;
      const len = buffer.readInt32BE(0);
      if (len < 8 || len > 10 * 1024 * 1024) { sendErr('bad startup packet'); try { socket.end(); } catch(_){} return true; }
      if (buffer.length < len) return false;
      const payload = buffer.slice(4, len);
      buffer = buffer.slice(len);

      if (payload.length === 4) {
        const code = payload.readInt32BE(0);
        if (code === 80877103 || code === 80877104) { try { socket.write('N'); } catch(_){} return true; } // SSL/GSS
        if (code === 80877102) { try { socket.end(); } catch(_){} return true; } // CancelRequest
      }
      if (payload.length >= 4) {
        const ver = payload.readInt32BE(0);
        if (ver === 196608 || (ver >> 16) === 3) {
          let off = 4;
          while (off < payload.length) {
            const k = readCString(payload, off); if (!k) break; off = k.offset;
            const v = readCString(payload, off); if (!v) break; off = v.offset;
            if (k.value === '') break;
            if (k.value === 'database' && v.value) state.db = v.value;
            if (k.value === 'user' && v.value) state.user = v.value;
          }
          started = true;
          if (serverAuth) send(authenticationCleartext());
          else finishAuth();
          return true;
        }
      }
      return true;
    };

    const handleSimpleQuery = async (sqlText) => {
      const statements = splitSqlStatements(sqlText);
      if (statements.length === 0) { send(emptyQueryResponse(), readyForQuery(state.txStatus)); return; }
      for (const stmt of statements) {
        try {
          const res = await executeSql(engine, state, stmt);
          if (res.empty) { send(emptyQueryResponse()); continue; }
          if (Array.isArray(res.rows)) {
            const cols = getColumnsFromRows(res.rows);
            if (cols.length > 0) {
              send(rowDescription(cols, res.rows));
              for (const row of res.rows) send(dataRow(row, cols));
            }
            send(commandComplete(res.tag || `SELECT ${res.rows.length}`));
          } else {
            send(commandComplete(res.tag || 'OK'));
          }
        } catch (err) {
          if (state.txStatus === 'T') state.txStatus = 'E';
          sendErr(err && err.message ? err.message : String(err));
          break;
        }
      }
      send(readyForQuery(state.txStatus));
    };

    const parseParse = (payload) => {
      let off = 0;
      const nameR = readCString(payload, off); if (!nameR) throw new Error('bad Parse'); off = nameR.offset;
      const sqlR = readCString(payload, off); if (!sqlR) throw new Error('bad Parse'); off = sqlR.offset;
      const nParams = payload.readInt16BE(off); off += 2;
      const paramOids = [];
      for (let i = 0; i < nParams; i++) { paramOids.push(payload.readInt32BE(off)); off += 4; }
      state.prepared.set(nameR.value || '', { sql: sqlR.value, paramOids });
      send(parseComplete());
    };

    const parseBind = (payload) => {
      let off = 0;
      const portalR = readCString(payload, off); if (!portalR) throw new Error('bad Bind'); off = portalR.offset;
      const stmtR = readCString(payload, off); if (!stmtR) throw new Error('bad Bind'); off = stmtR.offset;
      const stmt = state.prepared.get(stmtR.value || '');
      if (!stmt) throw new Error(`prepared statement "${stmtR.value}" does not exist`);
      const nParamFormats = payload.readInt16BE(off); off += 2;
      const paramFormats = [];
      for (let i = 0; i < nParamFormats; i++) { paramFormats.push(payload.readInt16BE(off)); off += 2; }
      const nParams = payload.readInt16BE(off); off += 2;
      const paramValues = [];
      for (let i = 0; i < nParams; i++) {
        const len = payload.readInt32BE(off); off += 4;
        if (len === -1) { paramValues.push(null); continue; }
        const raw = payload.slice(off, off + len); off += len;
        const fmt = paramFormats[i] != null ? paramFormats[i] : (paramFormats.length === 1 ? paramFormats[0] : 0);
        if (fmt === 0) {
          paramValues.push(raw.toString('utf8'));
        } else {
          // binary basic
          const oid = stmt.paramOids[i] || 0;
          if (oid === 23 && raw.length === 4) paramValues.push(raw.readInt32BE(0));
          else if (oid === 21 && raw.length === 2) paramValues.push(raw.readInt16BE(0));
          else if (oid === 20 && raw.length === 8) paramValues.push(Number(raw.readBigInt64BE(0)));
          else if (oid === 16 && raw.length === 1) paramValues.push(raw[0] !== 0);
          else if (oid === 701 && raw.length === 8) paramValues.push(raw.readDoubleBE(0));
          else if (oid === 700 && raw.length === 4) paramValues.push(raw.readFloatBE(0));
          else paramValues.push(raw.toString('utf8'));
        }
      }
      const nResultFormats = payload.readInt16BE(off); off += 2;
      const resultFormats = [];
      for (let i = 0; i < nResultFormats; i++) { resultFormats.push(payload.readInt16BE(off)); off += 2; }
      state.portals.set(portalR.value || '', {
        sql: stmt.sql, paramOids: stmt.paramOids, paramValues, resultFormats,
        rows: null, cols: null, cursor: 0, tag: null, done: false,
      });
      send(bindComplete());
    };

    const describeTarget = async (kind, name) => {
      if (kind === 'S') {
        const stmt = state.prepared.get(name || '');
        if (!stmt) { sendErr(`prepared statement "${name}" does not exist`); return; }
        // parameter description
        const pbufs = [writeInt16(stmt.paramOids.length)];
        for (const oid of stmt.paramOids) pbufs.push(writeInt32(oid || 0));
        send(msg('t', Buffer.concat(pbufs)));
        // row description - try to infer
        try {
          const res = await executeSql(engine, state, stmt.sql, stmt.paramOids.map(() => null));
          if (Array.isArray(res.rows) && res.rows.length >= 0) {
            const cols = getColumnsFromRows(res.rows);
            if (cols.length > 0) send(rowDescription(cols, res.rows));
            else send(noData());
          } else send(noData());
        } catch (_) { send(noData()); }
      } else if (kind === 'P') {
        const portal = state.portals.get(name || '');
        if (!portal) { sendErr(`portal "${name}" does not exist`); return; }
        if (!portal.done && portal.rows == null) {
          try {
            const res = await executeSql(engine, state, portal.sql, portal.paramValues);
            if (Array.isArray(res.rows)) { portal.rows = res.rows; portal.cols = getColumnsFromRows(res.rows); portal.tag = res.tag || `SELECT ${res.rows.length}`; }
            else { portal.rows = null; portal.tag = res.tag || 'OK'; portal.done = true; }
          } catch (e) { portal.rows = null; portal.tag = 'OK'; portal.done = true; throw e; }
        }
        if (Array.isArray(portal.rows) && portal.cols && portal.cols.length > 0) send(rowDescription(portal.cols, portal.rows));
        else send(noData());
      }
    };

    const executePortal = async (name, maxRows) => {
      const portal = state.portals.get(name || '');
      if (!portal) { sendErr(`portal "${name}" does not exist`); return; }
      if (!portal.done && portal.rows == null) {
        const res = await executeSql(engine, state, portal.sql, portal.paramValues);
        if (Array.isArray(res.rows)) { portal.rows = res.rows; portal.cols = getColumnsFromRows(res.rows); portal.tag = res.tag || `SELECT ${res.rows.length}`; }
        else { portal.rows = null; portal.tag = res.tag || 'OK'; portal.done = true; }
      }
      if (Array.isArray(portal.rows)) {
        const limit = maxRows > 0 ? maxRows : portal.rows.length - portal.cursor;
        let sent = 0;
        while (portal.cursor < portal.rows.length && sent < limit) {
          send(dataRow(portal.rows[portal.cursor++], portal.cols || []));
          sent++;
        }
        if (portal.cursor >= portal.rows.length) {
          portal.done = true;
          send(commandComplete(portal.tag || `SELECT ${portal.rows.length}`));
        } else {
          send(portalSuspended());
        }
      } else {
        send(commandComplete(portal.tag || 'OK'));
      }
    };

    const closeTarget = (kind, name) => {
      if (kind === 'S') state.prepared.delete(name || '');
      else if (kind === 'P') state.portals.delete(name || '');
      send(closeComplete());
    };

    const processMessage = async (type, payload) => {
      if (type === 'X') { try { socket.end(); } catch(_){} return false; }

      if (!state.authed && serverAuth) {
        if (type === 'p') {
          const r = readCString(payload, 0);
          const pw = r ? r.value : '';
          if (pw === serverAuth) { finishAuth(); }
          else { sendErr('password authentication failed'); try { socket.end(); } catch(_){} return false; }
          return true;
        }
        sendErr('authentication required');
        return true;
      }

      try {
        switch (type) {
          case 'Q': {
            const r = readCString(payload, 0);
            await handleSimpleQuery(r ? r.value : '');
            return true;
          }
          case 'P': parseParse(payload); return true;
          case 'B': parseBind(payload); return true;
          case 'D': {
            const kind = String.fromCharCode(payload[0] || 0);
            const r = readCString(payload, 1);
            await describeTarget(kind, r ? r.value : '');
            return true;
          }
          case 'E': {
            const r = readCString(payload, 0);
            let maxRows = 0;
            const off = r ? r.offset : 1;
            if (payload.length >= off + 4) maxRows = payload.readInt32BE(off);
            await executePortal(r ? r.value : '', maxRows);
            return true;
          }
          case 'H': return true; // Flush
          case 'S':
            if (state.txStatus === 'E') state.txStatus = 'I';
            send(readyForQuery(state.txStatus));
            return true;
          case 'C': {
            const kind = String.fromCharCode(payload[0] || 0);
            const r = readCString(payload, 1);
            closeTarget(kind, r ? r.value : '');
            return true;
          }
          case 'd': case 'c': case 'f':
            sendErr('COPY not supported');
            return true;
          default:
            return true;
        }
      } catch (err) {
        if (state.txStatus === 'T') state.txStatus = 'E';
        sendErr(err && err.message ? err.message : String(err));
        return true;
      }
    };

    let processing = false;
    const pump = async () => {
      if (processing) return;
      processing = true;
      try {
        while (true) {
          if (!started) {
            const progressed = handleStartup();
            if (!progressed) break;
            if (!started) continue;
            if (buffer.length === 0) break;
            continue;
          }
          if (buffer.length < 5) break;
          const type = String.fromCharCode(buffer[0]);
          const len = buffer.readInt32BE(1);
          if (len < 4) { sendErr('invalid message length'); try { socket.end(); } catch(_){} break; }
          if (buffer.length < 1 + len) break;
          const payload = buffer.slice(5, 1 + len);
          buffer = buffer.slice(1 + len);
          const ok = await processMessage(type, payload);
          if (!ok) break;
        }
      } catch (e) {
        try { sendErr(e && e.message ? e.message : String(e)); } catch (_) {}
      } finally {
        processing = false;
        if (buffer.length > 0 && started) setImmediate(pump);
      }
    };

    socket.on('data', (chunk) => { buffer = Buffer.concat([buffer, chunk]); pump(); });
    socket.on('error', () => {});
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({ server, host: addr.address, port: addr.port, url: `postgresql://127.0.0.1:${addr.port}/${defaultDb}` });
    });
  });
}

module.exports = { startPgServer };
