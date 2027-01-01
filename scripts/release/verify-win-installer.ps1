param(
    [Parameter(Mandatory = $true)]
    [string]$InstallerPath,
    [Parameter(Mandatory = $true)]
    [string]$ExpectedVersion,
    [switch]$VerifySigned
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$absInstaller = (Resolve-Path -LiteralPath $InstallerPath).Path

$tempBase = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$installDir = Join-Path $tempBase ("offlook inst e2e " + $PID)
if (Test-Path -LiteralPath $installDir) { Remove-Item -Recurse -Force -LiteralPath $installDir }

$userDataDir = Join-Path $env:LOCALAPPDATA "Offlook"
$userDataExisted = Test-Path -LiteralPath $userDataDir
$userSentinel = Join-Path $userDataDir ("e2e-keep-" + $PID + ".db")
$userPayload = "offlook-mail-db-sentinel-" + $PID

$hostDataDir = Join-Path $env:LOCALAPPDATA "surf.afk.offlook"
$hostDataExisted = Test-Path -LiteralPath $hostDataDir
$hostSentinel = Join-Path $hostDataDir ("e2e-host-" + $PID + ".txt")
$hostPayload = "offlook-host-state-sentinel-" + $PID

$regKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Offlook"
$startMenuLnk = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Offlook.lnk"
$desktopLnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "Offlook.lnk"

try {
    New-Item -ItemType Directory -Force -Path $userDataDir, $hostDataDir | Out-Null
    Set-Content -LiteralPath $userSentinel -Value $userPayload -NoNewline -Encoding UTF8
    Set-Content -LiteralPath $hostSentinel -Value $hostPayload -NoNewline -Encoding UTF8

    Write-Host "Installing silently to $installDir ..."
    # NSIS requires /D= to be the last unquoted argument.
    $inst = Start-Process -FilePath $absInstaller -ArgumentList "/S /D=$installDir" -Wait -PassThru
    if ($inst.ExitCode -ne 0) { throw "Silent install failed with exit code $($inst.ExitCode)" }

    $expectedFiles = @(
        "offlook.exe",
        "offlook-cli.exe",
        "offlook-updater.exe",
        "resources\build.json",
        "Uninstall.exe"
    )
    foreach ($rel in $expectedFiles) {
        $full = Join-Path $installDir $rel
        if (-not (Test-Path -LiteralPath $full) -or (Get-Item -LiteralPath $full).Length -le 0) {
            throw "Installed file missing or empty: $full"
        }
    }

    $meta = Get-Content -Raw -LiteralPath (Join-Path $installDir "resources\build.json") | ConvertFrom-Json
    if ($meta.version -ne $ExpectedVersion) {
        throw "Installed build.json version '$($meta.version)' != expected '$ExpectedVersion'"
    }

    $shell = New-Object -ComObject WScript.Shell
    foreach ($lnk in @($startMenuLnk, $desktopLnk)) {
        if (-not (Test-Path -LiteralPath $lnk)) { throw "Shortcut missing: $lnk" }
        $sc = $shell.CreateShortcut($lnk)
        if ($sc.TargetPath -ne (Join-Path $installDir "offlook.exe")) {
            throw "Shortcut $lnk points to '$($sc.TargetPath)', expected '$(Join-Path $installDir "offlook.exe")'"
        }
    }

    if (-not (Test-Path -LiteralPath $regKey)) { throw "Missing Uninstall registry key: $regKey" }
    $reg = Get-ItemProperty -LiteralPath $regKey
    if ($reg.DisplayName -ne "Offlook") { throw "Unexpected DisplayName: $($reg.DisplayName)" }
    if ($reg.DisplayVersion -ne $ExpectedVersion) { throw "Unexpected DisplayVersion: $($reg.DisplayVersion)" }
    if (-not $reg.Publisher) { throw "Missing Publisher registry value" }
    if ($reg.DisplayIcon -ne (Join-Path $installDir "offlook.exe") + ",0") { throw "Unexpected DisplayIcon: $($reg.DisplayIcon)" }
    if ($reg.InstallLocation -ne $installDir) { throw "Unexpected InstallLocation: $($reg.InstallLocation)" }
    if ($reg.UninstallString -notlike "*Uninstall.exe*") { throw "Unexpected UninstallString: $($reg.UninstallString)" }
    if ([int]$reg.NoModify -ne 1 -or [int]$reg.NoRepair -ne 1) { throw "NoModify/NoRepair must be 1" }
    if ([int]$reg.EstimatedSize -le 0) { throw "EstimatedSize must be > 0, got $($reg.EstimatedSize)" }

    if ($VerifySigned) {
        $installedBins = @(
            (Join-Path $installDir "offlook.exe"),
            (Join-Path $installDir "offlook-cli.exe"),
            (Join-Path $installDir "offlook-updater.exe"),
            (Join-Path $installDir "Uninstall.exe")
        )
        & node (Join-Path $root "scripts\release\sign-win.mjs") --verify --files @installedBins
        if ($LASTEXITCODE -ne 0) { throw "Authenticode verification of installed binaries failed" }
    }

    # Simulate Invar portable updater markers left after in-app updates: verify both overwrite-install and uninstall clear them.
    $invarFiles = Join-Path $installDir ".invar-installed-files"
    $invarBuild = Join-Path $installDir ".invar-build-id"
    Set-Content -LiteralPath $invarFiles -Value "offlook.exe`n" -Encoding UTF8
    Set-Content -LiteralPath $invarBuild -Value "200`n" -Encoding UTF8

    $upgrade = Start-Process -FilePath $absInstaller -ArgumentList "/S /D=$installDir" -Wait -PassThru
    if ($upgrade.ExitCode -ne 0) { throw "Silent upgrade install failed with exit code $($upgrade.ExitCode)" }
    if ((Test-Path -LiteralPath $invarFiles) -or (Test-Path -LiteralPath $invarBuild)) {
        throw "Overwrite install did not clear stale .invar-* markers"
    }

    # Re-create .invar-* markers before uninstall so RMDir "$INSTDIR" proves uninstall removes them too.
    Set-Content -LiteralPath $invarFiles -Value "offlook.exe`n" -Encoding UTF8
    Set-Content -LiteralPath $invarBuild -Value "200`n" -Encoding UTF8

    Write-Host "Uninstalling silently from $installDir ..."
    $uninst = Start-Process -FilePath (Join-Path $installDir "Uninstall.exe") -ArgumentList "/S" -Wait -PassThru
    if ($uninst.ExitCode -ne 0) { throw "Silent uninstall failed with exit code $($uninst.ExitCode)" }

    # NSIS Uninstall.exe copies itself to %TEMP% so it can self-delete; wait for async cleanup.
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline) {
        $gone = (-not (Test-Path -LiteralPath $installDir)) -and
                (-not (Test-Path -LiteralPath $regKey)) -and
                (-not (Test-Path -LiteralPath $startMenuLnk)) -and
                (-not (Test-Path -LiteralPath $desktopLnk))
        if ($gone) { break }
        Start-Sleep -Milliseconds 250
    }

    if (Test-Path -LiteralPath $installDir) { throw "Install directory not cleaned up: $installDir" }
    if (Test-Path -LiteralPath $regKey) { throw "Uninstall registry key not cleaned up: $regKey" }
    if (Test-Path -LiteralPath $startMenuLnk) { throw "Start Menu shortcut not cleaned up: $startMenuLnk" }
    if (Test-Path -LiteralPath $desktopLnk) { throw "Desktop shortcut not cleaned up: $desktopLnk" }

    if (-not (Test-Path -LiteralPath $userSentinel) -or (Get-Content -Raw -LiteralPath $userSentinel) -ne $userPayload) {
        throw "Uninstall damaged simulated user mail data: $userSentinel"
    }
    if (-not (Test-Path -LiteralPath $hostSentinel) -or (Get-Content -Raw -LiteralPath $hostSentinel) -ne $hostPayload) {
        throw "Uninstall damaged simulated host state: $hostSentinel"
    }

    Write-Host "verify-win-installer.ps1: PASS (install, shortcuts, HKCU registry, uninstall, user data preserved)"
} finally {
    if (Test-Path -LiteralPath $userSentinel) { Remove-Item -Force -LiteralPath $userSentinel }
    if (-not $userDataExisted -and (Test-Path -LiteralPath $userDataDir)) {
        if ((Get-ChildItem -Force -LiteralPath $userDataDir | Measure-Object).Count -eq 0) {
            Remove-Item -Force -LiteralPath $userDataDir
        }
    }
    if (Test-Path -LiteralPath $hostSentinel) { Remove-Item -Force -LiteralPath $hostSentinel }
    if (-not $hostDataExisted -and (Test-Path -LiteralPath $hostDataDir)) {
        if ((Get-ChildItem -Force -LiteralPath $hostDataDir | Measure-Object).Count -eq 0) {
            Remove-Item -Force -LiteralPath $hostDataDir
        }
    }
    if (Test-Path -LiteralPath $installDir) { Remove-Item -Recurse -Force -LiteralPath $installDir -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $regKey) { Remove-Item -Force -LiteralPath $regKey -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $startMenuLnk) { Remove-Item -Force -LiteralPath $startMenuLnk -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $desktopLnk) { Remove-Item -Force -LiteralPath $desktopLnk -ErrorAction SilentlyContinue }
}
