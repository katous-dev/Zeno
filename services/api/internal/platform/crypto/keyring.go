package crypto

import "crypto/hmac"

// Rewrap selects the archived key by verified snapshot fingerprint. A bad tag never triggers retries.
func Rewrap(snapshotFingerprint, value string, archive []Master, current Master) (string, error) {
	for _, key := range archive {
		if !hmac.Equal([]byte(key.Fingerprint()), []byte(snapshotFingerprint)) {
			continue
		}
		plain, e := key.Open(value)
		if e != nil {
			return "", e
		}
		defer clear(plain)
		return current.Seal(plain)
	}
	return "", invalid
}
