package crypto

import (
	"crypto/rand"
	"encoding/base64"
	"strings"
	"testing"
)

func TestRestore(t *testing.T) {
	gen := func() string { b := make([]byte, 32); rand.Read(b); return base64.StdEncoding.EncodeToString(b) }
	s := gen()
	old, e := Load(s)
	if e != nil {
		t.Fatal(e)
	}
	for _, bad := range []string{"", "a", s, s + "\n", base64.StdEncoding.EncodeToString(make([]byte, 32))} {
		if _, e := Load(bad, s); e == nil {
			t.Error("accepted invalid key")
		}
	}
	key, _ := Load(gen())
	a, e := old.Seal([]byte("canary"))
	b, _ := old.Seal([]byte("canary"))
	if e != nil || a == b || !strings.HasPrefix(a, "v1:") || strings.Contains(a, "=") {
		t.Fatal("format")
	}
	for _, bad := range []string{"v1...", "v2:" + a[3:], a + "A", a[:len(a)-3] + "AAA", "v1:AA:a"} {
		if data, e := old.Open(bad); e == nil || data != nil {
			t.Fatal("accepted malformed")
		}
	}
	if _, e := Rewrap(key.Fingerprint(), a, []Master{key, old}, key); e == nil {
		t.Fatal("fallback")
	}
	if _, e := Rewrap(old.Fingerprint(), a, nil, key); e == nil {
		t.Fatal("missing archive")
	}
	v, e := Rewrap(old.Fingerprint(), a, []Master{old}, key)
	if e != nil {
		t.Fatal(e)
	}
	raw, e := key.Open(v)
	if e != nil || string(raw) != "canary" {
		t.Fatal("restore")
	}
}
