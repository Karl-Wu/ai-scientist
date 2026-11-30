DO $$
BEGIN
  IF to_regclass('oidc_identities') IS NULL THEN
    RAISE EXCEPTION 'Legacy Gateway schema is incomplete';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'oidc_identities_user_id_fkey') THEN
    ALTER TABLE oidc_identities DROP CONSTRAINT oidc_identities_user_id_fkey;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'login_sessions_user_id_fkey') THEN
    ALTER TABLE login_sessions DROP CONSTRAINT login_sessions_user_id_fkey;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_assignments_user_id_fkey') THEN
    ALTER TABLE agent_assignments DROP CONSTRAINT agent_assignments_user_id_fkey;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_assignments_agent_id_fkey') THEN
    ALTER TABLE agent_assignments DROP CONSTRAINT agent_assignments_agent_id_fkey;
  END IF;

  DROP TRIGGER IF EXISTS reject_users_delete ON users;
  DROP TRIGGER IF EXISTS reject_users_truncate ON users;
  DROP TRIGGER IF EXISTS reject_oidc_identities_delete ON oidc_identities;
  DROP TRIGGER IF EXISTS reject_oidc_identities_truncate ON oidc_identities;
  DROP TRIGGER IF EXISTS reject_login_sessions_delete ON login_sessions;
  DROP TRIGGER IF EXISTS reject_login_sessions_truncate ON login_sessions;
  DROP TRIGGER IF EXISTS reject_agent_instances_delete ON agent_instances;
  DROP TRIGGER IF EXISTS reject_agent_instances_truncate ON agent_instances;
  DROP TRIGGER IF EXISTS reject_agent_assignments_delete ON agent_assignments;
  DROP TRIGGER IF EXISTS reject_agent_assignments_truncate ON agent_assignments;
  DROP TRIGGER IF EXISTS reject_oidc_transactions_delete ON oidc_transactions;
  DROP TRIGGER IF EXISTS reject_oidc_transactions_truncate ON oidc_transactions;
  DROP TRIGGER IF EXISTS reject_logout_transactions_delete ON logout_transactions;
  DROP TRIGGER IF EXISTS reject_logout_transactions_truncate ON logout_transactions;
  DROP FUNCTION IF EXISTS reject_business_row_delete();
  DROP FUNCTION IF EXISTS reject_business_table_truncate();

  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '001_gateway.sql') THEN
    INSERT INTO schema_migrations (version, checksum)
      SELECT '001_gateway.sql', checksum FROM schema_migrations WHERE version = '001_identity_and_agents.sql';
  END IF;
  DELETE FROM schema_migrations WHERE version IN (
    '001_identity_and_agents.sql', '002_soft_delete.sql', '003_oidc_transactions.sql',
    '004_oidc_display_profile.sql', '005_logout_transactions.sql'
  );
END
$$;
