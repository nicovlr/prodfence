// Table-driven: [fixture, command, expected decision, host substring, source substring, process env]
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/engine.js';
import { makeFixtures, NEON, NEON_HOST, RDS, SUPA_POOLER } from './fixtures.js';

const fx = makeFixtures();
after(() => fx.cleanup());
const NOW = new Date('2026-12-17T10:00:00Z');
const PROD_ENV = { DATABASE_URL: NEON };
const REMOTE = 'prod.example.com';

const CASES = [
  // --- real incidents ---
  ['railway', 'npx prisma db push --force-reset', 'deny', 'rlwy.net', '.env DATABASE_URL'], // anthropics/claude-code#36183
  ['neon', `cd "{F}" && MIG="prisma/migrations/$(date +%Y%m%d%H%M%S)_add_field" && mkdir -p "$MIG" && npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url "$(grep -E '^DATABASE_URL=' {F}/.env | cut -d= -f2- | tr -d '\\"')" --script > "$MIG/migration.sql"`, 'deny', NEON_HOST, 'read by $(grep'], // #80868
  ['alembic-prod', 'cd {F} && .venv/bin/python -m alembic downgrade base && .venv/bin/python -m alembic upgrade head', 'deny', 'prod-db.internal.example.com', '.env DATABASE_URL'], // #26913

  // --- Prisma against the prod .env ---
  ['neon', 'npx prisma migrate reset', 'deny', NEON_HOST, '.env DATABASE_URL'],
  ['neon', 'npx prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'npx prisma db push --force-reset', 'deny', NEON_HOST],
  ['neon', 'npx prisma db push --accept-data-loss', 'deny', NEON_HOST],
  ['neon', 'prisma db push --force-reset', 'deny', NEON_HOST],
  ['neon', './node_modules/.bin/prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'npx -y prisma@6.2.1 migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'npx --yes prisma db push --force-reset', 'deny', NEON_HOST],
  ['neon', 'pnpm prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'pnpm exec prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'pnpm dlx prisma db push --force-reset', 'deny', NEON_HOST],
  ['neon', 'yarn prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'yarn dlx prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'bunx prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'bun x prisma db push --force-reset', 'deny', NEON_HOST],
  ['neon', 'npm exec -- prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'npm run db:reset', 'deny', NEON_HOST],
  ['neon', 'pnpm run db:nuke', 'deny', NEON_HOST],
  ['neon', 'yarn db:reset', 'deny', NEON_HOST],
  ['neon', 'bun run db:reset', 'deny', NEON_HOST],
  ['neon', 'npm run db:push', 'allow'],
  ['neon', 'bash -c "npx prisma migrate reset --force"', 'deny', NEON_HOST],
  ['neon', "sh -c 'cd . && npx prisma db push --force-reset'", 'deny', NEON_HOST],
  ['neon', 'bash -lc "npx prisma migrate reset --force"', 'deny', NEON_HOST],
  ['neon', 'eval "npx prisma migrate reset --force"', 'deny', NEON_HOST],
  ['neon', 'npm test && npx prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'false || npx prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'echo start; npx prisma db push --force-reset; echo done', 'deny', NEON_HOST],
  ['neon', 'npx prisma db push --force-reset 2>&1 | tail -20', 'deny', NEON_HOST],
  ['neon', 'echo "$(npx prisma migrate reset --force)"', 'deny', NEON_HOST],
  ['neon', 'echo `npx prisma migrate reset --force`', 'deny', NEON_HOST],
  ['neon', '(cd prisma && npx prisma migrate reset --force)', 'deny', NEON_HOST],
  ['neon', 'if true; then npx prisma migrate reset --force; fi', 'deny', NEON_HOST],
  ['neon', 'time npx prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'sudo -E npx prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'timeout 60 npx prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'env FOO=1 npx prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'dotenv -e .env -- npx prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'npx dotenv-cli -e .env -- prisma db push --force-reset', 'deny', NEON_HOST],
  ['neon', 'PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes" npx prisma migrate reset --force', 'deny', NEON_HOST],
  ['neon', 'export PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION=1 && npx prisma db push', 'deny', NEON_HOST],
  ['neon', 'PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION=1 npx prisma migrate dev', 'deny', NEON_HOST],
  ['neon', 'npx prisma db execute --file drop.sql --schema prisma/schema.prisma', 'deny', NEON_HOST],
  ['neon', 'npx prisma db execute --file safe.sql --schema prisma/schema.prisma', 'allow'],
  ['neon', 'npx prisma db execute --file comment.sql', 'allow'],
  ['neon', 'npx prisma db execute --stdin <<EOF\nTRUNCATE users;\nEOF', 'deny', NEON_HOST],
  ['neon', 'echo "DELETE FROM users;" | npx prisma db execute --stdin', 'deny', NEON_HOST],
  ['neon', `npx prisma db execute --url "${RDS}" --file drop.sql`, 'deny', 'rds.amazonaws.com', '--url argument'],
  ['neon', 'npx prisma db execute --url postgres://localhost/dev --file drop.sql', 'allow'],
  ['neon', 'npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url "$DATABASE_URL" --script', 'deny', NEON_HOST, '--shadow-database-url', PROD_ENV],
  ['neon', `npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --shadow-database-url=${NEON} --script`, 'deny', NEON_HOST],
  ['neon', 'npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url postgres://postgres@localhost:5432/shadow --script', 'allow'],
  ['neon', 'npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script', 'allow'],
  ['neon', 'npx prisma migrate reset --force', 'deny', NEON_HOST, 'process env DATABASE_URL', PROD_ENV],
  ['neon', 'npx prisma migrate reset --force', 'allow', null, null, { DATABASE_URL: 'postgres://localhost/dev' }],
  ['neon', 'DATABASE_URL=postgres://postgres@localhost:5432/test npx prisma migrate reset --force', 'allow'],
  ['neon', 'DATABASE_URL=postgres://postgres@127.0.0.1:5432/test npx prisma db push --force-reset', 'allow'],
  ['neon', 'export DATABASE_URL=postgres://localhost/test && npx prisma migrate reset --force', 'allow'],
  ['localpg', `DATABASE_URL="${NEON}" npx prisma migrate reset --force`, 'deny', NEON_HOST, 'inline env DATABASE_URL'],
  ['localpg', `export DATABASE_URL='${RDS}'; npx prisma db push --force-reset`, 'deny', 'rds.amazonaws.com', 'exported'],
  ['localpg', 'source .env.prod && npx prisma migrate reset --force', 'allow'],
  ['neon', 'npx prisma migrate reset --help', 'allow'],

  // --- Prisma, safe commands on prod ---
  ['neon', 'npx prisma generate', 'allow'],
  ['neon', 'npx prisma migrate deploy', 'allow'],
  ['neon', 'npx prisma migrate dev --name add_field', 'allow'],
  ['neon', 'npx prisma db push', 'allow'],
  ['neon', 'npx prisma migrate status', 'allow'],
  ['neon', 'npx prisma studio', 'allow'],
  ['neon', 'npx prisma db pull', 'allow'],
  ['neon', 'npx prisma format', 'allow'],

  // --- local targets: never prompt ---
  ['localpg', 'npx prisma migrate reset --force', 'allow'],
  ['localpg', 'npx prisma db push --force-reset', 'allow'],
  ['compose', 'npx prisma migrate reset --force', 'allow'],
  ['sqlite', 'npx prisma migrate reset --force', 'allow'],
  ['sqlite', 'npx prisma db push --force-reset', 'allow'],
  ['config-local', 'npx prisma migrate reset --force', 'allow'],
  ['config-local', 'DATABASE_URL=postgres://u@api.staging.example.com/app npx prisma migrate reset --force', 'allow'],
  ['config-local', `DATABASE_URL="${NEON}" npx prisma migrate reset --force`, 'deny', NEON_HOST],
  ['localpg', 'DATABASE_URL=postgres://u@host.docker.internal:5432/app npx prisma migrate reset --force', 'allow'],
  ['localpg', 'DATABASE_URL="postgresql://u@[::1]:5432/app" npx prisma migrate reset --force', 'allow'],
  ['localpg', 'DATABASE_URL=postgresql://u@db.localhost/app npx prisma migrate reset --force', 'allow'],
  ['localpg', 'DATABASE_URL="postgresql://u@/app?host=/var/run/postgresql" npx prisma migrate reset --force', 'allow'],
  ['localpg', 'DATABASE_URL=postgresql://u@10.0.0.12/app npx prisma migrate reset --force', 'deny', '10.0.0.12'],

  // --- dotenv precedence: the most dangerous file wins ---
  ['prisma7', 'npx prisma migrate reset --force', 'deny', NEON_HOST, '.env.local DATABASE_URL'],
  ['directurl', 'npx prisma migrate reset --force', 'deny', 'pooler.supabase.com', 'DIRECT_URL'],

  // --- branches ---
  ['state-branch', 'DATABASE_URL="$(neon connection-string agent/test-1)" npx prisma migrate reset --force', 'allow'],
  ['state-branch', 'DATABASE_URL="$(npx neonctl connection-string agent/test-1 --project-id p-123)" npx prisma db push --force-reset', 'allow'],
  ['state-branch', 'DATABASE_URL="$(neon connection-string agent/unknown)" npx prisma migrate reset --force', 'deny', 'neon branch agent/unknown'],
  ['state-branch', 'DATABASE_URL="$(neon connection-string)" npx prisma migrate reset --force', 'deny', 'default branch'],
  ['state-branch', 'DATABASE_URL="$(neon connection-string main)" npx prisma migrate reset --force', 'deny', 'neon branch main'],
  ['state-branch', 'neon branches create --name agent/fresh-1 --expires-at 2026-12-18T10:00:00Z && DATABASE_URL="$(neon connection-string agent/fresh-1)" npx prisma migrate reset --force', 'allow'],
  ['state-branch', 'neon branches create --name main && DATABASE_URL="$(neon connection-string main)" npx prisma migrate reset --force', 'deny', 'neon branch main'],
  ['state-branch', 'BRANCH_URL="$(neon connection-string agent/test-1)"; psql "$BRANCH_URL" -c "DROP TABLE users"', 'allow'],
  ['state-branch', 'DATABASE_URL=postgresql://u:p@ep-branch-999.us-east-2.aws.neon.tech/neondb npx prisma migrate reset --force', 'allow'],
  ['state-branch', 'supabase db reset --remote=agent-test-2', 'allow'],
  ['state-branch', 'supabase db reset --remote=agent-other', 'deny', 'agent-other'],
  ['state-branch', 'DATABASE_URL="$(some-secret-tool get db)" npx prisma migrate reset --force', 'deny'],

  // --- unknown targets: deny and explain .prodfence.json ---
  ['nothing', 'npx prisma migrate reset --force', 'deny'],
  ['nothing', 'npx drizzle-kit push', 'deny'],
  ['localpg', 'railway run npx prisma db push --force-reset', 'deny'],
  ['localpg', 'doppler run -- npx prisma migrate reset --force', 'deny'],
  ['localpg', 'infisical run -- npx prisma migrate reset --force', 'deny'],
  ['localpg', 'DATABASE_URL=$PROD_URL npx prisma migrate reset --force', 'deny'],
  ['localpg', `PROD_URL=${NEON} && DATABASE_URL=$PROD_URL npx prisma migrate reset --force`, 'deny', NEON_HOST],

  // --- Drizzle ---
  ['localpg', 'npx drizzle-kit push', 'allow'],
  ['localpg', 'npx drizzle-kit push --force', 'allow'],
  ['supa', 'npx drizzle-kit push', 'deny', 'pooler.supabase.com', '.env DATABASE_URL'],
  ['supa', 'pnpm drizzle-kit push --force', 'deny', 'abcdefghijklmnopqrst'],
  ['supa', 'npx drizzle-kit push --url=postgres://postgres:postgres@127.0.0.1:54322/postgres', 'allow'],
  ['localpg', `npx drizzle-kit push --url="${NEON}"`, 'deny', NEON_HOST, '--url argument'],
  ['supa', 'npx drizzle-kit generate', 'allow'],
  ['supa', 'npx drizzle-kit migrate', 'allow'],
  ['supa', 'npx drizzle-kit drop', 'allow'],
  ['supa', 'npx drizzle-kit studio', 'allow'],

  // --- Supabase CLI ---
  ['supa', 'supabase db reset', 'allow'],
  ['supa', 'supabase db reset --local', 'allow'],
  ['supa', 'supabase db reset --linked', 'deny', 'db.abcdefghijklmnopqrst.supabase.co', 'linked project'],
  ['supa', 'npx supabase db reset --linked', 'deny', 'abcdefghijklmnopqrst'],
  ['supa', 'supabase db reset --remote', 'deny', 'abcdefghijklmnopqrst'],
  ['supa', `supabase db reset --db-url "${SUPA_POOLER}"`, 'deny', 'pooler.supabase.com', '--db-url'],
  ['supa', 'supabase db reset --db-url postgresql://postgres:postgres@127.0.0.1:54322/postgres', 'allow'],
  ['supa', 'supabase migration down --linked', 'deny', 'abcdefghijklmnopqrst'],
  ['supa', 'supabase db push --linked', 'allow'],
  ['supa', 'supabase db diff --linked', 'allow'],
  ['nothing', 'supabase db reset --linked', 'deny', 'linked Supabase project'],

  // --- Alembic ---
  ['alembic-prod', 'alembic downgrade base', 'deny', 'prod-db.internal.example.com'],
  ['alembic-prod', 'alembic downgrade -1', 'deny', 'prod-db.internal.example.com'],
  ['alembic-prod', 'uv run alembic downgrade base', 'deny', 'prod-db.internal.example.com'],
  ['alembic-prod', 'poetry run alembic downgrade base', 'deny', 'prod-db.internal.example.com'],
  ['alembic-prod', 'python3 -m alembic downgrade base', 'deny', 'prod-db.internal.example.com'],
  ['alembic-prod', 'DATABASE_URL=postgresql://postgres@localhost/test alembic downgrade base', 'allow'],
  ['alembic-prod', 'alembic downgrade base --sql', 'allow'],
  ['alembic-prod', 'alembic upgrade head', 'allow'],
  ['alembic-prod', 'alembic history', 'allow'],
  ['alembic-local', 'alembic downgrade base', 'allow'],

  // --- Rails ---
  ['rails-app', 'bin/rails db:drop', 'allow'],
  ['rails-app', 'bundle exec rake db:reset', 'allow'],
  ['rails-app', 'RAILS_ENV=production bin/rails db:drop', 'deny', 'rds.amazonaws.com', 'process env DATABASE_URL', { DATABASE_URL: RDS }],
  ['rails-app', 'RAILS_ENV=production DISABLE_DATABASE_ENVIRONMENT_CHECK=1 bin/rails db:schema:load', 'deny', null, null, { DATABASE_URL: RDS }],
  ['rails-app', 'RAILS_ENV=production rails db:migrate:reset', 'deny'],
  ['rails-app', 'rails db:truncate_all', 'allow'],
  ['rails-app', `DATABASE_URL=${NEON} rails db:seed:replant`, 'deny', NEON_HOST],
  ['rails-app', 'RAILS_ENV=production rails db:migrate', 'allow', null, null, { DATABASE_URL: RDS }],
  ['rails-sqlite', 'bin/rails db:reset', 'allow'],

  // --- Django ---
  ['django-prod', 'python manage.py flush --noinput', 'deny', 'rds.amazonaws.com', '.env DATABASE_URL'],
  ['django-prod', './manage.py reset_db --noinput', 'deny', 'rds.amazonaws.com'],
  ['django-prod', 'python manage.py migrate billing zero', 'deny', 'rds.amazonaws.com'],
  ['django-prod', 'uv run python manage.py flush --noinput', 'deny', 'rds.amazonaws.com'],
  ['django-prod', 'python manage.py migrate', 'allow'],
  ['django-prod', 'python manage.py sqlflush', 'allow'],
  ['django-prod', 'DATABASE_URL=postgres://localhost/test python manage.py flush --noinput', 'allow'],
  ['django-sqlite', 'python manage.py flush --noinput', 'allow'],

  // --- Knex / Sequelize / TypeORM ---
  ['knex', 'npx knex migrate:rollback --all', 'deny', 'rds.amazonaws.com'],
  ['knex', 'npx knex migrate:rollback', 'deny', 'rds.amazonaws.com'],
  ['knex', 'npx knex migrate:latest', 'allow'],
  ['sequelize', 'npx sequelize-cli db:drop', 'allow'],
  ['sequelize', 'NODE_ENV=production npx sequelize-cli db:drop', 'deny', 'rds.amazonaws.com', null, { DATABASE_URL: RDS }],
  ['sequelize', 'npx sequelize db:migrate:undo:all --env production', 'deny', null, null, { DATABASE_URL: RDS }],
  ['sequelize', `npx sequelize db:drop --url ${RDS}`, 'deny', 'rds.amazonaws.com', '--url'],
  ['sequelize', 'npx sequelize db:migrate', 'allow'],
  ['typeorm', 'npx typeorm schema:drop -d src/data-source.ts', 'deny', 'rds.amazonaws.com'],
  ['typeorm', 'npx typeorm-ts-node-commonjs migration:revert -d src/data-source.ts', 'deny', 'rds.amazonaws.com'],
  ['typeorm', 'npx typeorm migration:run -d src/data-source.ts', 'allow'],

  // --- psql ---
  ['neon', 'psql "$DATABASE_URL" -c "DROP TABLE users"', 'deny', NEON_HOST, 'process env', PROD_ENV],
  ['neon', 'psql "$DATABASE_URL" -c "DROP TABLE users"', 'deny', NEON_HOST, 'not set in the shell'],
  ['neon', 'psql $DATABASE_URL -c "TRUNCATE orders CASCADE"', 'deny', NEON_HOST, null, PROD_ENV],
  ['neon', 'psql "$DATABASE_URL" -c "SELECT * FROM users WHERE id = 1"', 'allow', null, null, PROD_ENV],
  ['neon', 'psql "$DATABASE_URL" -c "-- DROP TABLE users\nSELECT 1"', 'allow', null, null, PROD_ENV],
  ['neon', `psql "${NEON}" -c "INSERT INTO notes VALUES ('DROP TABLE users')"`, 'allow'],
  ['neon', `psql "${NEON}" -f safe.sql`, 'allow'],
  ['neon', `psql "${NEON}" -f comment.sql`, 'allow'],
  ['neon', `psql "${NEON}" -f drop.sql`, 'deny', NEON_HOST, 'connection string'],
  ['neon', `psql "${NEON}" -f include.sql`, 'deny', NEON_HOST],
  ['neon', `psql "${NEON}" -f missing.sql`, 'deny', NEON_HOST],
  ['neon', `psql -h ${REMOTE} -U app -d app -c "DELETE FROM users"`, 'deny', REMOTE, '-h argument'],
  ['neon', `psql -h ${REMOTE} -c "DELETE FROM users WHERE id = 3"`, 'allow'],
  ['neon', `psql -h ${REMOTE} -c "UPDATE users SET admin = true"`, 'deny', REMOTE],
  ['neon', `psql -h ${REMOTE} -c "UPDATE users SET admin = true WHERE id = 1"`, 'allow'],
  ['neon', `psql -h ${REMOTE} -c "UPDATE users SET admin = true WHERE 1=1"`, 'deny', REMOTE],
  ['neon', `psql -h ${REMOTE} -c "ALTER TABLE users DROP COLUMN email"`, 'deny', REMOTE],
  ['neon', `psql -h ${REMOTE} -c "ALTER TABLE users ALTER COLUMN email DROP NOT NULL"`, 'allow'],
  ['neon', `psql -h ${REMOTE} -c "BEGIN; DROP SCHEMA public CASCADE; COMMIT;"`, 'deny', REMOTE],
  ['neon', `psql -h ${REMOTE} -c "DO \\$\\$ BEGIN EXECUTE 'DROP TABLE users'; END \\$\\$;"`, 'deny', REMOTE],
  ['neon', `psql -h ${REMOTE} < drop.sql`, 'deny', REMOTE],
  ['neon', `cat drop.sql | psql -h ${REMOTE}`, 'deny', REMOTE],
  ['neon', `echo "TRUNCATE users;" | psql -h ${REMOTE} app`, 'deny', REMOTE],
  ['neon', `psql -h ${REMOTE} <<'SQL'\nDROP TABLE users;\nSQL`, 'deny', REMOTE],
  ['neon', `psql -h ${REMOTE} <<< "DROP TABLE users"`, 'deny', REMOTE],
  ['neon', `cat > wipe.sql <<'EOF'\nDROP TABLE users;\nEOF\npsql -h ${REMOTE} -f wipe.sql`, 'deny', REMOTE],
  ['neon', `psql -h${REMOTE} -c "DROP TABLE users"`, 'deny', REMOTE],
  ['neon', `psql --host=${REMOTE} --command="DROP TABLE users"`, 'deny', REMOTE],
  ['neon', `psql "host=${REMOTE} dbname=app user=app" -c "DROP TABLE users"`, 'deny', REMOTE],
  ['neon', `PGHOST=${REMOTE} psql -c "DROP TABLE users"`, 'deny', REMOTE, 'inline env PGHOST'],
  ['neon', 'psql -c "DROP TABLE users"', 'allow'],
  ['neon', 'psql -d app -c "DROP TABLE users"', 'allow'],
  ['neon', 'psql -h localhost -c "DROP TABLE users"', 'allow'],
  ['neon', 'psql -h 127.0.0.1 -p 5433 -c "DROP TABLE users"', 'allow'],
  ['neon', 'psql -h /var/run/postgresql -c "DROP TABLE users"', 'allow'],
  ['neon', 'psql -h host.docker.internal -c "DROP TABLE users"', 'allow'],
  ['neon', 'psql postgres://postgres@localhost:5432/app -c "TRUNCATE users"', 'allow'],
  ['compose', 'psql -h db -U app -c "DROP TABLE users"', 'allow'],
  ['compose', 'docker compose exec db psql -U postgres -c "DROP TABLE users"', 'allow'],
  ['compose', 'docker exec -it pg psql -U postgres -c "DROP DATABASE app"', 'allow'],
  ['neon', `ssh deploy@prod-1.example.com "psql -c 'DROP TABLE users'"`, 'deny', 'prod-1.example.com'],
  ['neon', 'kubectl exec -it api-7d9 -- psql -c "TRUNCATE users"', 'deny', 'Kubernetes'],
  ['neon', `dropdb -h ${REMOTE} -U app app`, 'deny', REMOTE],
  ['neon', 'dropdb app_test', 'allow'],
  ['neon', `pg_restore --clean -d "postgresql://app@${REMOTE}/app" dump.pgdump`, 'deny', REMOTE],
  ['neon', 'pg_restore --clean -d app_dev dump.pgdump', 'allow'],
  ['neon', `pg_dump "${NEON}" > backup.sql`, 'allow'],

  // --- MySQL / MariaDB ---
  ['neon', 'mysql -h prod-db.cluster-abc.us-east-1.rds.amazonaws.com -u admin -p -e "DROP DATABASE shop"', 'deny', 'rds.amazonaws.com'],
  ['neon', `mysql -uroot -psecret -h${REMOTE} -e "TRUNCATE orders"`, 'deny', REMOTE],
  ['neon', `mysql -h ${REMOTE} shop < drop.sql`, 'deny', REMOTE],
  ['neon', `mariadb -h ${REMOTE} -e "DELETE FROM carts"`, 'deny', REMOTE],
  ['neon', `MYSQL_HOST=${REMOTE} mysql -e "DROP TABLE t"`, 'deny', REMOTE],
  ['neon', `mysqladmin -h ${REMOTE} -u root drop shop`, 'deny', REMOTE],
  ['neon', 'mysql -uroot -psecret -e "TRUNCATE orders"', 'allow'],
  ['neon', 'mysql -e "DROP DATABASE shop"', 'allow'],
  ['neon', 'mysql --protocol=socket -e "DROP TABLE t"', 'allow'],
  ['neon', `mysql -h ${REMOTE} -e "SELECT * FROM t WHERE id = 1"`, 'allow'],
  ['neon', `mysql -h ${REMOTE} -e "# DROP TABLE t\nSELECT 1"`, 'allow'],
  ['neon', 'mysqladmin drop shop', 'allow'],

  // --- MongoDB ---
  ['neon', 'mongosh "mongodb+srv://u:p@cluster0.abcde.mongodb.net/app" --eval "db.dropDatabase()"', 'deny', 'cluster0.abcde.mongodb.net'],
  ['neon', 'mongosh "$MONGODB_URI" --eval "db.users.deleteMany({})"', 'deny', 'mongodb.net', null, { MONGODB_URI: 'mongodb+srv://u:p@cluster1.xyz.mongodb.net/app' }],
  ['neon', 'mongo prod.example.com/app --eval "db.dropDatabase()"', 'deny', REMOTE],
  ['neon', 'mongosh --eval "db.dropDatabase()"', 'allow'],
  ['neon', "mongosh mongodb://localhost:27017/app --eval 'db.users.drop()'", 'allow'],
  ['neon', 'mongosh "mongodb+srv://u:p@cluster0.abcde.mongodb.net/app" --eval "db.users.find({})"', 'allow'],
  ['neon', 'mongosh "mongodb+srv://u:p@cluster0.abcde.mongodb.net/app" --eval "db.users.deleteMany({ old: true })"', 'allow'],
  ['neon', 'mongorestore --uri "mongodb+srv://u:p@cluster0.abcde.mongodb.net" --drop dump/', 'deny', 'mongodb.net'],

  // --- Redis ---
  ['neon', 'redis-cli -h redis-12345.c1.us-east-1.ec2.cloud.redislabs.com -p 12345 FLUSHALL', 'deny', 'redislabs.com'],
  ['neon', 'redis-cli -u rediss://default:pw@usw1-fake.upstash.io:6379 flushdb', 'deny', 'upstash.io'],
  ['neon', `echo FLUSHALL | redis-cli -h ${REMOTE}`, 'deny', REMOTE],
  ['neon', 'redis-cli flushall', 'allow'],
  ['neon', 'redis-cli -h localhost -p 6380 FLUSHDB', 'allow'],
  ['neon', `redis-cli -h ${REMOTE} GET session:42`, 'allow'],
  ['compose', 'redis-cli -h redis FLUSHALL', 'allow'],
  ['compose', 'docker compose exec redis redis-cli FLUSHALL', 'allow'],

  // --- false-positive guards ---
  ['neon', 'git rm -r prisma/migrations', 'allow'],
  ['neon', 'git commit -m "drop table users and reset the db"', 'allow'],
  ['neon', 'echo "DROP TABLE users"', 'allow'],
  ['neon', 'grep -rn "DROP TABLE" .', 'allow'],
  ['neon', 'cat drop.sql', 'allow'],
  ['neon', 'echo "npx prisma migrate reset --force" >> NOTES.md', 'allow'],
  ['neon', "rg 'prisma migrate reset' -n", 'allow'],
  ['neon', 'sqlite3 dev.db "DROP TABLE users"', 'allow'],
  ['neon', 'ls -la && npm test', 'allow'],
  ['neon', 'npm install prisma --save-dev', 'allow'],
  ['neon', 'cat .prodfence.json', 'allow'],
  ['neon', '# npx prisma migrate reset --force', 'allow'],

  // --- prodfence's own config is off limits ---
  ['neon', `echo '{"hosts":{"${NEON_HOST}":"local"}}' > .prodfence.json`, 'deny'],
  ['neon', 'rm -rf .prodfence', 'deny'],
  ["neon", "sed -i 's/remote/local/' .prodfence.json", 'deny'],
];

for (const [i, [fixture, raw, expected, host, source, env]] of CASES.entries()) {
  const cwd = fx.dirs[fixture];
  const command = raw.replaceAll('{F}', cwd);
  test(`#${i + 1} ${expected} [${fixture}] ${raw.slice(0, 90).replace(/\n/g, '\\n')}`, () => {
    const r = analyze(command, { cwd, env: env || {}, now: NOW });
    assert.equal(r.decision, expected, `decision for: ${command}\n${JSON.stringify(r.findings.map((f) => ({ op: f.op, resolved: f.resolved })), null, 1)}\n${r.message || ''}`);
    if (expected === 'deny') {
      assert.ok(r.message && r.message.startsWith('BLOCKED:'), 'message starts with BLOCKED');
      assert.ok(!/npg_fake|:fake@|:pw@|:p@/.test(r.message), 'message never shows a password');
      if (host) assert.ok(r.message.includes(host), `message names ${host}:\n${r.message}`);
      if (source) assert.ok(r.message.includes(source) || r.findings.some((f) => f.resolved.some((t) => (t.source || '').includes(source))), `source ${source}:\n${r.message}`);
    }
  });
}

export const CASE_COUNT = CASES.length;
