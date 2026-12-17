#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze } from './engine.js';
import { handleHook } from './hooks.js';
import { findRoot, loadState, saveState, readDotenv, exists, CONFIG_FILE, DEFAULT_ENV_FILES, rel } from './project.js';
import { parseLocation, classifyLocation, providerOf, supabaseRef, isLocalHost } from './hosts.js';

const VERSION = '0.1.0';
const HELP = `prodfence ${VERSION}: your agent can wipe any database except prod.

  prodfence explain "<command>"      verdict, target, and where the target came from
  prodfence check "<command>"        exit 0 = allowed, 2 = blocked (message on stdout)
  prodfence hook claude|codex|cursor read the agent's hook JSON on stdin, answer on stdout
  prodfence init [--provider neon|supabase|docker] [--force]   write ${CONFIG_FILE}
  prodfence trust-branch <url>       trust a branch database the agent just created

Options: --cwd <dir>  analyze as if run from <dir>; --json  machine-readable explain.
`;

function argValue(args, flag) {
  const i = args.indexOf(flag);
  if (i < 0) return null;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function explain(r, command) {
  const lines = [];
  lines.push(`${r.decision === 'deny' ? 'DENY ' : 'ALLOW'}  ${command}`);
  if (r.configError) lines.push(`  warning: ${r.configError}`);
  if (!r.findings.length && !r.guards.length) lines.push('  no destructive database operation found');
  for (const f of r.findings) {
    lines.push(`  ${f.verdict === 'deny' ? 'x' : 'ok'} ${f.op}: would ${f.effect}`);
    for (const t of f.resolved) {
      const label = t.class === 'unknown' ? `unknown (${t.why})` : `${t.host}  [${t.class}${t.provider ? ', ' + t.provider : ''}${t.why && t.class !== 'remote' ? ', ' + t.why : ''}]`;
      lines.push(`      target: ${label}`);
      if (t.source) lines.push(`      from:   ${t.source}${t.via ? ` (${t.via})` : ''}`);
    }
  }
  for (const g of r.guards) lines.push(`  x ${g}`);
  if (r.decision === 'deny') lines.push('', 'Message for the agent:', r.message);
  return lines.join('\n');
}

function scanProjectHosts(root, env) {
  const out = [];
  for (const f of DEFAULT_ENV_FILES.concat(['.env.production', '.env.staging', 'prisma/.env'])) {
    const d = readDotenv(path.join(root, f));
    if (!d) continue;
    for (const [k, v] of Object.entries(d)) {
      const loc = parseLocation(v);
      if (loc.kind === 'url' || loc.kind === 'socket' || loc.kind === 'sqlite') out.push({ file: f, key: k, loc });
    }
  }
  for (const k of ['DATABASE_URL', 'DIRECT_URL', 'POSTGRES_URL', 'POSTGRES_PRISMA_URL', 'POSTGRES_URL_NON_POOLING', 'MONGODB_URI', 'REDIS_URL']) {
    if (env[k]) out.push({ file: 'process env', key: k, loc: parseLocation(env[k]) });
  }
  return out.filter((x) => x.loc.kind === 'url');
}

function init(args, cwd) {
  const root = findRoot(cwd);
  const file = path.join(root, CONFIG_FILE);
  const force = args.includes('--force');
  const found = scanProjectHosts(root, process.env);
  let provider = argValue(args, '--provider');
  if (!provider) {
    const p = found.map((x) => providerOf(x.loc.hosts[0], x.loc.user)).find(Boolean);
    provider = p || (exists(path.join(root, '.neon')) ? 'neon' : 'docker');
  }
  const out = [];
  if (exists(file) && !force) out.push(`${CONFIG_FILE} already exists in ${root} (use --force to overwrite).`);
  else {
    const config = { provider, hosts: {} };
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
    out.push(`Wrote ${file}`);
  }
  if (found.length) {
    out.push('', 'Database URLs found in this project:');
    for (const x of found) {
      const c = classifyLocation(x.loc, {});
      out.push(`  ${x.file} ${x.key}: ${c.host} [${c.class}]`);
    }
  }
  out.push('', `Remote hosts are blocked by default. To treat a host as local or throwaway, add it under "hosts",`,
    `for example "hosts": {"db.internal": "local"}. Branch recipe used in messages: ${provider}.`);
  return out.join('\n');
}

function trustBranch(args, cwd) {
  const value = args[0];
  if (!value) return { code: 1, text: 'usage: prodfence trust-branch <connection-url-or-host>' };
  const root = findRoot(cwd);
  const loc = parseLocation(value);
  const host = loc.hosts && loc.hosts[0];
  if (!host) return { code: 1, text: 'prodfence: could not find a host in that value.' };
  if (isLocalHost(host)) return { code: 0, text: `${host} is local: nothing to trust.` };
  const ref = supabaseRef(host, loc.user);
  const state = loadState(root);
  const known = scanProjectHosts(root, process.env);
  const clash = known.find((k) => k.loc.hosts[0] === host && (!ref || supabaseRef(k.loc.hosts[0], k.loc.user) === ref));
  if (state.blockedHosts.includes(host) && !ref) return { code: 2, text: `Refused: prodfence already blocked a command aimed at ${host}. A branch has its own host.` };
  if (clash) return { code: 2, text: `Refused: ${host} is the database in ${clash.file} ${clash.key}. A branch has its own host.` };
  if (!state.trustedHosts.some((t) => t.host === host && t.ref === ref)) {
    state.trustedHosts.push({ host, ref: ref || undefined, addedAt: new Date().toISOString() });
    saveState(root, state);
  }
  return { code: 0, text: `Trusted ${host}${ref ? ` (project ${ref})` : ''} as a branch in ${rel(root, path.join(root, '.prodfence/state.json'))}.` };
}

export function main(argv) {
  const args = argv.slice();
  const cwdArg = argValue(args, '--cwd');
  const cwd = cwdArg ? path.resolve(cwdArg) : process.cwd();
  const json = args.includes('--json');
  if (json) args.splice(args.indexOf('--json'), 1);
  const cmd = args.shift();
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { process.stdout.write(HELP); return 0; }
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') { process.stdout.write(VERSION + '\n'); return 0; }
  if (cmd === 'hook') {
    const r = handleHook(args[0], readStdin(), { cwd });
    if (r.stdout) process.stdout.write(r.stdout + '\n');
    if (r.stderr) process.stderr.write(r.stderr + '\n');
    return r.exitCode;
  }
  if (cmd === 'explain' || cmd === 'check') {
    const command = args.join(' ');
    if (!command) { process.stderr.write(`usage: prodfence ${cmd} "<command>"\n`); return 1; }
    const r = analyze(command, { cwd });
    if (cmd === 'explain') {
      process.stdout.write((json ? JSON.stringify(r, null, 2) : explain(r, command)) + '\n');
      return 0;
    }
    process.stdout.write((r.decision === 'deny' ? r.message : 'allow') + '\n');
    return r.decision === 'deny' ? 2 : 0;
  }
  if (cmd === 'init') { process.stdout.write(init(args, cwd) + '\n'); return 0; }
  if (cmd === 'trust-branch') { const r = trustBranch(args, cwd); process.stdout.write(r.text + '\n'); return r.code; }
  process.stderr.write(`prodfence: unknown command "${cmd}"\n\n${HELP}`);
  return 1;
}

function isMain() {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}
if (isMain()) process.exitCode = main(process.argv.slice(2));
