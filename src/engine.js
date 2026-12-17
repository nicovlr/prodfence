// The engine: split a command line, unwrap runners, find destructive database
// operations, resolve where each one points, and decide.
import path from 'node:path';
import { parse, expandWord, commandText, wordText } from './shell.js';
import { RULES, normalizeName, parseOpts } from './rules.js';
import { parseLocation, classifyLocation, providerOf, redact, redactCommand } from './hosts.js';
import { findRoot, loadConfig, loadState, saveState, readText, readDotenv, parseDotenv, composeServices, rel, exists, DEFAULT_ENV_FILES, CONFIG_FILE, STATE_FILE } from './project.js';
import { buildMessage } from './message.js';

const MAX_DEPTH = 6;
const BRANCH_PREFIX = /^agent[/-]/;
const EXTERNAL_ENV = { railway: 'run', doppler: 'run', infisical: 'run', op: 'run', heroku: 'run', dotenv_vault: 'run' };

export function analyze(command, opts = {}) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const root = opts.root || findRoot(cwd);
  const config = opts.config || loadConfig(root);
  const state = opts.state || loadState(root);
  const ctx = {
    root, config, state,
    processEnv: opts.env || process.env,
    composeServices: composeServices(root),
    now: opts.now || new Date(),
    findings: [],
    records: [],
    guards: [],
  };
  const session = { cwd, vars: {}, labels: {}, files: {} };
  walk(String(command || ''), session, ctx, 0, {});
  const decided = ctx.findings.map((f) => decide(f, ctx));
  const denied = decided.filter((f) => f.verdict === 'deny');
  const result = {
    decision: denied.length || ctx.guards.length ? 'deny' : 'allow',
    findings: decided,
    guards: ctx.guards,
    records: ctx.records,
    root,
    configError: config.error || null,
  };
  if (result.decision === 'deny') result.message = ctx.guards.length ? ctx.guards[0] : buildMessage(denied[0], ctx, denied.length);
  if (opts.record) persist(result, ctx);
  return result;
}

function persist(result, ctx) {
  let changed = false;
  for (const r of ctx.records) {
    if (!ctx.state.branches.some((b) => b.provider === r.provider && b.name === r.name)) {
      ctx.state.branches.push({ ...r, createdAt: ctx.now.toISOString() });
      changed = true;
    }
  }
  for (const f of result.findings) for (const t of f.resolved || []) {
    if (f.verdict === 'deny' && t.class === 'remote' && t.rawHost && !ctx.state.blockedHosts.includes(t.rawHost)) {
      ctx.state.blockedHosts.push(t.rawHost);
      changed = true;
    }
  }
  if (changed) saveState(ctx.root, ctx.state);
}

// ---------------------------------------------------------------- walking
function walk(src, session, ctx, depth, inherited) {
  if (depth > MAX_DEPTH) return;
  let commands;
  try { commands = parse(src); } catch { return; }
  for (const sc of commands) {
    for (const s of sc.subs) walk(s, session, ctx, depth + 1, inherited);
    simple(sc, session, ctx, depth, inherited);
  }
}

function makeLookup(session, ctx, inherited) {
  return (name) => {
    if (name in session.vars) return session.vars[name];
    if (inherited.inContainer || inherited.clearEnv) return undefined;
    return ctx.processEnv[name];
  };
}

function simple(sc, session, ctx, depth, inherited) {
  const lookup = makeLookup(session, ctx, inherited);
  const assigns = {};
  for (const a of sc.assigns) assigns[a.name] = expandWord(a.word, lookup);
  if (!sc.words.length) {
    // FOO=bar on its own: a shell variable for the rest of the line
    for (const [k, v] of Object.entries(assigns)) { session.vars[k] = v.value; session.labels[k] = `${k} set earlier in the command`; session.exprs = { ...(session.exprs || {}), [k]: v }; }
    return;
  }
  const argv = sc.words.map((w) => { const e = expandWord(w, lookup); return { v: e.value, e }; });
  const cmd = {
    sc, session, ctx, depth, root: ctx.root, cwd: session.cwd,
    assigns, envFiles: [], inContainer: !!inherited.inContainer, externalEnv: inherited.externalEnv || null,
    remoteExec: inherited.remoteExec || null, clearEnv: !!inherited.clearEnv, display: commandText(sc),
  };
  const r = unwrap(argv, cmd);
  if (r.nested != null) {
    walk(r.nested, session, ctx, depth + 1, { inContainer: cmd.inContainer, externalEnv: cmd.externalEnv, remoteExec: cmd.remoteExec, clearEnv: cmd.clearEnv });
    return;
  }
  if (!r.argv.length) return;
  cmd.name = normalizeName(r.argv[0].v);
  cmd.args = r.argv.slice(1);
  cmd.argv = r.argv.map((a) => a.v);
  builtins(cmd, sc, session, ctx);
  selfGuard(cmd, sc, ctx);
  recordBranches(cmd, ctx);
  const rule = RULES[cmd.name];
  if (!rule || cmd.args.some((a) => a.v === '--help')) return;
  const h = helpers(cmd, sc, session, ctx);
  let found = [];
  try { found = rule(cmd, h); } catch (e) { found = [{ tool: cmd.name, op: cmd.name, effect: 'run a command prodfence failed to analyze', targets: [{ unknown: `internal error: ${e.message}`, source: 'prodfence' }] }]; }
  for (const f of found) ctx.findings.push({ ...f, display: shorten(cmd.display), name: cmd.name, remoteExec: cmd.remoteExec });
}

function shorten(s, n = 160) {
  const t = redactCommand(s.replace(/\s+/g, ' ').trim());
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

// ---------------------------------------------------------------- unwrap
function skipOpts(a, withValue = [], { stopAtDashDash = true } = {}) {
  let i = 0;
  while (i < a.length && a[i].v.startsWith('-') && a[i].v !== '-') {
    if (a[i].v === '--') { if (stopAtDashDash) i++; break; }
    const v = a[i].v;
    if (withValue.includes(v)) i += 2; else i++;
  }
  return a.slice(i);
}

function packageScripts(cmd) {
  for (const d of [cmd.cwd, cmd.root]) {
    const t = readText(path.join(d, 'package.json'));
    if (!t) continue;
    try { return JSON.parse(t).scripts || {}; } catch { return {}; }
  }
  return {};
}

function scriptOrBin(cmd, name, rest) {
  const scripts = packageScripts(cmd);
  if (scripts[name] != null && cmd.depth < MAX_DEPTH) {
    const extra = rest.map((x) => JSON.stringify(x.v)).join(' ');
    return { nested: scripts[name] + (extra ? ' ' + extra : '') };
  }
  return null;
}

function unwrap(argv, cmd) {
  let a = argv.slice();
  for (let guard = 0; guard < 16 && a.length; guard++) {
    const raw = a[0].v;
    const name = normalizeName(raw);
    if (name === 'sudo' || name === 'doas') { a = skipOpts(a.slice(1), ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U']); continue; }
    if (['time', 'nohup', 'exec', 'command', 'builtin', 'caffeinate', 'stdbuf', 'unbuffer', 'chronic'].includes(name)) { a = skipOpts(a.slice(1)); continue; }
    if (name === 'nice') { a = skipOpts(a.slice(1), ['-n']); continue; }
    if (name === 'timeout' || name === 'gtimeout') { a = skipOpts(a.slice(1), ['-s', '-k', '--signal', '--kill-after']).slice(1); continue; }
    if (name === 'xargs') { a = skipOpts(a.slice(1), ['-I', '-n', '-P', '-L', '-d', '-E', '-s']); continue; }
    if (name === 'env') {
      a = a.slice(1);
      while (a.length) {
        const v = a[0].v;
        if (v === '-i' || v === '--ignore-environment' || v === '-') { cmd.clearEnv = true; a = a.slice(1); continue; }
        if (v === '-u' || v === '--unset' || v === '-C' || v === '--chdir') { a = a.slice(2); continue; }
        if (v === '-S' || v === '--split-string') return { nested: a.slice(1).map((x) => x.v).join(' ') };
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(v);
        if (m) { cmd.assigns[m[1]] = { ...a[0].e, value: m[2] }; a = a.slice(1); continue; }
        if (v.startsWith('-')) { a = a.slice(1); continue; }
        break;
      }
      continue;
    }
    if (['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish'].includes(name)) {
      const i = a.findIndex((x, k) => k > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(x.v));
      if (i > 0 && a[i + 1]) return { nested: a[i + 1].v };
      return { argv: a }; // bash script.sh: scripts are out of scope
    }
    if (name === 'eval') return { nested: a.slice(1).map((x) => x.v).join(' ') };
    if (name === 'npx' || name === 'bunx' || name === 'pnpx') {
      a = a.slice(1);
      while (a.length && a[0].v.startsWith('-')) {
        const v = a[0].v;
        if (v === '-c' || v === '--call') return { nested: a[1] ? a[1].v : '' };
        if (v === '-p' || v === '--package') { a = a.slice(2); continue; }
        a = a.slice(1);
        if (v === '--') break;
      }
      continue;
    }
    if (name === 'npm') {
      const s = a[1]?.v;
      if (s === 'exec' || s === 'x') { a = skipOpts(a.slice(2), ['-p', '--package', '-w', '--workspace']); continue; }
      if (s === 'run' || s === 'run-script' || s === 'rum' || s === 'urn') {
        const rest = a.slice(3).filter((x) => x.v !== '--');
        const r = a[2] && scriptOrBin(cmd, a[2].v, rest);
        return r || { argv: [] };
      }
      if (s === 'start' || s === 'test' || s === 't') return scriptOrBin(cmd, s === 't' ? 'test' : s, []) || { argv: [] };
      return { argv: a };
    }
    if (name === 'pnpm' || name === 'yarn' || name === 'bun') {
      let b = skipOpts(a.slice(1), ['-C', '--dir', '--filter', '-F', '--cwd', '-w', '--workspace']);
      if (name === 'yarn' && b[0]?.v === 'workspace') b = b.slice(2);
      const s = b[0]?.v;
      if (!s) return { argv: [] };
      if (['exec', 'dlx', 'x'].includes(s)) { a = [{ v: 'npx', e: b[0].e }, ...b.slice(1)]; continue; }
      if (s === 'run') { const r = b[1] && scriptOrBin(cmd, b[1].v, b.slice(2).filter((x) => x.v !== '--')); if (r) return r; a = b.slice(1); continue; }
      const r = scriptOrBin(cmd, s, b.slice(1).filter((x) => x.v !== '--'));
      if (r) return r;
      a = b;
      continue;
    }
    if (name === 'dotenv' || name === 'dotenv-cli' || name === 'dotenvx') {
      let b = a.slice(1);
      if (name === 'dotenvx' && b[0]?.v === 'run') b = b.slice(1);
      while (b.length && b[0].v !== '--' && b[0].v.startsWith('-')) {
        const v = b[0].v;
        if (v === '-e' || v === '-f' || v === '--env-file') { if (b[1]) cmd.envFiles.push(path.resolve(cmd.cwd, b[1].v)); b = b.slice(2); continue; }
        if (/^--env-file=/.test(v)) { cmd.envFiles.push(path.resolve(cmd.cwd, v.slice(11))); b = b.slice(1); continue; }
        if (v === '-c') {
          const env = b[1] && !b[1].v.startsWith('-') ? b[1].v : null;
          for (const f of env ? [`.env.${env}.local`, '.env.local', `.env.${env}`, '.env'] : ['.env.local', '.env']) cmd.envFiles.push(path.resolve(cmd.cwd, f));
          b = b.slice(env ? 2 : 1);
          continue;
        }
        if (v === '-v') { const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(b[1]?.v || ''); if (m) cmd.assigns[m[1]] = { ...b[1].e, value: m[2] }; b = b.slice(2); continue; }
        b = b.slice(1);
      }
      if (b[0]?.v === '--') b = b.slice(1);
      if (!cmd.envFiles.length && name !== 'dotenvx') cmd.envFiles.push(path.resolve(cmd.cwd, '.env'));
      a = b;
      continue;
    }
    if (name === 'uv' || name === 'poetry' || name === 'pipenv' || name === 'pdm' || name === 'hatch' || name === 'rye') {
      if (a[1]?.v !== 'run') return { argv: a };
      let b = a.slice(2);
      while (b.length && b[0].v.startsWith('-')) {
        const v = b[0].v;
        if (v === '--env-file') { if (b[1]) cmd.envFiles.push(path.resolve(cmd.cwd, b[1].v)); b = b.slice(2); continue; }
        if (['--with', '--python', '-p', '--project', '--directory', '--package', '--group', '--extra'].includes(v)) { b = b.slice(2); continue; }
        b = b.slice(1);
        if (v === '--') break;
      }
      a = b;
      continue;
    }
    if (name === 'bundle' && a[1]?.v === 'exec') { a = a.slice(2); continue; }
    if (/^python(\d+(\.\d+)?)?$/.test(name) || name === 'py') {
      let b = a.slice(1);
      while (b.length && b[0].v.startsWith('-') && b[0].v !== '-m' && b[0].v !== '-c') b = b.slice(b[0].v === '-W' || b[0].v === '-X' ? 2 : 1);
      if (b[0]?.v === '-m') { const mod = b[1]?.v || ''; a = [{ v: mod === 'django' ? 'django-admin' : mod, e: b[1]?.e }, ...b.slice(2)]; continue; }
      if (b[0]?.v === '-c') return { argv: [] };
      if (b.length) { a = b; continue; }
      return { argv: [] };
    }
    if (name === 'node' || name === 'tsx' || name === 'ts-node') {
      let b = a.slice(1);
      while (b.length && b[0].v.startsWith('-')) {
        const m = /^--env-file(?:-if-exists)?=(.+)$/.exec(b[0].v);
        if (m) cmd.envFiles.push(path.resolve(cmd.cwd, m[1]));
        b = b.slice(['-r', '--require', '--import', '--loader'].includes(b[0].v) ? 2 : 1);
      }
      if (b.length && /node_modules\/\.bin\//.test(b[0].v)) { a = b; continue; }
      return { argv: [] };
    }
    if (name === 'docker' || name === 'podman' || name === 'docker-compose') {
      let b = a.slice(1);
      if (name !== 'docker-compose' && b[0]?.v === 'compose') b = b.slice(1);
      const s = b[0]?.v;
      const isCompose = name === 'docker-compose' || a[1]?.v === 'compose';
      if (s !== 'exec' && s !== 'run') return { argv: a };
      b = b.slice(1);
      while (b.length && b[0].v.startsWith('-')) {
        const v = b[0].v;
        if (v === '-e' || v === '--env') { const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(b[1]?.v || ''); if (m) cmd.assigns[m[1]] = { ...b[1].e, value: m[2] }; b = b.slice(2); continue; }
        if (['-u', '--user', '-w', '--workdir', '--env-file', '--name', '-p', '--publish', '--entrypoint', '-v', '--volume', '--network', '--index', '-l', '--label', '--platform', '--pull'].includes(v)) { b = b.slice(2); continue; }
        b = b.slice(1);
      }
      if (!isCompose && s === 'run') b = b.slice(1); // image
      else b = b.slice(1); // service or container
      cmd.inContainer = true;
      a = b;
      continue;
    }
    if (EXTERNAL_ENV[name] && a[1]?.v === EXTERNAL_ENV[name]) {
      let b = a.slice(2);
      const dd = b.findIndex((x) => x.v === '--');
      if (dd >= 0) b = b.slice(dd + 1);
      else b = skipOpts(b, ['-p', '--project', '-c', '--config', '-e', '--environment', '-s', '--service', '--env', '-a', '--app']);
      cmd.externalEnv = `${name} run`;
      if (b.length === 1 && /\s/.test(b[0].v)) return { nested: b[0].v };
      a = b;
      continue;
    }
    if (name === 'ssh') {
      const b = skipOpts(a.slice(1), ['-p', '-i', '-l', '-o', '-F', '-J', '-L', '-R', '-D', '-W', '-b', '-c', '-E', '-e', '-I', '-m', '-O', '-Q', '-S', '-w', '-B']);
      if (b.length < 2) return { argv: [] };
      cmd.remoteExec = b[0].v.replace(/^.*@/, '');
      return { nested: b.slice(1).map((x) => x.v).join(' ') };
    }
    if (name === 'kubectl' && a[1]?.v === 'exec') {
      const dd = a.findIndex((x) => x.v === '--');
      if (dd < 0) return { argv: [] };
      cmd.remoteExec = 'a Kubernetes pod (kubectl exec)';
      a = a.slice(dd + 1);
      continue;
    }
    if (name === 'manage.py' || /\/manage\.py$/.test(raw)) { a = [{ v: 'manage.py', e: a[0].e }, ...a.slice(1)]; return { argv: a }; }
    break;
  }
  return { argv: a };
}

// ---------------------------------------------------------------- builtins
function builtins(cmd, sc, session, ctx) {
  const n = cmd.name;
  if (n === 'cd' && cmd.args[0] && !cmd.args[0].v.startsWith('-')) {
    session.cwd = path.resolve(session.cwd, cmd.args[0].v.replace(/^~(?=\/|$)/, process.env.HOME || '~'));
    return;
  }
  if (n === 'export' || n === 'declare' || n === 'typeset' || n === 'local' || n === 'readonly') {
    for (const a of cmd.args) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(a.v);
      if (m) {
        session.vars[m[1]] = m[2];
        session.labels[m[1]] = `${m[1]} exported earlier in the command`;
        session.exprs = { ...(session.exprs || {}), [m[1]]: { ...a.e, value: m[2] } };
        session.agentSet = { ...(session.agentSet || {}), [m[1]]: true };
      }
    }
    for (const [k, v] of Object.entries(cmd.assigns)) { session.vars[k] = v.value; session.labels[k] = `${k} set earlier in the command`; }
    return;
  }
  if (n === 'unset') { for (const a of cmd.args) { delete session.vars[a.v]; } return; }
  if ((n === 'source' || n === '.') && cmd.args[0]) {
    const f = path.resolve(session.cwd, cmd.args[0].v);
    const text = session.files[f] ?? readText(f);
    if (text != null) {
      const vars = parseDotenv(text, { ...ctx.processEnv, ...session.vars });
      for (const [k, v] of Object.entries(vars)) { session.vars[k] = v; session.labels[k] = `${rel(ctx.root, f)} ${k} (sourced)`; }
    }
    return;
  }
  // cat > file <<EOF ... / echo "..." > file: remember what was written
  for (const r of sc.redirs) {
    if ((r.op === '>' || r.op === '>>' || r.op === '>|') && r.word && (r.fd == null || r.fd === '1')) {
      const target = path.resolve(session.cwd, wordText(r.word));
      let text = null;
      if (n === 'cat' || n === 'tee') text = stdinOf(sc, session, ctx)?.text ?? null;
      if (n === 'echo' || n === 'printf') text = cmd.args.filter((a) => !/^-[neE]+$/.test(a.v)).map((a) => a.v).join(' ');
      if (text != null) session.files[target] = (r.op === '>>' ? (session.files[target] || '') : '') + text;
    }
  }
  if (n === 'tee') {
    const text = stdinOf(sc, session, ctx)?.text;
    if (text != null) for (const a of cmd.args) if (!a.v.startsWith('-')) session.files[path.resolve(session.cwd, a.v)] = text;
  }
}

// Agents should not rewrite prodfence's own config to get past it.
function selfGuard(cmd, sc, ctx) {
  const touches = (p) => /(^|\/)\.prodfence\.json$|(^|\/)\.prodfence\/state\.json$|(^|\/)\.prodfence\/?$/.test(p);
  const writesRedirect = sc.redirs.some((r) => ['>', '>>', '>|', '<>'].includes(r.op) && r.word && touches(wordText(r.word)));
  const writers = ['tee', 'sed', 'perl', 'cp', 'mv', 'rm', 'truncate', 'jq', 'python', 'python3', 'node', 'ln', 'install', 'dd'];
  const argTouch = writers.includes(cmd.name) && cmd.args.some((a) => touches(a.v)) && !(cmd.name === 'sed' && !cmd.args.some((a) => /^-[a-zA-Z]*i/.test(a.v)));
  if ((writesRedirect || argTouch) && !(cmd.name === 'prodfence')) {
    ctx.guards.push(`BLOCKED: ${shorten(cmd.display)} would change ${CONFIG_FILE} or ${STATE_FILE}. Only the user edits prodfence's config. If a host should be treated as local, ask the user to add it to ${CONFIG_FILE} themselves.`);
  }
}

function recordBranches(cmd, ctx) {
  const v = cmd.argv;
  if (cmd.name === 'neon' && /^branch(es)?$/.test(v[1] || '') && v[2] === 'create') {
    const p = parseOpts(cmd.args.slice(2), { value: ['--name', '--parent', '--project-id', '--expires-at', '--cu', '--type', '--suspend-timeout', '-o', '--output'] });
    const name = p.get('--name')?.v;
    if (name && BRANCH_PREFIX.test(name)) ctx.records.push({ provider: 'neon', name });
  }
  if (cmd.name === 'supabase' && v[1] === 'branches' && v[2] === 'create') {
    const p = parseOpts(cmd.args.slice(2), { value: ['--region', '--size', '--notify-url', '--git-branch'] });
    const name = p.pos[0]?.v;
    if (name && BRANCH_PREFIX.test(name)) ctx.records.push({ provider: 'supabase', name });
  }
}

function isRecorded(ctx, provider, name) {
  return ctx.state.branches.some((b) => b.provider === provider && b.name === name) || ctx.records.some((b) => b.provider === provider && b.name === name);
}

// ---------------------------------------------------------------- stdin
function stdinOf(sc, session, ctx) {
  for (const r of sc.redirs) {
    if ((r.op === '<<' || r.op === '<<-') && r.body != null) return { text: r.body, source: 'heredoc' };
    if (r.op === '<<<' && r.word) return { text: expandWord(r.word, makeLookup(session, ctx, {})).value, source: 'here-string' };
    if (r.op === '<' && r.word) return readFileFor(session, wordText(r.word));
  }
  const prev = sc.pipeFrom;
  if (!prev) return null;
  const lookup = makeLookup(session, ctx, {});
  const words = prev.words.map((w) => expandWord(w, lookup).value);
  const n = normalizeName(words[0] || '');
  if (n === 'echo' || n === 'printf') return { text: words.slice(1).filter((w) => !/^-[neE]+$/.test(w)).join(' ').replace(/\\n/g, '\n'), source: n };
  if (n === 'cat' && words.length > 1) {
    const parts = words.slice(1).filter((w) => !w.startsWith('-')).map((f) => readFileFor(session, f));
    if (parts.some((p) => p.unknown)) return parts.find((p) => p.unknown);
    return { text: parts.map((p) => p.text).join('\n'), source: 'cat' };
  }
  if (n === 'cat') return stdinOf(prev, session, ctx);
  return { unknown: `stdin comes from ${n || 'another command'}` };
}

function readFileFor(session, file) {
  const f = path.resolve(session.cwd, file);
  if (session.files[f] != null) return { text: session.files[f], source: file };
  const t = readText(f, 4 * 1024 * 1024);
  if (t == null) return { unknown: `could not read ${file}` };
  return { text: t, source: file };
}

// ---------------------------------------------------------------- helpers for rules
function helpers(cmd, sc, session, ctx) {
  const lookupEnv = (name) => {
    if (cmd.assigns[name]) return cmd.assigns[name].value;
    if (name in session.vars) return session.vars[name];
    if (cmd.inContainer || cmd.clearEnv || cmd.externalEnv) return undefined;
    return ctx.processEnv[name];
  };
  const envSource = (name) => {
    if (cmd.assigns[name]) return `inline env ${name}`;
    if (name in session.vars) return session.labels[name];
    return `process env ${name}`;
  };
  const envFileNames = () => {
    const names = [...DEFAULT_ENV_FILES, ...((ctx.config.envFiles) || [])];
    for (const k of ['NODE_ENV', 'APP_ENV', 'RAILS_ENV', 'ENVIRONMENT', 'STAGE']) {
      const v = lookupEnv(k);
      if (v && /^[\w.-]+$/.test(v)) names.push(`.env.${v}`, `.env.${v}.local`);
    }
    return [...new Set(names)];
  };
  const h = {
    stdin: stdinOf(sc, session, ctx),
    read: (file) => readFileFor(session, file),
    env: lookupEnv,
    envSource,
    agentSet: (name) => !!cmd.assigns[name] || !!(session.agentSet && session.agentSet[name]) || (name in session.vars && !/sourced/.test(session.labels[name] || '')),
    lookupVar: (name, envDirs) => lookupVar(name, envDirs),
    fromArg,
    spec,
    supabaseRemote,
  };

  function lookupVar(name, envDirs, rerun = { var: name }) {
    if (cmd.assigns[name]) return fromExpr(cmd.assigns[name], `inline env ${name}`, rerun);
    if (name in session.vars) return fromExpr(session.exprs?.[name] || { value: session.vars[name], subs: [], unresolved: [] }, session.labels[name], rerun);
    if (cmd.externalEnv) return [{ unknown: `${name} would come from ${cmd.externalEnv}, which prodfence cannot see`, source: cmd.externalEnv, rerun }];
    if (!cmd.inContainer && !cmd.clearEnv && ctx.processEnv[name]) return [{ value: ctx.processEnv[name], source: `process env ${name}`, rerun }];
    for (const f of cmd.envFiles) {
      const d = readDotenv(f);
      if (d && d[name]) return [{ value: d[name], source: `${rel(ctx.root, f)} ${name}`, rerun }];
    }
    const out = [];
    const seen = new Set();
    for (const dir of envDirs || [cmd.cwd, ctx.root]) {
      for (const fname of envFileNames()) {
        const f = path.resolve(dir, fname);
        if (seen.has(f)) continue;
        seen.add(f);
        const d = readDotenv(f);
        if (d && d[name]) out.push({ value: d[name], source: `${rel(ctx.root, f)} ${name}`, rerun });
      }
    }
    return out;
  }

  function fromExpr(e, source, rerun) {
    if (e.subs && e.subs.length && /\$\(/.test(e.value)) return [resolveSub(e.subs[0], source, rerun)];
    if (!e.value && e.unresolved && e.unresolved.length) {
      const inner = lookupVar(e.unresolved[0], null, rerun);
      if (inner.length) return inner.map((c) => ({ ...c, source: `${source} = $${e.unresolved[0]}, not set in the shell; ${c.source}` }));
      return [{ unknown: `${source} is $${e.unresolved[0]}, which is not set anywhere prodfence can see`, source, rerun }];
    }
    return [{ value: e.value, source, rerun }];
  }

  function fromArg(arg, label, rerun = {}) {
    if (arg === true || !arg) return [{ unknown: `${label} has no value`, source: label, rerun }];
    const e = arg.e || { value: arg.v, subs: [], unresolved: [], vars: [] };
    if (arg.attached) return [{ value: arg.v, source: label, rerun }];
    if (e.subs.length && /\$\(/.test(arg.v)) return [resolveSub(e.subs[0], label, rerun)];
    if (e.vars && e.vars.length === 1 && e.unresolved.length === 1) {
      const name = e.unresolved[0];
      const inner = lookupVar(name, null, rerun);
      if (inner.length) return inner.map((c) => ({ ...c, source: `${label} $${name}, not set in the shell; ${c.source} defines it` }));
      return [{ unknown: `${label} is $${name}, which is not set anywhere prodfence can see`, source: label, rerun }];
    }
    if (e.vars && e.vars.length === 1) {
      const name = e.vars[0];
      const ex = session.exprs && session.exprs[name];
      if (ex && ex.subs && ex.subs.length && arg.v.includes('$(')) return [resolveSub(ex.subs[0], `${label} $${name} (${session.labels[name]})`, rerun)];
      return [{ value: arg.v, source: `${label} $${name} (${name in session.vars ? session.labels[name] : 'process env'})`, rerun }];
    }
    return [{ value: arg.v, source: label, rerun }];
  }

  function resolveSub(text, label, rerun) {
    const short = shorten(text, 60);
    let inner = [];
    try { inner = parse(text); } catch { /* ignore */ }
    const lookup = makeLookup(session, ctx, {});
    for (const s of inner) {
      let words = s.words.map((w) => expandWord(w, lookup).value);
      while (words.length && ['npx', 'bunx', 'pnpx', 'command', 'exec'].includes(normalizeName(words[0]))) words = words.slice(1).filter((w, k) => !(k === 0 && w.startsWith('-')));
      const n = normalizeName(words[0] || '');
      if (n === 'neon' && (words[1] === 'connection-string' || words[1] === 'cs')) {
        const branch = words.slice(2).find((w, k, arr) => !w.startsWith('-') && !(k > 0 && /^--(project-id|role-name|database-name|endpoint-type|ssl|context-file|api-key|org-id)$/.test(arr[k - 1])));
        return { branch: { provider: 'neon', name: branch || null }, source: `${label} $(${short})`, rerun };
      }
      if (n === 'printenv' && words[1]) return { ...(lookupVar(words[1], null, rerun)[0] || { unknown: `${words[1]} is not set`, source: label }), source: `${label} $(${short})`, rerun };
      if (n === 'echo' && words.length === 2) return { value: words[1], source: `${label} $(${short})`, rerun };
    }
    // grep/sed/cut on a dotenv file: find the file and the variable name
    const allWords = inner.flatMap((s) => s.words.map((w) => expandWord(w, lookup).value));
    const files = allWords.map((w) => path.resolve(session.cwd, w)).filter((f) => /(^|\/)\.env[\w.-]*$|\.env$/.test(f) && exists(f));
    if (files.length) {
      const d = readDotenv(files[0]) || {};
      for (const w of allWords) {
        for (const m of w.matchAll(/([A-Za-z_][A-Za-z0-9_]*)=?/g)) {
          if (d[m[1]] != null && m[1] !== w.replace(/^-+/, '')) return { value: d[m[1]], source: `${rel(ctx.root, files[0])} ${m[1]} (read by $(${short}))`, rerun };
        }
        if (d[w] != null) return { value: d[w], source: `${rel(ctx.root, files[0])} ${w} (read by $(${short}))`, rerun };
      }
      return { unknown: `$(${short}) reads ${rel(ctx.root, files[0])} in a way prodfence cannot follow`, source: label, rerun };
    }
    const cat = inner.length === 1 && normalizeName(inner[0].words[0] ? wordText(inner[0].words[0]) : '') === 'cat' ? inner[0].words[1] : null;
    if (cat) {
      const r = readFileFor(session, wordText(cat));
      if (!r.unknown) return { value: r.text.trim(), source: `${label} $(${short})`, rerun };
    }
    return { unknown: `the value comes from $(${short}), which prodfence cannot evaluate`, source: label, rerun };
  }

  function spec(items, envDirs) {
    const out = [];
    const vars = items.filter((i) => i.type === 'var');
    let resolvedAny = false;
    for (const v of vars) {
      const c = lookupVar(v.name, envDirs, { var: v.name });
      if (c.length) {
        resolvedAny = true;
        out.push(...c.map((x) => ({ ...x, via: v.from })));
      } else if (v.def) {
        out.push({ value: v.def, source: `default for ${v.name} in ${v.from}`, rerun: { var: v.name } });
      }
    }
    for (const i of items) {
      if (i.type === 'literal') out.push({ value: i.value, source: i.from, rerun: { file: i.from } });
      if (i.type === 'unknown') out.push({ unknown: `${i.why} (${i.from})`, source: i.from });
    }
    const locals = items.filter((i) => i.type === 'local');
    if (locals.length && !out.some((c) => c.value && !/^file:|\.db$|sqlite/i.test(c.value))) {
      // sqlite or socket config: the env values (if any) still get checked below
      if (!out.length) out.push({ local: `${locals[0].why} (${locals[0].from})`, host: locals[0].why });
    }
    if (!out.length) {
      const names = vars.filter((v) => !v.optional).map((v) => v.name);
      const shown = names.length ? names.join(', ') : 'a connection string';
      out.push({ unknown: `${shown} is not set in the command, the shell or ${envFileNames().slice(0, 4).join(', ')}`, source: vars[0]?.from || 'config', rerun: names[0] ? { var: names[0] } : {} });
    }
    void resolvedAny;
    return out;
  }

  function supabaseRemote(val) {
    if (/:\/\//.test(val)) return [{ value: val, source: '--remote argument', rerun: { supabase: '--remote' } }];
    if (isRecorded(ctx, 'supabase', val)) return [{ branchOk: { provider: 'supabase', name: val }, source: '--remote argument', rerun: {} }];
    if (/^[a-z0-9]{20}$/.test(val)) return [{ value: `postgresql://postgres@db.${val}.supabase.co:5432/postgres`, source: '--remote argument (project ref)', rerun: { supabase: '--remote' } }];
    return [{ remoteLabel: `Supabase branch "${val}" (not created by the agent in this project)`, provider: 'supabase', source: '--remote argument', rerun: { supabase: '--remote' } }];
  }

  return h;
}

// ---------------------------------------------------------------- decide
function decide(f, ctx) {
  const resolved = (f.targets || []).map((t) => classifyCandidate(t, ctx, f));
  const verdict = !resolved.length || resolved.some((r) => r.class === 'remote' || r.class === 'unknown') ? 'deny' : 'allow';
  return { ...f, resolved, verdict };
}

function classifyCandidate(t, ctx, f) {
  const base = { source: t.source, via: t.via, rerun: t.rerun || {} };
  if (f.remoteExec) return { ...base, class: 'remote', host: f.remoteExec, why: `runs on ${f.remoteExec}` };
  if (t.local) return { ...base, class: 'local', host: t.host || 'local', why: t.local };
  if (t.unknown) return { ...base, class: 'unknown', host: '', why: t.unknown };
  if (t.branchOk) return { ...base, class: 'branch', host: `${t.branchOk.provider} branch ${t.branchOk.name}`, why: 'branch created by the agent in this project' };
  if (t.remoteLabel) return { ...base, class: 'remote', host: t.remoteLabel, provider: t.provider, why: 'remote' };
  if (t.branch) {
    const { provider, name } = t.branch;
    if (name && isRecorded(ctx, provider, name)) return { ...base, class: 'branch', host: `${provider} branch ${name}`, provider, why: 'branch created in this project (.prodfence/state.json)' };
    return { ...base, class: 'remote', host: name ? `${provider} branch ${name}` : `${provider} default branch`, provider, why: name ? 'branch not created through prodfence in this project' : 'no branch given: the default branch' };
  }
  const loc = parseLocation(t.value);
  const c = classifyLocation(loc, { config: ctx.config, state: ctx.state, composeServices: ctx.composeServices });
  return { ...base, class: c.class, host: c.host, rawHost: loc.hosts?.[0], provider: c.provider || providerOf(loc.hosts?.[0], loc.user), why: c.why, display: loc.display ? redact(loc.display) : undefined, scheme: loc.scheme };
}
