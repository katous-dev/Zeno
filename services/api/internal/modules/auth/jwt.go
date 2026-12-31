package auth

import (
	"errors"
	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"strings"
	"time"
)

type claims struct {
	jwt.RegisteredClaims
	Email   string `json:"email"`
	Role    string `json:"role"`
	Prefix  string `json:"bucketPrefix"`
	Ms      int64  `json:"iatMs"`
	Version int64  `json:"authVersion"`
}

func (s *Service) sign(u accountInfo) (string, error) {
	now := time.Now()
	ms := max(now.UnixMilli(), u.Cutoff.UnixMilli()+1)
	return jwt.NewWithClaims(jwt.SigningMethodHS256, claims{jwt.RegisteredClaims{Subject: u.ID.String(), IssuedAt: jwt.NewNumericDate(time.UnixMilli(ms)), ExpiresAt: jwt.NewNumericDate(now.Add(15 * time.Minute))}, u.Email, u.Role, u.Prefix, ms, u.Version}).SignedString(s.Key)
}
func (s *Service) Subject(c *gin.Context) (uuid.UUID, error) {
	raw, ok := strings.CutPrefix(c.GetHeader("Authorization"), "Bearer ")
	if !ok {
		return uuid.Nil, unauthorized
	}
	var p claims
	t, e := jwt.ParseWithClaims(raw, &p, func(*jwt.Token) (any, error) { return s.Key, nil }, jwt.WithValidMethods([]string{"HS256"}), jwt.WithExpirationRequired(), jwt.WithIssuedAt(), jwt.WithLeeway(time.Second))
	if errors.Is(e, jwt.ErrTokenExpired) {
		return uuid.Nil, fault(401, "TOKEN_EXPIRED", "Access token expired")
	}
	if e != nil || !t.Valid || p.IssuedAt == nil || p.Ms/1000 != p.IssuedAt.Unix() {
		return uuid.Nil, unauthorized
	}
	id, e := uuid.Parse(p.Subject)
	if e != nil {
		return uuid.Nil, unauthorized
	}
	u, e := account(c.Request.Context(), s.Pool, id)
	if e != nil {
		return uuid.Nil, unauthorized
	}
	if e = active(u); e != nil {
		return uuid.Nil, unauthorized
	}
	if p.Version != u.Version || p.Ms <= u.Cutoff.UnixMilli() || p.Email != u.Email || p.Prefix != u.Prefix || p.Role != u.Role {
		return uuid.Nil, unauthorized
	}
	return id, nil
}
