// Project files: root detection, .prodfence.json, state file, dotenv files,
// docker compose service names.
import fs from 'node:fs';
import path from 'node:path';

export const CONFIG_FILE = '.prodfence.json';
export const STATE_DIR = '.prodfence';
export const STATE_FILE = path.join(STATE_DIR, 'state.json');
export const DEFAULT_ENV_FILES = ['.env', '.env.local', '.env.development', '.env.development.local'];

export function readText(file, max = 512 * 1024) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > max) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function exists(file) {
  try { fs.accessSync(file); return true; } catch { return false; }
}

export function findRoot(cwd) {
  let dir = path.resolve(cwd);
  let fallback = null;
  for (let k = 0; k < 40; k++) {
    if (exists(path.join(dir, CONFIG_FILE))) return dir;
    if (exists(path.join(dir, '.git'))) return dir;
    if (!fallback && ['package.json', 'pyproject.toml', 'Gemfile', 'manage.py', 'alembic.ini'].some((f) => exists(path.join(dir, f)))) fallback = dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return fallback || path.resolve(cwd);
}

export function loadConfig(root) {
  const text = readText(path.join(root, CONFIG_FILE));
  if (!text) return { hosts: {} };
  try {
    const c = JSON.parse(text);
    return { hosts: {}, ...c, hosts: c.hosts || {} };
  } catch (e) {
    return { hosts: {}, error: `${CONFIG_FILE} is not valid JSON: ${e.message}` };
  }
}

export function loadState(root) {
  const text = readText(path.join(root, STATE_FILE));
  const empty = { version: 1, branches: [], trustedHosts: [], blockedHosts: [] };
  if (!text) return empty;
  try { return { ...empty, ...JSON.parse(text) }; } catch { return empty; }
}

export function saveState(root, state) {
  try {
    const dir = path.join(root, STATE_DIR);
    fs.mkdirSync(dir, { recursive: true });
    if (!exists(path.join(dir, '.gitignore'))) fs.writeFileSync(path.join(dir, '.gitignore'), '*\n');
    fs.writeFileSync(path.join(root, STATE_FILE), JSON.stringify(state, null, 2) + '\n');
    return true;
  } catch {
    return false;
  }
}

// dotenv: KEY=VALUE, export KEY=VALUE, quotes, inline comments, ${VAR} expansion.
export function parseDotenv(text, env = {}) {
  const out = {};
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (let k = 0; k < lines.length; k++) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*(.*)$/.exec(lines[k]);
    if (!m) continue;
    let v = m[2];
    const q = v[0];
    if (q === '"' || q === "'" || q === '`') {
      let body = v.slice(1);
      while (!body.includes(q) && k + 1 < lines.length) body += '\n' + lines[++k];
      v = body.slice(0, body.indexOf(q) >= 0 ? body.indexOf(q) : undefined);
      if (q === '"') v = v.replace(/\\n/g, '\n');
    } else {
      v = v.replace(/\s+#.*$/, '').trim();
    }
    if (q !== "'") {
      v = v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, a, def, b) => {
        const name = a || b;
        return out[name] ?? env[name] ?? def ?? '';
      });
    }
    out[m[1]] = v;
  }
  return out;
}

const dotenvCache = new Map();
export function readDotenv(file) {
  const text = readText(file);
  if (text == null) return null;
  const key = file + ':' + text.length;
  if (!dotenvCache.has(key)) dotenvCache.set(key, parseDotenv(text));
  return dotenvCache.get(key);
}

export function composeServices(root) {
  const names = new Set();
  for (const f of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
    const text = readText(path.join(root, f));
    if (!text) continue;
    let inServices = false;
    let indent = null;
    for (const line of text.split('\n')) {
      if (/^services:\s*$/.test(line)) { inServices = true; indent = null; continue; }
      if (/^\S/.test(line)) { inServices = false; continue; }
      if (!inServices) continue;
      const m = /^(\s+)([A-Za-z0-9._-]+):\s*$/.exec(line);
      if (m) {
        if (indent === null) indent = m[1].length;
        if (m[1].length === indent) names.add(m[2]);
      }
      const h = /^\s+(?:container_name|hostname):\s*["']?([A-Za-z0-9._-]+)/.exec(line);
      if (h) names.add(h[1]);
    }
  }
  return [...names];
}

export function rel(root, file) {
  const r = path.relative(root, file);
  return r && !r.startsWith('..') ? r : file;
}
