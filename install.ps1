# install.ps1 — put the Trae CN plugin into this machine's Agent2API.
#
# Agent2API loads script plugins from %USERPROFILE%\.agent2api\script-plugins.
# Each package lives under packages\<id>\<revision>\ and is registered in
# registry.json. This script does exactly that and nothing else: it does not
# touch the wasm plugin, the built-in providers, or any account.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File install.ps1
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall

[CmdletBinding()]
param(
  [switch]$Uninstall,
  [string]$PackageId = 'script-trae-cn',
  [string]$DataRoot = (Join-Path $env:USERPROFILE '.agent2api\script-plugins')
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$registryPath = Join-Path $DataRoot 'registry.json'

if (-not (Test-Path $DataRoot)) {
  throw "找不到 Agent2API 的脚本插件目录：$DataRoot（先运行一次 Agent2API 让它建好目录）"
}

# registry.json is the host's own bookkeeping. Back it up before writing:
# a malformed registry makes every script plugin fail to load, which looks
# like "all providers broke" rather than like an install problem.
function Read-Registry {
  if (-not (Test-Path $registryPath)) {
    return [pscustomobject]@{ packages = @(); identities = [pscustomobject]@{} }
  }
  $raw = Get-Content -LiteralPath $registryPath -Raw -Encoding UTF8
  if (-not $raw.Trim()) {
    return [pscustomobject]@{ packages = @(); identities = [pscustomobject]@{} }
  }
  return $raw | ConvertFrom-Json
}

function Write-Registry($registry) {
  if (Test-Path $registryPath) {
    Copy-Item -LiteralPath $registryPath -Destination "$registryPath.bak-trae-cn" -Force
  }
  $json = $registry | ConvertTo-Json -Depth 32
  # UTF-8 without BOM: the host parses it with a strict JSON reader.
  [IO.File]::WriteAllText($registryPath, $json, (New-Object Text.UTF8Encoding($false)))
}

$registry = Read-Registry
$existing = @($registry.packages) | Where-Object { $_.id -eq $PackageId }

if ($Uninstall) {
  if (-not $existing) {
    Write-Host "未安装（registry 里没有 $PackageId），无需卸载。"
    return
  }
  $registry.packages = @(@($registry.packages) | Where-Object { $_.id -ne $PackageId })
  Write-Registry $registry
  $dir = Join-Path $DataRoot "packages\$PackageId"
  if (Test-Path $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
  Write-Host "已卸载 $PackageId。重启 Agent2API 生效。"
  return
}

# A revision directory name must be stable across reinstalls so the host's
# saved identity keeps pointing at the same package; the content hash changes
# whenever the code does, which is what the name records.
#
# Sources live at the repo root (package.json + the .mjs modules beside it),
# which is also the layout the GitHub / npm installers expect. A zip built by
# an older build.ps1 kept them under src/, so that layout is still accepted.
# README.md is optional (it ships to the install dir only when present).
$sourceDir = $here
if (-not (Test-Path (Join-Path $sourceDir 'package.json'))) { $sourceDir = Join-Path $here 'src' }

$sourceFiles = @('index.mjs', 'routing.mjs', 'trae.mjs', 'stream.mjs', 'version.mjs', 'package.json')
$missing = $sourceFiles | Where-Object { -not (Test-Path (Join-Path $sourceDir $_)) }
if ($missing) { throw "缺少文件（在 $sourceDir）：$($missing -join ', ')" }
$optionalFiles = @('README.md')

$hash = (Get-FileHash -LiteralPath (Join-Path $sourceDir 'index.mjs') -Algorithm SHA256).Hash.ToLower()
$hash += (Get-FileHash -LiteralPath (Join-Path $sourceDir 'routing.mjs') -Algorithm SHA256).Hash.ToLower()
$hash += (Get-FileHash -LiteralPath (Join-Path $sourceDir 'trae.mjs') -Algorithm SHA256).Hash.ToLower()
$hash += (Get-FileHash -LiteralPath (Join-Path $sourceDir 'stream.mjs') -Algorithm SHA256).Hash.ToLower()
$hash += (Get-FileHash -LiteralPath (Join-Path $sourceDir 'version.mjs') -Algorithm SHA256).Hash.ToLower()
$revision = (Get-FileHash -InputStream ([IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes($hash))) -Algorithm SHA256).Hash.ToLower().Substring(0, 24)

$target = Join-Path $DataRoot "packages\$PackageId\$revision"
New-Item -ItemType Directory -Force -Path $target | Out-Null
foreach ($file in ($sourceFiles + $optionalFiles)) {
  $from = Join-Path $sourceDir $file
  if (Test-Path $from) { Copy-Item -LiteralPath $from -Destination (Join-Path $target $file) -Force }
}

$manifest = Get-Content -LiteralPath (Join-Path $target 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json

$entry = [pscustomobject]@{
  id              = $PackageId
  name            = $manifest.name
  version         = $manifest.version
  source          = [pscustomobject]@{ kind = 'local'; path = $target }
  directory       = "$PackageId/$revision"
  enabled         = $true
  installedAt     = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  providers       = @('trae-cn-ide')
  disabledProviders = @()
  options         = [pscustomobject]@{}
  providerOptions = [pscustomobject]@{}
  providerAliases = [pscustomobject]@{ 'trae-cn-ide' = 'trae-cn-ide' }
  error           = $null
}

# Replace any previous registration of this package, keep everything else.
$others = @(@($registry.packages) | Where-Object { $_.id -ne $PackageId })
$registry.packages = @($others) + @($entry)
if (-not $registry.identities) { $registry.identities = [pscustomobject]@{} }
$registry.identities | Add-Member -NotePropertyName $PackageId -NotePropertyValue ([pscustomobject]@{ 'trae-cn-ide' = 'trae-cn-ide' }) -Force
Write-Registry $registry

# Old revisions of this package are dead weight once the registry points at the
# new one, but the host holds the path it started with until it restarts. The
# host resolves the package from `directory`, so a stale revision is only
# removed after the new one is registered.
$packageRoot = Join-Path $DataRoot "packages\$PackageId"
Get-ChildItem -LiteralPath $packageRoot -Directory |
  Where-Object { $_.Name -ne $revision } |
  ForEach-Object {
    try { Remove-Item -LiteralPath $_.FullName -Recurse -Force }
    catch { Write-Warning "旧版本目录未能删除（重启后再删即可）：$($_.FullName)" }
  }

Write-Host ""
Write-Host "已安装 Trae CN 插件："
Write-Host "  包 id     : $PackageId"
Write-Host "  版本      : $($manifest.version)"
Write-Host "  目录      : $target"
Write-Host "  provider  : trae-cn-ide"
Write-Host ""
Write-Host "下一步：重启 Agent2API，然后在「插件」页应看到 Trae CN；添加账号时选它。"
