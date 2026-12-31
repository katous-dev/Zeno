package buckets

import (
	"context"
	"github.com/shirou/gopsutil/v4/disk"
)

func Pressure(paths ...string) func(context.Context) int {
	return func(ctx context.Context) int {
		lowest := 100
		for _, p := range paths {
			u, e := disk.UsageWithContext(ctx, p)
			if e != nil || u.Total == 0 {
				return 0
			}
			lowest = min(lowest, int(100*float64(u.Free)/float64(u.Total)))
		}
		return lowest
	}
}
func (s *Service) Check(ctx context.Context, upload bool) error {
	v := s.Free(ctx)
	if v < 8 || upload && v < 15 {
		return Fault(507, "STORAGE_UNAVAILABLE", "Insufficient storage")
	}
	return nil
}
