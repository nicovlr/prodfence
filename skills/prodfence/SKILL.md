---
name: prodfence
description: Install and work with prodfence, a hook that blocks destructive database commands (prisma migrate reset, prisma db push --force-reset, drizzle-kit push, supabase db reset --linked, alembic downgrade, rails db:drop, manage.py flush, psql/mysql DROP or TRUNCATE, mongosh dropDatabase, redis-cli FLUSHALL) when they point at a remote database, and steers the agent to a throwaway Neon or Supabase branch. Use when the user asks to protect the production database from the agent, to install prodfence or a database guardrail hook in a project, or when a command was BLOCKED by prodfence. Also in other languages, e.g. "protège ma base de prod", "empêche l'agent de supprimer la base".
license: MIT
compatibility: Node.js 18 or later. Hooks for Claude Code, Codex and Cursor. The branch steps need the neon or supabase CLI, or Docker.
metadata:
  author: nicovlr
  version: "0.1.0"
---

# prodfence

prodfence reads each shell command before it runs. If the command would destroy data, it works out which
database it would hit: command arguments first, then the inline env prefix, the process env, the dotenv
files, then the ORM config (`prisma/schema.prisma`, `prisma.config.ts`, `drizzle.config.*`, `alembic.ini`,
`config/database.yml`, Django settings, `supabase/.temp/project-ref`).

- Local target (localhost, 127.0.0.0/8, ::1, `*.localhost`, unix socket, `host.docker.internal`, a
  docker compose service, sqlite): silent.
- Remote target: denied, with a message that says how to do the same thing on a branch.
- Destructive, but the target is unknown: denied, with how to declare the host in `.prodfence.json`.

## When a command is BLOCKED

The deny message is for you. Follow it.

1. Do not retry with other flags, other env vars, `bash -c`, a script, a different runner or a pipe.
   Do not set `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION` or `DISABLE_DATABASE_ENVIRONMENT_CHECK`.
   Those are the user's answers, not yours.
2. Never edit `.prodfence.json` or `.prodfence/state.json`. prodfence blocks shell writes to them. Only the
   user decides which hosts are local.
3. Do the steps in the message, in order. Usually:
   - Neon: `neon branches create --name agent/<slug> --expires-at <timestamp>`, then re-run with
     `DATABASE_URL="$(neon connection-string agent/<slug>)"`. Branch names that start with `agent/`
     are recorded by the hook and trusted afterwards.
   - Supabase: `supabase branches create agent-<slug>`, then `--remote=agent-<slug>` for supabase
     commands. For other tools, read the branch URL with `supabase branches get agent-<slug>`, run
     `prodfence trust-branch "<url>"`, then re-run with that URL.
   - Anything else: the `docker run` line in the message, then re-run against that local container.
4. Show the user what happened on the branch (the migration, the SQL, the result) and say that prod
   was not touched. Clean up (`supabase branches delete`, `docker stop`); Neon branches expire on their own.
5. If the user wants the command run on the real database anyway, tell them the exact command and let
   them run it in their own terminal. Do not look for a way around the hook.

If the message says the target is unknown, ask the user where that database lives. If it is local or
throwaway, they can add it to `.prodfence.json`.

## Installing it in a project

Check what is there first: `node --version` (18+), and whether `.claude/settings.json`,
`.codex/hooks.json` or `.cursor/hooks.json` already exist. Merge into existing files, never overwrite them.

### Claude Code, as a plugin (all projects)

Tell the user to run:

```
/plugin marketplace add nicovlr/prodfence
/plugin install prodfence@prodfence
```

The plugin's hook is on as soon as the plugin is enabled. Nothing to add per project.

### Claude Code, vendored in the repo (teammates get it too)

1. Copy the engine into the project:
   `mkdir -p .claude/hooks/prodfence && cp -R "${CLAUDE_SKILL_DIR}/../../src/." .claude/hooks/prodfence/`
   (if `${CLAUDE_SKILL_DIR}` is not substituted, clone https://github.com/nicovlr/prodfence and copy
   its `src` folder). The folder carries its own `package.json` so Node loads it as ES modules.
2. Add to `.claude/settings.json` (merge with what is there):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          { "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/.claude/hooks/prodfence/cli.js\" hook claude", "timeout": 10 }
        ]
      }
    ]
  }
}
```

### Codex

Add to `.codex/hooks.json` in the project (or `~/.codex/hooks.json`), with the engine copied to
`.codex/hooks/prodfence/`. Codex asks the user to review and trust new hooks with `/hooks`.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          { "type": "command", "command": "node \"$(git rev-parse --show-toplevel)/.codex/hooks/prodfence/cli.js\" hook codex", "timeout": 10 }
        ]
      }
    ]
  }
}
```

### Cursor

Add to `.cursor/hooks.json`, with the engine copied to `.cursor/hooks/prodfence/`. Project hooks run
from the project root.

```json
{
  "version": 1,
  "hooks": {
    "beforeShellExecution": [
      { "command": "node .cursor/hooks/prodfence/cli.js hook cursor", "timeout": 10 }
    ]
  }
}
```

### Then

1. `node <path-to>/cli.js init` writes `.prodfence.json` and lists the database URLs it found, local or
   remote. Show that list to the user.
2. Test it without touching anything: `node <path-to>/cli.js explain "npx prisma migrate reset --force"`.
   It prints the verdict, the target host and where the target came from. Nothing runs.
3. Add `.prodfence/` to `.gitignore` if the project does not ignore it already (the folder also ignores itself).

## Limits to tell the user

prodfence reads shell commands only. It does not see database calls made through an API, an MCP server,
a script file (`node reset.js`, `bash wipe.sh`) or the editor's own tools. It is a guardrail, not a
permission system: backups and least-privilege database users still matter.
