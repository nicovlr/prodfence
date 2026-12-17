// Small POSIX-ish shell reader. Not a full shell: enough to find every simple
// command in a line an agent sends, with its inline env, its words, its
// redirections and heredoc bodies, and the commands hidden in $() and backticks.
//
// A word is a list of segments: {t:'lit', s} for literal text (quotes removed),
// {t:'var', name, op, def} for $NAME / ${NAME:-x}, {t:'sub', cmd} for $(cmd) or `cmd`.

const OPS = ['&&', '||', ';;', '|&', '<<<', '<<-', '>>', '<<', '<&', '>&', '&>', '<>', '>|', ';', '|', '&', '(', ')', '<', '>'];
const REDIRS = new Set(['<', '>', '>>', '<<', '<<-', '<<<', '<&', '>&', '&>', '<>', '>|']);
const SKIP_WORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'esac']);
const SKIP_COMMANDS = new Set(['for', 'case', 'select', 'function']);

function scanParen(src, i) {
  // src[i] is just after "$(" ; return index of the matching ")"
  let depth = 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === "'") { const j = src.indexOf("'", i + 1); i = j < 0 ? src.length : j + 1; continue; }
    if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\') i++;
        else if (src[i] === '$' && src[i + 1] === '(') { i = scanParen(src, i + 2); }
        i++;
      }
      i++;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return i; }
    i++;
  }
  return src.length;
}

function scanBrace(src, i) {
  let depth = 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
    i++;
  }
  return src.length;
}

export function tokenize(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;
  let word = null;
  const pending = [];

  const begin = () => { if (!word) word = { segs: [], start: i, quoted: false }; };
  const lit = (s) => {
    const last = word.segs[word.segs.length - 1];
    if (last && last.t === 'lit') last.s += s; else word.segs.push({ t: 'lit', s });
  };
  const end = () => {
    if (!word) return;
    word.raw = src.slice(word.start, i);
    const prev = tokens[tokens.length - 1];
    tokens.push({ type: 'word', segs: word.segs, raw: word.raw, quoted: word.quoted });
    if (prev && prev.type === 'redir' && (prev.op === '<<' || prev.op === '<<-') && prev.delim === undefined) {
      prev.delim = word.segs.map((s) => (s.t === 'lit' ? s.s : '')).join('');
      pending.push(prev);
    }
    word = null;
  };
  const readHeredocs = () => {
    while (pending.length) {
      const r = pending.shift();
      const lines = [];
      while (i < n) {
        let j = src.indexOf('\n', i);
        if (j < 0) j = n;
        let line = src.slice(i, j);
        i = j + 1;
        if (r.op === '<<-') line = line.replace(/^\t+/, '');
        if (line === r.delim) break;
        lines.push(line);
      }
      r.body = lines.join('\n');
    }
  };
  const readDollar = () => {
    // src[i] === '$'
    const c1 = src[i + 1];
    if (c1 === '(' && src[i + 2] === '(') {
      const j = scanParen(src, i + 2);
      const k = src[j + 1] === ')' ? j + 2 : j + 1;
      lit(src.slice(i, k));
      return k;
    }
    if (c1 === '(') {
      const j = scanParen(src, i + 2);
      word.segs.push({ t: 'sub', cmd: src.slice(i + 2, j) });
      return j + 1;
    }
    if (c1 === '{') {
      const j = scanBrace(src, i + 2);
      const inner = src.slice(i + 2, j);
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-=?+])([\s\S]*))?$/.exec(inner);
      if (m) word.segs.push({ t: 'var', name: m[1], op: m[2] || null, def: m[3] ?? null });
      else word.segs.push({ t: 'var', name: (/[A-Za-z_][A-Za-z0-9_]*/.exec(inner) || [''])[0], complex: true });
      return j + 1;
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i + 1, i + 200));
    if (m) { word.segs.push({ t: 'var', name: m[0] }); return i + 1 + m[0].length; }
    if (c1 && /[0-9@*#?$!-]/.test(c1)) { word.segs.push({ t: 'var', name: c1, special: true }); return i + 2; }
    lit('$');
    return i + 1;
  };
  const readBacktick = () => {
    let j = i + 1;
    let inner = '';
    while (j < n && src[j] !== '`') {
      if (src[j] === '\\' && j + 1 < n) { inner += src[j + 1]; j += 2; continue; }
      inner += src[j++];
    }
    word.segs.push({ t: 'sub', cmd: inner });
    return j + 1;
  };

  while (i < n) {
    const c = src[i];
    if (c === '\\' && src[i + 1] === '\n') { i += 2; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { end(); i++; continue; }
    if (c === '#' && !word) { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '\n') { end(); tokens.push({ type: 'op', value: '\n' }); i++; readHeredocs(); continue; }
    if ('&|;()<>'.includes(c)) {
      let fd = null;
      if ((c === '<' || c === '>') && word && !word.quoted && word.segs.length === 1 && word.segs[0].t === 'lit' && /^\d+$/.test(word.segs[0].s)) {
        fd = word.segs[0].s;
        word = null;
      } else end();
      const op = OPS.find((o) => src.startsWith(o, i));
      i += op.length;
      if (REDIRS.has(op)) tokens.push({ type: 'redir', op, fd });
      else tokens.push({ type: 'op', value: op });
      continue;
    }
    begin();
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      const e = j < 0 ? n : j;
      lit(src.slice(i + 1, e));
      word.quoted = true;
      i = e + 1;
      continue;
    }
    if (c === '$' && src[i + 1] === "'") {
      let j = i + 2;
      let s = '';
      const esc = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', e: '\x1b', 0: '\0' };
      while (j < n && src[j] !== "'") {
        if (src[j] === '\\' && j + 1 < n) { s += esc[src[j + 1]] ?? src[j + 1]; j += 2; continue; }
        s += src[j++];
      }
      lit(s);
      word.quoted = true;
      i = j + 1;
      continue;
    }
    if (c === '"') {
      word.quoted = true;
      i++;
      while (i < n && src[i] !== '"') {
        const d = src[i];
        if (d === '\\' && i + 1 < n) {
          const e = src[i + 1];
          if ('$`"\\\n'.includes(e)) { if (e !== '\n') lit(e); i += 2; } else { lit(d); i++; }
          continue;
        }
        if (d === '$') { i = readDollar(); continue; }
        if (d === '`') { i = readBacktick(); continue; }
        lit(d);
        i++;
      }
      i++;
      continue;
    }
    if (c === '\\') { lit(src[i + 1] ?? ''); i += 2; continue; }
    if (c === '$') { i = readDollar(); continue; }
    if (c === '`') { i = readBacktick(); continue; }
    lit(c);
    i++;
  }
  end();
  readHeredocs();
  return tokens;
}

export function wordLiteral(w) {
  if (w.segs.some((s) => s.t !== 'lit')) return null;
  return w.segs.map((s) => s.s).join('');
}

export function wordText(w) {
  return w.segs.map((s) => {
    if (s.t === 'lit') return s.s;
    if (s.t === 'var') return s.special ? '$' + s.name : '$' + s.name;
    return '$(' + s.cmd + ')';
  }).join('');
}

// Expand a word with a variable lookup. Command substitutions stay as "$(cmd)".
export function expandWord(w, lookup) {
  let value = '';
  const vars = [];
  const unresolved = [];
  const subs = [];
  let onlyLit = true;
  for (const s of w.segs) {
    if (s.t === 'lit') { value += s.s; continue; }
    onlyLit = false;
    if (s.t === 'sub') { subs.push(s.cmd); value += '$(' + s.cmd + ')'; continue; }
    vars.push(s.name);
    const v = s.special ? undefined : lookup(s.name);
    if (v !== undefined && v !== '') value += v;
    else if (s.op && (s.op.includes('-') || s.op.includes('=')) && s.def != null) value += s.def;
    else if (v === undefined) unresolved.push(s.name);
  }
  return { value, vars, unresolved, subs, literal: onlyLit, word: w };
}

function collectSubs(w, out) {
  for (const s of w.segs) if (s.t === 'sub') out.push(s.cmd);
}

// Parse into a flat list of simple commands. Pipelines keep a link to the
// previous command so stdin can be traced (echo "..." | psql).
export function parse(src) {
  const tokens = tokenize(src);
  const commands = [];
  let cur = null;
  let pipeFrom = null;
  let skipping = false;
  const fresh = () => ({ words: [], assigns: [], redirs: [], pipeFrom, subs: [] });
  const finish = (pipe) => {
    if (cur && (cur.words.length || cur.assigns.length || cur.redirs.length)) {
      commands.push(cur);
      pipeFrom = pipe ? cur : null;
    } else pipeFrom = null;
    cur = null;
    skipping = false;
  };
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.type === 'op') {
      finish(t.value === '|' || t.value === '|&');
      continue;
    }
    if (!cur) cur = fresh();
    if (t.type === 'redir') {
      const target = tokens[k + 1] && tokens[k + 1].type === 'word' ? tokens[++k] : null;
      if (target) collectSubs(target, cur.subs);
      cur.redirs.push({ op: t.op, fd: t.fd, word: target, body: t.body });
      continue;
    }
    collectSubs(t, cur.subs);
    if (skipping) continue;
    if (!cur.words.length) {
      const first = t.segs[0];
      if (!t.quoted && first && first.t === 'lit') {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(first.s);
        if (m) {
          const segs = [{ t: 'lit', s: first.s.slice(m[0].length) }, ...t.segs.slice(1)];
          cur.assigns.push({ name: m[1], word: { segs, raw: t.raw } });
          continue;
        }
        if (t.segs.length === 1 && SKIP_WORDS.has(first.s)) continue;
        if (t.segs.length === 1 && SKIP_COMMANDS.has(first.s)) { skipping = true; continue; }
      }
      // A quoted assignment value like FOO="bar baz" arrives as one word with the
      // name in the first literal segment, already handled above.
      if (first && first.t === 'lit') {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(first.s);
        if (m) {
          const segs = [{ t: 'lit', s: first.s.slice(m[0].length) }, ...t.segs.slice(1)];
          cur.assigns.push({ name: m[1], word: { segs, raw: t.raw } });
          continue;
        }
      }
    }
    cur.words.push(t);
  }
  finish(false);
  return commands;
}

// Turn a word list back into display text.
export function commandText(cmd) {
  const parts = [];
  for (const a of cmd.assigns) parts.push(a.name + '=' + quoteForDisplay(wordText(a.word)));
  for (const w of cmd.words) parts.push(quoteForDisplay(wordText(w)));
  return parts.join(' ');
}

export function quoteForDisplay(s) {
  if (s === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  if (!s.includes('"')) return '"' + s + '"';
  return "'" + s.replace(/'/g, "'\\''") + "'";
}
