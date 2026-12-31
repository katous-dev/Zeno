package auth

import (
	"context"
	"github.com/redis/go-redis/v9"
	"sync"
	"time"
)

type counter struct {
	until time.Time
	n     int
}
type Limiter struct {
	Redis   *redis.Client
	mu      sync.Mutex
	entries map[string]counter
}

var increment = redis.NewScript("local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n")

func (l *Limiter) allow(ctx context.Context, k string, limit, seconds int) bool {
	if l.Redis != nil {
		short, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
		defer cancel()
		n, e := increment.Run(short, l.Redis, []string{k}, seconds).Int()
		if e == nil {
			return n <= limit
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.entries == nil {
		l.entries = map[string]counter{}
	}
	now := time.Now()
	v, exists := l.entries[k]
	if !exists && len(l.entries) >= 8192 {
		for key, value := range l.entries {
			if now.After(value.until) {
				delete(l.entries, key)
			}
		}
		if len(l.entries) >= 8192 {
			return false
		}
	}
	if !now.Before(v.until) {
		v = counter{until: now.Add(time.Duration(seconds) * time.Second)}
	}
	v.n++
	l.entries[k] = v
	return v.n <= limit
}
func (l *Limiter) blocked(ctx context.Context, k string, max int) bool {
	if l.Redis != nil {
		short, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
		defer cancel()
		n, e := l.Redis.Get(short, k).Int()
		if e == nil && n >= max {
			return true
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	v := l.entries[k]
	return v.n >= max && time.Now().Before(v.until)
}
func (l *Limiter) reset(ctx context.Context, k string) {
	if l.Redis != nil {
		short, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
		defer cancel()
		l.Redis.Del(short, k)
	}
	l.mu.Lock()
	delete(l.entries, k)
	l.mu.Unlock()
}
