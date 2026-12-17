// Read ORM and framework config files to learn which env vars or literal
// URLs a tool will connect to. Regex-level reading, no code execution.
//
// A spec is { items: [...] } where each item is one of
//   { type: 'var', name, def, from }      read from the environment
//   { type: 'literal', value, from }      written in the file
//   { type: 'local', why, from }          e.g. sqlite provider
//   { type: 'unknown', why, from }        config exists but could not be read
import fs from 'node:fs';
import path from 'node:path';
import { readText, exists, rel } from './project.js';

const URL_RE = /["'`]((?:postgres|postgresql|mysql|mysql2|mariadb|mongodb|mongodb\+srv|redis|rediss|libsql|sqlserver|mssql|cockroachdb|prisma\+postgres)(?:\+\w+)?:\/\/[^"'`\s]+)["'`]/g;

function firstExisting(dirs, names) {
  for (const d of dirs) for (const n of names) {
    const f = path.resolve(d, n);
    if (exists(f)) return f;
  }
  return null;
}

function dirsOf(cmd) {
  return [...new Set([cmd.cwd, cmd.root])];
}

export function jsRefs(text, from) {
  const items = [];
  const seen = new Set();
  const add = (name, def) => {
    if (seen.has(name)) return;
    seen.add(name);
    items.push({ type: 'var', name, def: def ?? null, from });
  };
  const re = /(?:process\.env|Bun\.env|import\.meta\.env)(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\])!?(?:\s*(?:\|\||\?\?)\s*["'`]([^"'`]*)["'`])?|\benv\(\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\)|Deno\.env\.get\(\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\)/g;
  for (const m of text.matchAll(re)) add(m[1] || m[2] || m[4] || m[5], m[3]);
  for (const m of text.matchAll(URL_RE)) items.push({ type: 'literal', value: m[1], from });
  for (const m of text.matchAll(/\bhost\s*:\s*["'`]([^"'`]+)["'`]/g)) items.push({ type: 'literal', value: m[1], from });
  if (/\b(dialect|client|type|provider)\s*[:=]\s*["'`](sqlite|sqlite3|better-sqlite3|bun:sqlite|expo-sqlite|sqljs|capacitor)["'`]/.test(text) && !/libsql:\/\/|turso/.test(text)) {
    items.push({ type: 'local', why: 'sqlite', from });
  }
  return items;
}

export function pyRefs(text, from) {
  const items = [];
  const seen = new Set();
  const add = (name, def) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    items.push({ type: 'var', name, def: def ?? null, from });
  };
  const q = `["']([A-Za-z_][A-Za-z0-9_]*)["']`;
  const def = `(?:\\s*,\\s*(?:default\\s*=\\s*)?["']([^"']*)["'])?`;
  const patterns = [
    new RegExp(`os\\.environ\\[\\s*${q}\\s*\\]`, 'g'),
    new RegExp(`(?:os\\.environ\\.get|os\\.getenv|environ\\.get|getenv)\\(\\s*${q}${def}`, 'g'),
    new RegExp(`\\benv(?:\\.(?:str|db|db_url|url))?\\(\\s*${q}${def}`, 'g'),
    new RegExp(`\\bconfig\\(\\s*${q}${def}`, 'g'),
  ];
  for (const re of patterns) for (const m of text.matchAll(re)) add(m[1], m[2]);
  if (/dj_database_url\.config\(/.test(text)) {
    const m = /dj_database_url\.config\([^)]*env\s*=\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/.exec(text);
    const d = /dj_database_url\.config\([^)]*default\s*=\s*["']([^"']+)["']/.exec(text);
    add(m ? m[1] : 'DATABASE_URL', d ? d[1] : null);
  }
  if (/\benv\.db(_url)?\(\s*\)/.test(text)) add('DATABASE_URL');
  for (const m of text.matchAll(URL_RE)) items.push({ type: 'literal', value: m[1], from });
  for (const m of text.matchAll(/["']HOST["']\s*:\s*["']([^"']+)["']/g)) items.push({ type: 'literal', value: m[1], from });
  if (/["']ENGINE["']\s*:\s*["'][\w.]*sqlite3["']/.test(text) && !/["']HOST["']\s*:/.test(text) && !/dj_database_url|env\.db/.test(text)) {
    items.push({ type: 'local', why: 'sqlite3 engine', from });
  }
  return items;
}

// ---------- Prisma ----------
function prismaSchemaFiles(cmd, schemaArg) {
  if (schemaArg) {
    const p = path.resolve(cmd.cwd, schemaArg);
    try {
      if (fs.statSync(p).isDirectory()) return fs.readdirSync(p).filter((f) => f.endsWith('.prisma')).map((f) => path.join(p, f));
      return [p];
    } catch { return []; }
  }
  for (const d of dirsOf(cmd)) {
    const pkg = readText(path.join(d, 'package.json'));
    if (pkg) {
      try {
        const s = JSON.parse(pkg).prisma?.schema;
        if (s && exists(path.resolve(d, s))) return [path.resolve(d, s)];
      } catch { /* ignore */ }
    }
    for (const c of ['prisma/schema.prisma', 'schema.prisma']) if (exists(path.join(d, c))) return [path.join(d, c)];
    const dir = path.join(d, 'prisma', 'schema');
    if (exists(dir)) return fs.readdirSync(dir).filter((f) => f.endsWith('.prisma')).map((f) => path.join(dir, f));
  }
  return [];
}

export function prismaSpec(cmd, { schemaArg, configArg } = {}) {
  const items = [];
  const dirs = dirsOf(cmd);
  const configFile = configArg ? path.resolve(cmd.cwd, configArg)
    : firstExisting(dirs, ['prisma.config.ts', 'prisma.config.mts', 'prisma.config.js', 'prisma.config.mjs', '.config/prisma.ts']);
  let schemaFromConfig = null;
  if (configFile) {
    let text = readText(configFile) || '';
    const from = rel(cmd.root, configFile);
    const sm = /\bschema\s*:\s*["'`]([^"'`]+)["'`]/.exec(text);
    if (sm) schemaFromConfig = path.resolve(path.dirname(configFile), sm[1]);
    text = text.replace(/shadowDatabaseUrl\s*:\s*[^,\n}]+/g, '');
    items.push(...jsRefs(text, from).filter((i) => i.type !== 'local'));
  }
  const files = prismaSchemaFiles(cmd, schemaArg || (schemaFromConfig && path.relative(cmd.cwd, schemaFromConfig)));
  for (const f of files) {
    const text = readText(f) || '';
    const from = rel(cmd.root, f);
    const ds = /datasource\s+\w+\s*\{([\s\S]*?)\}/.exec(text);
    if (!ds) continue;
    const body = ds[1];
    if (/provider\s*=\s*["']sqlite["']/.test(body)) items.push({ type: 'local', why: 'sqlite provider', from });
    for (const m of body.matchAll(/(\w+)\s*=\s*env\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\)/g)) {
      if (m[1] === 'url' || m[1] === 'directUrl') items.push({ type: 'var', name: m[2], from: `${m[1]} in ${from}` });
    }
    for (const m of body.matchAll(/\b(url|directUrl)\s*=\s*["']([^"']+)["']/g)) items.push({ type: 'literal', value: m[2], from });
  }
  if (!items.some((i) => i.type === 'var' || i.type === 'literal' || i.type === 'local')) {
    items.push({ type: 'var', name: 'DATABASE_URL', from: 'Prisma default' });
  }
  const envDirs = [...new Set([...dirs, ...files.map((f) => path.dirname(f)), ...dirs.map((d) => path.join(d, 'prisma'))])];
  return { items, envDirs };
}

// ---------- Drizzle ----------
export function drizzleSpec(cmd, { configArg } = {}) {
  const f = configArg ? path.resolve(cmd.cwd, configArg)
    : firstExisting(dirsOf(cmd), ['drizzle.config.ts', 'drizzle.config.js', 'drizzle.config.mjs', 'drizzle.config.mts', 'drizzle.config.cjs', 'drizzle.config.cts', 'drizzle.config.json']);
  if (!f) return { items: [{ type: 'var', name: 'DATABASE_URL', from: 'no drizzle.config found, assumed' }] };
  const text = readText(f) || '';
  const from = rel(cmd.root, f);
  const items = jsRefs(text, from);
  for (const m of text.matchAll(/\burl\s*:\s*["'`]((?:file:)?[^"'`]+\.(?:db|sqlite|sqlite3))["'`]/g)) items.push({ type: 'literal', value: m[1], from });
  if (!items.length) items.push({ type: 'unknown', why: 'no url found', from });
  return { items };
}

// ---------- Alembic ----------
export function alembicSpec(cmd, { configArg } = {}) {
  const items = [];
  const ini = configArg ? path.resolve(cmd.cwd, configArg) : firstExisting(dirsOf(cmd), ['alembic.ini']);
  const text = ini ? readText(ini) : null;
  let scriptLocation = 'alembic';
  const from = ini ? rel(cmd.root, ini) : 'alembic.ini';
  if (text) {
    const url = /^\s*sqlalchemy\.url\s*=\s*(.+)$/m.exec(text);
    if (url && url[1].trim()) {
      const v = url[1].trim();
      const interp = /^%\(([A-Za-z_][A-Za-z0-9_]*)\)s$/.exec(v);
      if (interp) items.push({ type: 'var', name: interp[1], from });
      else items.push({ type: 'literal', value: v, from: `${from} sqlalchemy.url` });
    }
    const sl = /^\s*script_location\s*=\s*(.+)$/m.exec(text);
    if (sl) scriptLocation = sl[1].trim().replace(/^%\(here\)s\/?/, '');
  }
  const envPy = firstExisting(dirsOf(cmd), [path.join(scriptLocation, 'env.py'), 'alembic/env.py', 'migrations/env.py']);
  if (envPy) {
    const t = readText(envPy) || '';
    const refs = pyRefs(t, rel(cmd.root, envPy));
    items.push(...refs);
    if (!refs.length && /\bsettings\.|get_settings\(|from\s+\S*(config|settings)\s+import/.test(t)) {
      items.push({ type: 'var', name: 'DATABASE_URL', from: `${rel(cmd.root, envPy)} (app settings, assumed)` });
    }
  }
  if (!items.length) items.push({ type: 'var', name: 'DATABASE_URL', from: 'no alembic.ini found, assumed' });
  return { items };
}

// ---------- Rails ----------
function yamlLite(text) {
  // indentation maps of scalars, &anchors, <<: *alias. Enough for database.yml.
  const root = {};
  const anchors = {};
  const stack = [{ indent: -1, obj: root }];
  for (const raw of text.split('\n')) {
    if (/^\s*(#|$)/.test(raw)) continue;
    const m = /^(\s*)([^:#\s][^:]*?):(?:\s+(.*))?$/.exec(raw);
    if (!m) continue;
    const indent = m[1].length;
    const key = m[2].trim().replace(/^["']|["']$/g, '');
    let val = (m[3] || '').replace(/\s+#.*$/, '').trim();
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1].obj;
    if (key === '<<') {
      const a = /^\*(\S+)/.exec(val);
      if (a && anchors[a[1]]) for (const [k, v] of Object.entries(anchors[a[1]])) if (!(k in parent)) parent[k] = v;
      continue;
    }
    const anchor = /^&(\S+)\s*(.*)$/.exec(val);
    if (anchor) val = anchor[2];
    if (!val) {
      const obj = {};
      parent[key] = obj;
      if (anchor) anchors[anchor[1]] = obj;
      stack.push({ indent, obj });
    } else {
      parent[key] = val.replace(/^["']|["']$/g, '');
    }
  }
  return root;
}

function erb(value, from, items) {
  const m = /<%=\s*ENV(?:\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]|\.fetch\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["'](?:\s*,\s*["']([^"']*)["'])?\s*\)(?:\s*\{\s*["']([^"']*)["']\s*\})?)(?:\s*\|\|\s*["']([^"']*)["'])?\s*%>/.exec(value);
  if (m) items.push({ type: 'var', name: m[1] || m[2], def: m[3] ?? m[4] ?? m[5] ?? null, from });
  else if (!value.includes('<%')) items.push({ type: 'literal', value, from });
  else items.push({ type: 'unknown', why: 'ERB expression prodfence cannot read', from });
}

export function railsSpec(cmd, railsEnv) {
  const f = firstExisting(dirsOf(cmd), ['config/database.yml']);
  const items = [{ type: 'var', name: 'DATABASE_URL', from: 'Rails reads DATABASE_URL', optional: true }];
  if (!f) return { items: [...items, { type: 'unknown', why: 'no config/database.yml', from: 'config/database.yml' }] };
  const doc = yamlLite(readText(f) || '');
  const section = doc[railsEnv];
  const from = `config/database.yml (${railsEnv})`;
  if (!section || typeof section !== 'object') return { items: [...items, { type: 'unknown', why: `no "${railsEnv}" section`, from }] };
  const dbs = 'adapter' in section || 'url' in section || 'host' in section ? [section] : Object.values(section).filter((v) => v && typeof v === 'object');
  for (const db of dbs) {
    if (/sqlite/.test(db.adapter || '') && !db.url && !db.host) { items.push({ type: 'local', why: 'sqlite3 adapter', from }); continue; }
    if (db.url) erb(db.url, from, items);
    else if (db.host) erb(db.host, from, items);
    else items.push({ type: 'local', why: 'no host (local socket)', from });
  }
  return { items };
}

// ---------- Django ----------
export function djangoSpec(cmd, settingsModule) {
  const dirs = dirsOf(cmd);
  let mod = settingsModule;
  if (!mod) {
    const mp = firstExisting(dirs, ['manage.py']);
    const t = mp ? readText(mp) || '' : '';
    const m = /DJANGO_SETTINGS_MODULE["']\s*,\s*["']([\w.]+)["']/.exec(t);
    if (m) mod = m[1];
  }
  if (!mod) return { items: [{ type: 'unknown', why: 'could not find DJANGO_SETTINGS_MODULE', from: 'manage.py' }] };
  const base = mod.replace(/\./g, '/');
  const f = firstExisting(dirs, [base + '.py', base + '/__init__.py']);
  if (!f) return { items: [{ type: 'unknown', why: `settings module ${mod} not found`, from: mod }] };
  let text = readText(f) || '';
  for (const m of text.matchAll(/from\s+\.(\w+)\s+import\s+\*/g)) text += '\n' + (readText(path.join(path.dirname(f), m[1] + '.py')) || '');
  const block = /DATABASES\s*=\s*\{[\s\S]*?\n\}/.exec(text);
  const items = pyRefs(block ? block[0] : text, rel(cmd.root, f));
  if (!items.length) items.push({ type: 'unknown', why: 'no DATABASES setting found', from: rel(cmd.root, f) });
  return { items };
}

// ---------- Knex / Sequelize / TypeORM ----------
function jsConfigSpec(cmd, file, names) {
  const f = file ? path.resolve(cmd.cwd, file) : firstExisting(dirsOf(cmd), names);
  if (!f) return { items: [{ type: 'var', name: 'DATABASE_URL', from: `no ${names[0]} found, assumed` }] };
  const from = rel(cmd.root, f);
  const items = jsRefs(readText(f) || '', from);
  return { items: items.length ? items : [{ type: 'unknown', why: 'no connection found', from }] };
}

export function knexSpec(cmd, { configArg } = {}) {
  return jsConfigSpec(cmd, configArg, ['knexfile.js', 'knexfile.ts', 'knexfile.cjs', 'knexfile.mjs']);
}

export function typeormSpec(cmd, { dataSource } = {}) {
  return jsConfigSpec(cmd, dataSource, ['src/data-source.ts', 'data-source.ts', 'src/data-source.js', 'ormconfig.json', 'ormconfig.ts', 'ormconfig.js']);
}

export function sequelizeSpec(cmd, { configArg, env } = {}) {
  const names = ['config/config.json', 'config/config.js', 'config/database.json', 'config/database.js'];
  const f = configArg ? path.resolve(cmd.cwd, configArg) : firstExisting(dirsOf(cmd), names);
  if (f && f.endsWith('.json')) {
    const from = rel(cmd.root, f);
    try {
      const c = JSON.parse(readText(f) || '{}')[env] || {};
      const items = [];
      if (c.use_env_variable) items.push({ type: 'var', name: c.use_env_variable, from: `${from} (${env})` });
      if (c.url) items.push({ type: 'literal', value: c.url, from: `${from} (${env})` });
      if (c.host) items.push({ type: 'literal', value: c.host, from: `${from} (${env})` });
      if (c.dialect === 'sqlite') items.push({ type: 'local', why: 'sqlite dialect', from });
      if (!items.length) items.push({ type: 'local', why: 'no host (defaults to localhost)', from: `${from} (${env})` });
      return { items };
    } catch { /* fall through */ }
  }
  return jsConfigSpec(cmd, configArg, names);
}

export function supabaseLinkedRef(cmd) {
  for (const d of dirsOf(cmd)) {
    const t = readText(path.join(d, 'supabase', '.temp', 'project-ref'));
    if (t && t.trim()) return t.trim();
  }
  return null;
}
