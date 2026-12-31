# M1 · Baseline

NestJS, Rust media, web, shared và e2e cùng commit 95ddfc0a56a0b8e36787d945ec1cd438c3293332 trên prep/zeno-m1. Tài liệu chuẩn bị có snapshot refs/checkpoints/zeno-pre-m1. Windows, Docker Desktop, 31/12/2026.

- pnpm --filter @rustfs-cloud/shared test đạt 14/14.
- pnpm test:e2e trên NestJS lỗi cả hai ca. media-engine.spec.ts dòng 261 PUT trả non-2xx. mvp-acceptance.spec.ts dòng 204 còn ở /buckets. Chưa kết luận nguyên nhân. Không hạ tiêu chí Go.
- cargo test --manifest-path services/media/Cargo.toml đạt 31 test.
