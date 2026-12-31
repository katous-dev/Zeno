package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"strings"
)

var invalid = errors.New("invalid encrypted secret")

func (m Master) aead() (cipher.AEAD, error) {
	if m == (Master{}) {
		return nil, invalid
	}
	block, e := aes.NewCipher(m.raw[:])
	if e != nil {
		return nil, e
	}
	return cipher.NewGCM(block)
}
func (m Master) Seal(plain []byte) (string, error) {
	g, e := m.aead()
	if e != nil {
		return "", e
	}
	nonce := make([]byte, g.NonceSize())
	rand.Read(nonce)
	enc := base64.RawURLEncoding
	return "v1:" + enc.EncodeToString(nonce) + ":" + enc.EncodeToString(g.Seal(nil, nonce, plain, nil)), nil
}
func (m Master) Open(value string) ([]byte, error) {
	parts := strings.SplitN(value, ":", 3)
	if len(parts) != 3 || parts[0] != "v1" || strings.ContainsAny(value, "\r\n") {
		return nil, invalid
	}
	g, e := m.aead()
	if e != nil {
		return nil, e
	}
	enc := base64.RawURLEncoding.Strict()
	nonce, e := enc.DecodeString(parts[1])
	if e != nil || len(nonce) != g.NonceSize() {
		return nil, invalid
	}
	body, e := enc.DecodeString(parts[2])
	if e != nil {
		return nil, invalid
	}
	plain, e := g.Open(nil, nonce, body, nil)
	if e != nil {
		return nil, invalid
	}
	return plain, nil
}
