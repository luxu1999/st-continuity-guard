# One-way sync of st-continuity-guard Git repository to Google Drive mirror folder.
param(
    [string]$Branch = "main"
)

$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Push-Location $ProjectRoot
try {
    $remoteUrl = (git remote get-url gdrive).Trim()
    if ($remoteUrl -and (Test-Path -LiteralPath $remoteUrl)) {
        git -C $remoteUrl config core.autocrlf false
        git -C $remoteUrl config receive.denyCurrentBranch ignore
    }

    git push gdrive $Branch
    if ($LASTEXITCODE -ne 0) {
        throw "git push gdrive $Branch failed with exit code $LASTEXITCODE"
    }

    if ($remoteUrl -and (Test-Path -LiteralPath $remoteUrl)) {
        git -C $remoteUrl reset --hard "refs/heads/$Branch" | Out-Null
        git -C $remoteUrl clean -fd | Out-Null
    }

    Write-Host "Synced st-continuity-guard branch '$Branch' to Google Drive ($remoteUrl)." -ForegroundColor Green
} finally {
    Pop-Location
}
