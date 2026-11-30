import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type pg from "pg";

interface MigrationDatabase {
  connect: () => Promise<pg.PoolClient>;
}

export function migrationFiles(directory = resolve(import.meta.dirname, "../migrations")) {
  return readdirSync(directory).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort().map((version) => ({
    version,
    checksum: createHash("sha256").update(readFileSync(resolve(directory, version))).digest("hex"),
    sql: readFileSync(resolve(directory, version), "utf8"),
  }));
}

export async function runMigrations(database: MigrationDatabase, schema: string, directory?: string) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error("Invalid migration schema");
  const client = await database.connect();
  const applied: string[] = [];
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`kady-gateway-migrations:${schema}`]);
    await client.query(`SET LOCAL search_path TO "${schema}"`);
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    if (migrationFiles(directory).some((migration) => migration.version === "001_gateway.sql")) {
      const legacy = await client.query("SELECT 1 FROM schema_migrations WHERE version = '001_identity_and_agents.sql'");
      if (legacy.rowCount) {
        const consolidated = migrationFiles(directory).find((migration) => migration.version === "001_gateway.sql");
        await client.query(`INSERT INTO schema_migrations (version, checksum) VALUES ('001_gateway.sql', $1) ON CONFLICT DO NOTHING`, [consolidated?.checksum]);
      }
    }
    for (const migration of migrationFiles(directory)) {
      const previous = await client.query<{ checksum: string }>("SELECT checksum FROM schema_migrations WHERE version = $1", [migration.version]);
      if (previous.rowCount) {
        if (previous.rows[0]?.checksum !== migration.checksum) throw new Error(`Applied migration was modified: ${migration.version}`);
        continue;
      }
      await client.query(migration.sql);
      await client.query("INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)", [migration.version, migration.checksum]);
      applied.push(migration.version);
    }
    await client.query("COMMIT");
    return applied;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
