import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, wordText } from '../src/shell.js';
import { classifySql, classifyMongo, classifyRedis } from '../src/sql.js';
import { parseLocation, classifyLocation, redact, redactCommand } from '../src/hosts.js';
import { parseDotenv } from '../src/project.js';

const words = (src) => parse(src).map((c) => c.words.map(wordText));

const SHELL = [
  ['a && b || c; d | e', [['a'], ['b'], ['c'], ['d'], ['e']]],
  ['echo "a b" \'c d\' e\\ f', [['echo', 'a b', 'c d', 'e f']]],
  ['FOO=1 BAR="x y" cmd arg', [['cmd', 'arg']]],
  ['cmd "$(inner one)" `inner two`', [['cmd', '$(inner one)', '$(inner two)']]],
  ['cmd 2>&1 > out.txt', [['cmd']]],
  ['cat <<EOF | psql\nDROP TABLE x;\nEOF\nnext', [['cat'], ['psql'], ['next']]],
  ['# a comment\nls', [['ls']]],
  ['if true; then ls; fi', [['true'], ['ls']]],
  ['for f in a b; do echo $f; done', [['echo', '$f']]],
  ["echo $'a\\nb'", [['echo', 'a\nb']]],
];
for (const [src, expected] of SHELL) {
  test(`shell: ${JSON.stringify(src)}`, () => assert.deepEqual(words(src), expected));
}

test('shell: heredoc body is attached to the redirect', () => {
  const [cat] = parse("psql -h x <<'SQL'\nDROP TABLE users;\nSQL");
  assert.equal(cat.redirs[0].body, 'DROP TABLE users;');
});

test('shell: assignments keep their value', () => {
  const [c] = parse('DATABASE_URL="postgres://a b" npx prisma');
  assert.equal(c.assigns[0].name, 'DATABASE_URL');
  assert.equal(wordText(c.assigns[0].word), 'postgres://a b');
});

test('shell: command substitutions are collected', () => {
  const [c] = parse('X=$(neon connection-string agent/a) cmd "$(other)"');
  assert.deepEqual(c.subs, ['neon connection-string agent/a', 'other']);
});

const SQL = [
  ['DROP TABLE users', ['drop']],
  ['drop table if exists "users" cascade;', ['drop']],
  ['TRUNCATE users', ['truncate']],
  ['DELETE FROM users', ['delete-no-where']],
  ['DELETE FROM users WHERE id = 1', []],
  ['UPDATE users SET a = 1', ['update-no-where']],
  ['UPDATE users SET a = 1 WHERE true', ['update-no-where']],
  ['UPDATE users SET a = (SELECT b FROM c WHERE d = 1)', ['update-no-where']],
  ['ALTER TABLE users DROP COLUMN email', ['alter-drop']],
  ['ALTER TABLE users DROP CONSTRAINT users_pkey', []],
  ['SELECT * FROM users WHERE name = \'DROP TABLE x\'', []],
  ['-- DROP TABLE users\nSELECT 1', []],
  ['/* TRUNCATE users */ SELECT 1', []],
  ['CREATE FUNCTION f() RETURNS void AS $$ DELETE FROM t $$ LANGUAGE sql', []],
  ['DO $$ BEGIN EXECUTE \'DROP TABLE t\'; END $$', ['drop']],
  ['SELECT 1; DROP SCHEMA public CASCADE; SELECT 2', ['drop']],
  ['WITH old AS (SELECT id FROM t WHERE x) DELETE FROM t', ['delete-no-where']],
  ['INSERT INTO t SELECT * FROM u', []],
];
for (const [q, kinds] of SQL) {
  test(`sql: ${JSON.stringify(q)}`, () => assert.deepEqual(classifySql(q).destructive.map((d) => d.kind), kinds));
}

test('sql: mysql # comments', () => assert.deepEqual(classifySql('# DROP TABLE t\nSELECT 1', { hashComments: true }).destructive, []));
test('mongo: dropDatabase and filterless deleteMany', () => {
  assert.equal(classifyMongo('db.dropDatabase()').length, 1);
  assert.equal(classifyMongo('db.users.deleteMany({})').length, 1);
  assert.equal(classifyMongo('db.users.deleteMany({ old: true })').length, 0);
  assert.equal(classifyMongo('// db.dropDatabase()\ndb.users.find()').length, 0);
});
test('redis: FLUSHALL / FLUSHDB only as commands', () => {
  assert.equal(classifyRedis('FLUSHALL').length, 1);
  assert.equal(classifyRedis('get flushall').length, 0);
});

const LOC = [
  ['postgresql://u:p@localhost:5432/db', 'local'],
  ['postgresql://u:p@127.0.0.42/db', 'local'],
  ['postgresql://u:p@[::1]:5432/db', 'local'],
  ['postgresql:///db?host=/tmp', 'local'],
  ['postgresql://u@app.localhost/db', 'local'],
  ['file:./dev.db', 'local'],
  ['sqlite:///data.sqlite3', 'local'],
  ['prisma+postgres://localhost:51213/?api_key=x', 'local'],
  ['postgresql://u:p@ep-x-1.us-east-2.aws.neon.tech/db', 'remote'],
  ['prisma+postgres://accelerate.prisma-data.net/?api_key=x', 'remote'],
  ['mongodb+srv://u:p@cluster0.x.mongodb.net/app', 'remote'],
  ['libsql://db-org.turso.io', 'remote'],
  ['postgresql://u@10.0.0.5/db', 'remote'],
  ['jdbc:postgresql://prod.example.com:5432/db', 'remote'],
  ['host=prod.example.com dbname=app', 'remote'],
  ['', 'unknown'],
];
for (const [v, cls] of LOC) {
  test(`location: ${v || '(empty)'} -> ${cls}`, () => assert.equal(classifyLocation(parseLocation(v)).class, cls));
}

test('location: .prodfence.json host globs', () => {
  const config = { hosts: { '*.dev.internal': 'local', 'db.internal': 'local' } };
  assert.equal(classifyLocation(parseLocation('postgres://a.dev.internal/x'), { config }).class, 'local');
  assert.equal(classifyLocation(parseLocation('postgres://db.internal/x'), { config }).class, 'local');
  assert.equal(classifyLocation(parseLocation('postgres://db2.internal/x'), { config }).class, 'remote');
});
test('location: compose service names are local', () => {
  assert.equal(classifyLocation(parseLocation('postgres://db/x'), { composeServices: ['db'] }).class, 'local');
});
test('redact: passwords never shown', () => {
  assert.equal(redact('postgresql://user:secret@host/db'), 'postgresql://user:****@host/db');
  assert.ok(!redactCommand('PGPASSWORD=hunter2 psql -h x').includes('hunter2'));
  assert.ok(!redactCommand('mysql -uroot -phunter2 -h x').includes('hunter2'));
  assert.ok(redactCommand('psql -p 5432 -h x').includes('-p 5432'));
});
test('dotenv: quotes, comments, export, expansion', () => {
  const d = parseDotenv('export A=1\nB="two # not comment"\nC=three # comment\nD=${A}-x\nE=\'$A\'\n');
  assert.deepEqual(d, { A: '1', B: 'two # not comment', C: 'three', D: '1-x', E: '$A' });
});
