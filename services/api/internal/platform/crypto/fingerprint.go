package crypto

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
)

func (m Master) Fingerprint() string {
	mac := hmac.New(sha256.New, m.raw[:])
	mac.Write([]byte("zeno/master-key/check/v1"))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}
