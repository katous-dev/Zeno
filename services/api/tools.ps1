$ErrorActionPreference = "Stop"
if ((sqlc version) -ne "v1.32.0") { throw "Expected sqlc v1.32.0" }
sqlc generate -f (Join-Path $PSScriptRoot "sqlc.yaml")
exit $LASTEXITCODE
