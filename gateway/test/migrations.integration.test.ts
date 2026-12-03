import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { readConfig } from "../src/config.ts";
import { runMigrations } from "../src/migrations.ts";

const config = readConfig(process.env);
const schema = `gateway_test_${randomBytes(8).toString("hex")}`;
const pool = new pg.Pool({ connectionString: config.database.url, options: `-c search_path=${JSON.stringify(schema)}`, max: 2, connectionTimeoutMillis: 3000 });
const admin = new pg.Client({ connectionString: config.database.url, connectionTimeoutMillis: 3000 });

test("migrations and identity constraints on an isolated PostgreSQL schema", async (t) => {
  await admin.connect();
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  });
  assert.deepEqual(await runMigrations(pool, schema), ["001_gateway.sql", "002_legacy_consolidation.sql"]);
  assert.deepEqual(await runMigrations(pool, schema), []);
  const tables = await admin.query(`SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename`, [schema]);
  assert.deepEqual(tables.rows.map((row) => row.tablename), [
    "agent_assignments", "agent_instances", "login_sessions", "logout_transactions", "oidc_identities", "oidc_transactions", "schema_migrations", "users",
  ]);
  const foreignKeys = await admin.query(`SELECT count(*)::int AS count FROM pg_constraint c
    JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = $1 AND c.contype = 'f'`, [schema]);
  assert.equal(foreignKeys.rows[0].count, 0);
  const triggers = await admin.query(`SELECT count(*)::int AS count FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND NOT t.tgisinternal`, [schema]);
  assert.equal(triggers.rows[0].count, 0);
  const comments = await admin.query(`SELECT count(*)::int AS count FROM pg_description d
    JOIN pg_class c ON c.oid = d.objoid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND c.relkind = 'r'`, [schema]);
  assert.ok(comments.rows[0].count > 0);

  const userA = randomUUID();
  const userB = randomUUID();
  await admin.query(`INSERT INTO "${schema}".users (id) VALUES ($1), ($2)`, [userA, userB]);
  await admin.query(`INSERT INTO "${schema}".oidc_identities (issuer, subject, user_id) VALUES ('https://idp.example.com', 'user-a', $1)`, [userA]);
  await assert.rejects(admin.query(`INSERT INTO "${schema}".oidc_identities (issuer, subject, user_id) VALUES ('https://idp.example.com', 'user-a', $1)`, [userB]), /duplicate key/);
  await admin.query(`INSERT INTO "${schema}".oidc_identities (issuer, subject, user_id) VALUES ('https://other.example.com', 'user-a', $1)`, [userB]);

  await admin.query(`INSERT INTO "${schema}".agent_instances (id, provider, deployment_ref, endpoint) VALUES
    ('agent-a', 'kubernetes', '{"namespace":"test-a"}', 'https://agent-a.test:8000'),
    ('agent-b', 'kubernetes', '{"namespace":"test-b"}', 'https://agent-b.test:8000')`);
  await admin.query(`INSERT INTO "${schema}".agent_assignments (user_id, agent_id) VALUES ($1, 'agent-a')`, [userA]);
  await assert.rejects(admin.query(`INSERT INTO "${schema}".agent_assignments (user_id, agent_id) VALUES ($1, 'agent-b')`, [userA]), /duplicate key/);
  await assert.rejects(admin.query(`INSERT INTO "${schema}".agent_assignments (user_id, agent_id) VALUES ($1, 'agent-a')`, [userB]), /duplicate key/);

  await admin.query(`UPDATE "${schema}".agent_assignments SET deleted_at = now() WHERE user_id = $1`, [userA]);
  await admin.query(`INSERT INTO "${schema}".agent_assignments (user_id, agent_id) VALUES ($1, 'agent-b')`, [userA]);
  await admin.query(`INSERT INTO "${schema}".agent_assignments (user_id, agent_id) VALUES ($1, 'agent-a')`, [userB]);

  await admin.query(`INSERT INTO "${schema}".login_sessions (id_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '8 hours')`, ["a".repeat(64), userA]);
  await assert.rejects(admin.query(`INSERT INTO "${schema}".login_sessions (id_hash, user_id, expires_at) VALUES ('not-a-hash', $1, now() + interval '8 hours')`, [userA]), /check constraint/);
  await admin.query(`UPDATE "${schema}".login_sessions SET deleted_at = now() WHERE user_id = $1`, [userA]);

  const altered = await mkdtemp(join(tmpdir(), "gateway-migration-"));
  t.after(() => rm(altered, { recursive: true, force: true }));
  await writeFile(join(altered, "001_gateway.sql"), await readFile("migrations/001_gateway.sql", "utf8") + "\n-- altered\n");
  await assert.rejects(runMigrations(pool, schema, altered), /Applied migration was modified/);
});

test("existing legacy migrations are consolidated without recreating user tables", async (t) => {
  const legacySchema = `gateway_test_${randomBytes(8).toString("hex")}`;
  const database = new pg.Pool({ connectionString: config.database.url, options: `-c search_path=${JSON.stringify(legacySchema)}`, max: 2 });
  t.after(async () => {
    await database.end();
    const cleanup = new pg.Client({ connectionString: config.database.url });
    await cleanup.connect();
    await cleanup.query(`DROP SCHEMA IF EXISTS "${legacySchema}" CASCADE`);
    await cleanup.end();
  });
  await database.query(`CREATE SCHEMA "${legacySchema}"`);
  await database.query("SET search_path TO public");
  for (const table of ["users", "oidc_identities", "login_sessions", "agent_instances", "agent_assignments", "oidc_transactions", "logout_transactions"]) {
    await database.query(`CREATE TABLE "${legacySchema}"."${table}" (id uuid)`);
  }
  await database.query(`CREATE TABLE "${legacySchema}".schema_migrations (
    version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  await database.query(`INSERT INTO "${legacySchema}".schema_migrations (version, checksum)
    VALUES ('001_identity_and_agents.sql', 'legacy-checksum')`);
  assert.deepEqual(await runMigrations(database, legacySchema), ["002_legacy_consolidation.sql"]);
  assert.equal(await database.query(`SELECT count(*)::int AS count FROM "${legacySchema}".users`).then((result) => result.rows[0].count), 0);
  const versions = await database.query(`SELECT version FROM "${legacySchema}".schema_migrations ORDER BY version`);
  assert.deepEqual(versions.rows.map((row) => row.version), ["001_gateway.sql", "002_legacy_consolidation.sql"]);
});
