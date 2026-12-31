-- Apply once as database owner. Service logins inherit their corresponding NOLOGIN role.
CREATE ROLE zeno_api NOLOGIN;
CREATE ROLE zeno_gateway NOLOGIN;
CREATE ROLE zeno_worker NOLOGIN;
CREATE ROLE zeno_backup NOLOGIN;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO zeno_api,zeno_gateway,zeno_worker,zeno_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO zeno_backup;
GRANT SELECT ON system_settings,goose_db_version,plans TO zeno_api;
GRANT SELECT,INSERT,UPDATE ON users,workspaces,workspace_members,buckets,media_assets,media_jobs,upload_reservations,access_keys,media_api_keys,outbox_jobs TO zeno_api;
GRANT SELECT,UPDATE ON storage_pools TO zeno_api;
GRANT SELECT,INSERT ON audit_logs TO zeno_api;
GRANT SELECT,INSERT,UPDATE,DELETE ON auth_sessions,auth_tokens,session_history TO zeno_api;
GRANT SELECT ON buckets,workspaces,media_assets TO zeno_gateway,zeno_worker;
GRANT SELECT ON plans,media_jobs TO zeno_worker;
GRANT UPDATE(status,attempts,locked_by,locked_at,locked_until,started_at,updated_at) ON media_jobs TO zeno_worker;
GRANT UPDATE(hls_status,updated_at) ON media_assets TO zeno_worker;
