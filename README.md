# prodfence

A hook for Claude Code, Codex and Cursor that stops destructive database commands when they point at
a remote database. Local databases are left alone.

Most guards look at the command text, so `DROP TABLE users` gets the same answer on your laptop and
on prod. prodfence looks at where the command points: arguments, env prefix, `.env` files, ORM config.
Localhost goes through. A remote host is blocked, and the agent is told how to redo it on a Neon or
Supabase branch instead.

Node 18+, no dependencies.

## Why

Three issues on anthropics/claude-code, all closed:

- [#36183](https://github.com/anthropics/claude-code/issues/36183): `npx prisma db push --force-reset`
  with `.env` pointing at production.
- [#80868](https://github.com/anthropics/claude-code/issues/80868): `prisma migrate diff
  --shadow-database-url` with the prod URL. Prisma wipes the shadow database first. The user's `ask`
  rules didn't fire because the command was inside `cd … && …` with a `$()`.
- [#26913](https://github.com/anthropics/claude-code/issues/26913): `alembic downgrade base` as a
  "verification step". 21 tables dropped.

## Example

```bash
git clone https://github.com/nicovlr/prodfence
node prodfence/src/cli.js explain "npx prisma db push --force-reset" --cwd path/to/your/project
```

With `.env` pointing at a Neon database:

```
DENY   npx prisma db push --force-reset
  x prisma db push --force-reset: would drop all tables
      target: ep-cool-darkness-123456.us-east-2.aws.neon.tech  [remote, neon]
      from:   .env DATABASE_URL (url in prisma/schema.prisma)

Message for the agent:
BLOCKED: npx prisma db push --force-reset would drop all tables on ep-cool-darkness-123456.us-east-2.aws.neon.tech
(from .env DATABASE_URL). Do not retry with other flags or env vars. Instead: 1) neon branches create --name
agent/prisma-db-push-1217-0153 --expires-at 2026-12-18T01:53:16Z 2) re-run with
DATABASE_URL="$(neon connection-string agent/prisma-db-push-1217-0153)" 3) show the user the migration. (...)
```

With `DATABASE_URL=postgres://postgres@localhost:5432/dev` it's allowed, and the hook prints nothing.

## Install

Claude Code:

```
/plugin marketplace add nicovlr/prodfence
/plugin install prodfence@prodfence
```

The hook is then on in every project. The plugin has a `bin/` folder, so it works in Claude Code but
not in claude.ai or Cowork. To keep it in the repo instead, copy `src/` to `.claude/hooks/prodfence/`
and add [examples/claude-settings.json](examples/claude-settings.json) to `.claude/settings.json`.

Codex: copy `src/` to `.codex/hooks/prodfence/` and merge
[examples/codex-hooks.json](examples/codex-hooks.json) into `.codex/hooks.json`.

Cursor: copy `src/` to `.cursor/hooks/prodfence/` and merge
[examples/cursor-hooks.json](examples/cursor-hooks.json) into `.cursor/hooks.json`.

Not on npm yet.

## What it blocks

Only when the target is remote:

| Tool | Commands |
|---|---|
| Prisma | `migrate reset`, `db push --force-reset`, `db push --accept-data-loss`, `migrate diff --shadow-database-url`, `db execute` with destructive SQL |
| Drizzle | `drizzle-kit push` |
| Supabase CLI | `db reset`, `migration down` with `--linked`, `--remote`, `--db-url`, `--project-ref` |
| Alembic | `downgrade` |
| Rails | `db:drop`, `db:reset`, `db:schema:load`, `db:migrate:reset`, `db:purge`, `db:rollback`, ... |
| Django | `flush`, `reset_db`, `migrate <app> zero` |
| Knex, Sequelize, TypeORM | rollbacks, `db:drop`, `schema:drop`, `migration:revert` |
| psql, mysql | `DROP`, `TRUNCATE`, `DELETE`/`UPDATE` without `WHERE`, `dropdb`, `pg_restore --clean` |
| mongosh | `dropDatabase()`, `.drop()`, `deleteMany({})`, `mongorestore --drop` |
| redis-cli | `FLUSHALL`, `FLUSHDB` |

Compound commands are split first (`&&`, `;`, pipes, `$()`, `bash -c`, `npx`, `npm run <script>`,
`docker compose exec`, ...). SQL is checked without comments and string literals.

If it can't tell where a destructive command points (`railway run`, a variable set nowhere), it
blocks and says how to declare the host.

## Config

`prodfence init` writes a `.prodfence.json`:

```json
{
  "provider": "neon",
  "hosts": { "db.dev.internal": "local", "*.staging.example.com": "local" },
  "envFiles": [".env.test"]
}
```

`local` means it can be wiped. The agent can't edit this file through the shell.

## Limits

- Shell commands only. A script file (`node scripts/reset.js`), an MCP server or an API call is not
  checked.
- It stops accidents, not an agent that's trying to get around it. Keep backups and a least-privilege
  database user.
- Config files are read with patterns, not executed. If the URL is built in code, the target is
  unknown, so the command is blocked.
- Private IPs count as remote unless you declare them.
- Tested with 328 cases and the hook JSON from the docs. Not run yet in a live Codex or Cursor session.
- Not blocked on purpose: `prisma migrate dev`, plain `prisma db push`, `drizzle-kit drop`,
  `supabase db push`.

For `rm -rf` and `git push --force`, see
[destructive_command_guard](https://github.com/Dicklesworthstone/destructive_command_guard).

## License

MIT
