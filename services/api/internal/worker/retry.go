package worker

import (
	"errors"
	"math/rand/v2"
)

var Permanent = errors.New("permanent failure")

func delay(n int32) int32 {
	base := int32(1) << min(max(n, 1), 9)
	return min(900, base+rand.Int32N(base))
}
func retry(j Job, e error) string {
	if errors.Is(e, Permanent) || j.Attempts >= j.MaxAttempts {
		return "dead"
	}
	return "retry"
}
