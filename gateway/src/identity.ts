import type pg from "pg";

interface IdentityDatabase {
  connect: () => Promise<pg.PoolClient>;
}

export interface UserProfile {
  displayName: string | null;
  email: string | null;
  username: string | null;
  organization: string | null;
}

export class IdentityConflictError extends Error {}
export class DisabledUserError extends Error {}

export async function findOrCreateUser(database: IdentityDatabase, issuer: string, subject: string, profile: UserProfile) {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`oidc-identity:${issuer}:${subject}`]);
    const current = await client.query<{ user_id: string }>(
      "SELECT user_id FROM oidc_identities WHERE issuer = $1 AND subject = $2 AND deleted_at IS NULL",
      [issuer, subject],
    );
    if (current.rows[0]) {
      const user = await client.query<{ id: string; disabled_at: Date | null }>(
        "SELECT id, disabled_at FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
        [current.rows[0].user_id],
      );
      if (!user.rows[0]) throw new IdentityConflictError("OIDC identity points to an unavailable user");
      if (user.rows[0].disabled_at) throw new DisabledUserError("User is disabled");
      await client.query(`UPDATE oidc_identities SET updated_at = now(), display_name = $3, email = $4,
        username = $5, organization = $6 WHERE issuer = $1 AND subject = $2 AND deleted_at IS NULL`,
      [issuer, subject, profile.displayName, profile.email, profile.username, profile.organization]);
      await client.query("COMMIT");
      return user.rows[0].id;
    }
    const historical = await client.query("SELECT 1 FROM oidc_identities WHERE issuer = $1 AND subject = $2", [issuer, subject]);
    if (historical.rowCount) throw new IdentityConflictError("OIDC identity was retired; restore it explicitly instead of assigning a new user");
    const user = await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id");
    await client.query(`INSERT INTO oidc_identities (issuer, subject, user_id, display_name, email, username, organization)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [issuer, subject, user.rows[0].id, profile.displayName, profile.email, profile.username, profile.organization]);
    await client.query("COMMIT");
    return user.rows[0].id;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
