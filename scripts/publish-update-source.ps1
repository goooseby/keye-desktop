$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Push-Location $root
try {
    $release = node scripts/dev/verify-release.mjs | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $release.version -notmatch '^\d+\.\d+\.\d+$') { throw '本地签名或清单校验失败。' }
    $version = $release.version
    $source = '.build/cargo/release/bundle/nsis/website-latest.json'
    $hostName = 'root@8.138.204.47'
    $directory = '/var/www/keye/downloads/windows'
    $current = ssh -o BatchMode=yes $hostName "if test -f $directory/latest.json; then cat $directory/latest.json; fi"
    if ($LASTEXITCODE -ne 0) { throw '无法确认官网现有版本。' }
    if ($current -and [version]($current | ConvertFrom-Json).version -gt [version]$version) {
        throw '官网已有更高版本，已取消发布。'
    }
    $remote = "$directory/v$version/Keye_${version}_x64-setup.exe"
    $hash = ssh -o BatchMode=yes $hostName "sha256sum $remote"
    if ($LASTEXITCODE -ne 0 -or ($hash -split '\s+')[0] -ne $release.sha256) {
        throw '官网安装包缺失或与本地签名包不一致。'
    }
    $temporary = "$directory/.latest-$([guid]::NewGuid().ToString('N')).json"
    scp -q -o BatchMode=yes $source "${hostName}:$temporary"
    if ($LASTEXITCODE -ne 0) { throw '清单上传失败。' }
    ssh -o BatchMode=yes $hostName "chmod 644 $temporary && mv -f $temporary $directory/latest.json"
    if ($LASTEXITCODE -ne 0) { throw '清单替换失败。' }
    $response = Invoke-WebRequest "https://keye.kovra.top/downloads/windows/latest.json?v=$version" -TimeoutSec 15
    if ($response.Content -cne (Get-Content -Raw -Encoding utf8 $source)) { throw '线上清单校验失败。' }
    Write-Host "官网更新源已验证 v$version"
} finally {
    Pop-Location
}
