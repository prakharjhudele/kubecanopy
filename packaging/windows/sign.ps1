param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string] $File
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $File -PathType Leaf)) {
    throw "Signing target not found: $File"
}

$pfx = $env:WINDOWS_CERTIFICATE_PFX
$password = $env:WINDOWS_CERTIFICATE_PASSWORD
if ([string]::IsNullOrWhiteSpace($pfx) -or [string]::IsNullOrWhiteSpace($password)) {
    Write-Host "Windows signing secrets are not configured; leaving $File unsigned."
    exit 0
}
if (-not (Test-Path -LiteralPath $pfx -PathType Leaf)) {
    throw "WINDOWS_CERTIFICATE_PFX does not exist: $pfx"
}

$signtool = Get-Command signtool.exe -ErrorAction SilentlyContinue
if (-not $signtool) {
    $kits = "${env:ProgramFiles(x86)}\Windows Kits\10\bin"
    $signtool = Get-ChildItem -Path "$kits\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending |
        Select-Object -First 1
}
if (-not $signtool) {
    throw "signtool.exe was not found. Install the Windows SDK."
}

$signtoolPath = if ($signtool -is [System.Management.Automation.ApplicationInfo]) { $signtool.Source } else { $signtool.FullName }
$timestamp = if ([string]::IsNullOrWhiteSpace($env:WINDOWS_TIMESTAMP_URL)) {
    "http://timestamp.digicert.com"
} else {
    $env:WINDOWS_TIMESTAMP_URL
}

Write-Host "Signing $File"
& $signtoolPath sign /fd sha256 /tr $timestamp /td sha256 /f $pfx /p $password $File
if ($LASTEXITCODE -ne 0) {
    throw "signtool sign failed for $File (exit $LASTEXITCODE)"
}

& $signtoolPath verify /pa /v $File
if ($LASTEXITCODE -ne 0) {
    throw "signtool verify failed for $File (exit $LASTEXITCODE)"
}

Write-Host "Signed and verified $File"