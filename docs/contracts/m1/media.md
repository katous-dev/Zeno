# M1 · media

Callback POST /api/internal/media/jobs/:jobId/complete dùng x-zeno-internal-secret. Kiểm tra lease và output trước khi commit một lần.

HMAC SHA256 key ASCII fixture-only. UTF-8 không newline. Hai URL dùng base64url, webhook ký timestamp + dấu chấm + body nguyên bản.

- `s:1900000000:e30:demo:a/b.jpg` → `boAPiLtPfT_ararkVAEyOGoOlooX6b7fsYi2kplAWII`
- `vs:1900000000:00000000-0000-4000-8000-000000000001` → `iawJvKIiLf4tMBWuaQW0wjpFJdhMpwfqamy77zNtwRI`
- `1900000000.{"ok":true}` → `sha256=580fe2e841dff672f98424bbc3efb2491bf00efb7986c0ab2f51ced1a8124b5a`
