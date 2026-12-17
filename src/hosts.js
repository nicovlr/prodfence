// Parse a database location (URL, libpq conninfo, bare host, socket path,
// sqlite file) and decide whether it is local.

const SQLITE_SCHEMES = /^(file|sqlite|sqlite3|sqlite\+\w+):/i;

export function parseLocation(input) {
  const value = String(input ?? '').trim();
  if (!value) return { kind: 'empty', hosts: [] };
  if (value === ':memory:' || SQLITE_SCHEMES.test(value) || /\.(db|sqlite|sqlite3|db3)(\?.*)?$/i.test(value) && !value.includes('://')) {
    return { kind: 'sqlite', hosts: [], display: value };
  }
  let v = value.replace(/^jdbc:/i, '');
  const url = /^([a-z][a-z0-9+.-]*):\/\/(?:([^@/?#]*)@)?([^/?#]*)([^?#]*)(\?[^#]*)?/i.exec(v);
  if (url) {
    const scheme = url[1].toLowerCase();
    const userinfo = url[2] || '';
    const user = decodeSafe(userinfo.split(':')[0]);
    const hostPart = url[3] || '';
    const query = url[5] || '';
    let hosts = hostPart.split(',').map((h) => stripPort(decodeSafe(h))).filter(Boolean);
    const qhost = /[?&]host=([^&]+)/i.exec(query);
    if (qhost) hosts = [decodeSafe(qhost[1])];
    if (/^libsql$|^wss?$/.test(scheme) === false && scheme.startsWith('sqlite')) return { kind: 'sqlite', hosts: [], display: value };
    if (!hosts.length) {
      if (scheme.startsWith('prisma+postgres')) hosts = ['localhost'];
      else return { kind: 'socket', hosts: [], scheme, display: redact(value) };
    }
    if (hosts.every((h) => h.startsWith('/'))) return { kind: 'socket', hosts, scheme, display: redact(value) };
    return { kind: 'url', scheme, hosts, user, display: redact(value) };
  }
  if (/(^|\s)host\s*=/.test(v) || /(^|\s)(dbname|user|port)\s*=/.test(v)) {
    const m = /(?:^|\s)host\s*=\s*'?([^'\s]+)/.exec(v);
    if (!m) return { kind: 'socket', hosts: [], display: v.replace(/password\s*=\s*\S+/i, 'password=****') };
    const hosts = m[1].split(',').map(stripPort);
    if (hosts.every((h) => h.startsWith('/'))) return { kind: 'socket', hosts };
    return { kind: 'host', hosts, display: hosts.join(',') };
  }
  if (v.startsWith('/')) return { kind: 'socket', hosts: [v], display: v };
  if (/^[A-Za-z0-9._-]+(:\d+)?$|^\[[0-9a-f:]+\](:\d+)?$|^[0-9a-f:]+$/i.test(v)) {
    return { kind: 'host', hosts: [stripPort(v)], display: stripPort(v) };
  }
  return { kind: 'unknown', hosts: [], display: v.slice(0, 60) };
}

function decodeSafe(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function stripPort(h) {
  const t = h.trim();
  if (t.startsWith('[')) return t.slice(1, t.indexOf(']') > 0 ? t.indexOf(']') : undefined);
  if ((t.match(/:/g) || []).length > 1) return t; // bare IPv6
  return t.replace(/:\d*$/, '');
}

export function redact(u) {
  return String(u)
    .replace(/(\/\/[^:/@\s'"]*):[^@/\s'"]*@/g, '$1:****@')
    .replace(/([?&](password|api_key|apikey|token|sslpassword)=)[^&\s'"]*/gi, '$1****')
    .replace(/\b(password\s*=\s*)[^\s'"]+/gi, '$1****');
}

// Redact secrets in a whole command line before it is echoed back.
export function redactCommand(s) {
  return redact(s)
    .replace(/\b(PGPASSWORD|MYSQL_PWD|REDISCLI_AUTH|[A-Z_]*(PASSWORD|TOKEN|SECRET|API_KEY))=("[^"]*"|'[^']*'|\S+)/g, '$1=****')
    .replace(/(--password[= ]|--pass[= ])("[^"]*"|'[^']*'|\S+)/g, '$1****')
    .replace(/(^|\s)(-p)(?!\s)(\S+)/g, (all, sp, flag, val) => (/^\d+$/.test(val) ? all : `${sp}${flag}****`))
    .replace(/(^|\s)-a\s+\S+/g, '$1-a ****');
}

export function isLocalHost(host) {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h) return true;
  if (h.startsWith('/')) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === 'host.docker.internal' || h === 'gateway.docker.internal') return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1' || h === '::ffff:127.0.0.1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (h === '0.0.0.0') return true;
  return false;
}

export function providerOf(host, user = '') {
  const h = (host || '').toLowerCase();
  if (h.endsWith('.neon.tech') || h.endsWith('.neon.build')) return 'neon';
  if (h.endsWith('.supabase.co') || h.endsWith('.supabase.com')) return 'supabase';
  if (/^postgres\.[a-z0-9]{20}$/.test(user)) return 'supabase';
  return null;
}

// Supabase pooler hosts are shared by every project: the project ref is in the user name.
export function supabaseRef(host, user = '') {
  let m = /^db\.([a-z0-9]{20})\.supabase\.co$/i.exec(host || '');
  if (m) return m[1];
  m = /^postgres\.([a-z0-9]{20})$/i.exec(user || '');
  if (m) return m[1];
  return null;
}

function globMatch(pattern, host) {
  const p = pattern.toLowerCase();
  const h = host.toLowerCase();
  if (p.startsWith('*.')) return h.endsWith(p.slice(1)) || h === p.slice(2);
  return p === h;
}

// Classify one location against config, state and the local rules.
// Returns { class: 'local'|'remote'|'branch'|'unknown', host, provider, why }
export function classifyLocation(loc, ctx = {}) {
  const cfgHosts = (ctx.config && ctx.config.hosts) || {};
  const trusted = (ctx.state && ctx.state.trustedHosts) || [];
  const services = ctx.composeServices || [];
  if (loc.kind === 'sqlite') return { class: 'local', host: loc.display, why: 'sqlite file' };
  if (loc.kind === 'socket') return { class: 'local', host: loc.hosts[0] || 'unix socket', why: 'unix socket' };
  if (loc.kind === 'empty') return { class: 'unknown', host: '', why: 'empty value' };
  if (loc.kind === 'unknown') return { class: 'unknown', host: loc.display, why: 'not a database URL or host' };
  let worst = null;
  for (const host of loc.hosts) {
    const r = classifyHost(host, loc.user, { cfgHosts, trusted, services });
    if (!worst || rank(r.class) > rank(worst.class)) worst = r;
  }
  return worst;
}

function rank(c) {
  return { local: 0, branch: 1, unknown: 2, remote: 3 }[c] ?? 3;
}

export function classifyHost(host, user, { cfgHosts = {}, trusted = [], services = [] } = {}) {
  const provider = providerOf(host, user);
  const ref = provider === 'supabase' ? supabaseRef(host, user) : null;
  const label = ref && !/^db\./.test(host) ? `${host} (project ${ref})` : host;
  for (const [pattern, cls] of Object.entries(cfgHosts)) {
    if (globMatch(pattern, host) || (ref && pattern === ref)) {
      const c = String(cls).toLowerCase();
      if (c === 'local' || c === 'disposable' || c === 'allow') return { class: 'local', host: label, provider, ref, why: `.prodfence.json marks ${pattern} as ${cls}` };
      return { class: 'remote', host: label, provider, ref, why: `.prodfence.json marks ${pattern} as ${cls}` };
    }
  }
  if (trusted.some((t) => (t.host && t.host.toLowerCase() === host.toLowerCase() && (!t.ref || t.ref === ref)) || (ref && t.ref === ref))) {
    return { class: 'branch', host: label, provider, ref, why: 'branch recorded in .prodfence/state.json' };
  }
  if (isLocalHost(host)) return { class: 'local', host, provider, why: 'local address' };
  if (services.includes(host)) return { class: 'local', host, provider, why: 'docker compose service' };
  return { class: 'remote', host: label, provider, ref, why: 'remote host' };
}
