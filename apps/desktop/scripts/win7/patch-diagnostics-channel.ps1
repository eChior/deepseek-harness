<#
.SYNOPSIS
  Patches the Windows 7 Electron exe to survive the Node 24.20.0 diagnostics_channel crash.

.DESCRIPTION
  Node 24.20.0 (Electron 44.2.0) crashes with 0xC0000005 at exe+0x4AD3DF inside
  node::diagnostics_channel::Channel construction: it writes through a NULL BaseObjectPtr
  (mov rax,[rsi+0x48]; mov [rax+8],0; mov [rax],0). Upstream fixed the lifetime in Node
  24.21.0 (nodejs/node#65158, Channel::Get returns BaseObjectPtr), but no Win7 Electron
  carries 24.21.0. This detours the two writes through a code cave that skips them when the
  pointer is NULL, turning the hard crash into a no-op for the dead-channel case.

  The patch is byte-exact for the factfinding dsh-v0.2.0-rc.2-win7.1 exe (Electron 44.2.0).
  It verifies the original bytes before writing and refuses to patch a different binary.

.PARAMETER File
  Path to the Electron exe (the win7 lane copies it as electron.exe).
#>
param(
  [Parameter(Mandatory = $true)][string]$File
)
$ErrorActionPreference = 'Stop'

$bytes = [System.IO.File]::ReadAllBytes($File)

# Parse the PE section table to map RVA -> file offset.
$pe = [BitConverter]::ToInt32($bytes, 0x3C)
$nsec = [BitConverter]::ToUInt16($bytes, $pe + 6)
$optSize = [BitConverter]::ToUInt16($bytes, $pe + 20)
$sect = $pe + 24 + $optSize
function RvaToOff([int]$rva) {
  for ($i = 0; $i -lt $nsec; $i++) {
    $o = $sect + $i * 40
    $va = [BitConverter]::ToInt32($bytes, $o + 12)
    $vsz = [BitConverter]::ToInt32($bytes, $o + 8)
    $raw = [BitConverter]::ToInt32($bytes, $o + 20)
    if ($rva -ge $va -and $rva -lt ($va + $vsz)) { return $raw + ($rva - $va) }
  }
  throw "RVA $([Convert]::ToString($rva,16)) not in any section"
}

$crashOff = RvaToOff 0x4AD3DF   # mov qword ptr [rax+8], 0
$caveOff = RvaToOff 0x6C8924C   # 52-byte 0xCC padding cave in .text

# Verify the exact original bytes so a different exe is never silently patched.
$expectCrash = @(0x48,0xC7,0x40,0x08,0x00,0x00,0x00,0x00)
for ($i = 0; $i -lt 8; $i++) {
  if ($bytes[$crashOff + $i] -ne $expectCrash[$i]) {
    throw "exe+0x4AD3DF does not match the expected crash instruction; this is not the Electron 44.2.0 win7 binary"
  }
}
for ($i = 0; $i -lt 52; $i++) {
  if ($bytes[$caveOff + $i] -ne 0xCC) { throw "code cave at exe+0x6C8924C is not 0xCC padding" }
}

# Cave: test rax,rax; jz done; mov [rax+8],0; mov rax,[rsi+0x48]; mov [rax],0; done: jmp exe+0x4AD3F6
$cave = @(0x48,0x85,0xC0,0x74,0x13,0x48,0xC7,0x40,0x08,0x00,0x00,0x00,0x00,0x48,0x8B,0x46,0x48,0x48,0xC7,0x00,0x00,0x00,0x00,0x00,0xE9,0x8D,0x41,0x82,0xF9)
for ($i = 0; $i -lt $cave.Count; $i++) { $bytes[$caveOff + $i] = [byte]$cave[$i] }

# Detour at the crash site: jmp cave (5 bytes) + 3 NOPs over the rest of the 8-byte mov.
$detour = @(0xE9,0x68,0xBE,0x7D,0x06,0x90,0x90,0x90)
for ($i = 0; $i -lt 8; $i++) { $bytes[$crashOff + $i] = [byte]$detour[$i] }

[System.IO.File]::WriteAllBytes($File, $bytes)
Write-Output "patched diagnostics_channel NULL guard into $File"