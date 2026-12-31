-- +goose Up
CREATE TABLE system_settings (
 key_version int NOT NULL, name text PRIMARY KEY, master_key_fingerprint text NOT NULL
);
CREATE TABLE storage_pools (
 id uuid PRIMARY KEY, budget_bytes bigint NOT NULL CHECK(budget_bytes>0),
 allocated_bytes bigint NOT NULL DEFAULT 0 CHECK(allocated_bytes>=0),
 reserve_bytes bigint NOT NULL DEFAULT 0 CHECK(reserve_bytes>=0),
 code text NOT NULL UNIQUE, CHECK(allocated_bytes<=budget_bytes-reserve_bytes)
);
CREATE TABLE plans (
 id uuid PRIMARY KEY, max_storage_bytes bigint NOT NULL CHECK(max_storage_bytes>0),
 max_file_size_bytes bigint NOT NULL CHECK(max_file_size_bytes>0), max_video_transcode_bytes bigint,
 max_video_duration_sec int, max_buckets int NOT NULL CHECK(max_buckets>0),
 max_access_keys int NOT NULL CHECK(max_access_keys>0), active boolean NOT NULL DEFAULT true,
 allow_video_hls boolean NOT NULL DEFAULT false, code text NOT NULL UNIQUE,name text NOT NULL
);
CREATE TABLE users (
 id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 verified_at timestamptz, tokens_valid_after timestamptz NOT NULL DEFAULT now(),auth_version bigint NOT NULL DEFAULT 1,
 email text UNIQUE NOT NULL CHECK(email=lower(btrim(email)) AND email<>''), password_hash text NOT NULL,full_name text NOT NULL,
 role text NOT NULL DEFAULT 'user' CHECK(role IN ('user','super_admin')),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','active','suspended'))
);
CREATE TABLE workspaces (
 id uuid PRIMARY KEY,personal_user_id uuid UNIQUE REFERENCES users, pool_id uuid NOT NULL REFERENCES storage_pools,
 plan_id uuid NOT NULL REFERENCES plans, custom_storage_bytes bigint CHECK(custom_storage_bytes>=0),
 used_bytes bigint NOT NULL DEFAULT 0 CHECK(used_bytes>=0),reserved_bytes bigint NOT NULL DEFAULT 0 CHECK(reserved_bytes>=0),
 policy_version bigint NOT NULL DEFAULT 1, iam_provisioned_at timestamptz,deleted_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 is_personal boolean NOT NULL DEFAULT true,is_over_quota boolean NOT NULL DEFAULT false,
 storage_prefix text NOT NULL UNIQUE,rustfs_iam_user text NOT NULL UNIQUE,
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended','pending')),
 infra_sync_status text NOT NULL DEFAULT 'pending', CHECK(is_personal=(personal_user_id IS NOT NULL))
);
CREATE TABLE workspace_members (
 workspace_id uuid REFERENCES workspaces,user_id uuid REFERENCES users,created_at timestamptz NOT NULL DEFAULT now(),
 role text NOT NULL CHECK(role IN ('owner','admin','member')),status text NOT NULL CHECK(status IN ('active','disabled')),
 PRIMARY KEY(workspace_id,user_id)
);
CREATE INDEX member_user ON workspace_members(user_id);
-- The personal owner must exist and remain an active owner, including after concurrent edits.
ALTER TABLE workspace_members ADD UNIQUE(workspace_id,user_id,role,status);
ALTER TABLE workspaces ADD COLUMN owner_role text NOT NULL DEFAULT 'owner' CHECK(owner_role='owner'),
 ADD COLUMN owner_status text NOT NULL DEFAULT 'active' CHECK(owner_status='active'),
 ADD FOREIGN KEY(id,personal_user_id,owner_role,owner_status)
 REFERENCES workspace_members(workspace_id,user_id,role,status) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE auth_sessions (
 id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users,created_at timestamptz NOT NULL DEFAULT now(),
 rotated_at timestamptz,expires_at timestamptz NOT NULL,revoked_at timestamptz,ip inet,user_agent text,
 current_token_hash bytea UNIQUE NOT NULL,previous_token_hash bytea
);
CREATE INDEX session_previous ON auth_sessions(previous_token_hash) WHERE previous_token_hash IS NOT NULL;
CREATE INDEX session_user_idx ON auth_sessions(user_id) WHERE revoked_at IS NULL;
CREATE TABLE session_history (
 session_id uuid NOT NULL REFERENCES auth_sessions ON DELETE CASCADE,expires_at timestamptz NOT NULL,token_hash bytea PRIMARY KEY
);
CREATE TABLE auth_tokens (
 id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users,expires_at timestamptz NOT NULL,consumed_at timestamptz,
 purpose text NOT NULL CHECK(purpose IN ('verify_email','reset_password')),token_hash bytea UNIQUE NOT NULL
);
CREATE TABLE buckets (
 id uuid PRIMARY KEY,workspace_id uuid NOT NULL REFERENCES workspaces,quota_bytes bigint NOT NULL CHECK(quota_bytes>=0),
 synced_used_bytes bigint NOT NULL DEFAULT 0 CHECK(synced_used_bytes>=0),object_count_cached bigint NOT NULL DEFAULT 0,
 generation bigint NOT NULL DEFAULT 1,last_sync_started_at timestamptz,usage_synced_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),deleted_at timestamptz,
 public_access_block boolean NOT NULL DEFAULT true,is_public_read boolean NOT NULL DEFAULT false,
 cdn_enabled boolean NOT NULL DEFAULT false,auto_transcode_video boolean NOT NULL DEFAULT false,
 display_name text NOT NULL,rustfs_bucket_name text NOT NULL,
 storage_mode text NOT NULL DEFAULT 's3_native' CHECK(storage_mode='s3_native'),
 upload_cors_origins text[] NOT NULL DEFAULT '{}',cdn_cors_origins text[] NOT NULL DEFAULT '{}',
 state text NOT NULL DEFAULT 'pending',UNIQUE(workspace_id,id),CHECK(NOT(public_access_block AND is_public_read))
);
CREATE UNIQUE INDEX live_bucket ON buckets(rustfs_bucket_name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX live_display ON buckets(workspace_id,display_name) WHERE deleted_at IS NULL;
CREATE TABLE access_keys (
 id uuid PRIMARY KEY,workspace_id uuid NOT NULL REFERENCES workspaces,bucket_id uuid,
 created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz,last_used_at timestamptz,revoked_at timestamptz,
 name text NOT NULL,access_key_id text NOT NULL UNIQUE,scope text NOT NULL CHECK(scope IN ('read_only','write_only','read_write')),
 status text NOT NULL DEFAULT 'pending',FOREIGN KEY(workspace_id,bucket_id) REFERENCES buckets(workspace_id,id)
);
CREATE TABLE media_api_keys (
 id uuid PRIMARY KEY,workspace_id uuid NOT NULL REFERENCES workspaces,bucket_id uuid,
 created_at timestamptz NOT NULL DEFAULT now(),last_used_at timestamptz,revoked_at timestamptz,
 name text NOT NULL,key_prefix text NOT NULL,key_hash bytea NOT NULL UNIQUE,webhook_secret_encrypted text NOT NULL,
 scopes text[] NOT NULL,status text NOT NULL DEFAULT 'active',UNIQUE(workspace_id,id),
 FOREIGN KEY(workspace_id,bucket_id) REFERENCES buckets(workspace_id,id)
);
CREATE TABLE media_assets (
 id uuid PRIMARY KEY,workspace_id uuid NOT NULL,bucket_id uuid NOT NULL,media_api_key_id uuid,
 source_size_bytes bigint NOT NULL CHECK(source_size_bytes>=0),duration_ms bigint,derived_bytes bigint NOT NULL DEFAULT 0 CHECK(derived_bytes>=0),
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),superseded_at timestamptz,deleted_at timestamptz,
 width int,height int,object_key text NOT NULL,kind text NOT NULL,source_etag text,mime_detected text,
 derived_bucket text NOT NULL,derived_prefix text NOT NULL,hls_status text NOT NULL DEFAULT 'none',
 hls_renditions jsonb,webhook_url text,UNIQUE(workspace_id,bucket_id,id),
 FOREIGN KEY(workspace_id,bucket_id) REFERENCES buckets(workspace_id,id),
 FOREIGN KEY(workspace_id,media_api_key_id) REFERENCES media_api_keys(workspace_id,id)
);
CREATE INDEX asset_object ON media_assets(bucket_id,object_key) WHERE deleted_at IS NULL;
CREATE TABLE upload_reservations (
 id uuid PRIMARY KEY,workspace_id uuid NOT NULL,bucket_id uuid NOT NULL,asset_id uuid,
 part_size bigint,declared_bytes bigint NOT NULL CHECK(declared_bytes>=0),
 overwrite_credit_bytes bigint NOT NULL DEFAULT 0 CHECK(overwrite_credit_bytes>=0),
 net_reserved_bytes bigint NOT NULL CHECK(net_reserved_bytes>=0),actual_net_bytes bigint,
 created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL,committed_at timestamptz,max_parts int,
 object_key text NOT NULL,kind text NOT NULL,upload_id text,prior_etag text,
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','finalizing','reconciling','committed','settled','aborted','expired')),
 idempotency_key text,request_hash bytea NOT NULL,result jsonb,
 UNIQUE(workspace_id,idempotency_key),FOREIGN KEY(workspace_id,bucket_id) REFERENCES buckets(workspace_id,id),
 FOREIGN KEY(workspace_id,bucket_id,asset_id) REFERENCES media_assets(workspace_id,bucket_id,id)
);
CREATE UNIQUE INDEX held_credit ON upload_reservations(bucket_id,object_key)
 WHERE overwrite_credit_bytes>0 AND status IN ('active','finalizing','reconciling','committed');
CREATE INDEX quota_scan ON upload_reservations(bucket_id,status,committed_at);
CREATE INDEX expire_upload ON upload_reservations(expires_at) WHERE status='active';
CREATE TABLE media_jobs (
 id uuid PRIMARY KEY,workspace_id uuid NOT NULL,bucket_id uuid NOT NULL,asset_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 locked_at timestamptz,locked_until timestamptz,started_at timestamptz,finished_at timestamptz,
 attempts int NOT NULL DEFAULT 0,max_attempts int NOT NULL DEFAULT 3,
 job_type text NOT NULL,status text NOT NULL DEFAULT 'pending',locked_by text,last_error text,
 FOREIGN KEY(workspace_id,bucket_id,asset_id) REFERENCES media_assets(workspace_id,bucket_id,id)
);
CREATE UNIQUE INDEX active_hls ON media_jobs(asset_id) WHERE job_type='video_hls' AND status IN ('pending','processing');
CREATE INDEX media_claim ON media_jobs(status,locked_until,created_at);
CREATE TABLE outbox_jobs (
 id uuid PRIMARY KEY,workspace_id uuid REFERENCES workspaces,aggregate_id uuid NOT NULL,generation bigint NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),run_at timestamptz NOT NULL DEFAULT now(),lease_until timestamptz,finished_at timestamptz,
 attempts int NOT NULL DEFAULT 0,max_attempts int NOT NULL DEFAULT 8,topic text NOT NULL,dedupe_key text UNIQUE NOT NULL,
 payload jsonb NOT NULL,status text NOT NULL DEFAULT 'pending',lease_owner text,last_error text
);
CREATE INDEX outbox_claim ON outbox_jobs(status,run_at,lease_until);
CREATE TABLE audit_logs (
 id uuid PRIMARY KEY,workspace_id uuid REFERENCES workspaces ON DELETE SET NULL,
 actor_user_id uuid REFERENCES users ON DELETE SET NULL,target_user_id uuid REFERENCES users ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(),ip inet,user_agent text,action text NOT NULL,resource_type text NOT NULL,
 resource_id text,metadata jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_workspace ON audit_logs(workspace_id,created_at DESC,id DESC);
ALTER TABLE workspaces ADD CONSTRAINT prefix_format CHECK(storage_prefix ~ '^u[0-9a-f]{8}-$');
CREATE UNIQUE INDEX personal_owner ON workspace_members(workspace_id) WHERE role='owner' AND status='active';
INSERT INTO system_settings(name,key_version,master_key_fingerprint) VALUES ('master',1,current_setting('zeno.fingerprint'));
CREATE UNIQUE INDEX reservation_upload ON upload_reservations(upload_id) WHERE upload_id IS NOT NULL;
CREATE INDEX reservation_key ON upload_reservations(bucket_id,object_key,created_at DESC);
CREATE INDEX key_expiry ON access_keys(expires_at) WHERE revoked_at IS NULL;
ALTER TABLE buckets ADD COLUMN created_by_user_id uuid REFERENCES users ON DELETE SET NULL;
ALTER TABLE access_keys ADD COLUMN created_by_user_id uuid REFERENCES users ON DELETE SET NULL;
ALTER TABLE media_api_keys ADD COLUMN created_by_user_id uuid REFERENCES users ON DELETE SET NULL;
ALTER TABLE access_keys ADD COLUMN request_id bytea;
CREATE UNIQUE INDEX access_request ON access_keys(workspace_id,request_id) WHERE request_id IS NOT NULL;
ALTER TABLE media_assets ADD COLUMN upload_complete boolean NOT NULL DEFAULT false,
 ADD COLUMN transcode_requested boolean NOT NULL DEFAULT false;
ALTER TABLE media_jobs ADD COLUMN reserved_bytes bigint NOT NULL DEFAULT 0 CHECK(reserved_bytes>=0),
 ADD COLUMN result_hash bytea;
CREATE UNIQUE INDEX media_source ON media_assets(bucket_id,object_key) WHERE upload_complete AND superseded_at IS NULL AND deleted_at IS NULL;
ALTER TABLE audit_logs ADD COLUMN cursor_id bigint GENERATED ALWAYS AS IDENTITY UNIQUE;
ALTER TABLE buckets ADD COLUMN desired_quota_bytes bigint CHECK(desired_quota_bytes>0);
ALTER TABLE workspaces ADD COLUMN pending_release_bytes bigint NOT NULL DEFAULT 0 CHECK(pending_release_bytes>=0);
