# ==============================================================================
# Spector Standalone Binary Installer (Windows PowerShell)
# https://github.com/Shironim/spector
# ==============================================================================

[CmdletBinding()]
param (
    [string]$Version = $env:VERSION,
    [string]$InstallDir = $env:SPECTOR_INSTALL_DIR
)

$ErrorActionPreference = "Stop"

$Repo = "Shironim/spector"
$BinaryName = "spector.exe"

function Write-Info {
    param([string]$Message)
    Write-Host "[info] " -ForegroundColor Cyan -NoNewline
    Write-Host $Message
}

function Write-Success {
    param([string]$Message)
    Write-Host "[success] " -ForegroundColor Green -NoNewline
    Write-Host $Message -ForegroundColor White
}

function Write-Warn {
    param([string]$Message)
    Write-Host "[warn] " -ForegroundColor Yellow -NoNewline
    Write-Host $Message
}

function Write-Err {
    param([string]$Message)
    Write-Host "[error] " -ForegroundColor Red -NoNewline
    Write-Host $Message
    exit 1
}

# 1. Architecture Check
$Arch = if ([System.Environment]::Is64BitOperatingSystem) { "x64" } else { "x86" }
if ($Arch -ne "x64") {
    Write-Err "Spector only supports 64-bit Windows architectures (x64)."
}

$Target = "spector-windows-x64.exe"
Write-Info "Detected Windows x64 architecture (target: $Target)"

# 2. Determine download URL
if ($Version) {
    if ($Version -notmatch '^v?[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$') {
        Write-Err "Invalid Version format: '$Version'. Expected semantic version (e.g., 1.2.3 or v1.2.3)."
    }
    $BaseUrl = "https://github.com/$Repo/releases/download/$Version"
    Write-Info "Installing specified version: $Version"
} else {
    $BaseUrl = "https://github.com/$Repo/releases/latest/download"
    Write-Info "Fetching latest release from GitHub..."
}

$DownloadUrl = "$BaseUrl/$Target"
$ChecksumUrl = "$BaseUrl/checksums.txt"

# 3. Determine Installation Directory
if (-not $InstallDir) {
    $InstallDir = Join-Path $env:LOCALAPPDATA "Programs\spector"
}

if (-not (Test-Path $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

$TargetFile = Join-Path $InstallDir $BinaryName
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ([System.Guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
    $TempBin = Join-Path $TempDir $BinaryName
    Write-Info "Downloading $Target..."

    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $DownloadUrl -OutFile $TempBin -UseBasicParsing

    # 4. Mandatory Checksum Verification (fail-closed)
    $TempChecksums = Join-Path $TempDir "checksums.txt"
    try {
        Invoke-WebRequest -Uri $ChecksumUrl -OutFile $TempChecksums -UseBasicParsing -ErrorAction Stop
    } catch {
        Write-Err "Failed to download checksums from: $ChecksumUrl"
    }

    if (-not (Test-Path $TempChecksums) -or (Get-Item $TempChecksums).Length -eq 0) {
        Write-Err "Downloaded checksums.txt is empty. Aborting installation."
    }

    Write-Info "Verifying SHA256 checksum..."
    $ChecksumContent = Get-Content $TempChecksums
    $ExpectedHash = $null
    foreach ($Line in $ChecksumContent) {
        $Trimmed = $Line.Trim()
        if ($Trimmed -match '^([a-fA-F0-9]{64})\s+\*?(.+)$') {
            $EntryFile = [System.IO.Path]::GetFileName($Matches[2].Trim())
            if ($EntryFile -ceq $Target) {
                $ExpectedHash = $Matches[1].ToLower()
                break
            }
        }
    }

    if (-not $ExpectedHash) {
        Write-Err "No valid SHA256 checksum entry found for '$Target' in checksums.txt. Aborting."
    }

    $ActualHash = (Get-FileHash -Path $TempBin -Algorithm SHA256).Hash.ToLower()
    if ($ExpectedHash -ne $ActualHash) {
        Write-Err "Checksum verification failed! Expected: $ExpectedHash, Actual: $ActualHash"
    }
    Write-Info "Checksum verified: $ActualHash"

    # 5. Move binary into place
    Move-Item -Path $TempBin -Destination $TargetFile -Force
} finally {
    if (Test-Path $TempDir) {
        Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 6. Check and Update User PATH
$UserPath = [System.Environment]::GetEnvironmentVariable("Path", [System.EnvironmentVariableTarget]::User)
$PathEntries = $UserPath -split ';' | Where-Object { $_ -ne "" }

if ($PathEntries -notcontains $InstallDir) {
    Write-Info "Adding $InstallDir to User PATH..."
    $NewPath = if ($UserPath) { "$UserPath;$InstallDir" } else { $InstallDir }
    [System.Environment]::SetEnvironmentVariable("Path", $NewPath, [System.EnvironmentVariableTarget]::User)
    $env:Path = "$env:Path;$InstallDir"
    Write-Warn "Open a new terminal window to use 'spector' globally."
}

Write-Host ""
Write-Success "Spector installed at: $TargetFile"

try {
    $VersionOutput = & $TargetFile --version
    Write-Host "       v$VersionOutput" -ForegroundColor Gray
} catch {
    # Non-blocking if execution fails in restricted PowerShell session
}

Write-Host ""
Write-Host "Quick Start:" -ForegroundColor White
Write-Host "  1. Run 'spector init' in your project root to install the spector-inspect skill."
Write-Host "  2. Configure 'spector serve' in your MCP client."
Write-Host ""
