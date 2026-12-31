package config

import (
	"fmt"
	"net/mail"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"zeno.local/api/internal/platform/crypto"
)

var secretNames = []string{"JWT_ACCESS_SECRET", "MEDIA_CDN_HMAC_SECRET", "MEDIA_INTERNAL_WEBHOOK_SECRET", "ENCRYPTION_MASTER_KEY", "IAM_SIGNING_SECRET", "RUSTFS_SECRET_KEY"}
var mounts = []string{"POSTGRES_DATA_DIR", "REDIS_DATA_DIR", "RUSTFS_DATA_DIR", "MEDIA_CACHE_HOST_DIR", "MEDIA_SCRATCH_HOST_DIR"}

type Config struct {
	Production                                                                                bool
	MailMode, Region, AppURL, Database, Redis, Storage, Public, AccessKey, MailFrom, SMTPHost string
	Secrets, Mounts                                                                           map[string]string
	Proxies                                                                                   []string
	Pool, SMTPPort                                                                            int
	Timeout                                                                                   time.Duration
	Budget                                                                                    int64
}

func (Config) String() string   { return "[config hidden]" }
func (Config) GoString() string { return "[config hidden]" }
func invalid(k string) error    { return fmt.Errorf("invalid configuration field %s", k) }
func placeholder(s string) bool {
	s = strings.ToLower(s)
	for _, token := range []string{"changeme", "change-me", "placeholder", "replace_me", "example-secret", "dev-only", "rustfsadmin"} {
		if strings.Contains(s, token) {
			return true
		}
	}
	return false
}
func Read(get func(string) string) (Config, error) {
	var zero Config
	mode := get("APP_ENV")
	if mode != "production" && mode != "test" && mode != "development" {
		return zero, invalid("APP_ENV")
	}
	c := Config{Production: mode == "production", Secrets: map[string]string{}, Mounts: map[string]string{}, AccessKey: get("RUSTFS_ACCESS_KEY"), MailFrom: get("MAIL_FROM"), SMTPHost: get("SMTP_HOST")}
	c.Region = get("RUSTFS_REGION")
	if c.Region == "" {
		c.Region = "us-east-1"
	}
	c.MailMode = get("MAIL_PROVIDER")
	if c.MailMode == "" {
		c.MailMode = "smtp"
	}
	switch c.MailMode {
	case "smtp":
		if c.SMTPHost == "" {
			return zero, invalid("SMTP_HOST")
		}
	case "log":
		if c.Production {
			return zero, invalid("MAIL_PROVIDER")
		}
	case "resend":
		c.Secrets["RESEND_API_KEY"] = get("RESEND_API_KEY")
		if get("RESEND_API_KEY") == "" {
			return zero, invalid("RESEND_API_KEY")
		}
	default:
		return zero, invalid("MAIL_PROVIDER")
	}
	if _, err := mail.ParseAddress(c.MailFrom); err != nil || c.AccessKey == "" {
		return zero, invalid("mail or service account")
	}
	for _, item := range []struct {
		k, schemes string
		out        *string
	}{
		{"APP_URL", "http https", &c.AppURL}, {"DATABASE_URL", "postgres postgresql", &c.Database}, {"REDIS_URL", "redis rediss", &c.Redis}, {"RUSTFS_INTERNAL_ENDPOINT", "http https", &c.Storage}, {"RUSTFS_PUBLIC_ENDPOINT", "http https", &c.Public}} {
		raw := get(item.k)
		u, err := url.Parse(raw)
		if err != nil || u.Hostname() == "" || !strings.Contains(" "+item.schemes+" ", " "+u.Scheme+" ") || u.Fragment != "" || c.Production && placeholder(raw) {
			return zero, invalid(item.k)
		}
		if strings.HasPrefix(item.k, "RUSTFS") && (u.User != nil || u.RawQuery != "" || u.Path != "" && u.Path != "/") {
			return zero, invalid(item.k)
		}
		if item.k == "RUSTFS_PUBLIC_ENDPOINT" && c.Production && u.Scheme != "https" {
			return zero, invalid(item.k)
		}
		*item.out = raw
	}
	seen := map[string]bool{}
	for _, k := range secretNames {
		s := get(k)
		if len(s) < 32 || strings.TrimSpace(s) != s || seen[s] || c.Production && placeholder(s) {
			return zero, invalid(k)
		}
		seen[s] = true
		c.Secrets[k] = s
	}
	if _, err := crypto.Load(c.Secrets["ENCRYPTION_MASTER_KEY"], get("JWT_ACCESS_SECRET"), get("MEDIA_CDN_HMAC_SECRET"), get("MEDIA_INTERNAL_WEBHOOK_SECRET"), get("BACKUP_KEY")); err != nil {
		return zero, err
	}
	app, _ := url.Parse(c.AppURL)
	if app.User != nil || app.RawQuery != "" || app.Path != "" && app.Path != "/" || c.Production && app.Scheme != "https" {
		return zero, invalid("APP_URL")
	}
	c.AppURL = strings.TrimSuffix(c.AppURL, "/")
	for _, k := range mounts {
		raw := get(k)
		if !filepath.IsAbs(raw) {
			return zero, invalid(k)
		}
		path, err := filepath.EvalSymlinks(raw)
		info, e := os.Stat(path)
		if err != nil || e != nil || !info.IsDir() || filepath.Dir(path) == path {
			return zero, invalid(k)
		}
		for _, other := range c.Mounts {
			a, b := strings.ToLower(path)+string(os.PathSeparator), strings.ToLower(other)+string(os.PathSeparator)
			if strings.HasPrefix(a, b) || strings.HasPrefix(b, a) {
				return zero, invalid(k)
			}
		}
		c.Mounts[k] = path
	}
	if raw := get("TRUSTED_PROXIES"); raw != "" {
		for _, s := range strings.Split(raw, ",") {
			p, err := netip.ParsePrefix(strings.TrimSpace(s))
			if err != nil || p.Bits() == 0 || p != p.Masked() {
				return zero, invalid("TRUSTED_PROXIES")
			}
			c.Proxies = append(c.Proxies, p.String())
		}
	}
	for _, v := range []struct {
		k        string
		def, max int
		ptr      *int
	}{{"PG_MAX_CONNS", 10, 15, &c.Pool}, {"SMTP_PORT", 1025, 65535, &c.SMTPPort}} {
		*v.ptr = v.def
		if s := get(v.k); s != "" {
			n, e := strconv.Atoi(s)
			if e != nil || n < 1 || n > v.max {
				return zero, invalid(v.k)
			}
			*v.ptr = n
		}
	}
	c.Timeout = 15 * time.Second
	if s := get("REQUEST_TIMEOUT"); s != "" {
		d, e := time.ParseDuration(s)
		if e != nil || d < time.Second || d > time.Minute {
			return zero, invalid("REQUEST_TIMEOUT")
		}
		c.Timeout = d
	}
	c.Budget = 120 << 30
	if s := get("STORAGE_BUDGET_BYTES"); s != "" {
		n, e := strconv.ParseInt(s, 10, 64)
		if e != nil || n <= 0 {
			return zero, invalid("STORAGE_BUDGET_BYTES")
		}
		c.Budget = n
	}
	return c, nil
}
