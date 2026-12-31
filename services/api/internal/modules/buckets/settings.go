package buckets

import (
	"context"
	"net/url"
	"slices"
	"strings"
)

func origins(values []string, cdn bool) ([]string, error) {
	if len(values) > 50 {
		return nil, invalid
	}
	out := []string{}
	for _, raw := range values {
		v := strings.TrimSpace(raw)
		if !(v == "*" && cdn) {
			u, e := url.Parse(v)
			if e != nil || u.User != nil || u.Hostname() == "" || u.Scheme != "https" && u.Scheme != "http" || v != u.Scheme+"://"+u.Host || strings.Contains(v, "*") {
				return nil, invalid
			}
		}
		if !slices.Contains(out, v) {
			out = append(out, v)
		}
	}
	return out, nil
}
func (s *Service) settings(ctx context.Context, a Actor, b Bucket, in Input) error {
	if in.CdnEnabled == nil && in.AutoTranscodeVideo == nil && in.UploadCorsOrigins == nil && in.CdnCorsOrigins == nil {
		return invalid
	}
	u, d := b.Upload, b.Origins
	var e error
	if in.CdnCorsOrigins != nil {
		d, e = origins(in.CdnCorsOrigins, true)
		if e != nil {
			return e
		}
	}
	if in.UploadCorsOrigins != nil {
		u, e = origins(in.UploadCorsOrigins, false)
		if e != nil {
			return e
		}
		if s.Driver.CORS(ctx, b.Physical, append([]string{s.Origin}, u...)) != nil {
			return offline
		}
	}
	tag, e := s.Pool.Exec(ctx, `UPDATE buckets SET upload_cors_origins=$1,cdn_cors_origins=$2,cdn_enabled=coalesce($3,cdn_enabled),auto_transcode_video=coalesce($4,auto_transcode_video),updated_at=now() WHERE id=$5 AND workspace_id=$6 AND generation=$7 AND state='active'`, u, d, in.CdnEnabled, in.AutoTranscodeVideo, b.ID, a.WorkspaceID, b.Generation)
	if e != nil || tag.RowsAffected() != 1 {
		if in.UploadCorsOrigins != nil {
			_ = s.Driver.CORS(ctx, b.Physical, append([]string{s.Origin}, b.Upload...))
		}
		return conflict
	}
	if s.Invalidate(ctx, b.Physical) != nil {
		return offline
	}
	return nil
}
