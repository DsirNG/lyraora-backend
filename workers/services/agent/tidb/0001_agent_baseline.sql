-- DinQorAI agent service: TiDB Cloud Starter (MySQL-compatible) baseline.
--
-- This is a fresh baseline equivalent to D1 migrations 0001-0033, not a
-- replay of them. Apply it once to an empty database (see ../TIDB.md for
-- the shadow-validation, data-migration and rollback procedure).
--
-- Mapping rules from the SQLite schema:
--   INTEGER PRIMARY KEY AUTOINCREMENT -> BIGINT AUTO_INCREMENT
--   INTEGER                          -> BIGINT (ids, versions) or INT (counts)
--   0/1 flags                        -> TINYINT with the same CHECK
--   TEXT (short, indexed/unique)     -> VARCHAR(n)
--   TEXT (JSON / long content)       -> LONGTEXT (MySQL TEXT caps at 64KB)
--   ISO-8601 timestamps              -> VARCHAR(32), byte-identical format;
--                                       function defaults are injected by
--                                       the adapter (TiDB expression
--                                       defaults cannot express them)
--   partial indexes                  -> full indexes (predicate columns
--                                       first where that helps), plus two
--                                       generated-column indexes replacing
--                                       the SQLite expression indexes
--   COLLATE NOCASE (project name)    -> utf8mb4_general_ci on that column;
--                                       everything else is utf8mb4_bin so
--                                       = keeps SQLite's case sensitivity
--   foreign keys / triggers          -> not declared: TiDB trigger support
--                                       does not exist and FK support is
--                                       experimental. The adapter replays
--                                       both agent triggers and the
--                                       ON DELETE CASCADE children
--                                       transactionally (tidb-d1-binding.ts).
--
-- Runtime-settings tables are included for completeness/shadow comparison,
-- but in the hybrid deployment they stay owned by D1 (control plane).

SET NAMES utf8mb4;

CREATE TABLE admin_runtime_settings (
  id BIGINT NOT NULL,
  revision BIGINT NOT NULL,
  encrypted_values LONGTEXT NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  updated_by BIGINT NOT NULL,
  changed_keys LONGTEXT NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT chk_admin_runtime_settings_id CHECK (id = 1),
  CONSTRAINT chk_admin_runtime_settings_revision CHECK (revision > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE admin_runtime_settings_audit (
  revision BIGINT NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  updated_by BIGINT NOT NULL,
  changed_keys LONGTEXT NOT NULL,
  PRIMARY KEY (revision)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE admin_shared_runtime_settings (
  id BIGINT NOT NULL,
  shared_revision BIGINT NOT NULL,
  encrypted_values LONGTEXT NOT NULL,
  synced_at VARCHAR(32) NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT chk_admin_shared_runtime_settings_id CHECK (id = 1),
  CONSTRAINT chk_admin_shared_runtime_settings_revision CHECK (shared_revision >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_conversation (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  title LONGTEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'ready',
  error_message LONGTEXT NULL,
  run_version BIGINT NOT NULL DEFAULT 0,
  cancel_requested TINYINT NOT NULL DEFAULT 0,
  plan_json LONGTEXT NULL,
  share_token VARCHAR(191) NULL,
  is_pinned TINYINT NOT NULL DEFAULT 0,
  last_read_at VARCHAR(32) NULL,
  last_completed_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  updated_at VARCHAR(32) NOT NULL DEFAULT '',
  run_started_at VARCHAR(32) NULL,
  fork_key VARCHAR(191) NULL,
  fork_source_id BIGINT NULL,
  fork_message_id BIGINT NULL,
  run_lease_at VARCHAR(32) NULL,
  run_lease_owner VARCHAR(191) NULL,
  run_lease_generation BIGINT NOT NULL DEFAULT 0,
  project_create_key VARCHAR(191) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_conversation_share_token (share_token),
  UNIQUE KEY uq_agent_conversation_fork_key (user_id, fork_key),
  UNIQUE KEY idx_project_create_key (user_id, project_create_key),
  KEY idx_agent_conversation_user_created (user_id, created_at),
  KEY idx_agent_conversation_user_pinned_updated (user_id, is_pinned DESC, updated_at DESC),
  CONSTRAINT chk_agent_conversation_cancel CHECK (cancel_requested IN (0, 1)),
  CONSTRAINT chk_agent_conversation_pinned CHECK (is_pinned IN (0, 1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_message (
  id BIGINT NOT NULL AUTO_INCREMENT,
  conversation_id BIGINT NOT NULL,
  run_version BIGINT NULL,
  role VARCHAR(32) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  tool_name VARCHAR(128) NULL,
  invocation_id VARCHAR(191) NULL,
  content LONGTEXT NOT NULL,
  attachments_json LONGTEXT NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  KEY idx_agent_message_conversation_created (conversation_id, created_at, id),
  KEY idx_agent_message_conversation_run_kind (conversation_id, run_version, kind),
  KEY idx_agent_message_admin_created (created_at, role, conversation_id),
  KEY idx_agent_compaction_lookup (conversation_id, kind, id DESC),
  KEY idx_project_history (conversation_id, kind, id DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_event (
  id BIGINT NOT NULL AUTO_INCREMENT,
  conversation_id BIGINT NOT NULL,
  run_version BIGINT NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  data_content LONGTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  -- Replaces the SQLite expression indexes idx_event_report_starts /
  -- idx_event_stage_lookup; guarded so non-JSON payloads index as NULL.
  event_tool VARCHAR(128) GENERATED ALWAYS AS (
    CASE WHEN JSON_VALID(data_content)
      THEN JSON_UNQUOTE(JSON_EXTRACT(data_content, '$.tool')) END
  ) VIRTUAL,
  event_invocation_id VARCHAR(191) GENERATED ALWAYS AS (
    CASE WHEN JSON_VALID(data_content)
      THEN JSON_UNQUOTE(JSON_EXTRACT(data_content, '$.invocationId')) END
  ) VIRTUAL,
  PRIMARY KEY (id),
  KEY idx_agent_event_conversation_run_id (conversation_id, run_version, id),
  KEY idx_agent_delivery_lookup (conversation_id, run_version, event_type, id DESC),
  KEY idx_event_report_outcomes (conversation_id, run_version, event_type, id DESC),
  KEY idx_event_workspace_results (conversation_id, event_type, id DESC),
  KEY idx_event_report_starts (event_tool, created_at, conversation_id, run_version),
  KEY idx_event_stage_lookup (conversation_id, run_version, event_invocation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_skill (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  skill_key VARCHAR(191) NOT NULL,
  version BIGINT NOT NULL,
  name VARCHAR(512) NOT NULL,
  description LONGTEXT NOT NULL,
  instructions LONGTEXT NOT NULL,
  tool_names_json LONGTEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  updated_at VARCHAR(32) NOT NULL DEFAULT '',
  source VARCHAR(32) NOT NULL DEFAULT 'USER',
  source_conversation_id BIGINT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_skill_user_key_version (user_id, skill_key, version),
  KEY idx_agent_skill_user_status_key (user_id, status, skill_key, version DESC),
  CONSTRAINT chk_agent_skill_status CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  CONSTRAINT chk_agent_skill_source CHECK (source IN ('USER', 'AUTO'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_tool_invocation (
  id BIGINT NOT NULL AUTO_INCREMENT,
  conversation_id BIGINT NOT NULL,
  run_version BIGINT NOT NULL,
  invocation_id VARCHAR(191) NOT NULL,
  tool_name VARCHAR(128) NOT NULL,
  arguments_json LONGTEXT NOT NULL,
  status VARCHAR(32) NOT NULL,
  result_json LONGTEXT NULL,
  error_message LONGTEXT NULL,
  started_at VARCHAR(32) NULL,
  completed_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  updated_at VARCHAR(32) NOT NULL DEFAULT '',
  execution_lease_at VARCHAR(32) NULL,
  parent_invocation_id VARCHAR(191) NULL,
  transition_token VARCHAR(191) NULL,
  execution_owner VARCHAR(191) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_tool_invocation_invocation (invocation_id),
  KEY idx_agent_tool_invocation_conversation_run (conversation_id, run_version, id),
  KEY idx_agent_tool_invocation_status_updated (status, updated_at),
  KEY idx_agent_tool_invocation_admin_created (created_at),
  KEY idx_agent_invocation_attempts (parent_invocation_id, id),
  CONSTRAINT chk_agent_tool_invocation_status
    CHECK (status IN ('RUNNING', 'WAITING_APPROVAL', 'SUCCEEDED', 'FAILED', 'UNKNOWN', 'CANCELLED'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_approval (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  conversation_id BIGINT NOT NULL,
  run_version BIGINT NOT NULL,
  invocation_id VARCHAR(191) NOT NULL,
  tool_name VARCHAR(128) NOT NULL,
  request_fingerprint VARCHAR(191) NOT NULL,
  summary_json LONGTEXT NOT NULL,
  status VARCHAR(32) NOT NULL,
  decision_reason LONGTEXT NULL,
  decision_token VARCHAR(191) NULL,
  decided_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  updated_at VARCHAR(32) NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_approval_invocation (invocation_id),
  KEY idx_agent_approval_owner_conversation (user_id, conversation_id, id DESC),
  KEY idx_agent_approval_pending (status, created_at),
  CONSTRAINT chk_agent_approval_status CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_memory (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  memory_key VARCHAR(191) NOT NULL,
  kind VARCHAR(32) NOT NULL DEFAULT 'FACT',
  content LONGTEXT NOT NULL,
  tags VARCHAR(1024) NOT NULL DEFAULT '',
  source_conversation_id BIGINT NULL,
  hit_count INT NOT NULL DEFAULT 0,
  last_used_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  updated_at VARCHAR(32) NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_memory_user_key (user_id, memory_key),
  KEY idx_agent_memory_user_updated (user_id, updated_at DESC, id DESC),
  KEY idx_agent_memory_user_hits (user_id, hit_count ASC, updated_at ASC, id ASC),
  CONSTRAINT chk_agent_memory_kind
    CHECK (kind IN ('PROFILE', 'PREFERENCE', 'FACT', 'PROJECT', 'LESSON'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_context_memory (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  conversation_id BIGINT NOT NULL,
  message_id BIGINT NOT NULL,
  memory_key VARCHAR(191) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  content LONGTEXT NOT NULL,
  tags VARCHAR(1024) NOT NULL,
  hit_count INT NOT NULL DEFAULT 0,
  last_used_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  updated_at VARCHAR(32) NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_context_memory_user_conversation_key (user_id, conversation_id, memory_key),
  KEY idx_agent_context_memory_message (message_id),
  KEY idx_agent_context_memory_conversation (conversation_id, updated_at DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_attachment (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  object_key VARCHAR(512) NOT NULL,
  name VARCHAR(512) NOT NULL,
  content_type VARCHAR(191) NOT NULL,
  size_bytes BIGINT NOT NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  media_asset_id BIGINT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_attachment_object_key (object_key),
  KEY idx_agent_attachment_user_created (user_id, created_at DESC),
  KEY idx_agent_attachment_media_asset (user_id, media_asset_id),
  CONSTRAINT chk_agent_attachment_size CHECK (size_bytes > 0 AND size_bytes <= 20971520)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_mcp_server (
  id BIGINT NOT NULL AUTO_INCREMENT,
  owner_user_id BIGINT NOT NULL,
  server_key VARCHAR(191) NOT NULL,
  display_name VARCHAR(512) NOT NULL,
  endpoint_url VARCHAR(2048) NOT NULL,
  headers_encrypted LONGTEXT NULL,
  enabled TINYINT NOT NULL DEFAULT 0,
  tools_json LONGTEXT NOT NULL,
  last_status VARCHAR(32) NULL,
  last_error LONGTEXT NULL,
  last_connected_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  updated_at VARCHAR(32) NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_mcp_server_owner_key (owner_user_id, server_key),
  KEY idx_agent_mcp_server_owner_key (owner_user_id, server_key),
  KEY idx_agent_mcp_server_enabled_owner (enabled, owner_user_id),
  CONSTRAINT chk_agent_mcp_server_enabled CHECK (enabled IN (0, 1)),
  CONSTRAINT chk_agent_mcp_server_last_status
    CHECK (last_status IS NULL OR last_status IN ('OK', 'FAILED'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_weather_geocoding_rate_limit (
  id BIGINT NOT NULL,
  next_request_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  CONSTRAINT chk_agent_weather_rate_limit_id CHECK (id = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_web_settings (
  id BIGINT NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 0,
  encrypted_api_key LONGTEXT NULL,
  updated_by BIGINT NOT NULL,
  updated_at VARCHAR(32) NOT NULL DEFAULT '',
  switch_threshold_percent INT NOT NULL DEFAULT 90,
  PRIMARY KEY (id),
  CONSTRAINT chk_agent_web_settings_id CHECK (id = 1),
  CONSTRAINT chk_agent_web_settings_enabled CHECK (enabled IN (0, 1)),
  CONSTRAINT chk_agent_web_settings_threshold
    CHECK (switch_threshold_percent BETWEEN 10 AND 100)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_web_search_keys (
  id VARCHAR(191) NOT NULL,
  name VARCHAR(512) NOT NULL,
  encrypted_api_key LONGTEXT NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 1,
  sort_order INT NOT NULL DEFAULT 0,
  cached_used BIGINT NULL,
  cached_limit BIGINT NULL,
  cached_plan VARCHAR(191) NULL,
  usage_checked_at VARCHAR(32) NULL,
  last_used_at VARCHAR(32) NULL,
  last_error LONGTEXT NULL,
  updated_by BIGINT NOT NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  updated_at VARCHAR(32) NOT NULL DEFAULT '',
  encrypted_console_session LONGTEXT NULL,
  console_account_email VARCHAR(512) NULL,
  console_last_reset VARCHAR(32) NULL,
  PRIMARY KEY (id),
  KEY idx_agent_web_search_keys_order (enabled DESC, sort_order ASC, created_at ASC),
  CONSTRAINT chk_agent_web_search_keys_enabled CHECK (enabled IN (0, 1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_user_preferences (
  user_id BIGINT NOT NULL,
  miniapp_chat_enabled TINYINT NOT NULL DEFAULT 0,
  updated_at VARCHAR(32) NOT NULL DEFAULT '',
  PRIMARY KEY (user_id),
  CONSTRAINT chk_agent_user_preferences_miniapp CHECK (miniapp_chat_enabled IN (0, 1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_plugin_install (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  plugin_key VARCHAR(191) NOT NULL,
  status VARCHAR(32) NOT NULL,
  capabilities_json LONGTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  updated_at VARCHAR(32) NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_plugin_install_user_key (user_id, plugin_key),
  KEY idx_agent_plugin_install_user_status (user_id, status),
  CONSTRAINT chk_agent_plugin_install_status CHECK (status IN ('INSTALLED', 'UNINSTALLED'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_plugin_connection (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  plugin_key VARCHAR(191) NOT NULL,
  provider VARCHAR(32) NOT NULL,
  external_account VARCHAR(512) NULL,
  granted_scopes VARCHAR(2048) NOT NULL DEFAULT '',
  access_token_encrypted LONGTEXT NOT NULL,
  refresh_token_encrypted LONGTEXT NULL,
  access_token_expires_at VARCHAR(32) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'CONNECTED',
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  updated_at VARCHAR(32) NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_plugin_connection_user_key (user_id, plugin_key),
  KEY idx_agent_plugin_connection_user (user_id, status),
  CONSTRAINT chk_agent_plugin_connection_provider
    CHECK (provider IN ('github', 'google', 'notion')),
  CONSTRAINT chk_agent_plugin_connection_status CHECK (status IN ('CONNECTED', 'REVOKED'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_plugin_oauth_state (
  state_hash VARCHAR(128) NOT NULL,
  user_id BIGINT NOT NULL,
  plugin_key VARCHAR(191) NOT NULL,
  capabilities_json LONGTEXT NOT NULL,
  code_verifier_encrypted LONGTEXT NOT NULL,
  expires_at VARCHAR(32) NOT NULL,
  used TINYINT NOT NULL DEFAULT 0,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  PRIMARY KEY (state_hash),
  KEY idx_agent_plugin_oauth_state_expires (expires_at),
  CONSTRAINT chk_agent_plugin_oauth_state_used CHECK (used IN (0, 1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_turn (
  conversation_id BIGINT NOT NULL,
  run_version BIGINT NOT NULL,
  claim_id VARCHAR(191) NOT NULL,
  client_turn_id VARCHAR(191) NULL,
  batch_json LONGTEXT NULL,
  dispatch_json LONGTEXT NULL,
  dispatched_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  -- Drives the every-minute outbox sweep from pending rows only, replacing
  -- the SQLite partial index idx_agent_turn_pending.
  dispatch_pending TINYINT GENERATED ALWAYS AS (dispatch_json IS NOT NULL) VIRTUAL,
  PRIMARY KEY (conversation_id, run_version),
  UNIQUE KEY uq_agent_turn_claim (claim_id),
  UNIQUE KEY uq_agent_turn_client_turn (conversation_id, client_turn_id),
  KEY idx_agent_turn_pending (dispatch_pending, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_model_charge (
  model_call_id VARCHAR(191) NOT NULL,
  charge_json LONGTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  retry_after VARCHAR(32) NOT NULL DEFAULT '',
  delivered_at VARCHAR(32) NULL,
  context_conversation_id BIGINT NULL,
  context_json LONGTEXT NULL,
  PRIMARY KEY (model_call_id),
  KEY idx_agent_pending_charge (delivered_at, retry_after),
  KEY idx_agent_context_latest (context_conversation_id, created_at DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_image_http_trace (
  id BIGINT NOT NULL AUTO_INCREMENT,
  conversation_id BIGINT NOT NULL,
  run_version BIGINT NOT NULL,
  invocation_id VARCHAR(191) NOT NULL,
  trace_json LONGTEXT NOT NULL,
  created_at VARCHAR(32) NULL,
  PRIMARY KEY (id),
  KEY image_http_trace_lookup (conversation_id, run_version, invocation_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_project (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  -- SQLite COLLATE NOCASE: ASCII case-insensitive project names.
  name VARCHAR(191) NOT NULL COLLATE utf8mb4_general_ci,
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_project_user_name (user_id, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_project_binding (
  conversation_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  PRIMARY KEY (conversation_id),
  KEY idx_agent_project_members (project_id, conversation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE agent_project_revision (
  id BIGINT NOT NULL AUTO_INCREMENT,
  project_id BIGINT NOT NULL,
  path VARCHAR(512) NOT NULL,
  version BIGINT NOT NULL,
  state VARCHAR(32) NOT NULL,
  content LONGTEXT NOT NULL,
  source_conversation BIGINT NOT NULL,
  source_turn BIGINT NOT NULL,
  request_key VARCHAR(191) NOT NULL,
  created_at VARCHAR(32) NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_project_revision_version (project_id, path, version),
  UNIQUE KEY uq_agent_project_revision_request
    (project_id, source_conversation, source_turn, request_key),
  CONSTRAINT chk_agent_project_revision_version CHECK (version > 0),
  CONSTRAINT chk_agent_project_revision_state
    CHECK (state IN ('proposal', 'confirmed', 'locked'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

-- Singleton rows the D1 migrations seed / the code assumes exist.
INSERT INTO agent_weather_geocoding_rate_limit (id, next_request_at) VALUES (1, 0)
  ON DUPLICATE KEY UPDATE id = id;
