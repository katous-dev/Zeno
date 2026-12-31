-- name: Personal :one
SELECT u.id AS user_id,u.email,u.role,w.id AS workspace_id,w.storage_prefix AS bucket_prefix,
 w.plan_id,p.code,coalesce(w.custom_storage_bytes,p.max_storage_bytes)::bigint AS quota_bytes,
 p.max_buckets,p.max_access_keys,p.max_file_size_bytes,p.allow_video_hls
FROM users u JOIN workspace_members m ON m.user_id=u.id
JOIN workspaces w ON w.id=m.workspace_id AND w.personal_user_id=u.id
JOIN plans p ON p.id=w.plan_id
WHERE u.id=$1 AND u.status='active' AND w.status='active' AND w.deleted_at IS NULL
AND m.role='owner' AND m.status='active';

-- name: ConsumeToken :one
UPDATE auth_tokens SET consumed_at=now() WHERE token_hash=$1 AND purpose=$2
AND consumed_at IS NULL AND expires_at>now() RETURNING user_id;
