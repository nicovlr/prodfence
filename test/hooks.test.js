import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handleHook } from '../src/hooks.js';
import { makeFixtures, NEON, NEON_HOST } from './fixtures.js';

const fx = makeFixtures();
after(() => fx.cleanup());
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const opts = { env: {}, record: false };

const claudeInput = (command, cwd, tool = 'Bash') => JSON.stringify({ session_id: 's', cwd, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command, description: 'x' }, tool_use_id: 't' });

test('claude: deny uses hookSpecificOutput.permissionDecision', () => {
  const r = handleHook('claude', claudeInput('npx prisma db push --force-reset', fx.dirs.neon), opts);
  const out = JSON.parse(r.stdout);
  assert.equal(r.exitCode, 0);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, new RegExp(`^BLOCKED: npx prisma db push --force-reset would drop all tables on ${NEON_HOST.replace(/\./g, '\\.')} \\(from \\.env DATABASE_URL\\)`));
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /neon branches create --name agent\/prisma-db-push-\d{4}-\d{4} --expires-at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/);
});

test('claude: allow prints nothing (normal permission flow)', () => {
  const r = handleHook('claude', claudeInput('npx prisma migrate reset --force', fx.dirs.localpg), opts);
  assert.equal(r.stdout, '');
  assert.equal(r.exitCode, 0);
});

test('claude: other tools are ignored', () => {
  assert.equal(handleHook('claude', claudeInput('npx prisma db push --force-reset', fx.dirs.neon, 'Write'), opts).stdout, '');
});

test('claude: unreadable input fails open with a note on stderr', () => {
  const r = handleHook('claude', '{not json', opts);
  assert.equal(r.stdout, '');
  assert.equal(r.exitCode, 0);
  assert.ok(r.stderr);
});

test('codex: string command, same deny shape', () => {
  const input = JSON.stringify({ session_id: 's', cwd: fx.dirs.neon, hook_event_name: 'PreToolUse', model: 'm', turn_id: 't', tool_name: 'Bash', tool_use_id: 'u', tool_input: { command: 'npx prisma migrate reset --force' } });
  const out = JSON.parse(handleHook('codex', input, opts).stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('codex: argv-style command ["bash","-lc",script]', () => {
  const input = JSON.stringify({ cwd: fx.dirs.neon, tool_name: 'Bash', tool_input: { command: ['bash', '-lc', 'npx prisma migrate reset --force'] } });
  assert.equal(JSON.parse(handleHook('codex', input, opts).stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('codex: allow prints nothing (Codex fails open on unsupported outputs)', () => {
  const input = JSON.stringify({ cwd: fx.dirs.neon, tool_name: 'Bash', tool_input: { command: 'npm test' } });
  assert.equal(handleHook('codex', input, opts).stdout, '');
});

test('cursor: deny with permission + agent_message', () => {
  const input = JSON.stringify({ conversation_id: 'c', generation_id: 'g', hook_event_name: 'beforeShellExecution', command: 'npx prisma db push --force-reset', cwd: fx.dirs.neon, workspace_roots: [fx.dirs.neon] });
  const out = JSON.parse(handleHook('cursor', input, opts).stdout);
  assert.equal(out.permission, 'deny');
  assert.match(out.agent_message, /^BLOCKED:/);
  assert.ok(out.user_message);
});

test('cursor: always answers with a permission', () => {
  const input = JSON.stringify({ command: 'ls -la', cwd: fx.dirs.neon });
  assert.deepEqual(JSON.parse(handleHook('cursor', input, opts).stdout), { permission: 'allow' });
});

test('cursor: workspace_roots used when cwd is missing', () => {
  const input = JSON.stringify({ command: 'npx prisma migrate reset --force', workspace_roots: [fx.dirs.neon] });
  assert.equal(JSON.parse(handleHook('cursor', input, opts).stdout).permission, 'deny');
});

const run = (args, input, cwd) => spawnSync(process.execPath, [CLI, ...args], { input, cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } });

test('cli: hook claude end to end through stdin', () => {
  const r = run(['hook', 'claude'], claudeInput('npx prisma migrate reset --force', fx.dirs.neon), fx.dirs.neon);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('cli: check exits 2 on deny, 0 on allow', () => {
  assert.equal(run(['check', 'npx prisma migrate reset --force'], '', fx.dirs.neon).status, 2);
  assert.equal(run(['check', 'npx prisma migrate reset --force'], '', fx.dirs.localpg).status, 0);
});

test('cli: explain names target and source', () => {
  const r = run(['explain', 'npx prisma db push --force-reset'], '', fx.dirs.neon);
  assert.match(r.stdout, /^DENY/);
  assert.match(r.stdout, new RegExp(NEON_HOST.replace(/\./g, '\\.')));
  assert.match(r.stdout, /from:\s+\.env DATABASE_URL/);
});

test('cli: hook records agent/ branches in .prodfence/state.json', () => {
  const dir = fx.dirs['nothing'];
  run(['hook', 'claude'], claudeInput('neon branches create --name agent/rec-1 --expires-at 2026-12-18T00:00:00Z', dir), dir);
  const state = JSON.parse(fs.readFileSync(path.join(dir, '.prodfence', 'state.json'), 'utf8'));
  assert.ok(state.branches.some((b) => b.name === 'agent/rec-1'));
  assert.equal(fs.readFileSync(path.join(dir, '.prodfence', '.gitignore'), 'utf8'), '*\n');
  const r = run(['check', 'DATABASE_URL="$(neon connection-string agent/rec-1)" npx prisma migrate reset --force'], '', dir);
  assert.equal(r.status, 0);
});

test('cli: trust-branch refuses the prod host from .env', () => {
  const r = run(['trust-branch', NEON], '', fx.dirs.railway.replace('railway', 'neon'));
  assert.equal(r.status, 2);
  assert.match(r.stdout, /Refused/);
});

test('cli: trust-branch accepts a new host, which is then allowed', () => {
  const dir = fx.dirs.neon;
  const branch = 'postgresql://u:p@ep-branchy-777.us-east-2.aws.neon.tech/neondb';
  assert.equal(run(['trust-branch', branch], '', dir).status, 0);
  assert.equal(run(['check', `DATABASE_URL="${branch}" npx prisma migrate reset --force`], '', dir).status, 0);
  assert.equal(run(['check', 'npx prisma migrate reset --force'], '', dir).status, 2);
});

test('cli: init writes .prodfence.json once', () => {
  const dir = fx.dirs.supa;
  const r = run(['init'], '', dir);
  assert.match(r.stdout, /Wrote/);
  const c = JSON.parse(fs.readFileSync(path.join(dir, '.prodfence.json'), 'utf8'));
  assert.equal(c.provider, 'supabase');
  assert.deepEqual(c.hosts, {});
  assert.match(run(['init'], '', dir).stdout, /already exists/);
});
