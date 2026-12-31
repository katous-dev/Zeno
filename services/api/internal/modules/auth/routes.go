package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"net/http"
	"net/mail"
	"strings"
	"time"
	transport "zeno.local/api/internal/http"
	"zeno.local/api/internal/middleware"
	sender "zeno.local/api/internal/platform/mail"
	"zeno.local/api/internal/storage"
)

type Service struct {
	IAMKey []byte
	Pool   *pgxpool.Pool
	Mail   sender.Sender
	IAM    storage.StorageIAMAdminDriver
	Origin string
	Key    []byte
	Secure bool
	Limits Limiter
}
type input struct{ Email, Password, FullName, Token, NewPassword string }

func fault(n int, code, msg string) error {
	return transport.Fault{Status: n, Code: code, Message: msg}
}

var invalidLogin = fault(401, "INVALID_CREDENTIALS", "Invalid email or password")
var unauthorized = fault(401, "UNAUTHORIZED", "Invalid session")
var bad = fault(400, "VALIDATION_ERROR", "Invalid input")
var limited = fault(429, "RATE_LIMITED", "Too many requests")

func token() string          { var raw [32]byte; rand.Read(raw[:]); return hex.EncodeToString(raw[:]) }
func digest(s string) []byte { v := sha256.Sum256([]byte(s)); return v[:] }
func (s *Service) RegisterRoutes(r *gin.Engine) {
	g := r.Group("/api/auth")
	for _, route := range []struct {
		name          string
		limit, window int
	}{{"register", 15, 300}, {"verify-email", 20, 300}, {"resend-verification", 15, 300}, {"login", 30, 60}, {"refresh", 60, 60}, {"logout", 0, 0}, {"forgot-password", 15, 300}, {"reset-password", 15, 300}} {
		handlers := []gin.HandlerFunc{}
		if route.name == "refresh" || route.name == "logout" {
			handlers = append(handlers, middleware.CSRF(s.Origin))
		}
		g.POST("/"+route.name, append(handlers, func(c *gin.Context) {
			ctx := c.Request.Context()
			if route.limit > 0 && !s.Limits.allow(ctx, "zeno:auth:"+route.name+":"+c.ClientIP(), route.limit, route.window) {
				transport.Fail(c, limited)
				return
			}
			var in input
			if route.name != "refresh" && route.name != "logout" {
				if c.ShouldBindJSON(&in) != nil {
					transport.Fail(c, bad)
					return
				}
				in.Email = strings.ToLower(strings.TrimSpace(in.Email))
				in.FullName = strings.TrimSpace(in.FullName)
				in.Token = strings.TrimSpace(in.Token)
				if route.name != "verify-email" && route.name != "reset-password" {
					a, e := mail.ParseAddress(in.Email)
					if e != nil || a.Address != in.Email || len(in.Email) > 255 || !strings.Contains(strings.Split(in.Email, "@")[1], ".") {
						transport.Fail(c, bad)
						return
					}
				} else if in.Token == "" {
					transport.Fail(c, bad)
					return
				}
			}
			status := 200
			var res any
			var err error
			switch route.name {
			case "register":
				status = 201
				res, err = s.register(ctx, in)
			case "verify-email":
				res, err = s.verify(ctx, in.Token)
			case "forgot-password", "resend-verification":
				res, err = s.resend(ctx, in.Email, route.name == "forgot-password")
			case "login":
				res, err = s.login(c, in)
			case "refresh":
				res, err = s.refresh(c)
			case "logout":
				res, err = s.logout(c)
			case "reset-password":
				res, err = s.reset(ctx, in)
			}
			if err != nil {
				transport.Fail(c, err)
				return
			}
			c.JSON(status, res)
		})...)
	}
	g.GET("/me", func(c *gin.Context) {
		id, e := s.Subject(c)
		if e != nil {
			transport.Fail(c, e)
			return
		}
		u, e := account(c.Request.Context(), s.Pool, id)
		if e != nil {
			transport.Fail(c, unauthorized)
			return
		}
		c.JSON(200, u)
	})
}

type accountInfo struct {
	ID              uuid.UUID `json:"id"`
	Email           string    `json:"email"`
	FullName        string    `json:"fullName"`
	Role            string    `json:"role"`
	Status          string    `json:"status"`
	Prefix          string    `json:"bucketPrefix"`
	Plan            uuid.UUID `json:"planId"`
	Custom          *int64    `json:"customStorageBytes"`
	Over            bool      `json:"isOverQuota"`
	Created         time.Time `json:"createdAt"`
	Cutoff          time.Time `json:"-"`
	Version         int64     `json:"-"`
	WorkspaceStatus string    `json:"-"`
}

func (u accountInfo) summary() gin.H {
	return gin.H{"id": u.ID, "email": u.Email, "fullName": u.FullName, "role": u.Role, "status": u.Status, "bucketPrefix": u.Prefix}
}

type rowSource interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func account(ctx context.Context, p rowSource, id uuid.UUID) (accountInfo, error) {
	var u accountInfo
	err := p.QueryRow(ctx, `SELECT u.id,u.email,u.full_name,u.role,u.status,w.storage_prefix,w.plan_id,w.custom_storage_bytes,w.is_over_quota,u.created_at,u.tokens_valid_after,u.auth_version,w.status FROM users u JOIN workspaces w ON w.personal_user_id=u.id JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=u.id WHERE u.id=$1 AND m.status='active' AND m.role='owner' AND w.deleted_at IS NULL`, id).Scan(&u.ID, &u.Email, &u.FullName, &u.Role, &u.Status, &u.Prefix, &u.Plan, &u.Custom, &u.Over, &u.Created, &u.Cutoff, &u.Version, &u.WorkspaceStatus)
	return u, err
}
func active(u accountInfo) error {
	if u.Status == "suspended" || u.WorkspaceStatus == "suspended" {
		return fault(403, "ACCOUNT_SUSPENDED", "Your account has been suspended")
	}
	if u.Status != "active" || u.WorkspaceStatus != "active" {
		return fault(403, "EMAIL_NOT_VERIFIED", "Please verify your email address before signing in")
	}
	return nil
}
func (s *Service) cookie(c *gin.Context, value string) {
	age := 604800
	if value == "" {
		age = -1
	}
	http.SetCookie(c.Writer, &http.Cookie{Name: "refresh_token", Value: value, Path: "/api/auth", HttpOnly: true, Secure: s.Secure, SameSite: http.SameSiteLaxMode, MaxAge: age})
}
func lockUser(ctx context.Context, tx pgx.Tx, id uuid.UUID) error {
	var locked uuid.UUID
	return tx.QueryRow(ctx, "SELECT id FROM users WHERE id=$1 FOR UPDATE", id).Scan(&locked)
}
