# Run in a separate pwsh process so all fixture credentials expire with the shell.
$ErrorActionPreference="Stop"
$PSNativeCommandUseErrorActionPreference=$true
Set-Location (Resolve-Path "$PSScriptRoot/../..")
$env:Path+=";$env:LOCALAPPDATA\ZenoTools;$env:LOCALAPPDATA\ZenoTools\go\bin"
$project="zenom1"+[guid]::NewGuid().ToString("N").Substring(0,10)
$env:M1_TEST_DB_PASSWORD=[guid]::NewGuid().ToString("N")
$env:M1_TEST_S3_PASSWORD=[guid]::NewGuid().ToString("N")
$env:M1_TEST_ADMIN_PASSWORD=[guid]::NewGuid().ToString("N")
$env:ZENO_E2E_GO="1"
$env:APP_ENV="test"
$env:APP_URL="http://localhost:3000"
$env:REQUEST_TIMEOUT="60s"
$env:API_INTERNAL_URL="http://127.0.0.1:4000"
$env:REDIS_URL="redis://127.0.0.1:16379"
$env:RUSTFS_INTERNAL_ENDPOINT="http://127.0.0.1:19000"
$env:RUSTFS_PUBLIC_ENDPOINT=$env:RUSTFS_INTERNAL_ENDPOINT
$env:RUSTFS_ACCESS_KEY="zenofixture"
$env:RUSTFS_SECRET_KEY=$env:M1_TEST_S3_PASSWORD
$env:RUSTFS_REGION="us-east-1"
$env:MEDIA_DERIVED_BUCKET="zeno-media-derived"
$env:CDN_PUBLIC_ENDPOINT="http://127.0.0.1:18080"
$env:SUPER_ADMIN_EMAIL="admin@rustfs.local"
$env:SUPER_ADMIN_NAME="Super Admin"
$env:SUPER_ADMIN_PASSWORD=$env:M1_TEST_ADMIN_PASSWORD
$env:MAIL_PROVIDER="smtp"
$env:MAIL_FROM="noreply@rustfs.local"
$env:SMTP_HOST="127.0.0.1"
$env:SMTP_PORT="11025"
$env:VIDEO_ENCODER="cpu"
$env:STORAGE_BUDGET_BYTES="268435456000"
$env:PG_MAX_CONNS="12"
$env:TRUSTED_PROXIES=""
$work=(New-Item -Type Directory -Path .agent/memory/work -Force).FullName
foreach($field in "POSTGRES_DATA_DIR","REDIS_DATA_DIR","RUSTFS_DATA_DIR","MEDIA_CACHE_HOST_DIR","MEDIA_SCRATCH_HOST_DIR"){
    $dir=New-Item -Type Directory -Path "$work/$project/$field" -Force
    Set-Item "Env:$field" $dir.FullName
}
$env:MEDIA_TMP_DIR=$env:MEDIA_SCRATCH_HOST_DIR
$env:MEDIA_CACHE_DIR=$env:MEDIA_CACHE_HOST_DIR
foreach($field in "JWT_ACCESS_SECRET","MEDIA_CDN_HMAC_SECRET","MEDIA_INTERNAL_WEBHOOK_SECRET","ENCRYPTION_MASTER_KEY","IAM_SIGNING_SECRET"){
    Set-Item "Env:$field" ([Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)))
}
$env:MIGRATOR_DATABASE_URL="postgres://postgres:$($env:M1_TEST_DB_PASSWORD)@127.0.0.1:15432/zeno_go?sslmode=disable"
$env:SEED_DATABASE_URL=$env:MIGRATOR_DATABASE_URL
$opsLogin=[guid]::NewGuid().ToString("N")
$login=[guid]::NewGuid().ToString("N")
$env:DATABASE_URL="postgres://fixture:${login}@127.0.0.1:15432/zeno_go?sslmode=disable"
$compose=@("compose","-p",$project,"-f","infra/docker-compose.m1-dev.yml")
$worker=$null
try {
    docker @compose up -d --wait --wait-timeout 75
    go -C services/api build -o "$work/zeno-api.exe" ./cmd/api
    go -C services/api run ./cmd/ops migrate
    go -C services/api run ./cmd/seed
    Get-Content services/api/db/roles.sql -Raw | docker @compose exec -T pg psql -U postgres -d zeno_go -v ON_ERROR_STOP=1
    "CREATE ROLE fixture LOGIN PASSWORD '$login' IN ROLE zeno_api,zeno_worker,zeno_gateway; CREATE ROLE opsfixture LOGIN PASSWORD '$opsLogin' IN ROLE zeno_ops;" | docker @compose exec -T pg psql -U postgres -d zeno_go -v ON_ERROR_STOP=1
    Remove-Item Env:MIGRATOR_DATABASE_URL,Env:SEED_DATABASE_URL,Env:SUPER_ADMIN_PASSWORD
    cargo build --manifest-path services/media/Cargo.toml --bin zeno-media
    $worker=Start-Process -FilePath services/media/target/debug/zeno-media.exe -ArgumentList "--mode","worker" -PassThru -WindowStyle Hidden -RedirectStandardOutput "$work/worker.log" -RedirectStandardError "$work/worker-error.log"
    pnpm test:e2e
    $env:OPS_DATABASE_URL="postgres://opsfixture:${opsLogin}@127.0.0.1:15432/zeno_go?sslmode=disable"
    go -C services/api run ./cmd/ops reconcile
} finally {
    if($worker -and !$worker.HasExited){Stop-Process -Id $worker.Id}
    docker @compose down -v
}
