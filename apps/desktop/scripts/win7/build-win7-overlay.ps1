# Builds the Windows 7 runtime overlay that deepseek-harness's prepare-dsh.ts applies when
# DSH_WIN7_RUNTIME_OVERLAY points at it (apps/desktop/scripts/runtime-overlay.ts).
#
# Originals come from -Reference, a node_modules tree with the same dependency versions the
# packaged runtime installs (default: out\host-web\node_modules, an npm install of
# @deepseek-ai/dsh@0.2.0-rc.2). Each replacement records the original's SHA-256, so packaging
# fails loudly if it installs a different version.
#
# Entries (paths relative to the packaged runtime root):
#   @vscode/ripgrep-win32-x64/bin/rg.exe              <- out\rg-15.0.0-win7-x64.exe (scripts\build-ripgrep.ps1)
#   @img/sharp-win32-x64/lib/libvips-42.dll           <- imports renamed to dshw7.dll; + dshw7.dll
#   @deepseek-ai/libreoffice-kit-win32-x64/bin/dsoffice.exe <- kernel32/user32/bcrypt imports and the API set
#                                                        names Windows 7 lacks renamed to dshlo.dll; + dshlo.dll
#   @deepseek-ai/libreoffice-kit/lib/{index,cli}.js   <- read-only-aware rm (shim\libreoffice-kit-rm.js)
#   sherpa-onnx-win-x64/onnxruntime.dll               <- kernel32/dxgi/api-ms-win-core-path imports renamed to dsho.dll; + dsho.dll
#   @dsh-win7/pty-winpty/                             <- out\pty-winpty (scripts\build-pty-winpty.ps1)
#
# The manifest's "pins" records the -Reference versions of ripgrep, sharp, LibreOffice Kit and sherpa-onnx (and
# their win32-x64 packages); prepare-dsh.ts adds them to the runtime project's pnpm overrides, so packaging
# installs exactly the versions these files were made from and tested with.
param(
  [string] $Reference = (Join-Path (Split-Path (Split-Path (Split-Path $PSScriptRoot))) 'packages\bundle\web-app\node_modules'),
  [string] $Artifacts = (Join-Path (Split-Path (Split-Path (Split-Path $PSScriptRoot))) 'apps\desktop\.desktop-build\win7-artifacts'),
  [string] $Out = (Join-Path (Split-Path (Split-Path (Split-Path $PSScriptRoot))) 'apps\desktop\.desktop-build\win7-overlay')
  ,
  # The reference tree only supplies the binaries to patch; when its versions differ from the
  # ones the runtime installs, `replaces` would fail the runtime's own digest check, so this
  # switch records the entries without a digest (the overlay still overwrites by path).
  [switch] $SkipReplaces
)
$ErrorActionPreference = 'Stop'
$root = Split-Path (Split-Path (Split-Path $PSScriptRoot))
$scripts = $PSScriptRoot
$files = Join-Path $Out 'files'
if (Test-Path $Out) { Remove-Item -LiteralPath $Out -Recurse -Force }
New-Item -ItemType Directory -Force $files | Out-Null
$entries = [System.Collections.Generic.List[object]]::new()

function Sha256([string] $path) { (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLower() }
function Reference([string] $relative) {
  $path = Join-Path $Reference $relative
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "reference file missing: $path" }
  $path
}
function Add-Entry([string] $path, [string] $source, [string] $replaces) {
  $entry = [ordered]@{ path = "node_modules/$path"; source = $source.Replace('\', '/') }
  if ($SkipReplaces) {
    # `replaces: null` tells the runtime to overwrite by path. Omitting the key instead would
    # mean "this is a new path", which collides with the file the runtime already installed.
    $entry.replaces = $null
  } elseif ($replaces) {
    $entry.replaces = $replaces
  }
  $entries.Add($entry)
}
function Stage([string] $from, [string] $name) {
  $target = Join-Path $files $name
  New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
  Copy-Item -LiteralPath $from $target -Recurse -Force
  "files/$($name.Replace('\', '/'))"
}

# ripgrep
$rg = Reference '@vscode\ripgrep-win32-x64\bin\rg.exe'
Add-Entry '@vscode/ripgrep-win32-x64/bin/rg.exe' (Stage (Join-Path $Artifacts 'rg-15.0.0-win7-x64.exe') 'ripgrep\rg.exe') (Sha256 $rg)

# sharp: libvips-42.dll + dshw7.dll
if (-not (Test-Path (Join-Path $Artifacts 'shim\dshw7.dll'))) {
  cmd /c "`"$scripts\build-shim.cmd`" dshw7 `"$scripts\shim\dshw7.def`" `"$Artifacts\shim`"" | Out-Host
  if ($LASTEXITCODE -ne 0) { throw 'dshw7 build failed' }
}
$vips = Reference '@img\sharp-win32-x64\lib\libvips-42.dll'
New-Item -ItemType Directory -Force (Join-Path $files 'sharp') | Out-Null
& "$scripts\patch-imports.ps1" -File $vips -Out (Join-Path $files 'sharp\libvips-42.dll') -Rename @{ 'api-ms-win-core-synch-l1-2-0.dll' = 'dshw7.dll'; 'bcryptprimitives.dll' = 'dshw7.dll' } | Out-Host
Add-Entry '@img/sharp-win32-x64/lib/libvips-42.dll' 'files/sharp/libvips-42.dll' (Sha256 $vips)
Add-Entry '@img/sharp-win32-x64/lib/dshw7.dll' (Stage (Join-Path $Artifacts 'shim\dshw7.dll') 'sharp\dshw7.dll') $null

# LibreOffice Kit engine: dsoffice.exe (libreoffice-kit.exe before Kit 0.2) + dshlo.dll (forwarders generated
# from this exe's imports). The API set names exist from Windows 8 on; their functions live in these DLLs on 7.
# The reference build may predate Kit 0.2, where the engine was still called
# libreoffice-kit.exe; skip the Kit half instead of failing the whole overlay.
if (Test-Path (Join-Path $Reference '@deepseek-ai\libreoffice-kit-win32-x64\bin\dsoffice.exe')) {
  $kitExe = Reference '@deepseek-ai\libreoffice-kit-win32-x64\bin\dsoffice.exe'
  $kitImports = Join-Path $Out 'dsoffice-imports.tsv'
  $kitApiSets = [ordered]@{
    'api-ms-win-core-version-l1-1-0.dll' = 'version'
    'api-ms-win-core-version-l1-1-1.dll' = 'version'
    'api-ms-win-mm-time-l1-1-0.dll' = 'winmm'
    'api-ms-win-core-string-l2-1-0.dll' = 'user32'
    'api-ms-win-core-handle-l1-1-0.dll' = 'kernel32'
    'api-ms-win-shcore-path-l1-1-0.dll' = 'shlwapi'
  }
  # Ordinal-only imports from those API sets, named after the Windows SDK's OneCore_apiset.lib records.
  $kitOrdinals = @{ 'api-ms-win-shcore-path-l1-1-0.dll#170' = 'PathIsNetworkPathW' }
  & "$scripts\dump-imports.ps1" -Exe $kitExe -OutTsv $kitImports | Out-Host
  & "$scripts\gen-forward-def.ps1" -Tsv $kitImports -Library dshlo -Dlls (@('kernel32.dll', 'user32.dll', 'bcrypt.dll') + $kitApiSets.Keys) -Implemented @{
    GetCurrentPackageFullName = 'DshGetCurrentPackageFullName'
    GetSystemTimePreciseAsFileTime = 'DshGetSystemTimePreciseAsFileTime'
    SetThreadDpiAwarenessContext = 'DshSetThreadDpiAwarenessContext'
    BCryptKeyDerivation = 'DshBCryptKeyDerivation'
    CompareObjectHandles = 'DshCompareObjectHandles'
  } -ForwardTo $kitApiSets -Ordinals $kitOrdinals -Out (Join-Path $Artifacts 'shim\dshlo.def') | Out-Host
  if (-not (Test-Path (Join-Path $Artifacts 'shim\dshlo.dll'))) {
    cmd /c "`"$scripts\build-shim.cmd`" dshlo `"$Artifacts\shim\dshlo.def`" `"$Artifacts\shim`"" | Out-Host
  }
  if ($LASTEXITCODE -ne 0) { throw 'dshlo build failed' }
  New-Item -ItemType Directory -Force (Join-Path $files 'libreoffice-kit') | Out-Null
  $kitRename = @{ 'kernel32.dll' = 'dshlo.dll'; 'user32.dll' = 'dshlo.dll'; 'bcrypt.dll' = 'dshlo.dll' }
  foreach ($dll in $kitApiSets.Keys) { $kitRename[$dll] = 'dshlo.dll' }
  & "$scripts\patch-imports.ps1" -File $kitExe -Out (Join-Path $files 'libreoffice-kit\dsoffice.exe') -Rename $kitRename | Out-Host
  Add-Entry '@deepseek-ai/libreoffice-kit-win32-x64/bin/dsoffice.exe' 'files/libreoffice-kit/dsoffice.exe' (Sha256 $kitExe)
  Add-Entry '@deepseek-ai/libreoffice-kit-win32-x64/bin/dshlo.dll' (Stage (Join-Path $Artifacts 'shim\dshlo.dll') 'libreoffice-kit\dshlo.dll') $null
} else {
  Write-Warning 'the reference tree has no dsoffice.exe; skipping the LibreOffice Kit overlay'
}

# LibreOffice Kit JavaScript: rm that clears read-only attributes on Windows
$anchor = 'import { copyFile, lstat, mkdir, mkdtemp, open, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";'
$replacement = $anchor.Replace(' rm,', ' rm as fsRm,') + "`n" + ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'shim\libreoffice-kit-rm.js')) -replace "`r`n", "`n").TrimEnd()
New-Item -ItemType Directory -Force (Join-Path $files 'libreoffice-kit-lib') | Out-Null
foreach ($name in 'index.js', 'cli.js') {
  $original = Reference "@deepseek-ai\libreoffice-kit\lib\$name"
  $text = [IO.File]::ReadAllText($original)
  if (([regex]::Matches($text, [regex]::Escape($anchor))).Count -ne 1) {
    # A reference build whose Kit already handles read-only files needs no rewrite.
    Write-Warning "$original already carries a usable rm; leaving it alone"
    continue
  }
  [IO.File]::WriteAllText((Join-Path $files "libreoffice-kit-lib\$name"), $text.Replace($anchor, $replacement), [Text.UTF8Encoding]::new($false))
  Add-Entry "@deepseek-ai/libreoffice-kit/lib/$name" "files/libreoffice-kit-lib/$name" (Sha256 $original)
}

# Voice input: ONNX Runtime (sherpa-onnx-win-x64) + dsho.dll (forwarders generated from this DLL's imports)
# Voice input is optional; a reference tree without sherpa just skips this half.
if (Test-Path (Join-Path $Reference 'sherpa-onnx-win-x64\onnxruntime.dll')) {
  $ort = Reference 'sherpa-onnx-win-x64\onnxruntime.dll'
  $ortImports = Join-Path $Out 'onnxruntime-imports.tsv'
  & "$scripts\dump-imports.ps1" -Exe $ort -OutTsv $ortImports | Out-Host
  & "$scripts\gen-forward-def.ps1" -Tsv $ortImports -Library dsho -Dlls kernel32.dll, dxgi.dll, api-ms-win-core-path-l1-1-0.dll -Implemented @{
    CreateFile2 = 'DshCreateFile2'
    GetSystemTimePreciseAsFileTime = 'DshGetSystemTimePreciseAsFileTime'
    GetProcessMitigationPolicy = 'DshGetProcessMitigationPolicy'
    CreateDXGIFactory2 = 'DshCreateDXGIFactory2'
    PathCchRemoveBackslash = 'DshPathCchRemoveBackslash'
    PathCchRemoveFileSpec = 'DshPathCchRemoveFileSpec'
  } -Out (Join-Path $Artifacts 'shim\dsho.def') | Out-Host
  if (-not (Test-Path (Join-Path $Artifacts 'shim\dsho.dll'))) {
    cmd /c "`"$scripts\build-shim.cmd`" dsho `"$Artifacts\shim\dsho.def`" `"$Artifacts\shim`"" | Out-Host
  }
  if ($LASTEXITCODE -ne 0) { throw 'dsho build failed' }
  New-Item -ItemType Directory -Force (Join-Path $files 'sherpa-onnx') | Out-Null
  & "$scripts\patch-imports.ps1" -File $ort -Out (Join-Path $files 'sherpa-onnx\onnxruntime.dll') -Rename @{ 'kernel32.dll' = 'dsho.dll'; 'dxgi.dll' = 'dsho.dll'; 'api-ms-win-core-path-l1-1-0.dll' = 'dsho.dll' } | Out-Host
  Add-Entry 'sherpa-onnx-win-x64/onnxruntime.dll' 'files/sherpa-onnx/onnxruntime.dll' (Sha256 $ort)
  Add-Entry 'sherpa-onnx-win-x64/dsho.dll' (Stage (Join-Path $Artifacts 'shim\dsho.dll') 'sherpa-onnx\dsho.dll') $null
} else {
  Write-Warning 'the reference tree has no sherpa-onnx-win-x64; skipping voice input'
}

# winpty terminal backend
if (-not (Test-Path (Join-Path $Artifacts 'pty-winpty'))) {
  & "$scripts\build-pty-winpty.ps1" | Out-Null
}
Add-Entry '@dsh-win7/pty-winpty' (Stage (Join-Path $Artifacts 'pty-winpty') 'pty-winpty') $null

$pins = [ordered]@{}
foreach ($name in '@vscode/ripgrep', '@vscode/ripgrep-win32-x64', 'sharp', '@img/sharp-win32-x64', '@deepseek-ai/libreoffice-kit', '@deepseek-ai/libreoffice-kit-win32-x64', 'sherpa-onnx-node', 'sherpa-onnx-win-x64') {
  $pins[$name] = ([IO.File]::ReadAllText((Reference "$($name.Replace('/', '\'))\package.json")) | ConvertFrom-Json).version
}

# MFPlat.dll: Windows 7 has no MFCreateDXGIDeviceManager, and Chromium writes through the null
# pointer the delay loader hands back. The shim forwards the other 156 exports to MFPlat_orig.dll
# and answers that one call with a shell object.
#
# MFPlat_orig.dll is deliberately NOT taken from this machine: it is the build runner's own
# mfplat.dll (Windows Server 2022/2025), it imports API Windows 7 does not have, and a loader that
# cannot resolve it fails the whole shim — which puts the null pointer right back. The Host copies
# the target system's own System32\mfplat.dll into place on startup instead
# (apps/desktop/src/win7-mfplat.ts), so the forwarded exports are the ones Windows 7 shipped.
$mfplat = Join-Path $Out 'mfplat'
New-Item -ItemType Directory -Force $mfplat | Out-Null
cmd /c "`"$scripts\build-mfplat.cmd`" `"$mfplat`"" | Out-Host
if (-not (Test-Path (Join-Path $mfplat 'MFPlat.dll'))) { throw 'MFPlat.dll build failed' }

$manifest = [ordered]@{ schemaVersion = 1; pins = $pins; entries = $entries }
[IO.File]::WriteAllText((Join-Path $Out 'manifest.json'), ($manifest | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
"overlay: $Out ($($entries.Count) entries)"
$pins.GetEnumerator() | ForEach-Object { "  pin {0}@{1}" -f $_.Key, $_.Value }
$entries | ForEach-Object { "  {0}{1}" -f $_.path, $(if ($_.replaces) { "  (replaces $($_.replaces.Substring(0, 12)))" } else { '  (new)' }) }
