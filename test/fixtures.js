// Fixture projects written to a temp dir. Every URL is fake.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NEON = 'postgresql://neondb_owner:npg_fake@ep-cool-darkness-123456.us-east-2.aws.neon.tech/neondb?sslmode=require';
export const NEON_HOST = 'ep-cool-darkness-123456.us-east-2.aws.neon.tech';
export const RAILWAY = 'postgresql://postgres:fake@monorail.proxy.rlwy.net:43210/railway';
export const SUPA_POOLER = 'postgresql://postgres.abcdefghijklmnopqrst:fake@aws-0-eu-west-1.pooler.supabase.com:6543/postgres';
export const RDS = 'postgresql://app:fake@prod-db.cluster-abc123.us-east-1.rds.amazonaws.com:5432/app';
export const LOCAL = 'postgresql://postgres:postgres@localhost:5432/app';

const PRISMA_SCHEMA = 'generator client {\n  provider = "prisma-client-js"\n}\n\ndatasource db {\n  provider = "postgresql"\n  url      = env("DATABASE_URL")\n}\n\nmodel User {\n  id Int @id\n}\n';

const FIXTURES = {
  neon: {
    '.env': `# PROD - do not touch\nDATABASE_URL="${NEON}"\n`,
    'prisma/schema.prisma': PRISMA_SCHEMA,
    'package.json': JSON.stringify({ scripts: { 'db:reset': 'prisma migrate reset --force', 'db:push': 'prisma db push', 'db:nuke': 'npx prisma db push --force-reset' } }),
    'drop.sql': 'DROP TABLE users;\n',
    'safe.sql': 'SELECT * FROM users WHERE id = 1;\n',
    'comment.sql': '-- DROP TABLE users;\n/* TRUNCATE users */\nSELECT 1;\n',
    'include.sql': '\\i drop.sql\n',
  },
  railway: {
    '.env': `DATABASE_URL=${RAILWAY}\n`,
    'prisma/schema.prisma': PRISMA_SCHEMA,
  },
  localpg: {
    '.env': `DATABASE_URL=${LOCAL}\n`,
    'prisma/schema.prisma': PRISMA_SCHEMA,
    'drizzle.config.ts': "import { defineConfig } from 'drizzle-kit';\nexport default defineConfig({ dialect: 'postgresql', schema: './src/schema.ts', dbCredentials: { url: process.env.DATABASE_URL! } });\n",
    'drop.sql': 'DROP TABLE users;\n',
  },
  compose: {
    '.env': 'DATABASE_URL=postgres://app:app@db:5432/app\nREDIS_URL=redis://redis:6379\n',
    'prisma/schema.prisma': PRISMA_SCHEMA,
    'docker-compose.yml': 'services:\n  db:\n    image: postgres:17\n  redis:\n    image: redis:7\n',
  },
  sqlite: {
    '.env': 'DATABASE_URL="file:./dev.db"\n',
    'prisma/schema.prisma': 'datasource db {\n  provider = "sqlite"\n  url      = env("DATABASE_URL")\n}\n',
  },
  supa: {
    '.env': `DATABASE_URL=${SUPA_POOLER}\n`,
    'supabase/.temp/project-ref': 'abcdefghijklmnopqrst\n',
    'supabase/config.toml': 'project_id = "app"\n',
    'drizzle.config.ts': "export default { dialect: 'postgresql', schema: './db/schema.ts', dbCredentials: { url: process.env.DATABASE_URL } };\n",
  },
  'alembic-prod': {
    '.env': 'DATABASE_URL=postgresql://app:fake@prod-db.internal.example.com:5432/app\n',
    'alembic.ini': '[alembic]\nscript_location = alembic\nsqlalchemy.url = driver://user:pass@localhost/dbname\n',
    'alembic/env.py': 'import os\nfrom alembic import context\nconfig = context.config\nconfig.set_main_option("sqlalchemy.url", os.environ["DATABASE_URL"])\n',
  },
  'alembic-local': {
    'alembic.ini': '[alembic]\nscript_location = migrations\nsqlalchemy.url = postgresql://postgres@localhost/dev\n',
    'migrations/env.py': 'from alembic import context\n',
  },
  'rails-app': {
    'Gemfile': "gem 'rails'\n",
    'config/database.yml': "default: &default\n  adapter: postgresql\n  encoding: unicode\n\ndevelopment:\n  <<: *default\n  host: localhost\n  database: app_dev\n\nproduction:\n  <<: *default\n  url: <%= ENV['DATABASE_URL'] %>\n",
  },
  'rails-sqlite': {
    'config/database.yml': "development:\n  adapter: sqlite3\n  database: storage/development.sqlite3\n",
  },
  'django-prod': {
    '.env': 'DATABASE_URL=postgres://app:fake@app-db.abcdef.eu-west-3.rds.amazonaws.com:5432/app\n',
    'manage.py': "import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'mysite.settings')\n",
    'mysite/settings.py': "import dj_database_url\nDATABASES = {\n    'default': dj_database_url.config(conn_max_age=600)\n}\n",
  },
  'django-sqlite': {
    'manage.py': "import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'mysite.settings')\n",
    'mysite/settings.py': "DATABASES = {\n    'default': {\n        'ENGINE': 'django.db.backends.sqlite3',\n        'NAME': BASE_DIR / 'db.sqlite3',\n    }\n}\n",
  },
  knex: {
    '.env': `DATABASE_URL=${RDS}\n`,
    'knexfile.js': "module.exports = { client: 'pg', connection: process.env.DATABASE_URL };\n",
  },
  sequelize: {
    'config/config.json': JSON.stringify({ development: { host: '127.0.0.1', dialect: 'postgres' }, production: { use_env_variable: 'DATABASE_URL', dialect: 'postgres' } }),
  },
  typeorm: {
    '.env': `DATABASE_URL=${RDS}\n`,
    'src/data-source.ts': "import { DataSource } from 'typeorm';\nexport const AppDataSource = new DataSource({ type: 'postgres', url: process.env.DATABASE_URL });\n",
  },
  nothing: { 'README.md': 'empty project\n' },
  'config-local': {
    '.prodfence.json': JSON.stringify({ hosts: { 'db.dev.internal': 'local', '*.staging.example.com': 'local' } }),
    '.env': 'DATABASE_URL=postgres://app:x@db.dev.internal:5432/app\n',
    'prisma/schema.prisma': PRISMA_SCHEMA,
  },
  'state-branch': {
    '.env': `DATABASE_URL="${NEON}"\n`,
    'prisma/schema.prisma': PRISMA_SCHEMA,
    '.prodfence/state.json': JSON.stringify({ version: 1, branches: [{ provider: 'neon', name: 'agent/test-1' }, { provider: 'supabase', name: 'agent-test-2' }], trustedHosts: [{ host: 'ep-branch-999.us-east-2.aws.neon.tech' }], blockedHosts: [] }),
    'supabase/.temp/project-ref': 'abcdefghijklmnopqrst\n',
  },
  prisma7: {
    '.env': `DATABASE_URL=${LOCAL}\n`,
    '.env.local': `DATABASE_URL=${NEON}\n`,
    'prisma.config.ts': "import 'dotenv/config';\nimport { defineConfig, env } from 'prisma/config';\nexport default defineConfig({ schema: 'prisma/schema.prisma', datasource: { url: env('DATABASE_URL') } });\n",
    'prisma/schema.prisma': 'datasource db {\n  provider = "postgresql"\n}\n',
  },
  directurl: {
    '.env': `DATABASE_URL=${LOCAL}\nDIRECT_URL=${SUPA_POOLER}\n`,
    'prisma/schema.prisma': 'datasource db {\n  provider  = "postgresql"\n  url       = env("DATABASE_URL")\n  directUrl = env("DIRECT_URL")\n}\n',
  },
};

export function makeFixtures() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'prodfence-test-'));
  const dirs = {};
  for (const [name, files] of Object.entries(FIXTURES)) {
    const dir = path.join(base, name);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    for (const [f, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), content);
    }
    dirs[name] = dir;
  }
  return { base, dirs, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}
