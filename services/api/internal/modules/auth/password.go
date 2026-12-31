package auth

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"golang.org/x/crypto/argon2"
	"strings"
	"unicode/utf16"
	"zeno.local/api/internal/security"
)

func length(s string) int { return len(utf16.Encode([]rune(s))) }

var slots = make(chan struct{}, 2)

func password(ctx context.Context, plain, encoded string) (string, error) {
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
	case <-ctx.Done():
		return "", ctx.Err()
	}
	if encoded == "" {
		return security.HashPassword(plain), nil
	}
	p := strings.Split(encoded, "$")
	if len(p) != 6 || p[1] != "argon2id" || p[2] != "v=19" || p[3] != "m=65536,t=3,p=1" {
		return "", invalidLogin
	}
	salt, e := base64.RawStdEncoding.DecodeString(p[4])
	if e != nil || len(salt) != 16 {
		return "", invalidLogin
	}
	hash, e := base64.RawStdEncoding.DecodeString(p[5])
	if e != nil || len(hash) != 32 {
		return "", invalidLogin
	}
	if subtle.ConstantTimeCompare(hash, argon2.IDKey([]byte(plain), salt, 3, 65536, 1, 32)) != 1 {
		return "", invalidLogin
	}
	return encoded, nil
}
