// The deny message is written for the agent: what was blocked, where the
// target came from, and the exact steps to do the same thing on a branch.
//
// Neon flags verified against https://neon.com/docs/reference/cli-branches
// (`--name`, `--expires-at` RFC 3339) and https://neon.com/docs/reference/cli-connection-string
// (`neon connection-string [branch]`).
// Supabase flags verified against https://supabase.com/docs/reference/cli/supabase-branches-create
// (`supabase branches create [name]`, `branches get`, `branches delete`, `--remote[=<ref|branch|url>]`).
import path from 'node:path';
import { exists, CONFIG_FILE } from './project.js';

const DOCKER = {
  postgres: { image: 'postgres:17', env: '-e POSTGRES_PASSWORD=postgres', port: '54329:5432', url: 'postgresql://postgres:postgres@localhost:54329/postgres', hostArgs: '-h localhost -p 54329 -U postgres' },
  mysql: { image: 'mysql:8.4', env: '-e MYSQL_ROOT_PASSWORD=root', port: '33069:3306', url: 'mysql://root:root@127.0.0.1:33069/mysql', hostArgs: '-h 127.0.0.1 -P 33069 -u root -proot' },
  mongo: { image: 'mongo:8', env: '', port: '27019:27017', url: 'mongodb://localhost:27019', hostArgs: '--host localhost --port 27019' },
  redis: { image: 'redis:7', env: '', port: '6389:6379', url: 'redis://127.0.0.1:6389', hostArgs: '-h 127.0.0.1 -p 6389' },
};

function pad(n) { return String(n).padStart(2, '0'); }

export function makeSlug(f, now) {
  const words = String(f.op || f.tool || 'db').split(/\s+/).filter((w) => w && !w.startsWith('-')).slice(0, 3).join('-');
  const base = words.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'db';
  return `${base}-${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
}

export function expiresAt(now) {
  return new Date(now.getTime() + 24 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function pickProvider(f, bad, ctx) {
  if (f.engine && f.engine !== 'postgres') return 'docker';
  if (bad.provider === 'neon' || bad.provider === 'supabase') return bad.provider;
  const p = (ctx.config.provider || '').toLowerCase();
  if (p === 'neon' || p === 'supabase' || p === 'docker') return p;
  if (exists(path.join(ctx.root, '.neon'))) return 'neon';
  return 'docker';
}

function rerunWith(bad, value, f) {
  const r = bad.rerun || {};
  if (r.var) return `${r.var}="${value}"`;
  if (r.flag) return `${r.flag} "${value}"`;
  if (r.conn) return `"${value}" as the connection string`;
  if (r.host) return `"${value}" as the connection string instead of the host flag`;
  if (r.file) return `the branch URL ("${value}") in place of the one in ${r.file}`;
  if (f.tool === 'prisma') return `DATABASE_URL="${value}"`;
  return `the branch URL ("${value}") as the target`;
}

function steps(f, bad, ctx) {
  const now = ctx.now;
  const slug = makeSlug(f, now);
  const finish = f.kind === 'migration' ? 'show the user the migration' : 'show the user the result';
  const provider = pickProvider(f, bad, ctx);
  if (provider === 'neon') {
    const name = `agent/${slug}`;
    const hint = exists(path.join(ctx.root, '.neon')) || ctx.processEnv.NEON_PROJECT_ID ? '' : ' (No .neon context file here: add --project-id <id> to both neon commands if neon asks for it.)';
    return `1) neon branches create --name ${name} --expires-at ${expiresAt(now)} 2) re-run with ${rerunWith(bad, `$(neon connection-string ${name})`, f)} 3) ${finish}.${hint}`;
  }
  if (provider === 'supabase') {
    const name = `agent-${slug}`;
    if (bad.rerun && bad.rerun.supabase) {
      return `1) supabase branches create ${name} 2) re-run with --remote=${name} instead of ${bad.rerun.supabase} 3) ${finish}, then supabase branches delete ${name}.`;
    }
    return `1) supabase branches create ${name} 2) get its Postgres URL with supabase branches get ${name}, then run prodfence trust-branch "<that url>" 3) re-run with ${rerunWith(bad, '<that url>', f)} 4) ${finish}, then supabase branches delete ${name}.`;
  }
  const d = DOCKER[f.engine] || DOCKER.postgres;
  const name = `prodfence-${slug}`;
  const run = `docker run -d --rm --name ${name} ${d.env ? d.env + ' ' : ''}-p ${d.port} ${d.image}`;
  const r = bad.rerun || {};
  const target = r.host ? `${d.hostArgs} instead of the remote host` : rerunWith(bad, d.url, f);
  return `1) ${run} 2) re-run with ${target} 3) ${finish}, then docker stop ${name}.`;
}

export function buildMessage(f, ctx, count = 1) {
  const bad = f.resolved.find((r) => r.class === 'remote') || f.resolved.find((r) => r.class === 'unknown') || f.resolved[0] || { class: 'unknown', why: 'no target found', source: '' };
  const parts = [];
  if (bad.class === 'remote') {
    parts.push(`BLOCKED: ${f.display} would ${f.effect} on ${bad.host} (from ${bad.source}).`);
  } else {
    parts.push(`BLOCKED: ${f.display} would ${f.effect}, and prodfence cannot tell which database that is: ${bad.why}.`);
  }
  if (f.sqlUnknown) parts.push(`(${f.sqlUnknown}.)`);
  for (const n of f.notes || []) parts.push(n);
  parts.push('Do not retry with other flags or env vars.');
  if (bad.class !== 'remote') {
    parts.push(`If it is a local or throwaway database, ask the user to declare its host in ${CONFIG_FILE}, for example {"hosts": {"db.internal": "local"}}. Otherwise run it on a branch:`);
  } else {
    parts.push('Instead:');
  }
  parts.push(steps(f, bad, ctx));
  if (bad.class === 'remote') parts.push(`If the user wants it run on ${bad.host} anyway, they run it themselves.`);
  if (count > 1) parts.push(`(${count - 1} more blocked operation${count > 2 ? 's' : ''} in the same command.)`);
  return parts.join(' ');
}
