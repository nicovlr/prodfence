// SQL keyword classification. No parser: strip comments and string literals,
// split on ";", then look at what each statement starts with.

function strip(sql, { hashComments = false } = {}, doBodies = []) {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const d = sql[i + 1];
    if (c === '-' && d === '-') { while (i < n && sql[i] !== '\n') i++; continue; }
    if (hashComments && c === '#') { while (i < n && sql[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; continue; }
        if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; continue; }
        i++;
      }
      out += ' ';
      continue;
    }
    if (c === "'") {
      i++;
      while (i < n) {
        if (sql[i] === '\\' && hashComments) { i += 2; continue; }
        if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; }
        if (sql[i] === "'") break;
        i++;
      }
      i++;
      out += "''";
      continue;
    }
    if (c === '"' || c === '`') {
      const j = sql.indexOf(c, i + 1);
      i = j < 0 ? n : j + 1;
      out += ' ident ';
      continue;
    }
    if (c === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64));
      if (m) {
        const tag = m[0];
        const j = sql.indexOf(tag, i + tag.length);
        const body = sql.slice(i + tag.length, j < 0 ? n : j);
        i = j < 0 ? n : j + tag.length;
        // DO-block bodies run immediately: keep them for a second pass
        if (/\bDO\s*$/i.test(out)) doBodies.push(body);
        out += ' $body$ ';
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

// psql meta-commands: drop them, but return \i / \ir / \include targets.
function metaCommands(sql) {
  const includes = [];
  const lines = sql.split('\n').map((line) => {
    const m = /^\s*\\(\S+)\s*(.*)$/.exec(line);
    if (!m) return line;
    if (['i', 'ir', 'include', 'include_relative'].includes(m[1])) includes.push(m[2].trim());
    return '';
  });
  return { sql: lines.join('\n'), includes };
}

function topLevelWhereAfter(stmt, from) {
  let depth = 0;
  for (let i = 0; i < stmt.length; i++) {
    const c = stmt[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (i >= from && depth === 0 && stmt.startsWith('WHERE', i) && !/\w/.test(stmt[i + 5] || '') && (i === 0 || /\W/.test(stmt[i - 1]))) {
      return i;
    }
  }
  return -1;
}

function trivialWhere(rest) {
  return /^WHERE\s+(1\s*=\s*1|TRUE|1|'1'\s*=\s*'1'|''\s*=\s*'')\s*$/i.test(rest.trim());
}

function short(s, max = 70) {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

export function classifyStatement(raw) {
  const s = raw.replace(/\s+/g, ' ').trim();
  const u = s.toUpperCase();
  if (!u) return null;
  if (/^DROP\s/.test(u)) return { kind: 'drop', text: short(s) };
  if (/^TRUNCATE\b/.test(u)) return { kind: 'truncate', text: short(s) };
  if (/^ALTER\s+TABLE\b/.test(u)) {
    const m = /\bDROP\s+(?!CONSTRAINT\b|DEFAULT\b|NOT\s+NULL\b|INDEX\b|KEY\b|IDENTITY\b|EXPRESSION\b|PRIMARY\b|FOREIGN\b|CHECK\b|PARTITION\b)/.exec(u);
    if (m) return { kind: 'alter-drop', text: short(s) };
    return null;
  }
  // DELETE / UPDATE, possibly after a WITH clause
  let verb = null;
  let at = -1;
  let depth = 0;
  for (let i = 0; i < u.length; i++) {
    const c = u[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && (i === 0 || /\W/.test(u[i - 1]))) {
      if (u.startsWith('DELETE ', i) || u.startsWith('DELETE\n', i)) { verb = 'delete'; at = i; break; }
      if (u.startsWith('UPDATE ', i)) { verb = 'update'; at = i; break; }
      if (u.startsWith('SELECT ', i) || u.startsWith('INSERT ', i) || u.startsWith('CREATE ', i)) break;
    }
  }
  if (verb) {
    if (!/^(WITH\b|DELETE\b|UPDATE\b)/.test(u)) return null;
    const w = topLevelWhereAfter(u, at);
    if (w < 0 || trivialWhere(u.slice(w))) {
      return { kind: verb === 'delete' ? 'delete-no-where' : 'update-no-where', text: short(s) };
    }
  }
  return null;
}

// Returns { destructive: [{kind, text}], includes: [paths] }
export function classifySql(sql, opts = {}) {
  const meta = metaCommands(sql);
  const doBodies = [];
  const clean = strip(meta.sql, opts, doBodies);
  const destructive = [];
  const pieces = clean.split(';');
  for (const body of doBodies) {
    // EXECUTE 'DROP TABLE x' inside DO $$ ... $$: unquote and split on plpgsql keywords
    const flat = body.replace(/'/g, ' ').replace(/\b(BEGIN|END|EXECUTE|PERFORM|DECLARE|LOOP|THEN|ELSE|IF)\b/gi, ';');
    pieces.push(...strip(flat, opts).split(';'));
  }
  for (const stmt of pieces) {
    const r = classifyStatement(stmt);
    if (r) destructive.push(r);
  }
  return { destructive, includes: meta.includes };
}

export function describeSql(found) {
  if (!found.length) return '';
  const first = found[0].text;
  return found.length > 1 ? `run ${first} (+${found.length - 1} more destructive statements)` : `run ${first}`;
}

// MongoDB shell JavaScript
export function classifyMongo(js) {
  const t = js.replace(/\/\/[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  const found = [];
  const rules = [
    [/\.dropDatabase\s*\(/, 'db.dropDatabase()'],
    [/\bdropDatabase\s*:\s*1/, 'runCommand({dropDatabase: 1})'],
    [/\.drop\s*\(\s*\)/, 'collection.drop()'],
    [/\.(deleteMany|remove)\s*\(\s*(\{\s*\})?\s*\)/, 'deleteMany({}) with no filter'],
    [/\.dropAllUsers\s*\(/, 'dropAllUsers()'],
  ];
  for (const [re, label] of rules) if (re.test(t)) found.push({ kind: 'mongo', text: label });
  return found;
}

export function classifyRedis(text) {
  const found = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(flushall|flushdb)\b/i.exec(line);
    if (m) found.push({ kind: 'redis', text: m[1].toUpperCase() });
  }
  return found;
}
