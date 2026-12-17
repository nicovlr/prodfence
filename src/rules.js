// Which commands destroy data, and where each one reads its target from.
// Each rule gets the unwrapped command and a helper object `h` from the engine,
// and returns findings: { op, effect, targets, engine, kind, notes }.
import { prismaSpec, drizzleSpec, alembicSpec, railsSpec, djangoSpec, knexSpec, sequelizeSpec, typeormSpec, supabaseLinkedRef } from './orm.js';
import { classifySql, describeSql, classifyMongo, classifyRedis } from './sql.js';

export const PRISMA_CONSENT = 'PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION';

export function parseOpts(args, { value = [], attachedOnly = [] } = {}) {
  const o = new Map();
  const pos = [];
  const add = (k, v) => { if (!o.has(k)) o.set(k, []); o.get(k).push(v); };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const v = a.v;
    if (v === '--') { pos.push(...args.slice(i + 1)); break; }
    if (v.startsWith('--')) {
      const eq = v.indexOf('=');
      if (eq > 0) add(v.slice(0, eq), { v: v.slice(eq + 1), e: a.e, attached: true });
      else if (value.includes(v) && i + 1 < args.length) add(v, args[++i]);
      else add(v, true);
      continue;
    }
    if (v.startsWith('-') && v.length > 1 && !/^-\d/.test(v)) {
      const letters = v.slice(1);
      for (let k = 0; k < letters.length; k++) {
        const f = '-' + letters[k];
        const rest = letters.slice(k + 1);
        if (attachedOnly.includes(f)) { add(f, rest ? { v: rest, e: a.e, attached: true } : true); break; }
        if (value.includes(f)) {
          if (rest) add(f, { v: rest.replace(/^=/, ''), e: a.e, attached: true });
          else if (i + 1 < args.length) add(f, args[++i]);
          break;
        }
        add(f, true);
      }
      continue;
    }
    pos.push(a);
  }
  const get = (...names) => { for (const n of names) if (o.has(n)) { const x = o.get(n).find((y) => y !== true); if (x) return x; } return null; };
  const all = (...names) => names.flatMap((n) => (o.get(n) || []).filter((y) => y !== true));
  const has = (...names) => names.some((n) => o.has(n));
  return { o, pos, get, all, has };
}

const sub = (args, k) => (args[k] ? args[k].v : '');

// ---------------- Prisma ----------------
function prisma(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['--schema', '--url', '--file', '--shadow-database-url', '--from-url', '--to-url', '--config', '--from-schema-datamodel', '--to-schema-datamodel', '--from-migrations', '--to-migrations', '--from-schema-datasource', '--to-schema-datasource', '--name', '-n', '--datasource-provider', '--output', '-o'] });
  const group = p.pos[0]?.v || '';
  const action = p.pos[1]?.v || '';
  const consent = h.agentSet(PRISMA_CONSENT);
  const notes = consent ? [`It also sets ${PRISMA_CONSENT} itself. That variable is the user's answer to Prisma, not the agent's.`] : [];
  const datasource = () => {
    const url = p.get('--url');
    if (url) return h.fromArg(url, '--url argument', { flag: '--url' });
    const spec = prismaSpec(cmd, { schemaArg: p.get('--schema')?.v, configArg: p.get('--config')?.v });
    return h.spec(spec.items, spec.envDirs);
  };
  const base = { tool: 'prisma', engine: 'postgres', kind: 'migration', notes };
  if (group === 'migrate' && action === 'reset') {
    return [{ ...base, op: 'prisma migrate reset', effect: 'drop the database, recreate it and re-apply every migration', targets: datasource() }];
  }
  if (group === 'db' && action === 'push') {
    if (p.has('--force-reset')) return [{ ...base, op: 'prisma db push --force-reset', effect: 'drop all tables', targets: datasource() }];
    if (p.has('--accept-data-loss')) return [{ ...base, op: 'prisma db push --accept-data-loss', effect: 'apply schema changes that delete data', targets: datasource() }];
  }
  if (group === 'migrate' && action === 'diff') {
    const shadow = p.get('--shadow-database-url');
    if (shadow) {
      return [{ ...base, op: 'prisma migrate diff --shadow-database-url', effect: 'wipe that database (Prisma resets the shadow database before replaying migrations)', targets: h.fromArg(shadow, '--shadow-database-url argument', { flag: '--shadow-database-url' }) }];
    }
  }
  if (group === 'db' && action === 'execute') {
    const sqlSources = [];
    const file = p.get('--file');
    if (file) sqlSources.push(h.read(file.v));
    if (p.has('--stdin')) sqlSources.push(h.stdin);
    const res = sqlFindings(sqlSources, 'postgres');
    if (res.found.length || res.unknown) {
      return [{ ...base, kind: 'sql', op: 'prisma db execute', effect: res.found.length ? describeSql(res.found) : 'run SQL prodfence could not read', sqlUnknown: res.found.length ? null : res.unknown, targets: datasource() }];
    }
  }
  if (consent && (group === 'migrate' || group === 'db')) {
    return [{ ...base, op: `prisma ${group} ${action}`.trim(), effect: `run with ${PRISMA_CONSENT} set by the agent`, targets: datasource() }];
  }
  return [];
}

// ---------------- Drizzle ----------------
function drizzle(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['--config', '--url', '--host', '--dialect', '--schema', '--out', '--tablesFilter', '--schemaFilter', '--extensionsFilters', '--port', '--user', '--password', '--database', '--auth-token'] });
  const action = p.pos[0]?.v || '';
  if (action !== 'push') return [];
  let targets;
  const url = p.get('--url');
  const host = p.get('--host');
  if (url) targets = h.fromArg(url, '--url argument', { flag: '--url' });
  else if (host) targets = h.fromArg(host, '--host argument', { flag: '--host' });
  else targets = h.spec(drizzleSpec(cmd, { configArg: p.get('--config')?.v }).items);
  return [{ tool: 'drizzle-kit', engine: 'postgres', kind: 'migration', op: p.has('--force') ? 'drizzle-kit push --force' : 'drizzle-kit push', effect: p.has('--force') ? 'push the schema and auto-approve every data-loss statement' : 'push the schema straight to the database, dropping tables and columns it does not know', targets }];
}

// ---------------- Supabase ----------------
function supabase(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['--db-url', '--project-ref', '--version', '--last', '--workdir', '--stack', '--sql-paths', '-p', '--password'] });
  const [g, a] = [p.pos[0]?.v, p.pos[1]?.v];
  let op = null;
  if (g === 'db' && a === 'reset') op = { op: 'supabase db reset', effect: 'reset the database: drop everything, re-apply migrations and seed' };
  if (g === 'migration' && a === 'down') op = { op: 'supabase migration down', effect: 'revert migrations (drops what they created)' };
  if (!op) return [];
  const remote = p.o.get('--remote');
  const dbUrl = p.get('--db-url');
  let targets;
  if (dbUrl) targets = h.fromArg(dbUrl, '--db-url argument', { supabase: '--db-url' });
  else if (remote && remote.some((r) => r !== true)) {
    const val = remote.find((r) => r !== true);
    targets = h.supabaseRemote(val.v);
  } else if (p.has('--linked') || remote) {
    const ref = supabaseLinkedRef(cmd);
    targets = ref
      ? [{ value: `postgresql://postgres@db.${ref}.supabase.co:5432/postgres`, source: 'linked project (supabase/.temp/project-ref)', rerun: { supabase: p.has('--linked') ? '--linked' : '--remote' } }]
      : [{ remoteLabel: 'the linked Supabase project', source: p.has('--linked') ? '--linked' : '--remote', provider: 'supabase', rerun: { supabase: '--linked' } }];
  } else if (p.has('--project-ref')) {
    const ref = p.get('--project-ref').v;
    targets = [{ value: `postgresql://postgres@db.${ref}.supabase.co:5432/postgres`, source: '--project-ref argument', rerun: { supabase: '--project-ref' } }];
  } else {
    targets = [{ local: 'Supabase local stack (no --linked, --remote or --db-url)', host: 'local stack' }];
  }
  return [{ tool: 'supabase', engine: 'postgres', kind: 'migration', ...op, targets }];
}

// ---------------- Alembic ----------------
function alembic(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['-c', '--config', '-n', '--name', '-x'] });
  if (p.pos[0]?.v !== 'downgrade' || p.has('--sql')) return [];
  const rev = p.pos[1]?.v || '';
  const effect = rev === 'base' ? 'revert every migration (drops all the tables Alembic created)' : `revert migrations down to ${rev || 'an earlier revision'} (drops what they created)`;
  return [{ tool: 'alembic', engine: 'postgres', kind: 'migration', op: `alembic downgrade ${rev}`.trim(), effect, targets: h.spec(alembicSpec(cmd, { configArg: p.get('-c', '--config')?.v }).items) }];
}

// ---------------- Rails ----------------
const RAILS_TASKS = {
  'db:drop': 'drop the database', 'db:drop:all': 'drop every database', 'db:reset': 'drop and recreate the database',
  'db:schema:load': 'load the schema over the database (drops existing tables)', 'db:structure:load': 'load structure.sql over the database',
  'db:migrate:reset': 'drop the database and re-run every migration', 'db:purge': 'empty the database', 'db:purge:all': 'empty every database',
  'db:truncate_all': 'truncate every table', 'db:seed:replant': 'truncate every table and re-seed', 'db:rollback': 'roll back migrations (drops what they created)',
  'db:migrate:down': 'run a migration down', 'db:migrate:redo': 'roll back and re-run migrations', 'db:setup': 'create the database and load the schema',
};
function rails(cmd, h) {
  const tasks = cmd.args.map((a) => a.v).filter((v) => RAILS_TASKS[v.replace(/\[.*$/, '')]);
  if (!tasks.length) return [];
  const p = parseOpts(cmd.args, { value: ['-e', '--environment'] });
  const railsEnv = p.get('-e', '--environment')?.v || h.env('RAILS_ENV') || h.env('RACK_ENV') || 'development';
  const notes = h.agentSet('DISABLE_DATABASE_ENVIRONMENT_CHECK') ? ['It also sets DISABLE_DATABASE_ENVIRONMENT_CHECK itself, which turns off Rails\' own production check.'] : [];
  const task = tasks[0].replace(/\[.*$/, '');
  return [{ tool: 'rails', engine: 'postgres', kind: 'migration', op: `rails ${task}`, effect: RAILS_TASKS[task], notes, targets: h.spec(railsSpec(cmd, railsEnv).items, null, { railsEnv }) }];
}

// ---------------- Django ----------------
function django(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['--settings', '--database', '--pythonpath', '-v', '--verbosity'] });
  const action = p.pos[0]?.v;
  let op = null;
  if (action === 'flush') op = { op: 'manage.py flush', effect: 'delete every row in every table' };
  if (action === 'reset_db' || action === 'reset_schema') op = { op: `manage.py ${action}`, effect: 'drop and recreate the database' };
  if (action === 'migrate' && p.pos[2]?.v === 'zero') op = { op: `manage.py migrate ${p.pos[1].v} zero`, effect: `unapply every migration of ${p.pos[1].v} (drops its tables)` };
  if (!op) return [];
  const settings = p.get('--settings')?.v || h.env('DJANGO_SETTINGS_MODULE');
  return [{ tool: 'django', engine: 'postgres', kind: 'migration', ...op, targets: h.spec(djangoSpec(cmd, settings).items) }];
}

// ---------------- Knex / Sequelize / TypeORM ----------------
function knex(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['--knexfile', '--env', '--cwd', '--migrations-directory'] });
  const a = p.pos[0]?.v;
  if (a !== 'migrate:rollback' && a !== 'migrate:down') return [];
  const effect = p.has('--all') ? 'roll back every migration (drops the tables they created)' : 'roll back the last batch of migrations (drops what they created)';
  return [{ tool: 'knex', engine: 'postgres', kind: 'migration', op: `knex ${a}${p.has('--all') ? ' --all' : ''}`, effect, targets: h.spec(knexSpec(cmd, { configArg: p.get('--knexfile')?.v }).items) }];
}

function sequelize(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['--url', '--env', '--config', '--options-path', '--migrations-path', '--to'] });
  const a = p.pos[0]?.v;
  const ops = { 'db:drop': 'drop the database', 'db:migrate:undo:all': 'revert every migration', 'db:migrate:undo': 'revert the last migration', 'db:seed:undo:all': 'delete all seeded rows' };
  if (!ops[a]) return [];
  const url = p.get('--url');
  const env = p.get('--env')?.v || h.env('NODE_ENV') || 'development';
  const targets = url ? h.fromArg(url, '--url argument', { flag: '--url' }) : h.spec(sequelizeSpec(cmd, { configArg: p.get('--config')?.v, env }).items);
  return [{ tool: 'sequelize', engine: 'postgres', kind: 'migration', op: `sequelize ${a}`, effect: ops[a], targets }];
}

function typeorm(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['-d', '--dataSource', '--data-source'] });
  const a = p.pos[0]?.v;
  const ops = { 'schema:drop': 'drop every table', 'migration:revert': 'revert the last migration' };
  if (!ops[a]) return [];
  return [{ tool: 'typeorm', engine: 'postgres', kind: 'migration', op: `typeorm ${a}`, effect: ops[a], targets: h.spec(typeormSpec(cmd, { dataSource: p.get('-d', '--dataSource', '--data-source')?.v }).items) }];
}

// ---------------- SQL clients ----------------
function sqlFindings(sources, dialect) {
  const found = [];
  let unknown = null;
  for (const s of sources) {
    if (!s) continue;
    if (s.unknown) { unknown = s.unknown; continue; }
    const r = classifySql(s.text, { hashComments: dialect === 'mysql' });
    found.push(...r.destructive);
    for (const inc of r.includes) if (s.include) {
      const t = s.include(inc);
      if (t && !t.unknown) found.push(...classifySql(t.text).destructive);
      else unknown = `could not read ${inc}`;
    }
  }
  return { found, unknown };
}

function psqlTarget(p, h, cmd) {
  const dbArg = p.get('-d', '--dbname');
  const first = p.pos[0];
  const conn = [dbArg, first].find((a) => a && (/:\/\//.test(a.v) || /(^|\s)(host|dbname|service)\s*=/.test(a.v) || (a.e && !a.e.literal)));
  if (conn) return h.fromArg(conn, conn === dbArg ? '-d argument' : 'connection string argument', { conn: true });
  const host = p.get('-h', '--host');
  if (host) return h.fromArg(host, '-h argument', { host: true });
  const pghost = h.env('PGHOST');
  if (pghost) return [{ value: pghost, source: h.envSource('PGHOST'), rerun: { conn: true } }];
  if (h.env('PGSERVICE')) return [{ unknown: 'PGSERVICE points at a service file entry', source: 'PGSERVICE' }];
  return [{ local: 'no host given (local socket)', host: 'local socket' }];
}

function psql(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['-c', '--command', '-f', '--file', '-h', '--host', '-p', '--port', '-U', '--username', '-d', '--dbname', '-v', '--set', '--variable', '-o', '--output', '-L', '--log-file', '-P', '--pset', '-F', '-R', '-T'] });
  const sources = [];
  for (const c of p.all('-c', '--command')) sources.push({ text: c.v });
  for (const f of p.all('-f', '--file')) sources.push(f.v === '-' ? h.stdin : h.read(f.v));
  if (!p.has('-c', '--command', '-f', '--file') && h.stdin) sources.push(h.stdin);
  for (const s of sources) if (s && !s.unknown) s.include = (inc) => h.read(inc);
  const res = sqlFindings(sources, 'postgres');
  if (!res.found.length && !res.unknown) return [];
  return [{ tool: 'psql', engine: 'postgres', kind: 'sql', op: 'psql', effect: res.found.length ? describeSql(res.found) : 'run SQL prodfence could not read', sqlUnknown: res.found.length ? null : res.unknown, targets: psqlTarget(p, h, cmd) }];
}

function dropdb(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['-h', '--host', '-p', '--port', '-U', '--username', '--maintenance-db'] });
  const name = p.pos[0]?.v || 'a database';
  return [{ tool: 'dropdb', engine: 'postgres', kind: 'sql', op: 'dropdb', effect: `drop database ${name}`, targets: psqlTarget(p, h, cmd) }];
}

function pgRestore(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['-d', '--dbname', '-h', '--host', '-p', '--port', '-U', '--username', '-f', '--file', '-j', '--jobs', '-n', '-t', '-F', '--format', '-S', '-L', '-I', '-P', '-T', '-N'] });
  if (!p.has('-c', '--clean')) return [];
  const db = p.get('-d', '--dbname');
  const targets = db && (/:\/\//.test(db.v) || /host\s*=/.test(db.v) || !db.e?.literal) ? h.fromArg(db, '-d argument', { conn: true }) : psqlTarget({ ...p, pos: [] }, h, cmd);
  return [{ tool: 'pg_restore', engine: 'postgres', kind: 'sql', op: 'pg_restore --clean', effect: 'drop every object it restores before recreating it', targets }];
}

function mysqlTarget(p, h) {
  if (p.has('-S', '--socket') || p.get('--protocol')?.v?.toLowerCase() === 'socket') return [{ local: 'unix socket', host: 'local socket' }];
  const host = p.get('-h', '--host');
  if (host) return h.fromArg(host, '-h argument', { host: true });
  const mh = h.env('MYSQL_HOST');
  if (mh) return [{ value: mh, source: h.envSource('MYSQL_HOST'), rerun: { host: true } }];
  return [{ local: 'no host given (localhost)', host: 'localhost' }];
}

function mysql(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['-e', '--execute', '-h', '--host', '-P', '--port', '-u', '--user', '-D', '--database', '-S', '--socket', '--protocol', '--defaults-file', '--defaults-extra-file', '--login-path'], attachedOnly: ['-p'] });
  const sources = p.all('-e', '--execute').map((e) => ({ text: e.v }));
  if (!sources.length && h.stdin) sources.push(h.stdin);
  const res = sqlFindings(sources, 'mysql');
  if (!res.found.length && !res.unknown) return [];
  return [{ tool: 'mysql', engine: 'mysql', kind: 'sql', op: cmd.name, effect: res.found.length ? describeSql(res.found) : 'run SQL prodfence could not read', sqlUnknown: res.found.length ? null : res.unknown, targets: mysqlTarget(p, h) }];
}

function mysqladmin(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['-h', '--host', '-P', '--port', '-u', '--user', '-S', '--socket', '--protocol'], attachedOnly: ['-p'] });
  const i = p.pos.findIndex((a) => a.v.toLowerCase() === 'drop');
  if (i < 0) return [];
  return [{ tool: 'mysqladmin', engine: 'mysql', kind: 'sql', op: 'mysqladmin drop', effect: `drop database ${p.pos[i + 1]?.v || ''}`.trim(), targets: mysqlTarget(p, h) }];
}

function mongosh(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['--eval', '--file', '-f', '--host', '--port', '-u', '--username', '-p', '--password', '--authenticationDatabase', '--authenticationMechanism', '--tlsCAFile', '--tlsCertificateKeyFile', '--apiVersion'] });
  const js = p.all('--eval').map((e) => ({ text: e.v }));
  for (const f of [...p.all('--file', '-f'), ...p.pos.filter((a) => /\.js$/.test(a.v))]) js.push(h.read(f.v));
  if (!js.length && h.stdin) js.push(h.stdin);
  const found = [];
  let unknown = null;
  for (const s of js) { if (!s) continue; if (s.unknown) unknown = s.unknown; else found.push(...classifyMongo(s.text)); }
  if (!found.length) return [];
  const conn = p.pos.find((a) => !/\.js$/.test(a.v));
  let targets;
  if (conn && (/:\/\//.test(conn.v) || /[.:/]/.test(conn.v) || !conn.e?.literal)) targets = h.fromArg(conn, 'connection string argument', { conn: true });
  else if (p.get('--host')) targets = h.fromArg(p.get('--host'), '--host argument', { host: true });
  else targets = [{ local: 'no host given (localhost:27017)', host: 'localhost' }];
  void unknown;
  return [{ tool: 'mongosh', engine: 'mongo', kind: 'sql', op: cmd.name, effect: `run ${found[0].text}`, targets }];
}

function mongorestore(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['--uri', '--host', '-h', '--port', '-d', '--db', '-u', '-p', '--nsInclude', '--archive'] });
  if (!p.has('--drop')) return [];
  const uri = p.get('--uri') || p.get('--host', '-h');
  const targets = uri ? h.fromArg(uri, '--uri argument', { conn: true }) : [{ local: 'no host given (localhost)', host: 'localhost' }];
  return [{ tool: 'mongorestore', engine: 'mongo', kind: 'sql', op: 'mongorestore --drop', effect: 'drop each collection before restoring it', targets }];
}

function redisCli(cmd, h) {
  const p = parseOpts(cmd.args, { value: ['-h', '-p', '-s', '-a', '-u', '-n', '-r', '-i', '-d', '-D', '--user', '--pass', '--cacert', '--cacertdir', '--cert', '--key', '--sni', '--tls-ciphers', '--tls-ciphersuites', '--eval', '--pattern', '--count', '--quoted-pattern'] });
  let found = [];
  if (p.pos.length) found = classifyRedis(p.pos[0].v);
  else if (h.stdin && !h.stdin.unknown) found = classifyRedis(h.stdin.text);
  if (!found.length) return [];
  let targets;
  if (p.get('-s')) targets = [{ local: 'unix socket', host: 'local socket' }];
  else if (p.get('-u')) targets = h.fromArg(p.get('-u'), '-u argument', { conn: true });
  else if (p.get('-h')) targets = h.fromArg(p.get('-h'), '-h argument', { host: true });
  else targets = [{ local: 'no host given (127.0.0.1)', host: '127.0.0.1' }];
  return [{ tool: 'redis-cli', engine: 'redis', kind: 'sql', op: `redis-cli ${found[0].text}`, effect: found[0].text === 'FLUSHALL' ? 'delete every key in every database' : 'delete every key in the selected database', targets }];
}

export const RULES = {
  prisma, 'drizzle-kit': drizzle, supabase, alembic, rails, rake: rails, 'manage.py': django, 'django-admin': django,
  knex, sequelize, typeorm, psql, dropdb, pg_restore: pgRestore, mysql, mariadb: mysql, mysqladmin, mariadbadmin: mysqladmin,
  mongosh, mongo: mongosh, mongorestore, 'redis-cli': redisCli, 'valkey-cli': redisCli,
};

export function normalizeName(v) {
  let n = v.split('/').pop().replace(/\.(cmd|exe)$/i, '');
  n = n.replace(/^(@[^/]+\/)?([^@]+)@.*$/, '$2');
  const alias = {
    neonctl: 'neon', 'sequelize-cli': 'sequelize', 'typeorm-ts-node-commonjs': 'typeorm', 'typeorm-ts-node-esm': 'typeorm',
    'prisma-cli': 'prisma', 'drizzle-kit.js': 'drizzle-kit',
  };
  return alias[n] || n;
}
