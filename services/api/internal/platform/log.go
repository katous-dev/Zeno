package platform

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"sync"
	"time"
)

type Logger struct {
	mu  sync.Mutex
	out io.Writer
}

func NewLogger(w io.Writer) *Logger { return &Logger{out: w} }

type Trace [16]byte

func NewTrace() (id Trace)      { rand.Read(id[:]); return }
func (id Trace) String() string { return hex.EncodeToString(id[:]) }

// Emit only typed fields. Never pass request, path, headers, panic or driver errors to the encoder.
func (l *Logger) Request(id Trace, status int, d time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	_ = json.NewEncoder(l.out).Encode(map[string]any{"trace": id.String(), "status": status, "duration_ms": d.Milliseconds()})
}
