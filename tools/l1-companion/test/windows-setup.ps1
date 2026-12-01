#Requires -Version 5.1
<#
.SYNOPSIS
    Shadow Swap — Windows local test handoff for Esmeralda L1 HTLC qualification.

.DESCRIPTION
    Sets up a dedicated Esmeralda testnet wallet (completely separate from any existing
    Tari Universe Desktop wallet) and runs the supervised L1 HTLC qualification test suite.

    WARNING: This script uses a SEPARATE test wallet with its own seed. It does NOT
    use, touch, or require your existing Tari Universe Desktop wallet. The test wallet
    is for disposable Esmeralda tXTM only. Never put real XTM in this wallet.

    Steps:
      1. GitClone        — clone or update the shadow-swap repository
      2. InstallNode     — verify Node.js >= v20 is available
      3. InstallDeps     — npm install pinned dependencies
      4. GetMinotariBinaries — guide to downloading Minotari binaries from GitHub releases
      5. CreateTestWallet    — create a fresh Esmeralda-only test wallet with separate data dir
      6. StartWalletAndNode  — start minotari_console_wallet + minotari_node with loopback gRPC
      7. VerifyPrerequisites — verify versions, network identity, and sync status
      8. RunPreflight        — dry-run to verify wallet connectivity and show faucet address
      9. FundFaucet          — instructions to fund the test wallet from the faucet
     10. RunClaimTest        — submit --test=claim (T01–T07)
     11. RunErrorTest        — submit --test=errors (T08–T11)
     12. RunRefundResume     — resume refund test after timelock expires (~24 h)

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
    Branch:     claude/shadow-swap-production-ic95d9
    Faucet:     https://testnet-faucet.supportxtm.com/
    Node.js:    https://nodejs.org/ (minimum v20)
    Minotari:   https://github.com/tari-project/tari/releases
#>

[CmdletBinding()]
param(
    [switch]$DryRun,
    [string]$MinotariBinPath = "$env:USERPROFILE\.shadow-swap-test-wallet\bin",
    [string]$RepoDir         = "$env:USERPROFILE\shadow-swap",
    [string]$WalletDataDir   = "$env:USERPROFILE\.shadow-swap-test-wallet"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$WalletGrpc   = '127.0.0.1:18143'
$BaseNodeGrpc = '127.0.0.1:18142'
$RepoBranch   = 'claude/shadow-swap-production-ic95d9'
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

# ─── Step 1: Git clone / update ───────────────────────────────────────────────

function Step-GitClone {
    Write-Step "1. CLONE / UPDATE REPOSITORY"
    Write-Host "  Repo:   $RepoUrl"
    Write-Host "  Branch: $RepoBranch"
    Write-Host "  Dir:    $RepoDir"

    if (Test-Path "$RepoDir\.git") {
        Invoke-Step "Fetch branch $RepoBranch" {
            git -C $RepoDir fetch origin $RepoBranch
            git -C $RepoDir checkout $RepoBranch
            git -C $RepoDir pull --ff-only origin $RepoBranch
        }
    } else {
        Invoke-Step "Clone repository" {
            git clone --branch $RepoBranch $RepoUrl $RepoDir
        }
    }
    Write-Host "  Repository ready at: $RepoDir" -ForegroundColor Green
}

# ─── Step 2: Verify Node.js ───────────────────────────────────────────────────

function Step-InstallNode {
    Write-Step "2. VERIFY NODE.JS"
    Write-Host "  Minimum required: Node.js v20"
    if (-not $DryRun) { Assert-NodeVersion }
    else { Write-Host "  [DRY-RUN] Would check: node --version (requires v20+)" -ForegroundColor DarkGray }
}

# ─── Step 3: Install dependencies ────────────────────────────────────────────

function Step-InstallDeps {
    Write-Step "3. INSTALL DEPENDENCIES"
    Write-Host "  Installing pinned npm dependencies (this may take a few minutes)..."
    Invoke-Step "npm install in $RepoDir" {
        Push-Location $RepoDir
        try { npm install } finally { Pop-Location }
    }
    Write-Host "  Dependencies installed." -ForegroundColor Green
}

# ─── Step 4: Get Minotari binaries ────────────────────────────────────────────

function Step-GetMinotariBinaries {
    Write-Step "4. MINOTARI BINARIES"
    Write-Host ""
    Write-Host "  You need: minotari_console_wallet.exe and minotari_node.exe"
    Write-Host ""
    Write-Host "  MANUAL DOWNLOAD REQUIRED:" -ForegroundColor Yellow
    Write-Host "  1. Open in your browser: https://github.com/tari-project/tari/releases"
    Write-Host "  2. Find the latest release for 'esmeralda' network (pre-release tag)"
    Write-Host "  3. Download the Windows x64 archive (tari_suite-*.exe or .zip)"
    Write-Host "  4. Extract to: $MinotariBinPath"
    Write-Host "  5. Verify: minotari_console_wallet.exe and minotari_node.exe are present"
    Write-Host ""
    Write-Host "  Checking for existing binaries at: $MinotariBinPath"

    $walletExe = Join-Path $MinotariBinPath "minotari_console_wallet.exe"
    $nodeExe   = Join-Path $MinotariBinPath "minotari_node.exe"

    if (-not $DryRun) {
        if (Test-Path $walletExe) {
            $v = & $walletExe --version 2>$null
            Write-Host "  minotari_console_wallet.exe: $v" -ForegroundColor Green
        } else {
            Write-Host "  minotari_console_wallet.exe: NOT FOUND at $walletExe" -ForegroundColor Red
            Write-Host "  Please download from https://github.com/tari-project/tari/releases" -ForegroundColor Red
        }
        if (Test-Path $nodeExe) {
            $v = & $nodeExe --version 2>$null
            Write-Host "  minotari_node.exe: $v" -ForegroundColor Green
        } else {
            Write-Host "  minotari_node.exe: NOT FOUND at $nodeExe" -ForegroundColor Red
        }
    } else {
        Write-Host "  [DRY-RUN] Would check for binaries at $MinotariBinPath" -ForegroundColor DarkGray
    }
}

# ─── Step 5: Create test wallet ───────────────────────────────────────────────

function Step-CreateTestWallet {
    Write-Step "5. CREATE DEDICATED ESMERALDA TEST WALLET"
    Write-Host ""
    Write-Host "  *** IMPORTANT ***" -ForegroundColor Yellow
    Write-Host "  This creates a SEPARATE test wallet with its own seed phrase." -ForegroundColor Yellow
    Write-Host "  It has NOTHING to do with your existing Tari Universe Desktop wallet." -ForegroundColor Yellow
    Write-Host "  The test wallet is for DISPOSABLE Esmeralda tXTM only." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  Test wallet data dir: $WalletDataDir"

    $walletDbDir = Join-Path $WalletDataDir "wallet"
    $walletDb    = Join-Path $walletDbDir "wallet.db"
    $walletExe   = Join-Path $MinotariBinPath "minotari_console_wallet.exe"

    if (Test-Path $walletDb) {
        Write-Host "  Test wallet already exists at $walletDb" -ForegroundColor Green
        Write-Host "  (Skipping creation — wallet already initialized)"
        return
    }

    Write-Host ""
    Write-Host "  Running wallet init (interactive — creates new seed phrase):" -ForegroundColor Cyan
    Write-Host "  RECORD YOUR SEED PHRASE when prompted (optional for test wallet)."
    Write-Host ""

    $initCmd = @(
        $walletExe,
        "--network", "esmeralda",
        "--wallet-db-file", $walletDb,
        "--grpc-enabled",
        "--grpc-port", "18143",
        "--grpc-address", "/ip4/127.0.0.1/tcp/18143",
        "--non-interactive-mode",
        "--init"
    )

    Invoke-Step "Initialize test wallet (creates new seed)" {
        Write-Host "  Running: $($initCmd -join ' ')"
        if (-not $DryRun) {
            & $walletExe `
                --network esmeralda `
                --wallet-db-file $walletDb `
                --grpc-enabled `
                --grpc-port 18143 `
                --grpc-address /ip4/127.0.0.1/tcp/18143 `
                --non-interactive-mode `
                --init
        }
    }

    Write-Host "  Test wallet initialized at: $walletDb" -ForegroundColor Green
}

# ─── Step 6: Start wallet and node ────────────────────────────────────────────

function Step-StartWalletAndNode {
    Write-Step "6. START WALLET AND BASE NODE"
    Write-Host ""
    Write-Host "  Open TWO separate PowerShell windows and run:"
    Write-Host ""
    Write-Host "  === WINDOW 1: Base Node ===" -ForegroundColor Cyan

    $nodeDataDir = Join-Path $WalletDataDir "node"
    $nodeExe     = Join-Path $MinotariBinPath "minotari_node.exe"
    $walletExe   = Join-Path $MinotariBinPath "minotari_console_wallet.exe"
    $walletDbDir = Join-Path $WalletDataDir "wallet"
    $walletDb    = Join-Path $walletDbDir "wallet.db"

    Write-Host ""
    Write-Host "  & '$nodeExe' ``" -ForegroundColor White
    Write-Host "      --network esmeralda ``" -ForegroundColor White
    Write-Host "      --data-dir '$nodeDataDir' ``" -ForegroundColor White
    Write-Host "      --grpc-enabled ``" -ForegroundColor White
    Write-Host "      --grpc-port 18142 ``" -ForegroundColor White
    Write-Host "      --grpc-address /ip4/127.0.0.1/tcp/18142" -ForegroundColor White
    Write-Host ""
    Write-Host "  === WINDOW 2: Wallet ===" -ForegroundColor Cyan
    Write-Host ""
    Write-Host "  & '$walletExe' ``" -ForegroundColor White
    Write-Host "      --network esmeralda ``" -ForegroundColor White
    Write-Host "      --wallet-db-file '$walletDb' ``" -ForegroundColor White
    Write-Host "      --grpc-enabled ``" -ForegroundColor White
    Write-Host "      --grpc-port 18143 ``" -ForegroundColor White
    Write-Host "      --grpc-address /ip4/127.0.0.1/tcp/18143" -ForegroundColor White
    Write-Host ""
    Write-Host "  Wait for both to show 'Listening on 127.0.0.1' before proceeding." -ForegroundColor Yellow
    Write-Host "  Wait for the base node to sync to the tip (this may take 30+ minutes)." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  NOTES:" -ForegroundColor Cyan
    Write-Host "   - gRPC is bound to 127.0.0.1 (loopback only) — not exposed on the network"
    Write-Host "   - '--network esmeralda' ensures only Esmeralda data is used"
    Write-Host "   - Data dir is SEPARATE from Tari Universe Desktop"
}

# ─── Step 7: Verify prerequisites ─────────────────────────────────────────────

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

# ─── Step 8: Run preflight (dry-run) ─────────────────────────────────────────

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

# ─── Step 9: Fund from faucet ─────────────────────────────────────────────────

function Step-FundFaucet {
    Write-Step "9. FUND TEST WALLET FROM FAUCET"
    Write-Host ""
    Write-Host "  1. Open in your browser: $FaucetUrl" -ForegroundColor Cyan
    Write-Host "  2. Your wallet address is shown by the dry-run above." -ForegroundColor Cyan
    Write-Host "     Copy it from: Tari Universe Desktop → Receive → copy address string" -ForegroundColor Cyan
    Write-Host "     (Use the base58 or emoji ID format — NOT the raw hex bytes)" -ForegroundColor Yellow
    Write-Host "  3. Paste your address into the faucet and request tXTM." -ForegroundColor Cyan
    Write-Host "  4. Wait for the transaction to be confirmed (a few minutes)." -ForegroundColor Cyan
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

# ─── Step 10: Run claim test ──────────────────────────────────────────────────

function Step-RunClaimTest {
    Write-Step "10. RUN CLAIM TEST (T01–T07)"
    Write-Host ""
    Write-Host "  Submits: Fund HTLC → observe OUTPUT → claim → observe SPENT by CLAIM"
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

# ─── Step 11: Run error test ──────────────────────────────────────────────────

function Step-RunErrorTest {
    Write-Step "11. RUN ERROR PATH TESTS (T08–T11)"
    Write-Host ""
    Write-Host "  Tests: wrong preimage (expect gRPC 3), double-claim (expect gRPC 9),"
    Write-Host "         pre-timelock refund rejection (expect gRPC 9)."
    Write-Host "  T11 creates a pending refund HTLC — record the outputHash it prints."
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

# ─── Step 12: Resume refund test ──────────────────────────────────────────────

function Step-RunRefundResume {
    Write-Step "12. RESUME REFUND TEST (T12–T13)"
    Write-Host ""
    Write-Host "  Wait: ~720 blocks ≈ ~24 hours on Esmeralda before the timelock expires."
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

    $observeHash = Read-Host "  Enter the outputHashHex from Step 11 (or press Enter to skip)"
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

# ─── Main ─────────────────────────────────────────────────────────────────────

function Main {
    Write-Host ""
    Write-Host ("*" * 70) -ForegroundColor Magenta
    Write-Host "  Shadow Swap — Esmeralda L1 HTLC Qualification — Windows Setup" -ForegroundColor Magenta
    Write-Host ("*" * 70) -ForegroundColor Magenta
    Write-Host ""
    Write-Host "  *** SAFETY WARNING ***" -ForegroundColor Red
    Write-Host "  This script uses a SEPARATE test wallet with its own seed." -ForegroundColor Red
    Write-Host "  It does NOT use your existing Tari Universe Desktop wallet." -ForegroundColor Red
    Write-Host "  The test wallet is for DISPOSABLE Esmeralda tXTM ONLY." -ForegroundColor Red
    Write-Host ""

    if ($DryRun) {
        Write-Host "  MODE: DRY-RUN — commands will be printed but not executed." -ForegroundColor Yellow
    }

    Write-Host "  Repo dir:         $RepoDir"
    Write-Host "  Wallet data dir:  $WalletDataDir"
    Write-Host "  Minotari bin dir: $MinotariBinPath"
    Write-Host "  Wallet gRPC:      $WalletGrpc"
    Write-Host "  Base node gRPC:   $BaseNodeGrpc"
    Write-Host ""

    Step-GitClone
    Step-InstallNode
    Step-InstallDeps
    Step-GetMinotariBinaries
    Step-CreateTestWallet
    Step-StartWalletAndNode

    Write-Host ""
    Write-Host "  === MANUAL STEP REQUIRED ===" -ForegroundColor Yellow
    Write-Host "  Start the wallet and base node in separate windows (see Step 6 above)." -ForegroundColor Yellow
    Write-Host "  Wait for both to sync before continuing." -ForegroundColor Yellow
    Write-Host "  Press Enter when ready..."
    if (-not $DryRun) { $null = Read-Host }

    Step-VerifyPrerequisites
    Step-RunPreflight
    Step-FundFaucet
    Step-RunClaimTest
    Step-RunErrorTest
    Step-RunRefundResume

    Write-Host ""
    Write-Host ("=" * 70) -ForegroundColor Green
    Write-Host "  Shadow Swap Esmeralda L1 HTLC Qualification — COMPLETE" -ForegroundColor Green
    Write-Host ("=" * 70) -ForegroundColor Green
    Write-Host ""
    Write-Host "  Reports saved in: $env:USERPROFILE\.shadow-swap-bridge\"
    Write-Host ""
    Write-Host "  Qualification levels:"
    Write-Host "  [L1-SIM]  Simulated (walletd-sim, no real consensus) — from CI"
    Write-Host "  [L1-REAL] Real L1 consensus (Esmeralda, real block confirmation) — this script"
    Write-Host "  [CROSS]   Complete cross-layer XTM<->TARI qualification — requires CONSENSUS_UNSAFE lift"
    Write-Host ""
    Write-Host "  The bridge's CONSENSUS_UNSAFE gate remains active." -ForegroundColor Yellow
    Write-Host "  Cross-layer qualification requires a separate approval gate." -ForegroundColor Yellow
    Write-Host ""
}

Main
