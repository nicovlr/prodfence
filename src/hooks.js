// Hook adapters. Each reads the agent's JSON from stdin and answers in the
// shape that agent documents.
//
// Claude Code PreToolUse — https://code.claude.com/docs/en/hooks
//   in:  { tool_name: "Bash", tool_input: { command }, cwd, ... }
//   deny: exit 0 + { hookSpecificOutput: { hookEventName: "PreToolUse",
//          permissionDecision: "deny", permissionDecisionReason } } (the reason is shown to Claude)
//   no decision: exit 0, no output (the normal permission flow applies).
// Codex — https://developers.openai.com/codex/hooks (served at https://learn.chatgpt.com/docs/hooks)
//   hooks.json PreToolUse, same deny shape. Codex fails open on outputs it does not
//   support yet ("ask", continue:false, ...), so prodfence only ever prints "deny" or nothing.
// Cursor — https://cursor.com/docs/agent/hooks (redirects to https://docs.grok.com/build/agents-window/hooks)
//   beforeShellExecution in: { command, cwd, workspace_roots, ... }
//   out: { permission: "allow"|"deny"|"ask", user_message, agent_message }. Output that does not
//   match the schema blocks the action, so prodfence always prints a permission.
import { analyze } from './engine.js';
import { quoteForDisplay } from './shell.js';

const QUICK = /\b(prisma|drizzle-kit|supabase|alembic|db:(drop|reset|purge|schema:load|migrate:reset|truncate_all)|flush|reset_db|knex|sequelize|typeorm|dropdb|pg_restore|mysqladmin|dropDatabase|flushall|flushdb|drop\s+(table|database|schema)|truncate|delete\s+from)\b/i;

function commandFromCodex(input) {
  const c = input?.tool_input?.command;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    if (c.length >= 3 && /(^|\/)(ba|z|da|k)?sh$/.test(c[0]) && /^-[a-z]*c[a-z]*$/.test(c[1])) return String(c[2]);
    return c.map((x) => quoteForDisplay(String(x))).join(' ');
  }
  return null;
}

function evaluate(command, cwd, opts) {
  try {
    return analyze(command, { cwd, env: opts.env, now: opts.now, record: opts.record !== false });
  } catch (e) {
    // Fail closed only when the command looks like a database command.
    if (QUICK.test(command)) {
      return { decision: 'deny', message: `BLOCKED: prodfence could not analyze this command (${e.message}) and it looks like a destructive database command. Do not retry with other flags. Ask the user to run it, or run it against a local or branch database.` };
    }
    return { decision: 'allow' };
  }
}

export function handleHook(agent, raw, opts = {}) {
  let input;
  try { input = JSON.parse(raw || '{}'); } catch {
    if (agent === 'cursor') return { stdout: JSON.stringify({ permission: 'allow' }), exitCode: 0, stderr: 'prodfence: could not parse hook input' };
    return { stdout: '', exitCode: 0, stderr: 'prodfence: could not parse hook input' };
  }
  if (agent === 'cursor') {
    const command = typeof input.command === 'string' ? input.command : '';
    const cwd = input.cwd || (Array.isArray(input.workspace_roots) && input.workspace_roots[0]) || opts.cwd || process.cwd();
    const r = command ? evaluate(command, cwd, opts) : { decision: 'allow' };
    if (r.decision === 'deny') {
      return { stdout: JSON.stringify({ permission: 'deny', user_message: 'prodfence blocked a destructive database command aimed at a database it cannot confirm is local.', agent_message: r.message }), exitCode: 0 };
    }
    return { stdout: JSON.stringify({ permission: 'allow' }), exitCode: 0 };
  }
  if (agent === 'claude' || agent === 'codex') {
    const tool = input.tool_name || '';
    if (/^(apply_patch|Edit|Write|MultiEdit|Read|Grep|Glob|WebFetch|WebSearch)$/.test(tool)) return { stdout: '', exitCode: 0 };
    if (agent === 'claude' && tool !== 'Bash') return { stdout: '', exitCode: 0 };
    const command = agent === 'codex' ? commandFromCodex(input) : input.tool_input?.command;
    if (typeof command !== 'string' || !command.trim()) return { stdout: '', exitCode: 0 };
    const r = evaluate(command, input.cwd || opts.cwd || process.cwd(), opts);
    if (r.decision !== 'deny') return { stdout: '', exitCode: 0 };
    return {
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.message } }),
      exitCode: 0,
    };
  }
  return { stdout: '', exitCode: 1, stderr: `prodfence: unknown agent "${agent}" (use claude, codex or cursor)` };
}
