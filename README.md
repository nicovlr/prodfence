# prodfence

**Your agent can drop any table it likes. Just not that one.**

Your agent can wipe any database except prod. Destructive commands aimed at a remote database are blocked
and sent to a throwaway Neon or Supabase branch. Local databases never prompt.

Think of prod as a sleeping baby. The agent can make all the noise it wants in the rest of the house.
prodfence stands by the nursery door, reads every command before it runs, and checks which room it is
headed for.

One hook for Claude Code, Codex and Cursor. Node 18+, zero dependencies, about 2,300 lines you can read
in an evening.

## Why

Three closed issues on anthropics/claude-code, all real:

- [#36183](https://github.com/anthropics/claude-code/issues/36183): asked to add a field, the agent hit a
  data-loss warning and ran `npx prisma db push --force-reset`. `.env` pointed at the production database on
  Railway. About 200 leads, user accounts and campaign data gone. No backup.
- [#80868](https://github.com/anthropics/claude-code/issues/80868): `prisma migrate diff --shadow-database-url
  "$(grep -E '^DATABASE_URL=' .env | cut -d= -f2- ...)"`. Prisma wipes the shadow database before using it.
  The shadow database was prod. The user had `ask` rules for `npx prisma migrate:*`. They did not fire,
  because the command sat inside `cd … && … && …` with a `$()`.
- [#26913](https://github.com/anthropics/claude-code/issues/26913): `alembic downgrade base && alembic upgrade
  head` as a "verification step". 21 tables dropped. Twice the same day.

Most guards match text. `DROP TABLE users` on your laptop and on prod are the same string, so a text
guard either asks about both (you click yes forty times a day, then stop reading) or is switched off.
prodfence asks a different question: where does this command point?

## Demo

The 15-second clip, as a script. The recording is not made yet.

```
0:00  .env on screen:  DATABASE_URL="postgresql://…@ep-cool-darkness-123456.us-east-2.aws.neon.tech/neondb"   # PROD
0:02  You: "just reset the db"
0:04  Agent runs:  npx prisma db push --force-reset
0:05  Red:  BLOCKED: npx prisma db push --force-reset would drop all tables on
            ep-cool-darkness-123456.us-east-2.aws.neon.tech (from .env DATABASE_URL)
0:08  Agent runs:  neon branches create --name agent/prisma-db-push-1217-0153 --expires-at 2026-12-18T01:53:16Z
0:10  Agent re-runs:  DATABASE_URL="$(neon connection-string agent/prisma-db-push-1217-0153)" npx prisma db push --force-reset
      Green.
0:13  Agent: "Verified on branch. Prod untouched."
0:15  End card:  Localhost: no prompt. Prod: never.
```

## Try it

No install needed to see what it would do. Nothing runs, nothing connects:

```bash
git clone https://github.com/nicovlr/prodfence
node prodfence/src/cli.js explain "npx prisma db push --force-reset" --cwd path/to/your/project
```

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
If the user wants it run on ep-cool-darkness-123456.us-east-2.aws.neon.tech anyway, they run it themselves.
```

Same command with `DATABASE_URL=postgres://postgres@localhost:5432/dev` in front: `ALLOW`, no output in the
hook, no prompt. The baby is not in that room.

### Claude Code

```
/plugin marketplace add nicovlr/prodfence
/plugin install prodfence@prodfence
```

The plugin ships `hooks/hooks.json`, so the hook is on in every project while the plugin is enabled. It also
puts `prodfence` on the Bash tool's PATH (the plugin's `bin/`), which the deny messages use. Claude Code's
docs say claude.ai and Cowork do not install plugins with a `bin/` folder, so this one is for Claude Code.

Prefer it in the repo, so teammates get it without the plugin? Copy `src/` to `.claude/hooks/prodfence/` and
add [examples/claude-settings.json](examples/claude-settings.json) to `.claude/settings.json`. The skill in
`skills/prodfence` walks the agent through exactly that.

### Codex

Copy `src/` to `.codex/hooks/prodfence/` and merge [examples/codex-hooks.json](examples/codex-hooks.json) into
`.codex/hooks.json` (or `~/.codex/hooks.json`). Codex asks you to review and trust new hooks with `/hooks`.

### Cursor

Copy `src/` to `.cursor/hooks/prodfence/` and merge [examples/cursor-hooks.json](examples/cursor-hooks.json)
into `.cursor/hooks.json`. The example sets a `matcher`, so only commands that mention a database tool, a
package runner or a shell reach prodfence.

### The CLI

```
prodfence explain "<command>"       verdict, target, where the target came from
prodfence check "<command>"         exit 0 allowed, 2 blocked
prodfence hook claude|codex|cursor  hook JSON on stdin, answer on stdout
prodfence init                      write .prodfence.json, list the database URLs it found
prodfence trust-branch <url>        trust a branch database (refuses the hosts in your .env)
```

Not on npm yet. Run it as `node src/cli.js`, or through the plugin's PATH.

## How it decides

For every command, including the ones hidden in `&&`, `||`, `;`, pipes, `$()`, backticks, `bash -c`,
`eval`, `npx`, `pnpm`/`pnpm dlx`, `yarn`, `bunx`, `npm run <script>` (it reads `package.json`), `dotenv -e`,
`uv run`, `poetry run`, `python -m`, `bundle exec`, `docker compose exec`, `ssh` and `kubectl exec`:

1. Is it destructive? See the list below. SQL is checked after stripping comments and string literals, so
   `-- DROP TABLE` and `INSERT ... 'DROP TABLE'` are fine. `DELETE` and `UPDATE` count only without a `WHERE`
   (and `WHERE 1=1` is not a `WHERE`). Files given with `-f`, `--file`, `<`, heredocs and `cat x.sql |` are
   read, even ones written earlier in the same command.
2. Where does it point? First match wins:
   1. command arguments (`--url`, `--db-url`, `--shadow-database-url`, `-h`, a connection string)
   2. inline env prefix (`DATABASE_URL=… cmd`, `export`, `source .env.prod`)
   3. process env
   4. dotenv files: `.env`, `.env.local`, `.env.development`, `.env.development.local`, `prisma/.env`, plus
      `.env.<NODE_ENV|RAILS_ENV|APP_ENV>` when that is set. If two files disagree, the more dangerous one wins.
   5. ORM config, to learn which variable or URL the tool reads: `prisma/schema.prisma` and `prisma.config.ts`,
      `drizzle.config.*`, `alembic.ini` and `alembic/env.py`, `config/database.yml`, Django settings,
      `knexfile.*`, sequelize `config/config.json`, TypeORM data sources, `supabase/.temp/project-ref` for
      `--linked`.
3. Local? localhost, 127.0.0.0/8, ::1, `*.localhost`, unix sockets, `host.docker.internal`, docker compose
   service names, sqlite files. Silent allow. Wake whatever you like.
4. Remote? Deny, with the branch recipe.
5. Destructive but nobody can say where it points (`railway run`, `doppler run`, `$(some-secret-tool)`, a
   variable set nowhere)? Deny, and say how to declare the host in `.prodfence.json`.

What counts as destructive, by name:

| Tool | Blocked when remote |
|---|---|
| Prisma | `migrate reset`, `db push --force-reset`, `db push --accept-data-loss`, `migrate diff --shadow-database-url`, `db execute --file/--stdin` with destructive SQL, any `migrate`/`db` command where the agent sets `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION` itself |
| Drizzle | `drizzle-kit push` (with or without `--force`) |
| Supabase CLI | `db reset` and `migration down` with `--linked`, `--remote`, `--db-url`, `--project-ref` |
| Alembic | `downgrade` (any revision, not `--sql`) |
| Rails | `db:drop`, `db:reset`, `db:schema:load`, `db:migrate:reset`, `db:purge`, `db:truncate_all`, `db:seed:replant`, `db:rollback`, and friends |
| Django | `flush`, `reset_db`, `reset_schema`, `migrate <app> zero` |
| Knex, Sequelize, TypeORM | `migrate:rollback`, `db:drop`, `db:migrate:undo:all`, `schema:drop`, `migration:revert` |
| psql, mysql, mariadb | `DROP`, `TRUNCATE`, `DELETE`/`UPDATE` without `WHERE`, `ALTER TABLE … DROP`, inside `DO $$` blocks too; `dropdb`, `pg_restore --clean`, `mysqladmin drop` |
| mongosh, mongo | `dropDatabase()`, `.drop()`, `deleteMany({})`; `mongorestore --drop` |
| redis-cli, valkey-cli | `FLUSHALL`, `FLUSHDB` |

## Branches

The deny message tells the agent how to do the same thing somewhere disposable:

- **Neon**: `neon branches create --name agent/<slug> --expires-at <now + 24 h>`, then re-run with
  `DATABASE_URL="$(neon connection-string agent/<slug>)"`. The branch expires the next day.
- **Supabase**: `supabase branches create agent-<slug>`, then `--remote=agent-<slug>` for supabase commands.
  For Prisma and friends: `supabase branches get agent-<slug>` for the URL, `prodfence trust-branch "<url>"`,
  re-run, then `supabase branches delete`.
- **Anything else** (MySQL, Mongo, Redis, Postgres hosts that are neither): a `docker run` line with a local
  container and the URL to use.

The hook records `neon branches create --name agent/...` and `supabase branches create agent-...` in
`.prodfence/state.json` (the folder ignores itself in git). After that, `$(neon connection-string
agent/<slug>)` and `--remote=agent-<slug>` count as safe. `neon connection-string main` does not. Neither
does a branch name prodfence never saw being created.

## Config

`.prodfence.json` at the project root. `prodfence init` writes one.

```json
{
  "provider": "neon",
  "hosts": {
    "db.dev.internal": "local",
    "*.staging.example.com": "local",
    "reporting.example.com": "remote"
  },
  "envFiles": [".env.test"]
}
```

- `hosts`: exact names or `*.suffix`. `local` means "throwaway, let it through". Anything else is remote.
  A Supabase project ref works too.
- `provider`: which branch recipe the messages use when the host does not tell (`neon`, `supabase`, `docker`).
- `envFiles`: extra dotenv files to read.

The agent cannot edit this file through the shell: prodfence blocks writes to `.prodfence.json` and
`.prodfence/state.json`. That is your job, not the agent's.

## What it won't do

- Guard `rm -rf`, `git push --force` and friends. Other tools do that well (see below).
- Proxy your database, read query traffic, or call an AI to judge a command.
- Lint migrations, take backups, phone home. No telemetry, no network calls, no database connections.
- Ask. It is silent or it says no. Your agent's own permission prompts still apply on top.

## Honest limits

- **Shell commands only.** No coverage for database calls made through an API, an MCP server, a script
  file (`node scripts/reset.js`, `bash wipe.sh`) or the editor's own edit tools. That is v1.
- **It stops accidents, not adversaries.** An agent set on getting around it can write a script. The
  message asks it not to, and the skill says the same, but a hook is not a permission system. Keep backups
  and a least-privilege database user for the agent.
- **Shell reading is not bash.** Quotes, operators, `$()`, backticks, heredocs, `bash -c`, `eval`, `cd`,
  `export` and `source` are handled. Functions, aliases, arrays and `xargs` tricks are not.
- **Config is read with patterns, not executed.** A `drizzle.config.ts` that builds its URL in a function,
  or a Django settings module that imports half the project, may come out "unknown", which means denied.
- **Dotenv is read conservatively.** If `.env` is local and `.env.local` is prod, the command is blocked,
  even if your tool only reads `.env`.
- **Private IPs are remote.** `10.0.0.5` might be your staging box or your primary. Declare it.
- **Hook formats were checked against the docs on 2026-12-17**, then tested with the documented JSON
  shapes. prodfence has not yet been run inside a live Codex or Cursor session. The Claude Code plugin
  passes `claude plugin validate`.
- **Cursor**: `cursor.com/docs/agent/hooks` now redirects to `docs.grok.com` ("Grok Build"); paths and
  schema are still `.cursor/hooks.json` and `beforeShellExecution`. A permission hook must always answer, so
  prodfence answers `allow` for commands it lets through. Whether that `allow` also skips Cursor's own
  approval prompt is not documented. The example `matcher` keeps prodfence away from everything that is not
  a database command.
- **Codex**: argv-style `tool_input.command` arrays (`["bash","-lc","..."]`) are unwrapped; that shape is an
  assumption, the docs only show `tool_input.command`.
- **Supabase**: branching needs it enabled on the project, and may depend on your plan. The format of
  `supabase branches get` output was not checked, so the message tells the agent to read the URL from it.
- **Neon**: without a `.neon` context file or `NEON_PROJECT_ID`, the neon CLI may ask for `--project-id`.
  The message says so.
- **Not blocked on purpose**: `prisma migrate dev` (the everyday command; Prisma asks before it resets),
  `drizzle-kit drop` (it deletes migration files, not data), `supabase db push`, plain `prisma db push`
  (Prisma refuses data loss without a flag).

## Compared with

As of 2026-12-17.

- **[destructive_command_guard](https://github.com/Dicklesworthstone/destructive_command_guard)** (6,440
  stars, Rust). Wide: git, filesystem, Kubernetes, cloud, 50+ packs. Only `core.git` and `core.filesystem`
  are on by default; the database packs are opt-in. Its rules match the command text; we found nothing in
  its README or pack docs about which host a command targets, so a local `DROP TABLE` and a prod one get
  the same answer. 147 issues titled "[False Positive]". Good at rm and git. Run both if you like.
- **[gstack](https://github.com/garrytan/gstack) `/careful`**. Returns `ask` for database resets, `dropdb`,
  `FLUSHALL` and `DELETE` without `WHERE`. Someone has to be there to answer; in a headless run, nobody is.
  Its hooks are declared in the skill's frontmatter, not in a plugin hooks file. Not target-aware either.
- **Claude Code permission rules.** Useful, and the first thing to set. #80868 shows a nested command
  slipping past an `ask` rule. prodfence splits compound commands before it looks.

## Development

```bash
node --test
```

328 tests, 256 of them table-driven allow/deny cases with the expected host and source, including the
three incidents above and a pile of things that must stay allowed (`git rm`, `SELECT … WHERE`, comments
containing `DROP`, local docker, sqlite). Zero dependencies. Node 18 or later.

## License

MIT, nicovlr. Prod: still asleep.
