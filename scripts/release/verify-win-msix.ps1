param(
    [Parameter(Mandatory = $true)]
    [string]$MsixPath,
    [Parameter(Mandatory = $true)]
    [string]$ExpectedVersion,
    [string]$ExpectedPublisher = "",
    [switch]$VerifySigned
)

$ErrorActionPreference = "Stop"
$absMsix = (Resolve-Path -LiteralPath $MsixPath).Path

$expectedMsixVersion = if ($ExpectedVersion -match '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') {
    "$ExpectedVersion.0"
} elseif ($ExpectedVersion -match '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') {
    $ExpectedVersion
} else {
    throw "Invalid ExpectedVersion '$ExpectedVersion'"
}

$kits = "${env:ProgramFiles(x86)}\Windows Kits\10\bin"
$makeappx = Get-ChildItem "$kits\*\x64\makeappx.exe" -ErrorAction SilentlyContinue | Sort-Object FullName | Select-Object -Last 1
if (-not $makeappx) { throw "makeappx.exe not found under $kits" }

$tempBase = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$unpackDir = Join-Path $tempBase ("offlook-msix-verify-" + $PID)

try {
    if (Test-Path -LiteralPath $unpackDir) { Remove-Item -Recurse -Force -LiteralPath $unpackDir }

    & $makeappx.FullName unpack /p $absMsix /d $unpackDir /o | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "makeappx unpack failed (exit $LASTEXITCODE)" }

    $manifestPath = Join-Path $unpackDir "AppxManifest.xml"
    if (-not (Test-Path -LiteralPath $manifestPath)) { throw "Unpacked MSIX missing AppxManifest.xml" }

    [xml]$xml = Get-Content -Raw -LiteralPath $manifestPath -Encoding utf8
    $ns = New-Object System.Xml.XmlNamespaceManager($xml.NameTable)
    $ns.AddNamespace("m", "http://schemas.microsoft.com/appx/manifest/foundation/windows10")
    $ns.AddNamespace("uap", "http://schemas.microsoft.com/appx/manifest/uap/windows10")
    $ns.AddNamespace("uap5", "http://schemas.microsoft.com/appx/manifest/uap/windows10/5")
    $ns.AddNamespace("rescap", "http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities")

    $identity = $xml.SelectSingleNode("/m:Package/m:Identity", $ns)
    if (-not $identity) { throw "AppxManifest.xml missing Identity element" }
    if ($identity.GetAttribute("Name") -ne "surf.afk.offlook") {
        throw "Unexpected Identity Name '$($identity.GetAttribute("Name"))'"
    }
    if ($identity.GetAttribute("Version") -ne $expectedMsixVersion) {
        throw "Unexpected Identity Version '$($identity.GetAttribute("Version"))' != '$expectedMsixVersion'"
    }
    if ($identity.GetAttribute("ProcessorArchitecture") -ne "x64") {
        throw "Unexpected ProcessorArchitecture '$($identity.GetAttribute("ProcessorArchitecture"))'"
    }
    $manifestPublisher = $identity.GetAttribute("Publisher")
    if (-not $manifestPublisher) { throw "Identity Publisher is empty" }
    if ($ExpectedPublisher -and $manifestPublisher -ne $ExpectedPublisher) {
        throw "Identity Publisher '$manifestPublisher' != expected '$ExpectedPublisher'"
    }

    $aliasNode = $xml.SelectSingleNode("//uap5:Extension[@Category='windows.appExecutionAlias' and @Executable='offlook-cli.exe']/uap5:AppExecutionAlias/uap5:ExecutionAlias[@Alias='offlook-cli.exe']", $ns)
    if (-not $aliasNode) {
        throw "AppxManifest.xml missing AppExecutionAlias for offlook-cli.exe"
    }

    $runFullTrust = $xml.SelectSingleNode("/m:Package/m:Capabilities/rescap:Capability[@Name='runFullTrust']", $ns)
    if (-not $runFullTrust) {
        throw "AppxManifest.xml missing runFullTrust capability"
    }

    $requiredFiles = @(
        "offlook.exe",
        "offlook-cli.exe",
        "resources.pri",
        "Assets\StoreLogo.scale-100.png",
        "Assets\StoreLogo.scale-200.png",
        "Assets\Square44x44Logo.scale-100.png",
        "Assets\Square44x44Logo.scale-200.png",
        "Assets\Square150x150Logo.scale-100.png",
        "Assets\Square150x150Logo.scale-200.png",
        "Assets\Wide310x150Logo.scale-100.png",
        "Assets\Wide310x150Logo.scale-200.png"
    )
    foreach ($n in 16, 24, 32, 48, 256) {
        $requiredFiles += "Assets\Square44x44Logo.targetsize-$n.png"
        $requiredFiles += "Assets\Square44x44Logo.targetsize-$($n)_altform-unplated.png"
    }
    foreach ($rel in $requiredFiles) {
        $full = Join-Path $unpackDir $rel
        if (-not (Test-Path -LiteralPath $full) -or (Get-Item -LiteralPath $full).Length -le 0) {
            throw "MSIX missing required payload file: $rel"
        }
    }

    foreach ($forbidden in @("offlook-updater.exe", "resources\build.json")) {
        if (Test-Path -LiteralPath (Join-Path $unpackDir $forbidden)) {
            throw "MSIX contains forbidden file: $forbidden"
        }
    }

    if ($VerifySigned) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zip = [IO.Compression.ZipFile]::OpenRead($absMsix)
        try {
            $sigEntry = $zip.Entries | Where-Object { $_.FullName -eq "AppxSignature.p7x" } | Select-Object -First 1
            if (-not $sigEntry -or $sigEntry.Length -le 0) {
                throw "Signed MSIX missing AppxSignature.p7x"
            }
        } finally {
            $zip.Dispose()
        }

        $sig = Get-AuthenticodeSignature -LiteralPath $absMsix
        if ($sig.Status -ne "Valid") {
            throw "MSIX Authenticode status is '$($sig.Status)' (expected Valid)"
        }
        if (-not $sig.TimeStamperCertificate) {
            throw "MSIX Authenticode signature is missing RFC3161 timestamp"
        }
        if (-not $sig.SignerCertificate -or $sig.SignerCertificate.Subject -ne $manifestPublisher) {
            throw "MSIX SignerCertificate.Subject '$($sig.SignerCertificate.Subject)' != AppxManifest Publisher '$manifestPublisher'"
        }

        foreach ($bin in @("offlook.exe", "offlook-cli.exe")) {
            $binPath = Join-Path $unpackDir $bin
            $binSig = Get-AuthenticodeSignature -LiteralPath $binPath
            if ($binSig.Status -ne "Valid") {
                throw "Unpacked $bin Authenticode status is '$($binSig.Status)' (expected Valid)"
            }
            if (-not $binSig.TimeStamperCertificate) {
                throw "Unpacked $bin Authenticode signature is missing RFC3161 timestamp"
            }
        }

        # Best-effort local Add-AppxPackage check if supported on this Windows host.
        # Only swallow explicit host/policy codes (AppXSvc disabled or sideloading disallowed); fail on real package errors.
        if (Get-Command Add-AppxPackage -ErrorAction SilentlyContinue) {
            $installedPkg = $null
            $sideloaded = $false
            try {
                Add-AppxPackage -Path $absMsix -ErrorAction Stop
                $installedPkg = Get-AppxPackage -Name "surf.afk.offlook" -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($installedPkg) { $sideloaded = $true }
            } catch {
                $errMsg = $_.Exception.ToString()
                $hr = if ($_.Exception.HResult) { '0x{0:X8}' -f ($_.Exception.HResult -band 0xFFFFFFFFL) } else { '' }
                $envUnsupported = ($hr -in @('0x80070422', '0x80073CFF', '0x8007041D', '0x80070424')) -or
                    ($errMsg -match '0x80070422|0x80073CFF|0x8007041D|0x80070424')
                if ($envUnsupported) {
                    Write-Host "verify-win-msix.ps1: Add-AppxPackage skipped on this runner ($hr $($_.Exception.Message))"
                } else {
                    throw
                }
            }
            if ($sideloaded) {
                try {
                    $aliasExe = Join-Path $env:LOCALAPPDATA "Microsoft\WindowsApps\offlook-cli.exe"
                    if (-not (Test-Path -LiteralPath $aliasExe)) {
                        throw "Installed MSIX did not register AppExecutionAlias at $aliasExe"
                    }
                    $cliHelp = & $aliasExe --help 2>&1
                    if ($LASTEXITCODE -ne 0) {
                        throw "Installed MSIX $aliasExe --help failed (exit $LASTEXITCODE): $cliHelp"
                    }
                    Write-Host "verify-win-msix.ps1: Add-AppxPackage + $aliasExe --help PASS"
                } finally {
                    Remove-AppxPackage -Package $installedPkg.PackageFullName -ErrorAction SilentlyContinue
                }
            }
        }
    }

    Write-Host "verify-win-msix.ps1: PASS (version $expectedMsixVersion, publisher $manifestPublisher, signed=$VerifySigned)"
} finally {
    if (Test-Path -LiteralPath $unpackDir) {
        Remove-Item -Recurse -Force -LiteralPath $unpackDir -ErrorAction SilentlyContinue
    }
}
