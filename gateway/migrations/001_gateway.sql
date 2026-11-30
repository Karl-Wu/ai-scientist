CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  deleted_at timestamptz
);

COMMENT ON TABLE users IS 'Kady 内部用户主表；每位用户对应稳定的内部 UUID';
COMMENT ON COLUMN users.id IS 'Kady 内部用户 ID，用于用户归属及资源隔离';
COMMENT ON COLUMN users.created_at IS '用户创建时间';
COMMENT ON COLUMN users.disabled_at IS '用户禁用时间；非空时禁止访问';
COMMENT ON COLUMN users.deleted_at IS '软删除时间；非空时记录无效';

CREATE TABLE oidc_identities (
  issuer text NOT NULL CHECK (length(issuer) > 0),
  subject text NOT NULL CHECK (length(subject) > 0),
  user_id uuid NOT NULL,
  display_name text CHECK (display_name IS NULL OR length(display_name) <= 200),
  email text CHECK (email IS NULL OR length(email) <= 320),
  username text CHECK (username IS NULL OR length(username) <= 200),
  organization text CHECK (organization IS NULL OR length(organization) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE UNIQUE INDEX oidc_identities_active_key ON oidc_identities (issuer, subject) WHERE deleted_at IS NULL;
CREATE INDEX oidc_identities_user_id_idx ON oidc_identities (user_id);

COMMENT ON TABLE oidc_identities IS 'Workbench OIDC 身份到 Kady 内部用户的长期映射';
COMMENT ON COLUMN oidc_identities.issuer IS 'OIDC 签发方，区分不同身份提供方';
COMMENT ON COLUMN oidc_identities.subject IS 'OIDC 用户唯一标识；与 issuer 共同标识外部用户';
COMMENT ON COLUMN oidc_identities.user_id IS '关联的 Kady 内部用户 ID；应用层维护关联完整性';
COMMENT ON COLUMN oidc_identities.display_name IS '用户展示姓名，仅用于界面显示';
COMMENT ON COLUMN oidc_identities.email IS '用户邮箱，仅用于展示或辅助识别';
COMMENT ON COLUMN oidc_identities.username IS 'Workbench 用户名，仅用于展示或辅助识别';
COMMENT ON COLUMN oidc_identities.organization IS '用户所属组织或空间名称';
COMMENT ON COLUMN oidc_identities.created_at IS '身份映射创建时间';
COMMENT ON COLUMN oidc_identities.updated_at IS '身份资料最近同步时间';
COMMENT ON COLUMN oidc_identities.deleted_at IS '软删除时间；历史映射保留，有效映射使用部分唯一索引';

CREATE TABLE login_sessions (
  id_hash text PRIMARY KEY CHECK (id_hash ~ '^[0-9a-f]{64}$'),
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  deleted_at timestamptz,
  CHECK (expires_at > created_at)
);

CREATE INDEX login_sessions_user_id_idx ON login_sessions (user_id);
CREATE INDEX login_sessions_expires_at_idx ON login_sessions (expires_at) WHERE revoked_at IS NULL;

COMMENT ON TABLE login_sessions IS 'Kady 浏览器登录会话；数据库仅保存随机会话 ID 的 SHA-256 哈希';
COMMENT ON COLUMN login_sessions.id_hash IS '浏览器随机会话 Cookie 的 SHA-256 哈希';
COMMENT ON COLUMN login_sessions.user_id IS '会话所属的 Kady 内部用户 ID';
COMMENT ON COLUMN login_sessions.created_at IS '会话创建时间';
COMMENT ON COLUMN login_sessions.last_seen_at IS '会话最近通过校验的时间';
COMMENT ON COLUMN login_sessions.expires_at IS '会话绝对过期时间';
COMMENT ON COLUMN login_sessions.revoked_at IS '会话撤销时间；退出登录时设置';
COMMENT ON COLUMN login_sessions.deleted_at IS '软删除时间；非空时会话无效';

CREATE TABLE agent_instances (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  provider text NOT NULL CHECK (length(provider) > 0),
  deployment_ref jsonb NOT NULL CHECK (jsonb_typeof(deployment_ref) = 'object'),
  endpoint text NOT NULL CHECK (length(endpoint) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

COMMENT ON TABLE agent_instances IS '用户 Agent Server 的部署及私有访问端点登记';
COMMENT ON COLUMN agent_instances.id IS 'Agent 实例的稳定标识';
COMMENT ON COLUMN agent_instances.provider IS '实例提供方，例如 kubernetes';
COMMENT ON COLUMN agent_instances.deployment_ref IS 'Provider 专属部署引用，如集群、命名空间和 Service';
COMMENT ON COLUMN agent_instances.endpoint IS 'Gateway 使用的受控私有 Agent 端点';
COMMENT ON COLUMN agent_instances.created_at IS '实例登记创建时间';
COMMENT ON COLUMN agent_instances.updated_at IS '实例登记最近更新时间';
COMMENT ON COLUMN agent_instances.deleted_at IS '软删除时间；非空时实例不可分配';

CREATE TABLE agent_assignments (
  user_id uuid NOT NULL,
  agent_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE UNIQUE INDEX agent_assignments_active_user_key ON agent_assignments (user_id) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX agent_assignments_active_agent_key ON agent_assignments (agent_id) WHERE deleted_at IS NULL;

COMMENT ON TABLE agent_assignments IS 'Kady 用户与私有 Agent 实例的一对一有效归属';
COMMENT ON COLUMN agent_assignments.user_id IS 'Kady 内部用户 ID';
COMMENT ON COLUMN agent_assignments.agent_id IS '分配给用户的 Agent 实例 ID';
COMMENT ON COLUMN agent_assignments.created_at IS '归属创建时间';
COMMENT ON COLUMN agent_assignments.deleted_at IS '归属软删除时间；保留历史，允许重新分配';

CREATE TABLE oidc_transactions (
  state_hash text PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  nonce text NOT NULL,
  pkce_verifier text NOT NULL,
  return_to text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  deleted_at timestamptz,
  CHECK (expires_at > created_at)
);

CREATE INDEX oidc_transactions_expires_at_idx ON oidc_transactions (expires_at) WHERE consumed_at IS NULL AND deleted_at IS NULL;

COMMENT ON TABLE oidc_transactions IS '一次性 OIDC 登录事务，校验回调、nonce 和 PKCE，不保存访问令牌';
COMMENT ON COLUMN oidc_transactions.state_hash IS 'OIDC state 的 SHA-256 哈希，用于匹配本次登录回调';
COMMENT ON COLUMN oidc_transactions.nonce IS 'OIDC nonce，用于验证 ID Token 属于本次登录';
COMMENT ON COLUMN oidc_transactions.pkce_verifier IS 'PKCE code verifier，用于证明换令牌方发起了本次登录';
COMMENT ON COLUMN oidc_transactions.return_to IS '登录成功后允许返回的应用内绝对路径';
COMMENT ON COLUMN oidc_transactions.created_at IS '登录事务创建时间';
COMMENT ON COLUMN oidc_transactions.expires_at IS '登录事务过期时间；当前为创建后 10 分钟';
COMMENT ON COLUMN oidc_transactions.consumed_at IS '登录回调消费时间；已消费事务不可重放';
COMMENT ON COLUMN oidc_transactions.deleted_at IS '软删除时间；非空时事务无效';

CREATE TABLE logout_transactions (
  state_hash text PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  deleted_at timestamptz,
  CHECK (expires_at > created_at)
);

CREATE INDEX logout_transactions_expires_at_idx ON logout_transactions (expires_at) WHERE consumed_at IS NULL AND deleted_at IS NULL;

COMMENT ON TABLE logout_transactions IS '一次性 Workbench 退出事务，验证退出回跳，不包含身份令牌';
COMMENT ON COLUMN logout_transactions.state_hash IS '退出 state 的 SHA-256 哈希，用于匹配退出回跳';
COMMENT ON COLUMN logout_transactions.created_at IS '退出事务创建时间';
COMMENT ON COLUMN logout_transactions.expires_at IS '退出事务过期时间；当前为创建后 5 分钟';
COMMENT ON COLUMN logout_transactions.consumed_at IS '退出回跳消费时间；已消费事务不可重放';
COMMENT ON COLUMN logout_transactions.deleted_at IS '软删除时间；非空时事务无效';
