#Requires -Version 5.1
<#
.SYNOPSIS
    Shadow Swap - Windows local test handoff for Esmeralda L1 HTLC qualification.

.DESCRIPTION
    Sets up a dedicated Esmeralda testnet wallet (completely separate from any existing
    Tari Universe Desktop wallet) and runs the supervised L1 HTLC qualification test suite.

    WARNING: This script uses a SEPARATE test wallet with its own seed. It does NOT
    use, touch, or require your existing Tari Universe Desktop wallet. The test wallet
    is for disposable Esmeralda tXTM only. Never put real XTM in this wallet.

    Steps:
      1. GitClone        - clone or update the shadow-swap repository
      2. InstallNode     - verify Node.js >= v20 is available
      3. InstallDeps     - pnpm install (frozen lockfile), build protocol-client, npm ci in tools\l1-companion
      4. GetMinotariBinaries - guide to downloading Minotari binaries from GitHub releases
      5. CreateTestWallet    - write node and wallet config.toml (loopback gRPC, HTLC methods allowed) in a separate data dir
      6. StartWalletAndNode  - print the commands that start minotari_node + minotari_console_wallet (first wallet start creates the wallet)
      7. VerifyPrerequisites - verify versions, network identity, and sync status
      7b. Readiness          - read-only diagnostics (submarine-preflight.mjs): versions, networks, capabilities, prerequisites
     8. RunPreflight        - dry-run to verify wallet connectivity and show faucet address
      9. FundFaucet          - instructions to fund the test wallet from the faucet
     10. RunClaimTest        - submit --test=claim (T01-T07)
     11. RunErrorTest        - submit --test=errors (T08-T11)
     12. RunRefundResume     - resume refund test after timelock expires (~24 h)

.PARAMETER DryRun
    Print commands without executing them. Useful for reviewing what will happen.

.PARAMETER MinotariBinPath
    Path to the directory containing minotari_console_wallet.exe and minotari_node.exe.
    Defaults to "$env:USERPROFILE\.shadow-swap-test-wallet\bin".

.PARAMETER RepoDir
    Where to clone the repository. Defaults to "$env:USERPROFILE\shadow-swap".

.PARAMETER WalletDataDir
    Root directory for the test wallet data files.
    Defaults to "$env:USERPROFILE\.shadow-swap-test-wallet".
    MUST be different from your Tari Universe Desktop data directory.

.EXAMPLE
    .\windows-setup.ps1 -DryRun
    .\windows-setup.ps1 -MinotariBinPath "C:\minotari\bin"
    .\windows-setup.ps1 -MinotariBinPath "C:\minotari\bin" -DryRun

.NOTES
    Repository: https://github.com/GSXRspartan/shadow-swap
    Branch:     -Branch parameter (default: the ccr-7ed06a34-40syzz development branch)
    Faucet:     https://testnet-faucet.supportxtm.com/
    Node.js:    https://nodejs.org/ (minimum v20)
    Minotari:   https://github.com/tari-project/tari/releases
#>

# SCOPE: this script is the WINDOWS-NATIVE workflow for the L1-only HTLC qualification (esmeralda-htlc.mjs). It does not
# run the cross-layer agent: that needs the Linux ootle-submarine-esmeralda binary and a wallet on the same loopback, so
# it runs entirely inside WSL2 (see docs/TESTNET-OPERATOR-HANDOFF.md). Do not point a WSL process at a Windows wallet.
#
# IMPORTANT - CLI FLAG NOTICE (D1)
# The flag names and default values used in this script were verified against
# a specific release of the Minotari suite. Flag names and paths can change
# between releases. Before running, verify every flag below with:
#   & "$MinotariBinPath\minotari_console_wallet.exe" --help
#   & "$MinotariBinPath\minotari_node.exe" --help
# If a flag is unrecognised, check the release notes and update accordingly.
# This script is NOT a substitute for reading the official release documentation.

[CmdletBinding()]
param(
    [switch]$DryRun,
    # D6: Selective phase dispatch. 'all' runs every step; others run only the named phase.
    [ValidateSet('all','setup','preflight','claim','errors','refund')]
    [string]$Phase            = 'all',
    [string]$MinotariBinPath  = "$env:USERPROFILE\.shadow-swap-test-wallet\bin",
    [string]$RepoDir          = "$env:USERPROFILE\shadow-swap",
    # Branch to clone/update. Not main: this is the development branch the handoff was written against.
    [string]$Branch           = 'ccr-7ed06a34-40syzz',
    [string]$WalletDataDir    = "$env:USERPROFILE\.shadow-swap-test-wallet",
    # D8: Use an alternate drive (e.g. 'D:') for large wallet/node data storage.
    [string]$DataDrive        = '',
    # D2: Exact Minotari release tag to download (e.g. 'v1.7.0-esmeralda.0').
    # Leave empty to use whatever is already in $MinotariBinPath.
    [string]$MinotariReleaseTag = '',
    # D3: Directory for isolated wallet/node log files.
    [string]$LogDir           = ''
)

# Apply $DataDrive override to derived path defaults if set (D8)
if ($DataDrive -ne '') {
    $drive = $DataDrive.TrimEnd('\').TrimEnd(':') + ':'
    if ($WalletDataDir -eq "$env:USERPROFILE\.shadow-swap-test-wallet") {
        $WalletDataDir   = "$drive\.shadow-swap-test-wallet"
    }
    if ($MinotariBinPath -eq "$env:USERPROFILE\.shadow-swap-test-wallet\bin") {
        $MinotariBinPath = "$drive\.shadow-swap-test-wallet\bin"
    }
}
# Default $LogDir to WalletDataDir\logs (D3)
if ($LogDir -eq '') { $LogDir = Join-Path $WalletDataDir "logs" }

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$WalletGrpc   = '127.0.0.1:18143'
$BaseNodeGrpc = '127.0.0.1:18142'
$RepoBranch   = $Branch
$RepoUrl      = 'https://github.com/GSXRspartan/shadow-swap.git'
$FaucetUrl    = 'https://testnet-faucet.supportxtm.com/'
$TestScript   = 'tools\l1-companion\test\esmeralda-htlc.mjs'

function Write-Step {
    param([string]$Title)
    Write-Host ""
    Write-Host ("=" * 70) -ForegroundColor Cyan
    Write-Host "  $Title" -ForegroundColor Cyan
    Write-Host ("=" * 70) -ForegroundColor Cyan
}

function Invoke-Step {
    param([string]$Description, [scriptblock]$Command)
    Write-Host "  > $Description" -ForegroundColor Yellow
    if ($DryRun) {
        Write-Host "    [DRY-RUN] Would run: $($Command.ToString().Trim())" -ForegroundColor DarkGray
    } else {
        & $Command
    }
}

function Assert-NodeVersion {
    $nodeVer = & node --version 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $nodeVer) {
        throw "Node.js not found. Install v20+ from https://nodejs.org/"
    }
    $major = [int]($nodeVer -replace '^v(\d+).*', '$1')
    if ($major -lt 20) {
        throw "Node.js v$major found, but v20+ is required. Download from https://nodejs.org/"
    }
    Write-Host "  Node.js: $nodeVer" -ForegroundColor Green
}

# D5: Assert-ExitCode - call after every external command that must succeed.
function Assert-ExitCode {
    param([string]$Label)
    if ($LASTEXITCODE -ne 0) {
        throw "Command failed (exit $LASTEXITCODE): $Label"
    }
}

# Test-BinaryFlag - verify a flag appears in a binary's --help output.
# Usage: Test-BinaryFlag -Exe "minotari_node.exe" -Flag "--grpc-enabled"
function Test-BinaryFlag {
    param(
        [string]$Exe,
        [string]$Flag
    )
    if (-not (Test-Path $Exe)) {
        Write-Host "  SKIP flag check (binary not found): $Exe" -ForegroundColor DarkGray
        return
    }
    $helpText = & $Exe --help 2>&1
    if ($helpText -match [regex]::Escape($Flag)) {
        Write-Host "  FLAG OK: $Flag supported by $([System.IO.Path]::GetFileName($Exe))" -ForegroundColor Green
    } else {
        Write-Host "  FLAG WARNING: '$Flag' not found in --help output of $([System.IO.Path]::GetFileName($Exe))" -ForegroundColor Yellow
        Write-Host "    LOCAL_VERIFICATION_REQUIRED: confirm the correct flag for your release." -ForegroundColor Yellow
        Write-Host "    Run: & '$Exe' --help | Select-String '$Flag'" -ForegroundColor DarkGray
    }
}

# Step-VerifyChecksums - display SHA256 of each binary and prompt for out-of-band verification.
function Step-VerifyChecksums {
    Write-Step "4b. VERIFY BINARY CHECKSUMS"
    Write-Host ""
    Write-Host "  LOCAL_VERIFICATION_REQUIRED: Compare checksums against the official release." -ForegroundColor Yellow
    Write-Host "  Official checksums are published in the GitHub release notes." -ForegroundColor Yellow
    Write-Host "  Reference: https://github.com/tari-project/tari/releases" -ForegroundColor Cyan
    Write-Host ""

    $walletExe = Join-Path $MinotariBinPath "minotari_console_wallet.exe"
    $nodeExe   = Join-Path $MinotariBinPath "minotari_node.exe"

    foreach ($bin in @($walletExe, $nodeExe)) {
        if (Test-Path $bin) {
            if (-not $DryRun) {
                $hash = (Get-FileHash -Algorithm SHA256 $bin).Hash
                Write-Host "  SHA256($([System.IO.Path]::GetFileName($bin))):"
                Write-Host "    $hash" -ForegroundColor Cyan
                Write-Host "    LOCAL_VERIFICATION_REQUIRED: confirm this matches the GitHub release checksum." -ForegroundColor Yellow
            } else {
                Write-Host "  [DRY-RUN] Would compute SHA256 for: $bin" -ForegroundColor DarkGray
            }
        } else {
            Write-Host "  SKIP checksum (not found): $bin" -ForegroundColor DarkGray
        }
    }
    Write-Host ""
    Write-Host "  To verify manually in PowerShell:" -ForegroundColor DarkGray
    Write-Host "    Get-FileHash -Algorithm SHA256 '$walletExe'" -ForegroundColor DarkGray
    Write-Host "    Get-FileHash -Algorithm SHA256 '$nodeExe'" -ForegroundColor DarkGray
    Write-Host ""
}

# --- Step 1: Git clone / update -----------------------------------------------

function Step-GitClone {
    Write-Step "1. CLONE / UPDATE REPOSITORY"
    Write-Host "  Repo:   $RepoUrl"
    Write-Host "  Branch: $RepoBranch"
    Write-Host "  Dir:    $RepoDir"

    if (Test-Path "$RepoDir\.git") {
        Invoke-Step "Fetch branch $RepoBranch" {
            git -C $RepoDir fetch origin $RepoBranch
            Assert-ExitCode 'git fetch'
            git -C $RepoDir checkout $RepoBranch
            Assert-ExitCode 'git checkout'
            git -C $RepoDir pull --ff-only origin $RepoBranch
            Assert-ExitCode 'git pull'
        }
    } else {
        Invoke-Step "Clone repository" {
            git clone --branch $RepoBranch $RepoUrl $RepoDir
            Assert-ExitCode 'git clone'
        }
    }
    Write-Host "  Repository ready at: $RepoDir" -ForegroundColor Green
}

# --- Step 2: Verify Node.js ---------------------------------------------------

function Step-InstallNode {
    Write-Step "2. VERIFY NODE.JS"
    Write-Host "  Minimum required: Node.js v20"
    if (-not $DryRun) { Assert-NodeVersion }
    else { Write-Host "  [DRY-RUN] Would check: node --version (requires v20+)" -ForegroundColor DarkGray }
}

# --- Step 3: Install dependencies --------------------------------------------

function Step-InstallDeps {
    Write-Step "3. INSTALL DEPENDENCIES AND BUILD"
    Write-Host "  The repository is a pnpm 9 workspace; the companion has its own package.json and imports"
    Write-Host "  packages\protocol-client\dist, which must be built first."
    Invoke-Step "Install pnpm 9 if missing (corepack, else npm -g)" {
        if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
            try {
                corepack enable
                corepack prepare pnpm@9.15.9 --activate
            } catch {
                Write-Host "  corepack unavailable ($($_.Exception.Message)); installing pnpm with npm" -ForegroundColor Yellow
                npm install --global pnpm@9.15.9
                Assert-ExitCode 'npm install --global pnpm'
            }
        }
        pnpm --version
    }
    Invoke-Step "pnpm install --frozen-lockfile in $RepoDir" {
        Push-Location $RepoDir
        try { pnpm install --frozen-lockfile; Assert-ExitCode 'pnpm install' } finally { Pop-Location }
    }
    Invoke-Step "Build protocol-client (the companion imports its dist)" {
        Push-Location $RepoDir
        try { pnpm --filter '@tari-ootle/protocol-client' run build; Assert-ExitCode 'pnpm build protocol-client' } finally { Pop-Location }
    }
    Invoke-Step "npm ci in tools\l1-companion" {
        Push-Location (Join-Path $RepoDir 'tools\l1-companion')
        try { npm ci --no-audit --no-fund; Assert-ExitCode 'npm ci (l1-companion)' } finally { Pop-Location }
    }
    Write-Host "  Dependencies installed and protocol-client built." -ForegroundColor Green
}

# --- Step 4: Get Minotari binaries --------------------------------------------

function Step-GetMinotariBinaries {
    Write-Step "4. MINOTARI BINARIES"
    Write-Host ""
    Write-Host "  You need: minotari_console_wallet.exe and minotari_node.exe"
    Write-Host ""
    Write-Host "  MANUAL DOWNLOAD REQUIRED:" -ForegroundColor Yellow
    Write-Host "  1. Open in your browser: https://github.com/tari-project/tari/releases"
    if ($MinotariReleaseTag -ne '') {
        Write-Host "  2. Download release tag: $MinotariReleaseTag" -ForegroundColor Cyan
        Write-Host "     (Verify this tag is still current - check the releases page above.)"
    } else {
        Write-Host "  2. Find the latest release for 'esmeralda' network (pre-release tag)"
        Write-Host "     TIP: Pass -MinotariReleaseTag 'v1.x.y-esmeralda.z' to pin a specific release."
    }
    Write-Host "  3. Download the Windows x64 archive (tari_suite-*.exe or .zip)"
    Write-Host "  4. Extract to: $MinotariBinPath"
    Write-Host "  5. Verify: minotari_console_wallet.exe and minotari_node.exe are present"
    Write-Host ""
    Write-Host "  CLI FLAG NOTICE: Verify all flags used by this script with --help on your release."
    Write-Host ""
    Write-Host "  Checking for existing binaries at: $MinotariBinPath"

    $walletExe = Join-Path $MinotariBinPath "minotari_console_wallet.exe"
    $nodeExe   = Join-Path $MinotariBinPath "minotari_node.exe"

    if (-not $DryRun) {
        if (Test-Path $walletExe) {
            $v = & $walletExe --version 2>$null
            Write-Host "  minotari_console_wallet.exe: $v" -ForegroundColor Green
            # Verify critical flags are present in this release
            Test-BinaryFlag -Exe $walletExe -Flag "--network"
            Test-BinaryFlag -Exe $walletExe -Flag "--base-path"
            Test-BinaryFlag -Exe $walletExe -Flag "--config"
        } else {
            Write-Host "  minotari_console_wallet.exe: NOT FOUND at $walletExe" -ForegroundColor Red
            Write-Host "  Please download from https://github.com/tari-project/tari/releases" -ForegroundColor Red
        }
        if (Test-Path $nodeExe) {
            $v = & $nodeExe --version 2>$null
            Write-Host "  minotari_node.exe: $v" -ForegroundColor Green
            # Verify critical flags are present in this release
            Test-BinaryFlag -Exe $nodeExe -Flag "--network"
            Test-BinaryFlag -Exe $nodeExe -Flag "--base-path"
            Test-BinaryFlag -Exe $nodeExe -Flag "--config"
            Test-BinaryFlag -Exe $nodeExe -Flag "--non-interactive-mode"
        } else {
            Write-Host "  minotari_node.exe: NOT FOUND at $nodeExe" -ForegroundColor Red
        }
    } else {
        Write-Host "  [DRY-RUN] Would check for binaries at $MinotariBinPath" -ForegroundColor DarkGray
        Write-Host "  [DRY-RUN] Would verify flags: --network, --base-path, --config (wallet)" -ForegroundColor DarkGray
        Write-Host "  [DRY-RUN] Would verify flags: --network, --base-path, --config, --non-interactive-mode (node)" -ForegroundColor DarkGray
    }
}

# --- Step 5: Node and wallet configuration -----------------------------------

# Config shape and key names (grpc_server_allow_methods, snake_case method names) are the ones tools/submarine-localnet/
# minotari-localnet.sh uses against real Minotari binaries. The Esmeralda-specific values (scanning endpoint, peers) have
# NOT been verified against a live Esmeralda release from the cloud: check them against the release notes.
$NodeConfigTemplate = @'
[base_node]
network = "esmeralda"
grpc_enabled = true
grpc_address = "/ip4/127.0.0.1/tcp/18142"
grpc_server_allow_methods = [
  "get_version", "get_tip_info", "fetch_matching_utxos", "search_payment_references_via_output_hash",
]
[base_node.http_wallet_query_service]
port = 9000
listen_ip = "127.0.0.1"
external_address = "http://127.0.0.1:9000"
'@

$WalletConfigTemplate = @'
[wallet]
network = "esmeralda"
grpc_enabled = true
grpc_address = "/ip4/127.0.0.1/tcp/18143"
http_server_url = "http://127.0.0.1:9000"
fallback_http_server_url = "http://127.0.0.1:9000"
grpc_server_allow_methods = [
  "get_version", "get_balance", "get_address", "get_complete_address", "get_transaction_info",
  "send_sha_atomic_swap_transaction", "claim_sha_atomic_swap_transaction", "claim_htlc_refund_transaction",
]
'@

function Step-CreateTestWallet {
    Write-Step "5. WRITE NODE AND TEST-WALLET CONFIGURATION"
    Write-Host ""
    Write-Host "  *** IMPORTANT ***" -ForegroundColor Yellow
    Write-Host "  The test wallet is SEPARATE from your Tari Universe Desktop wallet and uses its own data dir." -ForegroundColor Yellow
    Write-Host "  It is created on its FIRST START (Step 6), where you choose its password and see its seed words." -ForegroundColor Yellow
    Write-Host "  Use it for DISPOSABLE Esmeralda tXTM only." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  Data dir: $WalletDataDir"

    $nodeDir     = Join-Path $WalletDataDir 'node'
    $walletDir   = Join-Path $WalletDataDir 'wallet'
    $nodeConfig  = Join-Path $nodeDir 'config.toml'
    $walletConfig = Join-Path $walletDir 'config.toml'

    Invoke-Step "Write config.toml files (existing files are kept)" {
        New-Item -ItemType Directory -Force -Path $nodeDir, $walletDir | Out-Null
        foreach ($pair in @(@($nodeConfig, $NodeConfigTemplate), @($walletConfig, $WalletConfigTemplate))) {
            if (Test-Path $pair[0]) {
                Write-Host "  Kept existing $($pair[0])" -ForegroundColor Green
            } else {
                Set-Content -Path $pair[0] -Value $pair[1] -Encoding Ascii
                Write-Host "  Wrote $($pair[0])" -ForegroundColor Green
            }
        }
    }
    Write-Host ""
    Write-Host "  The wallet allows ONLY: get_version, get_balance, get_address, get_complete_address, get_transaction_info," -ForegroundColor DarkGray
    Write-Host "  send_sha_atomic_swap_transaction, claim_sha_atomic_swap_transaction, claim_htlc_refund_transaction." -ForegroundColor DarkGray
}

# --- Step 6: Start wallet and node --------------------------------------------

function Step-StartWalletAndNode {
    Write-Step "6. START BASE NODE AND WALLET"
    Write-Host ""
    Write-Host "  Open TWO separate PowerShell windows and run:"

    $nodeExe      = Join-Path $MinotariBinPath "minotari_node.exe"
    $walletExe    = Join-Path $MinotariBinPath "minotari_console_wallet.exe"
    $nodeDir      = Join-Path $WalletDataDir 'node'
    $walletDir    = Join-Path $WalletDataDir 'wallet'
    $nodeLogFile   = Join-Path $LogDir "minotari_node.log"
    $walletLogFile = Join-Path $LogDir "minotari_wallet.log"

    if (-not $DryRun) {
        New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
    }

    Write-Host ""
    Write-Host "  === WINDOW 1: Base Node ===" -ForegroundColor Cyan
    Write-Host "  & '$nodeExe' --network esmeralda -b '$nodeDir' -c '$(Join-Path $nodeDir 'config.toml')' --non-interactive-mode 2>&1 | Tee-Object '$nodeLogFile'" -ForegroundColor White
    Write-Host ""
    Write-Host "  === WINDOW 2: Wallet (first start creates the wallet: choose a password, note the seed words offline) ===" -ForegroundColor Cyan
    Write-Host "  & '$walletExe' --network esmeralda -b '$walletDir' -c '$(Join-Path $walletDir 'config.toml')'" -ForegroundColor White
    Write-Host ""
    Write-Host "  Logs: $LogDir" -ForegroundColor DarkGray
    Write-Host "  Wait for the base node to sync to the tip (this may take 30+ minutes) before continuing." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  NOTES:" -ForegroundColor Cyan
    Write-Host "   - gRPC is bound to 127.0.0.1 (loopback only); the companion refuses any other address"
    Write-Host "   - Run node, wallet and every Shadow Swap command in THIS Windows environment. A process inside WSL2"
    Write-Host "     cannot reach this wallet on its 127.0.0.1 (unless WSL mirrored networking is enabled)."
    Write-Host "   - -b/-c are the base-path and config flags used by the localnet harness; confirm with --help on your release"
}

# --- Step 7b: Read-only readiness diagnostics ---------------------------------

function Step-Readiness {
    Write-Step "7b. READ-ONLY READINESS DIAGNOSTICS"
    Write-Host ""
    Write-Host "  Reads versions, networks, wallet/indexer capabilities and prerequisites. Signs and sends nothing."
    Write-Host "  Exit codes: 0 ready | 1 a local prerequisite failed | 2 incomplete install or bad arguments |"
    Write-Host "              3 local setup fine but the network is not (yet) compatible. Outside WSL the Ootle tool"
    Write-Host "              (Linux binary) is absent, so l2.ootle-tool is expected to FAIL on this Windows-native path."
    $jsonFile = Join-Path $LogDir 'readiness-esmeralda.json'
    Invoke-Step "Readiness diagnostics (read-only)" {
        Push-Location $RepoDir
        try {
            New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
            node tools\l1-companion\submarine-preflight.mjs --network esmeralda --wallet-grpc $WalletGrpc --base-node-grpc $BaseNodeGrpc --json-file $jsonFile
            Write-Host "  Exit code $LASTEXITCODE. Machine-readable report: $jsonFile" -ForegroundColor Cyan
        } finally { Pop-Location }
    }
}

# --- Step 7: Verify prerequisites ---------------------------------------------

function Step-VerifyPrerequisites {
    Write-Step "7. VERIFY PREREQUISITES"
    Write-Host ""
    Write-Host "  Run the preflight check (connects to wallet, verifies network identity):"
    Write-Host ""
    $cmd = "node '$RepoDir\$TestScript' --plan-only"
    Write-Host "  $cmd" -ForegroundColor White
    Write-Host ""
    Invoke-Step "Run --plan-only (no wallet connection)" {
        Push-Location $RepoDir
        try { node $TestScript --plan-only } finally { Pop-Location }
    }
}

# --- Step 8: Run preflight (dry-run) -----------------------------------------

function Step-RunPreflight {
    Write-Step "8. DRY-RUN PREFLIGHT"
    Write-Host ""
    Write-Host "  Connects to wallet, checks network identity and balance."
    Write-Host "  Shows your wallet address for faucet funding."
    Write-Host "  No transactions submitted."
    Write-Host ""
    $cmd = "node '$RepoDir\$TestScript' --dry-run --walletd=$WalletGrpc --base-node=$BaseNodeGrpc"
    Write-Host "  $cmd" -ForegroundColor White
    Write-Host ""
    Invoke-Step "Dry-run preflight" {
        Push-Location $RepoDir
        try { node $TestScript --dry-run --walletd=$WalletGrpc --base-node=$BaseNodeGrpc } finally { Pop-Location }
    }
}

# --- Step 9: Fund from faucet -------------------------------------------------

function Step-FundFaucet {
    Write-Step "9. FUND TEST WALLET FROM FAUCET"
    Write-Host ""
    Write-Host "  HOW TO FIND YOUR TEST WALLET ADDRESS:" -ForegroundColor Cyan
    Write-Host "  -----------------------------------------------------------------"
    Write-Host "  The dry-run preflight (Step 8) printed your wallet address."
    Write-Host "  Look in that output for lines like:" -ForegroundColor DarkGray
    Write-Host "    'Public key / interactive address: ...' " -ForegroundColor DarkGray
    Write-Host "    'One-sided address: ...'               " -ForegroundColor DarkGray
    Write-Host "  LOCAL_VERIFICATION_REQUIRED: Copy the address from that dry-run output." -ForegroundColor Yellow
    Write-Host "  Use the base58 or emoji-ID format printed - NOT raw 64-char hex bytes." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  !! SAFETY: This test wallet is SEPARATE from any other Tari wallet." -ForegroundColor Red
    Write-Host "     Fund ONLY this test wallet address (from the dry-run above)." -ForegroundColor Red
    Write-Host "     Never send real XTM to this wallet." -ForegroundColor Red
    Write-Host ""
    Write-Host "  STEPS:" -ForegroundColor Cyan
    Write-Host "  1. Open in your browser: $FaucetUrl" -ForegroundColor Cyan
    Write-Host "  2. Paste the test wallet address (from the dry-run above) into the faucet." -ForegroundColor Cyan
    Write-Host "  3. Request tXTM and wait for confirmation (a few minutes)." -ForegroundColor Cyan
    Write-Host "  4. After funding, re-run Step 8 (dry-run) and verify balance shows > 0." -ForegroundColor Cyan
    Write-Host ""
    Write-Host "  Minimum required: 0.21 tXTM (two 0.1 tXTM HTLCs + fee buffer)"
    Write-Host "  Recommended:      1.0 tXTM (allows multiple test runs)"
    Write-Host ""
    Write-Host "  Verify balance with another dry-run after funding:"
    Write-Host "  node '$RepoDir\$TestScript' --dry-run" -ForegroundColor White
    Write-Host ""
    Write-Host "  Press Enter when the wallet is funded and you are ready to continue..."
    if (-not $DryRun) { $null = Read-Host }
}

# --- Step 10: Run claim test --------------------------------------------------

function Step-RunClaimTest {
    Write-Step "10. RUN CLAIM TEST (T01-T07)"
    Write-Host ""
    Write-Host "  Submits: Fund HTLC -> observe OUTPUT -> claim -> observe SPENT by CLAIM"
    Write-Host "  Approves each transaction interactively (or use --yes for auto-approve)."
    Write-Host ""
    $cmd = "node '$RepoDir\$TestScript' --submit --test=claim --walletd=$WalletGrpc --base-node=$BaseNodeGrpc"
    Write-Host "  $cmd" -ForegroundColor White
    Write-Host ""
    Invoke-Step "Run claim test (T01-T07)" {
        Push-Location $RepoDir
        try {
            node $TestScript --submit --test=claim --walletd=$WalletGrpc --base-node=$BaseNodeGrpc
        } finally { Pop-Location }
    }
}

# --- Step 11: Run error test --------------------------------------------------

function Step-RunErrorTest {
    Write-Step "11. RUN ERROR PATH TESTS (T08-T11)"
    Write-Host ""
    Write-Host "  Tests: wrong preimage (expect gRPC 3), double-claim (expect gRPC 9),"
    Write-Host "         pre-timelock refund rejection (expect gRPC 9)."
    Write-Host "  T11 creates a pending refund HTLC - record the outputHash it prints."
    Write-Host ""
    $cmd = "node '$RepoDir\$TestScript' --submit --test=errors --walletd=$WalletGrpc --base-node=$BaseNodeGrpc"
    Write-Host "  $cmd" -ForegroundColor White
    Write-Host ""
    Invoke-Step "Run error path tests (T08-T11)" {
        Push-Location $RepoDir
        try {
            node $TestScript --submit --test=errors --walletd=$WalletGrpc --base-node=$BaseNodeGrpc
        } finally { Pop-Location }
    }

    Write-Host ""
    Write-Host "  After T11, copy the output hash printed as 'PENDING REFUND HTLC'." -ForegroundColor Yellow
    Write-Host "  You will need it for Step 12 after the timelock expires (~24 hours)." -ForegroundColor Yellow
}

# --- Step 12: Resume refund test ----------------------------------------------

function Step-RunRefundResume {
    Write-Step "12. RESUME REFUND TEST (T12-T13)"
    Write-Host ""
    Write-Host "  TIMELOCK MATURITY CALCULATION:" -ForegroundColor Cyan
    Write-Host "  -----------------------------------------------------------------"
    Write-Host "  Esmeralda block time is approximately 2 minutes."
    Write-Host "  The HTLC refund timelock is 720 blocks (~24 hours)."
    Write-Host ""
    Write-Host "  To find the current tip height, check the base node log or run:" -ForegroundColor DarkGray
    Write-Host "    node '$RepoDir\$TestScript' --plan-only --base-node=$BaseNodeGrpc" -ForegroundColor DarkGray
    Write-Host ""
    Write-Host "  Maturity = (block height when HTLC was funded) + 720" -ForegroundColor Yellow
    Write-Host "  LOCAL_VERIFICATION_REQUIRED: Record the funding block height from Step 10/11 output." -ForegroundColor Yellow
    Write-Host "  The script printed 'mined_in_block_height: N' - your maturity block is N + 720." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  Example calculation:" -ForegroundColor DarkGray
    Write-Host "    Funded at block 100000  -> refund available at block 100720" -ForegroundColor DarkGray
    Write-Host "    At ~2 min/block: 720 blocks ~ 1440 minutes ~ 24 hours" -ForegroundColor DarkGray
    Write-Host ""
    Write-Host "  Wait: ~720 blocks ~ ~24 hours on Esmeralda before the timelock expires."
    Write-Host "  The pending HTLC output hash was printed at the end of Step 11."
    Write-Host ""
    Write-Host "  Check pending journal entries at any time:"
    Write-Host "  node '$RepoDir\$TestScript' --recover --walletd=$WalletGrpc --base-node=$BaseNodeGrpc" -ForegroundColor White
    Write-Host ""
    Write-Host "  When the timelock has expired, run:"
    Write-Host "  node '$RepoDir\$TestScript' --submit --test=refund --observe=<outputHashHex> --walletd=$WalletGrpc --base-node=$BaseNodeGrpc" -ForegroundColor White
    Write-Host ""
    Write-Host "  Replace <outputHashHex> with the 64-character hash from Step 11."
    Write-Host ""

    $observeHash = ''
    if (-not $DryRun) {
        $observeHash = Read-Host "  Enter the outputHashHex from Step 11 (or press Enter to skip)"
    } else {
        Write-Host "  [DRY-RUN] Would prompt for outputHashHex - skipping Read-Host." -ForegroundColor DarkGray
    }
    if ($observeHash -and $observeHash.Length -eq 64) {
        $cmd = "node '$RepoDir\$TestScript' --submit --test=refund --observe=$observeHash --walletd=$WalletGrpc --base-node=$BaseNodeGrpc"
        Write-Host ""
        Write-Host "  Command: $cmd" -ForegroundColor White
        Invoke-Step "Run refund test (T12-T13)" {
            Push-Location $RepoDir
            try {
                node $TestScript --submit --test=refund --observe=$observeHash --walletd=$WalletGrpc --base-node=$BaseNodeGrpc
            } finally { Pop-Location }
        }
    } else {
        Write-Host ""
        Write-Host "  Skipping refund resume (no valid hash provided)."
        Write-Host "  Run the command above after the timelock expires (~24 h)."
    }
}

# --- Main ---------------------------------------------------------------------

function Main {
    Write-Host ""
    Write-Host ("*" * 70) -ForegroundColor Magenta
    Write-Host "  Shadow Swap - Esmeralda L1 HTLC Qualification - Windows Setup" -ForegroundColor Magenta
    Write-Host ("*" * 70) -ForegroundColor Magenta
    Write-Host ""
    Write-Host "  *** SAFETY WARNING ***" -ForegroundColor Red
    Write-Host "  This script uses a SEPARATE test wallet with its own seed." -ForegroundColor Red
    Write-Host "  It does NOT use your existing Tari Universe Desktop wallet." -ForegroundColor Red
    Write-Host "  The test wallet is for DISPOSABLE Esmeralda tXTM ONLY." -ForegroundColor Red
    Write-Host ""

    if ($DryRun) {
        Write-Host "  MODE: DRY-RUN - commands will be printed but not executed." -ForegroundColor Yellow
    }

    Write-Host "  Phase:            $Phase"
    Write-Host "  Repo dir:         $RepoDir"
    Write-Host "  Wallet data dir:  $WalletDataDir"
    Write-Host "  Minotari bin dir: $MinotariBinPath"
    Write-Host "  Log dir:          $LogDir"
    Write-Host "  Wallet gRPC:      $WalletGrpc"
    Write-Host "  Base node gRPC:   $BaseNodeGrpc"
    if ($MinotariReleaseTag -ne '') { Write-Host "  Release tag:      $MinotariReleaseTag" }
    Write-Host ""

    # D6: Selective phase dispatch
    $runSetup    = $Phase -in @('all','setup')
    $runPreflight= $Phase -in @('all','preflight')
    $runClaim    = $Phase -in @('all','claim')
    $runErrors   = $Phase -in @('all','errors')
    $runRefund   = $Phase -in @('all','refund')

    if ($runSetup) {
        Step-GitClone
        Step-InstallNode
        Step-InstallDeps
        Step-GetMinotariBinaries
        Step-VerifyChecksums
        Step-CreateTestWallet
        Step-StartWalletAndNode

        Write-Host ""
        Write-Host "  === MANUAL STEP REQUIRED ===" -ForegroundColor Yellow
        Write-Host "  Start the wallet and base node in separate windows (see Step 6 above)." -ForegroundColor Yellow
        Write-Host "  Wait for both to sync before continuing." -ForegroundColor Yellow
        Write-Host "  Press Enter when ready..."
        if (-not $DryRun) { $null = Read-Host }
    }

    if ($runPreflight) {
        Step-VerifyPrerequisites
        Step-Readiness
        Step-RunPreflight
        Step-FundFaucet
    }
    if ($runClaim)  { Step-RunClaimTest  }
    if ($runErrors) { Step-RunErrorTest  }
    if ($runRefund) { Step-RunRefundResume }

    # D7: Qualification checklist instead of COMPLETE banner
    Write-Host ""
    Write-Host ("=" * 70) -ForegroundColor Cyan
    Write-Host "  Shadow Swap - Esmeralda L1 HTLC Qualification Checklist" -ForegroundColor Cyan
    Write-Host ("=" * 70) -ForegroundColor Cyan
    Write-Host ""
    Write-Host "  Qualification levels (check which apply to this run):"
    Write-Host ""
    Write-Host "  [ ] [L1-SIM]  Simulated - walletd-sim, no real consensus (CI only)"
    Write-Host "        Acceptable for unit/integration CI. NOT sufficient for production."
    Write-Host ""
    Write-Host "  [ ] [L1-REAL] Real Esmeralda consensus - verify ALL of the following:"
    Write-Host ""
    Write-Host "    Binary verification (Step 4b):"
    Write-Host "        [ ] SHA256 checksums verified against official GitHub release"
    Write-Host "        [ ] LOCAL_VERIFICATION_REQUIRED marker acknowledged for each flag check"
    Write-Host ""
    Write-Host "    Network qualification (pre-transaction):"
    Write-Host "        [ ] Network gate PASS: Esmeralda network confirmed by base node"
    Write-Host "        [ ] Genesis hash verified (--trust-genesis= or pinned in source)"
    Write-Host "        [ ] Peer count > 0 confirmed before any transaction"
    Write-Host ""
    Write-Host "    Claim path evidence (requires live blockchain confirmation):"
    Write-Host "        [ ] T01-T07 PASS: Fund -> observed OUTPUT -> Claim -> SPENT by CLAIM"
    Write-Host "        [ ] T05 obs2.by === 'CLAIM' confirmed before CLAIMED journal entry"
    Write-Host "        [ ] T06 mined_in_block_height > 0 confirmed (on-chain evidence)"
    Write-Host "        [ ] No FUNDING_INTENT left unresolved in journal after T01-T07"
    Write-Host ""
    Write-Host "    Error path evidence (wallet-level rejection, NOT consensus-level):"
    Write-Host "        [ ] T08 PASS: wrong-preimage rejected (gRPC code 3)"
    Write-Host "        [ ] T09 PASS: double-preimage rejected"
    Write-Host "        [ ] T09b PASS: original claim SPENT by CLAIM before double-claim test"
    Write-Host "        [ ] T10 PASS: double-claim rejected (gRPC code 9); output state verified"
    Write-Host "        [ ] T11 PASS: pre-timelock refund rejected (gRPC code 9)"
    Write-Host ""
    Write-Host "    Refund path evidence (requires ~24 h timelock expiry):"
    Write-Host "        [ ] T12-T13 PASS: refund confirmed SPENT by REFUND"
    Write-Host "        [ ] Maturity block height verified: funding_height + 720 reached"
    Write-Host "        [ ] mined_in_block_height > 0 for refund tx (on-chain evidence)"
    Write-Host ""
    Write-Host "  [ ] [CROSS]   Cross-layer XTM<>TARI - blocked until the network is recorded as compatible (P1/P2)"
    Write-Host "        NOT covered by this script (WSL workflow, docs/TESTNET-OPERATOR-HANDOFF.md)."
    Write-Host ""
    Write-Host "  EVIDENCE LEVELS:" -ForegroundColor Yellow
    Write-Host "  [L1-SIM]  - simulated only; walletd-sim does not submit real transactions." -ForegroundColor Yellow
    Write-Host "  [L1-REAL] T08-T11 - wallet-level rejection confirmed; walletd refused." -ForegroundColor Yellow
    Write-Host "  [L1-REAL] T01-T07, T12-T13 - on-chain evidence; mined_in_block_height > 0." -ForegroundColor Yellow
    Write-Host "  Consensus-level enforcement (T08-T11) requires separate on-chain evidence." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  Reports saved in: $env:USERPROFILE\.shadow-swap-bridge\"
    Write-Host ""
    Write-Host "  Cross-layer writes stay refused on Esmeralda: network-gate.mjs records no compatibility (P1/P2)." -ForegroundColor Yellow
    Write-Host "  Operator consent never substitutes for it. This script does not touch that gate." -ForegroundColor Yellow
    Write-Host ""
}

Main
