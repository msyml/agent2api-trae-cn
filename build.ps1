# build.ps1 — package the plugin for the ways Agent2API can actually install it.
#
# This is a SCRIPT plugin (package.json + .mjs, loaded by the host's Bun
# runtime). Agent2API's Web panel has no "upload a local file" path for script
# plugins at all. The「插件」page's zip drop is for WASM / native packs
# (pack.json + *.wasm or bin/*.exe, ed25519-signed) and rejects a script plugin
# with "插件包文件不完整、超限或存在路径歧义" — no zip fix changes that. The
# script-plugin install dialog only takes a SOURCE IDENTIFIER:
#
#     @scope/plugin  |  https://github.com/owner/repo  |  magpie:name
#
# (The「请选择提供商插件目录或 npm tgz 包」path exists only for the Desktop
# shell's native file picker; it is not reachable from the Web panel.)
#
# So this script produces:
#
#   1. .zip — sources, install.ps1, tests and a README. install.ps1 writes
#      ~/.agent2api/script-plugins/registry.json directly and never touches the
#      UI or any validator. This is the only path that works today with no
#      hosting. Built with .NET ZipArchive rather than Compress-Archive: Windows
#      PowerShell 5.1's Compress-Archive writes backslashes in local file
#      headers but forward slashes in the central directory.
#
#   2. .tgz — `npm pack` output, kept for the GitHub/npm install paths: push
#      this repo to GitHub and enter its URL in the script-plugin dialog, or
#      publish the tgz to npm. Not uploadable through any panel page.
#
# Usage: powershell -ExecutionPolicy Bypass -File build.ps1
# Requires: npm on PATH for the tgz (skipped with -NoTgz; node not otherwise needed).

[CmdletBinding()]
param(
  [string]$OutDir,
  # Skip the npm tgz (for machines without npm; the zip is self-sufficient).
  [switch]$NoTgz
)

$ErrorActionPreference = 'Stop'
# $PSScriptRoot is not populated inside a param() default on Windows
# PowerShell 5.1, so the script root is resolved here instead.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $OutDir) { $OutDir = Join-Path $root 'dist' }
$version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
$name = "trae-cn-ide-$version"
$staging = Join-Path $env:TEMP $name

Write-Host "打包 $name ..."

if (Test-Path $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
New-Item -ItemType Directory -Force -Path $staging | Out-Null

# The repo root IS the package (package.json + the .mjs modules beside it):
# that is what the GitHub / npm installers expect, so the zip mirrors it.
# install.ps1 sits beside package.json and finds it without descending.
$pkgFiles = @('package.json', 'index.mjs', 'routing.mjs', 'stream.mjs', 'trae.mjs', 'version.mjs')
foreach ($f in $pkgFiles) { Copy-Item -LiteralPath (Join-Path $root $f) -Destination (Join-Path $staging $f) -Force }
Copy-Item -LiteralPath (Join-Path $root 'install.ps1') -Destination $staging
if (Test-Path (Join-Path $root 'test')) {
  # Scratch files (test/_*.cjs, editor droppings) never ship.
  Get-ChildItem -LiteralPath (Join-Path $root 'test') -File |
    Where-Object { $_.Name -notlike '_*' } |
    ForEach-Object {
      $dest = Join-Path $staging ('test\' + $_.Name)
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
      Copy-Item -LiteralPath $_.FullName -Destination $dest -Force
    }
}

# A short install note at the zip root, because whoever unzips this reads that
# file first, not README.md (the package's own README is deliberately NOT
# shipped at the root so there is one README, not two).
$note = @'
# Trae CN 提供商插件（版本自适应）

这是一个 **script 插件**（`package.json` + `.mjs`，由 Agent2API 自带的 Bun 运行时加载），
**不是** wasm / 原生插件包。

## ⚠️ 不要把这个 zip 拖进「插件」页

「插件」页的 zip 上传只认 `pack.json` + `.wasm`（或 `bin/*.exe`）的二进制包，
脚本插件拖进去会报 **「插件包文件不完整、超限或存在路径歧义」**——这是入口用错了，包本身没问题。

## 装：解压后跑脚本（现在就能用）

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

脚本直接写 `~/.agent2api/script-plugins/registry.json`，不经过 UI，也不经过任何校验器。
装完**重启 Agent2API**。在「插件」页应看到 **Trae CN · 版本自适应**；
添加账号时选它，登录方式有三种：个人版浏览器授权、企业版控制台授权、粘贴凭据 JSON。

## 装：从 GitHub / npm（适合以后「更新」也走 UI）

脚本插件的安装框只接受**来源标识**：`npm 包名`、`https://github.com/owner/repo` 或 `magpie:包名`。
把这个仓库推上 GitHub 后，在安装框填仓库地址即可，以后更新也在同一处点。

## 卸载

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall
```

## 它解决什么

现有 Trae 插件把客户端版本号写死（`0.1.69` / `3.3.65`）。Trae 用版本号决定两件事：
下发给你的模型目录，以及是否回 `20125`（`版本过低` / `Version Outdated`）。
后者在 Trae 客户端里属于**强制登出码**，所以表现为「能登录、登录后报版本过低」。

本插件启动时读本机 Trae CN 的 `product.json`，用真实版本号出站；
找不到安装才退回内置值，并在日志里写明来源。

## 要求

- Windows 或 macOS，Agent2API 已装好并至少运行过一次（要有 `~/.agent2api`）
- 本机装了 Trae CN（推荐；没装也能用，但版本号退回内置值）
- 不需要 Node.js 单独安装：Agent2API 自带运行时

## 自检

```bash
node test/translate.mjs   # 29 项离线断言
node test/host.mjs        # 12 项宿主加载断言
node test/live.mjs        # 7 项真实上游断言（需要本机已登录的 Trae 账号）
```

## 边界

只做 CN 版。企业版的用量页（席位池 / 人民币计费）没有实现，
`usage` 读的是个人版积分页。详见 `README.md`。
'@
[IO.File]::WriteAllText((Join-Path $staging 'README.md'), $note, (New-Object Text.UTF8Encoding($false)))

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$zip = Join-Path $OutDir "$name.zip"
if (Test-Path $zip) { Remove-Item -LiteralPath $zip -Force }

# NOT Compress-Archive. Windows PowerShell 5.1's Compress-Archive writes the
# local file headers with backslashes ("src\index.mjs") while the central
# directory uses forward slashes ("src/index.mjs"). Any reader that compares
# the two sees a different path for the same entry; Agent2API's plugin zip
# validator (provenance/zip_layout.rs) rejects that with
#   "插件ZIP存在重复、路径歧义或不一致的目录信息"
# A hand install via install.ps1 never opens the zip, so this only shows up
# when the zip is uploaded through the Agent2API plugin page on another device.
# .NET's ZipArchive writes both headers with the same forward-slash name on
# every PowerShell version, and the entries are sorted so builds are stable.
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$zipStream = [IO.File]::Open($zip, [IO.FileMode]::CreateNew)
try {
  $archive = [IO.Compression.ZipArchive]::new($zipStream, [IO.Compression.ZipArchiveMode]::Create, $false)
  try {
    # Only files; directory entries are implied and some validators treat an
    # explicit "src/" entry that disagrees with "src/a" as inconsistent.
    $files = Get-ChildItem -LiteralPath $staging -Recurse -File |
      Sort-Object { $_.FullName.Substring($staging.Length + 1).Replace('\', '/') }
    foreach ($file in $files) {
      $entryName = $file.FullName.Substring($staging.Length + 1).Replace('\', '/')
      $entry = $archive.CreateEntry($entryName, [IO.Compression.CompressionLevel]::Optimal)
      # Keep each source file's own mtime (zip stores it at 2-second
      # resolution, UTC). .NET would otherwise stamp "now", which makes
      # two builds of identical sources differ byte-for-byte.
      $entry.LastWriteTime = [DateTimeOffset]::new($file.LastWriteTimeUtc).UtcDateTime
      $es = $entry.Open()
      try {
        $bytes = [IO.File]::ReadAllBytes($file.FullName)
        $es.Write($bytes, 0, $bytes.Length)
      } finally { $es.Dispose() }
    }
  } finally { $archive.Dispose() }
} finally { $zipStream.Dispose() }

# Self-check: the zip must survive a strict reader. Fail the build here rather
# than on the other device. Pure PowerShell byte parsing so the build has no
# dependency on node being on PATH.
$bytes = [IO.File]::ReadAllBytes($zip)
function U16([byte[]]$b, [int]$o) { return [BitConverter]::ToUInt16($b, $o) }
function U32([byte[]]$b, [int]$o) { return [BitConverter]::ToUInt32($b, $o) }
function Str([byte[]]$b, [int]$o, [int]$n) { return [Text.Encoding]::UTF8.GetString($b, $o, $n) }

$eocd = -1
for ($i = $bytes.Length - 22; $i -ge 0; $i--) {
  if ((U32 $bytes $i) -eq 0x06054b50) { $eocd = $i; break }
}
if ($eocd -lt 0) { throw "zip 自检失败：找不到 EOCD" }
$total = U16 $bytes ($eocd + 10)
$cdOff = [int](U32 $bytes ($eocd + 16))
$problems = New-Object System.Collections.Generic.List[string]
$seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
$off = $cdOff
for ($n = 0; $n -lt $total; $n++) {
  if ((U32 $bytes $off) -ne 0x02014b50) { $problems.Add("central header signature bad @ $off"); break }
  $nlen = U16 $bytes ($off + 28); $elen = U16 $bytes ($off + 30); $clen = U16 $bytes ($off + 32)
  $lho = [int](U32 $bytes ($off + 42))
  $cname = Str $bytes ($off + 46) $nlen
  if ((U32 $bytes $lho) -ne 0x04034b50) { $problems.Add("local header signature bad @ $lho for $cname") }
  else {
    $lnlen = U16 $bytes ($lho + 26)
    $lname = Str $bytes ($lho + 30) $lnlen
    if ($lname -cne $cname) { $problems.Add("local/central name differ: '$lname' vs '$cname'") }
  }
  if ($cname.Contains('\')) { $problems.Add("backslash in entry name: $cname") }
  if ($cname.EndsWith('/')) { $problems.Add("explicit directory entry: $cname") }
  if ($cname -split '/' -contains '..') { $problems.Add("parent traversal: $cname") }
  if (-not $seen.Add($cname)) { $problems.Add("duplicate entry (case-insensitive): $cname") }
  $off += 46 + $nlen + $elen + $clen
}
if ($problems.Count) {
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
  throw ("生成的 zip 未通过一致性自检，已删除：`n  " + ($problems -join "`n  "))
}
Write-Host "自检 : $total 个条目，本地头与中央目录名称一致，无重复、无反斜杠、无显式目录项"

# ---- 2. npm tgz: for the GitHub / npm install paths --------------------------
# `npm pack` reads package.json "files" and emits package/<file> entries with
# no directory entries and forward slashes everywhere. The host fetches exactly
# this shape from registry.npmjs.org (and an equivalent tar.gz from codeload
# for GitHub sources), so keeping the tarball here lets the same build be
# `npm publish`ed or verified against what the host will download.
$tgz = $null
if (-not $NoTgz) {
$npm = Get-Command npm -ErrorAction SilentlyContinue
if (-not $npm) {
  Write-Warning "找不到 npm，跳过 tgz（zip 已生成，解压跑 install.ps1 不需要它）。装 Node.js 后重跑可补上。"
}
}
if (-not $NoTgz -and $npm) {
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
Get-ChildItem -LiteralPath $OutDir -Filter 'agent2api-trae-cn-*.tgz' -ErrorAction SilentlyContinue |
  Remove-Item -Force
# npm writes its "npm notice" progress lines to stderr; under
# ErrorActionPreference=Stop PowerShell 5.1 turns any stderr line into a
# terminating NativeCommandError. Temporarily relax and merge the streams so
# the exit code and output are the only signals.
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$packOut = & $npm.Source pack $root --pack-destination $OutDir 2>&1 | ForEach-Object { "$_" }
$packExit = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($packExit -ne 0) { throw "npm pack 失败：`n$($packOut | Out-String)" }
# npm names the tarball <name>-<version>.tgz from package.json; use that
# deterministic name rather than parsing npm's notice output.
$pkgName = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).name
$tgz = Join-Path $OutDir "$pkgName-$version.tgz"
if (-not (Test-Path -LiteralPath $tgz)) { throw "npm pack 没有产出 $tgz：`n$($packOut | Out-String)" }

# tgz self-check: every entry must sit under package/, be a file, use forward
# slashes, and package.json must be at the root. Uses a hand-rolled minimal tar
# reader so it works on Windows PowerShell 5.1 (.NET Framework has no
# System.Formats.Tar).
$tgzProblems = New-Object System.Collections.Generic.List[string]
try {
  $fs = [IO.File]::OpenRead($tgz)
  try {
    $gz = [IO.Compression.GZipStream]::new($fs, [IO.Compression.CompressionMode]::Decompress)
    try {
      # Minimal tar reader: 512-byte headers, name at 0..99, typeflag at 156,
      # size octal at 124..135, prefix at 345..500 (ustar). Good enough to list.
      $tarBytes = New-Object IO.MemoryStream
      $gz.CopyTo($tarBytes)
      $tb = $tarBytes.ToArray()
      $pos = 0; $names = @()
      while ($pos + 512 -le $tb.Length) {
        if ($tb[$pos] -eq 0) { break }
        $name = [Text.Encoding]::ASCII.GetString($tb, $pos, 100).TrimEnd([char]0)
        $prefix = [Text.Encoding]::ASCII.GetString($tb, $pos + 345, 155).TrimEnd([char]0)
        if ($prefix) { $name = "$prefix/$name" }
        $type = [char]$tb[$pos + 156]
        $sizeStr = [Text.Encoding]::ASCII.GetString($tb, $pos + 124, 12).TrimEnd([char]0).Trim()
        $size = if ($sizeStr) { [Convert]::ToInt64($sizeStr, 8) } else { 0 }
        $names += $name
        if ($type -eq '5') { $tgzProblems.Add("explicit directory entry: $name") }
        if ($type -ne '0' -and $type -ne [char]0) { $tgzProblems.Add("non-regular tar entry (type '$type'): $name") }
        if ($name.Contains('\')) { $tgzProblems.Add("backslash in name: $name") }
        if (-not $name.StartsWith('package/')) { $tgzProblems.Add("entry outside package/: $name") }
        $pos += 512 + ([math]::Ceiling($size / 512) * 512)
      }
      if ($names -notcontains 'package/package.json') { $tgzProblems.Add('package/package.json missing') }
      if ($names -notcontains 'package/index.mjs') { $tgzProblems.Add('package/index.mjs (main) missing') }
      $tgzEntries = $names.Count
    } finally { $gz.Dispose() }
  } finally { $fs.Dispose() }
} catch {
  $tgzProblems.Add("tar 解析失败：$($_.Exception.Message)")
}
if ($tgzProblems.Count) {
  Remove-Item -LiteralPath $tgz -Force -ErrorAction SilentlyContinue
  throw ("生成的 tgz 未通过自检，已删除：`n  " + ($tgzProblems -join "`n  "))
}
Write-Host "自检 : tgz $tgzEntries 个条目，全部位于 package/ 下，无目录项，含 package.json 与 index.mjs"
} # end tgz

$hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
$size = (Get-Item -LiteralPath $zip).Length

Remove-Item -LiteralPath $staging -Recurse -Force

Write-Host ""
Write-Host "产物 (解压后跑 install.ps1) : $zip"
Write-Host "   大小 : $([math]::Round($size / 1KB, 1)) KB"
Write-Host "   SHA256: $hash"
if ($tgz) {
  $tgzHash = (Get-FileHash -LiteralPath $tgz -Algorithm SHA256).Hash
  $tgzSize = (Get-Item -LiteralPath $tgz).Length
  Write-Host ""
  Write-Host "产物 (GitHub / npm 安装源)   : $tgz"
  Write-Host "   大小 : $([math]::Round($tgzSize / 1KB, 1)) KB"
  Write-Host "   SHA256: $tgzHash"
}
Write-Host ""
Write-Host "对方现在就能装：给 zip，解压后运行 install.ps1，重启 Agent2API。"
Write-Host "不要把 zip 拖进「插件」页——那是 wasm/原生二进制包的入口，会报「插件包文件不完整」。"
Write-Host "想让对方在 UI 里装：把仓库推上 GitHub，脚本插件安装框填仓库地址。"
