package config

import (
	"crypto/rand"
	"encoding/base64"
	"strings"
	"testing"
)

func TestProduction(t *testing.T) {
	env := map[string]string{"APP_URL": "https://app.example.org", "APP_ENV": "production", "DATABASE_URL": "postgres://svc:validpassword@db/main", "REDIS_URL": "redis://cache:6379", "RUSTFS_INTERNAL_ENDPOINT": "http://s3:9000", "RUSTFS_PUBLIC_ENDPOINT": "https://s3.example.org", "SMTP_HOST": "smtp", "MAIL_FROM": "mail@example.org", "RUSTFS_ACCESS_KEY": "svc-api"}
	for _, k := range secretNames {
		b := make([]byte, 32)
		rand.Read(b)
		env[k] = base64.StdEncoding.EncodeToString(b)
	}
	for _, k := range mounts {
		env[k] = t.TempDir()
	}
	load := func() error { _, err := Read(func(k string) string { return env[k] }); return err }
	if e := load(); e != nil {
		t.Fatal(e)
	}
	for k, bad := range map[string]string{"RUSTFS_DATA_DIR": env["POSTGRES_DATA_DIR"], "MEDIA_CACHE_HOST_DIR": "relative", "JWT_ACCESS_SECRET": strings.Repeat("changeme", 6), "MEDIA_CDN_HMAC_SECRET": env["JWT_ACCESS_SECRET"], "TRUSTED_PROXIES": "0.0.0.0/0", "ENCRYPTION_MASTER_KEY": "bad", "PG_MAX_CONNS": "-2", "RUSTFS_PUBLIC_ENDPOINT": "http://bad", "APP_URL": "http://bad", "APP_ENV": "prodution"} {
		old := env[k]
		env[k] = bad
		if load() == nil {
			t.Error(k)
		}
		env[k] = old
	}
}
