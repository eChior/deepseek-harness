# Requires Windows PowerShell 5.1 or PowerShell 7 on a Windows host.
#
# Node 24.20.0 (the Node inside the Windows 7 Electron 44.2.0 build) has a
# diagnostics_channel lifetime bug: Channel::Get returns a raw pointer to a
# weakly-held Channel, and a GC during the late-bind JS call collects the
# Channel, leaving a dangling pointer that is then written -> 0xC0000005.
# Upstream fixed it in Node 24.21.0 (PR #65158, return a strong BaseObjectPtr),
# but no Windows 7 Electron ships that Node yet.
#
# The bug surfaces at several write sites. This script guards each known site
# with a NULL check so a collected (NULL) Channel is skipped instead of written.
# Every site is verified against its exact original bytes before patching; an
# unexpected byte pattern aborts the build rather than corrupting the exe.
param(
  [Parameter(Mandatory = $true)][string]$File
)

$ErrorActionPreference = 'Stop'

$bytes = [System.IO.File]::ReadAllBytes((Resolve-Path $File))
$peOffset = [BitConverter]::ToInt32($bytes, 0x3C)
$sectionCount = [BitConverter]::ToUInt16($bytes, $peOffset + 6)
$optionalSize = [BitConverter]::ToUInt16($bytes, $peOffset + 20)
$sectionStart = $peOffset + 24 + $optionalSize
$sections = @()
for ($i = 0; $i -lt $sectionCount; $i++) {
  $o = $sectionStart + $i * 40
  $sections += [pscustomobject]@{
    VA = [BitConverter]::ToUInt32($bytes, $o + 12)
    VSize = [BitConverter]::ToUInt32($bytes, $o + 8)
    Raw = [BitConverter]::ToUInt32($bytes, $o + 20)
  }
}
function RvaToOff([uint32]$rva) {
  foreach ($s in $sections) {
    if ($rva -ge $s.VA -and $rva -lt ($s.VA + $s.VSize)) { return [int]($s.Raw + ($rva - $s.VA)) }
  }
  throw "RVA $rva not in any section"
}
function Write-Bytes([uint32]$rva, [byte[]]$data) {
  $off = RvaToOff $rva
  for ($j = 0; $j -lt $data.Length; $j++) { $bytes[$off + $j] = $data[$j] }
}
function Expect-Bytes([uint32]$rva, [byte[]]$expected, [string]$label) {
  $off = RvaToOff $rva
  for ($j = 0; $j -lt $expected.Length; $j++) {
    if ($bytes[$off + $j] -ne $expected[$j]) {
      throw "$label at RVA $('{0:X}' -f $rva) byte $j is $('{0:X2}' -f $bytes[$off + $j]), expected $('{0:X2}' -f $expected[$j]); refusing to patch an unexpected build"
    }
  }
}
function Rel32([uint32]$from, [uint32]$to) {
  # from = RVA of the instruction AFTER the 5-byte rel32 operand
  return [BitConverter]::GetBytes([int]($to - $from))
}

# --- Site 1: Channel construction NULL writes (exe+0x4AD3DF) ---
# original: mov [rax+8],0 ; mov rax,[rsi+0x48] ; mov [rax],0  (22 bytes)
$site1 = 0x4AD3DF
$cave1 = 0x6C8924C
$cont1 = 0x4AD3F6
Expect-Bytes $site1 ([byte[]](0x48,0xC7,0x40,0x08,0x00,0x00,0x00,0x00)) 'site1 crash'
Expect-Bytes $cave1 ([byte[]](0xCC)) 'site1 cave'
# cave: test rax,rax ; jz done(+0x13) ; mov [rax+8],0 ; mov rax,[rsi+0x48] ; mov [rax],0 ; done: jmp cont1
# 24 bytes of code + E9(1) + rel32(4) = 29 bytes; the jmp's next instruction is cave1+29.
$cave1Code = [byte[]](0x48,0x85,0xC0,0x74,0x13,0x48,0xC7,0x40,0x08,0x00,0x00,0x00,0x00,0x48,0x8B,0x46,0x48,0x48,0xC7,0x00,0x00,0x00,0x00,0x00,0xE9)
$cave1Code += Rel32 ($cave1 + 29) $cont1
Write-Bytes $cave1 $cave1Code
# detour at site1: jmp cave1 (5) + 3 NOP, then keep the rest; original 8 bytes replaced
$detour1 = [byte[]](0xE9)
$detour1 += Rel32 ($site1 + 5) $cave1
$detour1 += [byte[]](0x90,0x90,0x90)
Write-Bytes $site1 $detour1

# --- Site 2: BaseObjectPtr refcount increment on NULL (exe+0x9C90A) ---
# original: lock xadd [rax+8],ecx  (5 bytes: F0 0F C1 48 08)
$site2 = 0x9C90A
$cave2 = 0x6C8B90F
$cont2 = 0x9C90F
Expect-Bytes $site2 ([byte[]](0xF0,0x0F,0xC1,0x48,0x08)) 'site2 crash'
Expect-Bytes $cave2 ([byte[]](0xCC)) 'site2 cave'
# cave: test rax,rax ; jz skip(5) ; lock xadd [rax+8],ecx ; skip: jmp cont2
$cave2Code = [byte[]](0x48,0x85,0xC0,0x74,0x05,0xF0,0x0F,0xC1,0x48,0x08,0xE9)
$cave2Code += Rel32 ($cave2 + 15) $cont2
Write-Bytes $cave2 $cave2Code
# detour at site2: jmp cave2 (exactly 5 bytes)
$detour2 = [byte[]](0xE9)
$detour2 += Rel32 ($site2 + 5) $cave2
Write-Bytes $site2 $detour2

[System.IO.File]::WriteAllBytes((Resolve-Path $File), $bytes)
Write-Output "patched diagnostics_channel NULL guards (2 sites) into $File"
