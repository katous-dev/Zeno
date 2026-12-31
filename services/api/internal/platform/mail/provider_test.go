package mail

import (
	"bytes"
	"io"
	"net/http"
	"strings"
	"testing"
)

type stub func(*http.Request) (*http.Response, error)

func (f stub) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }
func TestProvider(t *testing.T) {
	var out bytes.Buffer
	p := Provider{From: "no@example.org", Log: &out}
	send := func() error { return p.Send(t.Context(), "a@example.org", "Test", "https://app.test/verify") }
	if send() == nil || out.Len() != 0 {
		t.Fatal("implicit log")
	}
	p.Mode = "resend"
	p.APIKey = "fake"
	p.Client = &http.Client{Transport: stub(func(req *http.Request) (*http.Response, error) {
		b, _ := io.ReadAll(req.Body)
		req.Body.Close()
		if req.URL.Host != "api.resend.com" || req.Header.Get("Authorization") != "Bearer fake" || !bytes.Contains(b, []byte("https://app.test/verify")) {
			t.Fatal("resend request")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	})}
	if send() != nil || out.Len() != 0 {
		t.Fatal("resend")
	}
	p.Mode = "log"
	if send() != nil || out.Len() == 0 {
		t.Fatal("explicit log")
	}
}
