package crypto

import (
	"bytes"
	"encoding/base64"
	"errors"
)

type Master struct{ raw [32]byte }

func (Master) String() string   { return "[hidden]" }
func (Master) GoString() string { return "[hidden]" }
func Load(s string, other ...string) (Master, error) {
	b, e := base64.StdEncoding.Strict().DecodeString(s)
	bad := errors.New("invalid master key")
	if e != nil || len(b) != 32 || base64.StdEncoding.EncodeToString(b) != s || bytes.Count(b, b[:1]) == 32 {
		return Master{}, bad
	}
	for _, purpose := range other {
		if purpose == s || purpose == string(b) {
			return Master{}, bad
		}
	}
	return Master{[32]byte(b)}, nil
}
