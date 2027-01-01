param(
    [string]$Name = "surf.afk.offlook",
    [string]$Publisher = "",
    [string]$PublisherDisplayName = "Peng Xiao",
    [string]$Version = "",
    [string]$ReleaseDir = "",
    [string]$OutFile = "",
    [switch]$MatchSignedExe
)

# Packs Offlook's Windows MSIX package for GitHub Releases direct install:
# - Copies only offlook.exe and offlook-cli.exe from out\Release (never offlook-updater.exe or resources\build.json).
# - Dynamically renders all MSIX tiles from scripts\generate-app-icon.py (zero committed PNGs).
# - Optionally matches Identity/@Publisher to the Authenticode certificate Subject of offlook.exe (-MatchSignedExe).
$ErrorActionPreference = "Stop"
$repo = (Resolve-Path "$PSScriptRoot\..").Path
if (-not $ReleaseDir) { $ReleaseDir = Join-Path $repo "out\Release" }
$ReleaseDir = [IO.Path]::GetFullPath($ReleaseDir)
if (-not $OutFile) { $OutFile = Join-Path $repo "out\windows-x64.msix" }
$OutFile = [IO.Path]::GetFullPath($OutFile)

$defaultPublisher = "CN=Open Source Developer Peng Xiao, O=Open Source Developer, L=Singapore, C=SG"
$publisherExplicit = $PSBoundParameters.ContainsKey("Publisher") -and [bool]$Publisher.Trim()
if (-not $publisherExplicit -and $env:OFFLOOK_MSIX_PUBLISHER -and $env:OFFLOOK_MSIX_PUBLISHER.Trim()) {
    $Publisher = $env:OFFLOOK_MSIX_PUBLISHER.Trim()
    $publisherExplicit = $true
} elseif (-not $publisherExplicit) {
    $Publisher = $defaultPublisher
} else {
    $Publisher = $Publisher.Trim()
}

if (-not $Version -and $env:OFFLOOK_VERSION) { $Version = $env:OFFLOOK_VERSION.Trim() }
if (-not $Version) {
    $buildJson = Join-Path $ReleaseDir "resources\build.json"
    if (Test-Path -LiteralPath $buildJson) {
        $Version = (Get-Content -Raw -LiteralPath $buildJson | ConvertFrom-Json).version
    }
}
if (-not $Version) { throw "Version is required (pass -Version X.Y.Z or set OFFLOOK_VERSION)" }

function ConvertTo-MsixVersion([string]$raw) {
    $v = $raw.Trim()
    if ($v -match '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') {
        $parts = $v.Split('.') + @('0')
    } elseif ($v -match '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') {
        $parts = $v.Split('.')
    } else {
        throw "Invalid MSIX version '$raw' (expected X.Y.Z or X.Y.Z.W)"
    }
    foreach ($p in $parts) {
        $n = [int64]$p
        if ($n -lt 0 -or $n -gt 65535) {
            throw "MSIX version segment '$p' out of range 0..65535 in '$raw'"
        }
    }
    return ($parts -join '.')
}

$msixVersion = ConvertTo-MsixVersion $Version

$appExe = Join-Path $ReleaseDir "offlook.exe"
$cliExe = Join-Path $ReleaseDir "offlook-cli.exe"
foreach ($bin in @($appExe, $cliExe)) {
    if (-not (Test-Path -LiteralPath $bin) -or (Get-Item -LiteralPath $bin).Length -le 0) {
        throw "Missing required binary: $bin"
    }
}

if ($MatchSignedExe) {
    $sig = Get-AuthenticodeSignature -LiteralPath $appExe
    if ($sig.Status -ne "Valid" -or -not $sig.SignerCertificate) {
        throw "-MatchSignedExe requested, but $appExe does not have a valid Authenticode signature (Status: $($sig.Status))"
    }
    $expectedSimpleName = if ($env:OFFLOOK_WIN_SIGN_PUBLISHER -and $env:OFFLOOK_WIN_SIGN_PUBLISHER.Trim()) {
        $env:OFFLOOK_WIN_SIGN_PUBLISHER.Trim()
    } else {
        "Open Source Developer Peng Xiao"
    }
    $certSimpleName = $sig.SignerCertificate.GetNameInfo("SimpleName", $false)
    if ($certSimpleName -ne $expectedSimpleName) {
        throw "Signed offlook.exe certificate SimpleName '$certSimpleName' != expected '$expectedSimpleName'"
    }
    $certSubject = $sig.SignerCertificate.Subject
    if ($publisherExplicit) {
        if ($certSubject -ne $Publisher) {
            throw "Explicit Publisher '$Publisher' does not match signed offlook.exe certificate Subject '$certSubject'"
        }
    } else {
        $Publisher = $certSubject
        Write-Host "pack-msix.ps1: matched Identity Publisher from signed offlook.exe: $Publisher"
    }
}

$kits = "${env:ProgramFiles(x86)}\Windows Kits\10\bin"
$makepri = Get-ChildItem "$kits\*\x64\makepri.exe" -ErrorAction SilentlyContinue | Sort-Object FullName | Select-Object -Last 1
$makeappx = Get-ChildItem "$kits\*\x64\makeappx.exe" -ErrorAction SilentlyContinue | Sort-Object FullName | Select-Object -Last 1
if (-not $makepri) { throw "makepri.exe not found under $kits" }
if (-not $makeappx) { throw "makeappx.exe not found under $kits" }

$pyCmd = Get-Command python, python3 -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $pyCmd) { throw "python/python3 not found (required to render MSIX icon assets)" }

$outDir = Split-Path -Parent $OutFile
if ($outDir) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
$tempBase = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$workDir = Join-Path $tempBase ("offlook-msix-pack-" + $PID)
$stage = Join-Path $workDir "stage"

try {
    if (Test-Path -LiteralPath $workDir) { Remove-Item -Recurse -Force -LiteralPath $workDir }
    New-Item -ItemType Directory -Force -Path (Join-Path $stage "Assets") | Out-Null

    Copy-Item -LiteralPath $appExe -Destination (Join-Path $stage "offlook.exe")
    Copy-Item -LiteralPath $cliExe -Destination (Join-Path $stage "offlook-cli.exe")

    if ((Test-Path -LiteralPath (Join-Path $stage "offlook-updater.exe")) -or
        (Test-Path -LiteralPath (Join-Path $stage "resources\build.json"))) {
        throw "Forbidden updater artifact found in MSIX staging directory"
    }

    $iconPng = Join-Path $workDir "icon-1024.png"
    & $pyCmd.Source (Join-Path $repo "scripts\generate-app-icon.py") --png $iconPng --size 1024
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $iconPng)) {
        throw "Failed to generate temporary 1024px PNG icon"
    }

    Add-Type -AssemblyName System.Drawing
    $icon = [System.Drawing.Image]::FromFile($iconPng)
    try {
        function Write-Tile([string]$file, [int]$w, [int]$h, [double]$part) {
            $b = New-Object System.Drawing.Bitmap $w, $h
            $g = [System.Drawing.Graphics]::FromImage($b)
            try {
                $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
                $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
                $g.Clear([System.Drawing.Color]::Transparent)
                $s = [int]([Math]::Min($w, $h) * $part)
                $g.DrawImage($icon, [int](($w - $s) / 2), [int](($h - $s) / 2), $s, $s)
                $b.Save((Join-Path $stage "Assets\$file"), [System.Drawing.Imaging.ImageFormat]::Png)
            } finally {
                $g.Dispose()
                $b.Dispose()
            }
        }

        foreach ($k in 100, 200) {
            $f = $k / 100
            Write-Tile "StoreLogo.scale-$k.png" ([int](50 * $f)) ([int](50 * $f)) 1.0
            Write-Tile "Square44x44Logo.scale-$k.png" ([int](44 * $f)) ([int](44 * $f)) 1.0
            Write-Tile "Square150x150Logo.scale-$k.png" ([int](150 * $f)) ([int](150 * $f)) 0.66
            Write-Tile "Wide310x150Logo.scale-$k.png" ([int](310 * $f)) ([int](150 * $f)) 0.66
        }
        foreach ($n in 16, 24, 32, 48, 256) {
            Write-Tile "Square44x44Logo.targetsize-$n.png" $n $n 1.0
            Write-Tile "Square44x44Logo.targetsize-$($n)_altform-unplated.png" $n $n 1.0
        }
    } finally {
        $icon.Dispose()
    }

    $manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot "AppxManifest.xml") -Raw -Encoding utf8
    $vars = @{
        Name = $Name
        Publisher = $Publisher
        PublisherDisplayName = $PublisherDisplayName
        Version = $msixVersion
    }
    foreach ($entry in $vars.GetEnumerator()) {
        $manifest = $manifest.Replace("`$$($entry.Key)`$", [Security.SecurityElement]::Escape($entry.Value))
    }
    [IO.File]::WriteAllText((Join-Path $stage "AppxManifest.xml"), $manifest, (New-Object Text.UTF8Encoding $false))

    $priConfig = Join-Path $workDir "priconfig.xml"
    & $makepri.FullName createconfig /cf $priConfig /dq en-US /o | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "makepri createconfig failed (exit $LASTEXITCODE)" }
    & $makepri.FullName new /pr $stage /cf $priConfig /of (Join-Path $stage "resources.pri") /o | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "makepri new failed (exit $LASTEXITCODE)" }

    & $makeappx.FullName pack /o /d $stage /p $OutFile | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "makeappx pack failed (exit $LASTEXITCODE)" }

    $sizeMb = [Math]::Round((Get-Item -LiteralPath $OutFile).Length / 1MB, 2)
    Write-Host "pack-msix.ps1: $OutFile ($sizeMb MB, version $msixVersion, publisher $Publisher)"
} finally {
    if (Test-Path -LiteralPath $workDir) {
        Remove-Item -Recurse -Force -LiteralPath $workDir -ErrorAction SilentlyContinue
    }
}
