package buckets

import (
	"regexp"
	"strings"
)

var name = regexp.MustCompile("^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$")
var prefix = regexp.MustCompile("^u[0-9a-f]{8}-$")

func valid(a Actor, v Input) bool {
	return prefix.MatchString(a.BucketPrefix) && name.MatchString(v.DisplayName) && !strings.Contains(v.DisplayName, "--") && v.QuotaBytes > 0 && v.QuotaBytes <= 9007199254740991 && v.StorageMode == nil
}
