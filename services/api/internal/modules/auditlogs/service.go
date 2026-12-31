package auditlogs

import (
	"context"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"strconv"
	"time"
	"zeno.local/api/internal/modules/buckets"
)

func Record(ctx context.Context, tx pgx.Tx, actor, target, w uuid.UUID, action string) error {
	id, e := uuid.NewV7()
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, "INSERT INTO audit_logs(id,workspace_id,actor_user_id,target_user_id,action,resource_type,resource_id) VALUES($1,$2,$3,$4,$5,'workspace',$6)", id, w, actor, target, action, w.String())
	return e
}
func List(ctx context.Context, p *pgxpool.Pool, limit int, cursor, action, target string) (gin.H, error) {
	bad := buckets.Fault(400, "VALIDATION_ERROR", "Invalid query")
	var start int64
	var id *uuid.UUID
	if cursor != "" {
		n, e := strconv.ParseInt(cursor, 10, 64)
		if e != nil || n < 1 {
			return nil, bad
		}
		start = n
	}
	if target != "" {
		v, e := uuid.Parse(target)
		if e != nil {
			return nil, bad
		}
		id = &v
	}
	if len(action) > 64 {
		return nil, bad
	}
	rows, e := p.Query(ctx, `SELECT cursor_id,actor_user_id,target_user_id,action,resource_type,resource_id,created_at FROM audit_logs WHERE ($1::bigint=0 OR cursor_id<$1) AND ($2='' OR action=$2) AND ($3::uuid IS NULL OR target_user_id=$3) ORDER BY cursor_id DESC LIMIT $4`, start, action, id, limit+1)
	if e != nil {
		return nil, e
	}
	type row struct {
		ID               int64
		Actor, Target    *uuid.UUID
		Action, Resource string
		ResourceID       *string
		Created          time.Time
	}
	records, e := pgx.CollectRows(rows, pgx.RowToStructByPos[row])
	if e != nil {
		return nil, e
	}
	data := []gin.H{}
	var next any
	for i, v := range records {
		if i == limit {
			next = data[i-1]["id"]
			break
		}
		data = append(data, gin.H{"id": strconv.FormatInt(v.ID, 10), "actorUserId": v.Actor, "targetUserId": v.Target, "action": v.Action, "resourceType": v.Resource, "resourceId": v.ResourceID, "metadata": gin.H{}, "ipAddress": nil, "userAgent": nil, "createdAt": v.Created})
	}
	return gin.H{"data": data, "nextCursor": next}, nil
}
