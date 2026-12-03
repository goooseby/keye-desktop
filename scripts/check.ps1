param([switch]$Desktop)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'env.ps1')
Set-Location -LiteralPath $script:KeyeProjectRoot
npm run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm test
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    throw 'The project-local Rust toolchain is missing. See docs/DEVELOPMENT.md.'
}
cargo check --manifest-path src-tauri/Cargo.toml --locked
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
cargo test --manifest-path src-tauri/Cargo.toml --locked --lib
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($Desktop) {
    & (Join-Path $PSScriptRoot 'dev/test-workbench-live.ps1') -CloseOnly
}
