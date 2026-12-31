package buckets

import "context"

func (s *Service) public(ctx context.Context, a Actor, b Bucket, public *bool) error {
	if public == nil {
		return invalid
	}
	if *public {
		if e := s.Check(ctx, false); e != nil {
			return e
		}
	}
	if s.Driver.Access(ctx, b.Physical, *public) != nil {
		return offline
	}
	tag, e := s.Pool.Exec(ctx, `UPDATE buckets SET is_public_read=$1,public_access_block=NOT $1,updated_at=now() WHERE id=$2 AND workspace_id=$3 AND generation=$4 AND state='active' AND EXISTS(SELECT FROM workspaces WHERE id=$3 AND status='active')`, *public, b.ID, a.WorkspaceID, b.Generation)
	if e != nil || tag.RowsAffected() != 1 {
		if *public {
			_ = s.Driver.Access(ctx, b.Physical, false)
		}
		return conflict
	}
	if s.Invalidate(ctx, b.Physical) != nil {
		return offline
	}
	return nil
}
