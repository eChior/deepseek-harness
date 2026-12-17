@echo off
rem Builds MFPlat.dll: every export of the Windows 7 mfplat.dll is forwarded to MFPlat_orig.dll
rem (that DLL shipped beside it), except MFCreateDXGIDeviceManager, which shim\mfplat.c implements.
rem Windows 7 has no such export; Chromium writes through the null pointer it gets back.
rem Usage: build-mfplat.cmd [outdir]
setlocal
set NoDefaultCurrentDirectoryInExePath=
set "HERE=%~dp0"
set "OUTDIR=%~1"
if "%OUTDIR%"=="" set "OUTDIR=%HERE%..\..\..\.desktop-build\win7-artifacts\shim"
for /f "usebackq tokens=*" %%i in (`"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -property installationPath`) do set "VS=%%i"
call "%VS%\VC\Auxiliary\Build\vcvars64.bat" > nul || exit /b 1
if not exist "%OUTDIR%" mkdir "%OUTDIR%"
cd /d "%OUTDIR%" || exit /b 1
rem link.exe resolves "name = dll.export" against an import library, so build one from the real
rem export list first; it never ships, it only teaches the linker the names.
lib /nologo /def:"%HERE%shim\mfplat_orig.def" /machine:x64 /out:MFPlat_orig.lib || exit /b 1
cl /nologo /O2 /W4 /MT /LD /Brepro "%HERE%shim\mfplat.c" /link /Brepro /DEF:"%HERE%shim\mfplat.def" /OUT:MFPlat.dll /SUBSYSTEM:WINDOWS,6.01 MFPlat_orig.lib kernel32.lib
