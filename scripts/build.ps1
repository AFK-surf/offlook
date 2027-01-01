param(
    [ValidateSet("Debug", "Release")]
    [string]$Configuration = "Release",
    [string]$Pionc = $env:PIONC,
    [string]$PionQbe = $env:PION_QBE,
    [string]$ClangBin = $env:CLANG_BIN,
    [switch]$Test
)

# Builds Offlook (pure Pion + Invar) into out\<Configuration>\offlook.exe and out\build\Offlook-win-x64.zip.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$appPkg = Join-Path $root "cmd\mail_app"

$vcvars = "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat"
if (-not (Test-Path $vcvars)) {
    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (Test-Path $vswhere) {
        $vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if ($vs) { $vcvars = Join-Path $vs "VC\Auxiliary\Build\vcvars64.bat" }
    }
}
if (-not (Test-Path $vcvars)) { throw "Visual Studio C++ tools (vcvars64.bat) not found" }

if (-not $Pionc) {
    $found = Get-Command pionc, pionc2 -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { $Pionc = $found.Source }
}
if (-not $Pionc -or -not (Test-Path $Pionc)) { throw "pionc not found (set PIONC or add pionc to PATH)" }
if (-not $PionQbe) {
    $siblingQbe = Join-Path (Split-Path -Parent $Pionc) "qbe.exe"
    if (Test-Path $siblingQbe) { $PionQbe = $siblingQbe }
}

if (-not $ClangBin) {
    foreach ($cand in @("C:\Users\$env:USERNAME\llvm-mingw\bin\clang.exe", "C:\Program Files\LLVM\bin\clang.exe")) {
        if (Test-Path $cand) { $ClangBin = $cand; break }
    }
    if (-not $ClangBin) {
        $foundClang = Get-Command clang -ErrorAction SilentlyContinue
        if ($foundClang) { $ClangBin = $foundClang.Source }
    }
}
if (-not $ClangBin -or -not (Test-Path $ClangBin)) { throw "clang.exe not found (set CLANG_BIN or install LLVM / llvm-mingw)" }
$clangDir = Split-Path -Parent $ClangBin
$clangxxBin = Join-Path $clangDir "clang++.exe"

$outDir = Join-Path $root "out\$Configuration"
$shimDir = Join-Path $root "out\shim"
New-Item -ItemType Directory -Force $outDir, $shimDir | Out-Null

# Fetch WebView2 SDK beside Invar's host package in pionc's git cache.
$wv2Ver = "1.0.4258.31"
$hostDir = $null
$fetchJson = & $Pionc fetch --locked --json $appPkg 2>$null
if ($LASTEXITCODE -ne 0) { throw "pionc fetch --locked failed for cmd/mail_app (exit $LASTEXITCODE)" }
$hostPkg = ($fetchJson | Out-String | ConvertFrom-Json).packages | Where-Object { $_.name -eq "host" } | Select-Object -First 1
if ($hostPkg) { $hostDir = $hostPkg.dir } else { $hostDir = Join-Path (Split-Path -Parent $root) "invar\packages\host" }
$wv2Dir = Join-Path $hostDir "native\webview2\$wv2Ver"
$wv2Needs = @("build\native\include\WebView2.h", "build\native\x64\WebView2LoaderStatic.lib")
$wv2Whole = { param($dir) -not ($wv2Needs | Where-Object { -not (Test-Path (Join-Path $dir $_)) }) }
if (-not (& $wv2Whole $wv2Dir)) {
    $wv2Tmp = "$wv2Dir.tmp-$PID"
    if (Test-Path $wv2Tmp) { Remove-Item -Recurse -Force $wv2Tmp }
    New-Item -ItemType Directory -Force $wv2Tmp | Out-Null
    $nupkg = Join-Path $outDir "webview2-$wv2Ver-$PID.zip"
    try {
        $prevProgress = $ProgressPreference
        $ProgressPreference = "SilentlyContinue"
        try {
            Invoke-WebRequest -Uri "https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/$wv2Ver" -OutFile $nupkg
        } finally {
            $ProgressPreference = $prevProgress
        }
        $tarExit = 1
        if (Get-Command tar.exe -ErrorAction SilentlyContinue) {
            $prevNativePref = $PSNativeCommandUseErrorActionPreference
            $PSNativeCommandUseErrorActionPreference = $false
            try {
                & tar.exe -xf $nupkg -C $wv2Tmp
                $tarExit = $LASTEXITCODE
            } finally {
                $PSNativeCommandUseErrorActionPreference = $prevNativePref
            }
        }
        if ($tarExit -ne 0) { Expand-Archive -Path $nupkg -DestinationPath $wv2Tmp -Force }
        if (-not (& $wv2Whole $wv2Tmp)) { throw "WebView2 $wv2Ver package lacks $($wv2Needs -join ' or ')" }
        if (-not (& $wv2Whole $wv2Dir)) {
            if (Test-Path $wv2Dir) { Remove-Item -Recurse -Force $wv2Dir }
            try {
                [System.IO.Directory]::Move($wv2Tmp, $wv2Dir)
            } catch {
                if (-not (& $wv2Whole $wv2Dir)) { throw }
            }
        }
    } finally {
        if (Test-Path $wv2Tmp) { Remove-Item -Recurse -Force $wv2Tmp }
        if (Test-Path $nupkg) { Remove-Item -Force $nupkg }
    }
}

$hasLldLink = Test-Path (Join-Path $clangDir "lld-link.exe")
$icfLine = if ($hasLldLink) { "" } else { '@set "PION_NO_ICF=1"' }
$skipLld = if ($hasLldLink) { "" } else { '    if (strcmp(argv[i], "-fuse-ld=lld") == 0) continue;' }
$ccWrap = Join-Path $shimDir "clang_msvc.exe"
$cxxWrap = Join-Path $shimDir "clangxx_msvc.exe"
$wrapSrc = Join-Path $shimDir "clang_msvc.c"
$clangEsc = $ClangBin -replace '\\', '\\'
$clangxxEsc = $clangxxBin -replace '\\', '\\'
@"
#include <process.h>
#include <stdlib.h>
#include <string.h>
int main(int argc, char **argv) {
  const char **args = (const char **)malloc((size_t)(argc + 4) * sizeof(char *));
  if (!args) return 1;
#ifdef IS_CXX
  const char *exe = "$clangxxEsc";
#else
  const char *exe = "$clangEsc";
#endif
  int k = 0;
  args[k++] = "clang";
  args[k++] = "--target=x86_64-pc-windows-msvc";
  for (int i = 1; i < argc; i++) {
$skipLld
    args[k++] = argv[i];
  }
  args[k] = NULL;
  return (int)_spawnv(_P_WAIT, exe, args);
}
"@ | Set-Content -Encoding ASCII $wrapSrc
& $ClangBin -O2 $wrapSrc -o $ccWrap
if ($LASTEXITCODE -ne 0) { throw "failed to build CC wrapper" }
& $ClangBin -O2 -DIS_CXX $wrapSrc -o $cxxWrap
if ($LASTEXITCODE -ne 0) { throw "failed to build CXX wrapper" }

$updaterOut = Join-Path $outDir "offlook-updater.exe"
$resources = Join-Path $outDir "resources"
$infoPath = Join-Path $resources "build.json"
node (Join-Path $root "scripts\release\build-info.mjs") $infoPath
if ($LASTEXITCODE -ne 0) { throw "Invalid build metadata" }
$info = Get-Content -Raw $infoPath | ConvertFrom-Json
$cliOut = Join-Path $outDir "offlook-cli.exe"
$exeOut = Join-Path $outDir "offlook.exe"
$buildDir = Join-Path $root "out\build"
New-Item -ItemType Directory -Force $buildDir | Out-Null
$zipOut = Join-Path $buildDir "Offlook-win-x64.zip"
$cmdFile = Join-Path $root "out\build-$Configuration.cmd"
$buildLog = Join-Path $root "out\build-$Configuration.log"
$relFlag = if ($Configuration -eq "Release") { "--release" } else { "" }
$qbeLine = if ($PionQbe) { "@set `"PION_QBE=$PionQbe`"" } else { "" }
$testLine = if ($Test) {
    @"
@"$Pionc" test . >> "$buildLog" 2>&1
@if errorlevel 1 exit /b %ERRORLEVEL%
@"$Pionc" test cmd\mail_app >> "$buildLog" 2>&1
@if errorlevel 1 exit /b %ERRORLEVEL%
"@
} else { "" }
@"
@call "$vcvars" >nul
@set "CC=$ccWrap"
@set "CXX=$cxxWrap"
@set "PION_WIN_ABI=msvc"
@set "INVAR_APP_ID=surf.afk.offlook"
$icfLine
$qbeLine
@cd /d "$root"
@"$Pionc" build $relFlag cmd\mail_app -o "$exeOut" > "$buildLog" 2>&1
@if errorlevel 1 exit /b %ERRORLEVEL%
@"$Pionc" build $relFlag cmd\offlook_cli -o "$cliOut" >> "$buildLog" 2>&1
@if errorlevel 1 exit /b %ERRORLEVEL%
@"$Pionc" build $relFlag cmd\offlook_updater -o "$updaterOut" >> "$buildLog" 2>&1
@if errorlevel 1 exit /b %ERRORLEVEL%
@set "OFFLOOK_TEST_CLI=$cliOut"
$testLine
@exit /b 0
"@ | Set-Content -Encoding ASCII $cmdFile

$p = Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "`"$cmdFile`"" -NoNewWindow -PassThru
$null = $p.Handle
$p.WaitForExit()
if ($p.ExitCode -ne 0) {
    if (Test-Path $buildLog) {
        Select-String -Path $buildLog -Pattern 'pion panic|\.\.\. FAILED|error:' | ForEach-Object { $_.Line }
        Get-Content $buildLog | Select-Object -Last 60
    }
    throw "build failed (exit $($p.ExitCode)); full log in $buildLog"
}

# Generate deterministic multi-size Offlook .ico from the shared vector source.
$icoOut = Join-Path $outDir "offlook.ico"
$pyCmd = Get-Command python, python3 -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $pyCmd) { throw "python/python3 not found (required to generate offlook.ico)" }
& $pyCmd.Source (Join-Path $root "scripts\generate-app-icon.py") --ico $icoOut
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $icoOut) -or (Get-Item $icoOut).Length -eq 0) {
    throw "failed to generate $icoOut"
}

# Embed RT_RCDATA "INVAR_ENV" and RT_ICON / RT_GROUP_ICON PE resources into offlook.exe.
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class OfflookPeRes {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr BeginUpdateResourceW(string pFileName, bool bDeleteExistingResources);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool UpdateResourceW(IntPtr hUpdate, IntPtr lpType, string lpName, ushort wLanguage, byte[] lpData, uint cbData);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "UpdateResourceW", SetLastError = true)]
    public static extern bool UpdateResourceByIdW(IntPtr hUpdate, IntPtr lpType, IntPtr lpName, ushort wLanguage, byte[] lpData, uint cbData);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool EndUpdateResourceW(IntPtr hUpdate, bool fDiscard);
}
"@
$envBytes = [System.Text.Encoding]::UTF8.GetBytes("INVAR_APP_ID=surf.afk.offlook`nINVAR_APP_NAME=Offlook`nINVAR_APP_VERSION=$($info.version)`nINVAR_BUILD=$($info.build)`n")
$icoBytes = [System.IO.File]::ReadAllBytes($icoOut)
$icoCount = [BitConverter]::ToUInt16($icoBytes, 4)
if ($icoCount -lt 1) { throw "invalid .ico file (0 images): $icoOut" }

$grpStream = New-Object System.IO.MemoryStream
try {
    $hUpd = [OfflookPeRes]::BeginUpdateResourceW($exeOut, $false)
    if ($hUpd -eq [IntPtr]::Zero) {
        $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
        throw "BeginUpdateResourceW failed for $exeOut (win32 $err)"
    }
    $discardRes = $true
    try {
        if (-not [OfflookPeRes]::UpdateResourceW($hUpd, [IntPtr]10, "INVAR_ENV", [uint16]1033, $envBytes, [uint32]$envBytes.Length)) {
            $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
            throw "UpdateResourceW(INVAR_ENV) failed (win32 $err)"
        }

        $grpStream.Write($icoBytes, 0, 6)
        for ($i = 0; $i -lt $icoCount; $i++) {
            $entryOff = 6 + $i * 16
            $imgSize = [BitConverter]::ToInt32($icoBytes, $entryOff + 8)
            $imgOff = [BitConverter]::ToInt32($icoBytes, $entryOff + 12)
            $imgBuf = New-Object byte[] $imgSize
            [Array]::Copy($icoBytes, $imgOff, $imgBuf, 0, $imgSize)
            $iconId = $i + 1
            if (-not [OfflookPeRes]::UpdateResourceByIdW($hUpd, [IntPtr]3, [IntPtr]$iconId, [uint16]1033, $imgBuf, [uint32]$imgBuf.Length)) {
                $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
                throw "UpdateResourceW(RT_ICON #$iconId) failed (win32 $err)"
            }
            $grpStream.Write($icoBytes, $entryOff, 12)
            $idBytes = [BitConverter]::GetBytes([uint16]$iconId)
            $grpStream.Write($idBytes, 0, 2)
        }
        $grpBytes = $grpStream.ToArray()
        if (-not [OfflookPeRes]::UpdateResourceByIdW($hUpd, [IntPtr]14, [IntPtr]1, [uint16]1033, $grpBytes, [uint32]$grpBytes.Length)) {
            $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
            throw "UpdateResourceW(RT_GROUP_ICON #1) failed (win32 $err)"
        }
        $discardRes = $false
    } finally {
        $endOk = [OfflookPeRes]::EndUpdateResourceW($hUpd, $discardRes)
        if (-not $discardRes -and -not $endOk) {
            $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
            throw "EndUpdateResourceW failed (win32 $err)"
        }
    }
} finally {
    $grpStream.Dispose()
}

if (Test-Path $zipOut) { Remove-Item -Force $zipOut }
& $pyCmd.Source (Join-Path $root "scripts\release\zip-win.py") $outDir $zipOut
if ($LASTEXITCODE -ne 0) { throw "Windows ZIP creation failed" }
$size = (Get-Item $exeOut).Length
$zipSize = (Get-Item $zipOut).Length
Write-Host "build.ps1: $exeOut ($size bytes), $zipOut ($zipSize bytes)"
