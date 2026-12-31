package mail

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/mail"
	"net/smtp"
	"strings"
	"time"
)

type Sender interface {
	Send(context.Context, string, string, string) error
}
type Provider struct {
	Mode, Address, From, APIKey string
	Log                         io.Writer
	Client                      *http.Client
}

var failed = errors.New("mail delivery failed")

func (p Provider) Send(ctx context.Context, to, subject, link string) error {
	for _, s := range []string{p.From, to} {
		a, e := mail.ParseAddress(s)
		if e != nil || a.Address != s || strings.ContainsAny(s, "\r\n") {
			return failed
		}
	}
	if strings.ContainsAny(subject+link, "\r\n") {
		return failed
	}
	switch p.Mode {
	case "log":
		if p.Log == nil {
			return failed
		}
		_, e := fmt.Fprintln(p.Log, link)
		return e
	case "resend":
		if p.APIKey == "" {
			return failed
		}
		payload, _ := json.Marshal(map[string]any{"from": p.From, "to": []string{to}, "subject": subject, "text": link})
		req, e := http.NewRequestWithContext(ctx, "POST", "https://api.resend.com/emails", bytes.NewReader(payload))
		if e != nil {
			return failed
		}
		req.Header.Set("Authorization", "Bearer "+p.APIKey)
		req.Header.Set("Content-Type", "application/json")
		client := p.Client
		if client == nil {
			client = &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		}
		res, e := client.Do(req)
		if e != nil {
			return failed
		}
		defer res.Body.Close()
		if res.StatusCode/100 != 2 {
			return failed
		}
		return nil
	case "smtp":
		host, _, e := net.SplitHostPort(p.Address)
		if e != nil {
			return failed
		}
		conn, e := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp", p.Address)
		if e != nil {
			return failed
		}
		defer conn.Close()
		stop := context.AfterFunc(ctx, func() { conn.Close() })
		defer stop()
		if conn.SetDeadline(time.Now().Add(8*time.Second)) != nil {
			return failed
		}
		c, e := smtp.NewClient(conn, host)
		if e != nil {
			return failed
		}
		defer c.Close()
		if c.Mail(p.From) != nil || c.Rcpt(to) != nil {
			return failed
		}
		w, e := c.Data()
		if e != nil {
			return failed
		}
		_, e = fmt.Fprintf(w, "From: %s\r\nTo: %s\r\nSubject: %s\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n%s\r\n", p.From, to, subject, link)
		if w.Close() != nil || e != nil {
			return failed
		}
		return nil
	default:
		return failed
	}
}
