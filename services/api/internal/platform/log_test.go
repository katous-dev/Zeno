package platform

import (
	"bytes"
	"strings"
	"testing"
)

func TestTrace(t *testing.T) {
	var b bytes.Buffer
	id := NewTrace()
	NewLogger(&b).Request(id, 401, 0)
	if id == NewTrace() || len(id.String()) != 32 || !strings.Contains(b.String(), id.String()) {
		t.Fatal("correlation")
	}
}
