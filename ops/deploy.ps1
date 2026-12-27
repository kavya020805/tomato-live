#requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string] $Revision,
    [string] $IdentityFile = $env:TOMATO_SSH_KEY,
    [switch] $Rollback,
    [switch] $Web,
    [switch] $VerifyOnly
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$target = 'ubuntu@13.200.89.70'
$options = @('-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'HostKeyAlgorithms=ssh-ed25519',
    '-o', 'ConnectTimeout=5', '-o', 'ConnectionAttempts=10',
    '-o', 'ServerAliveInterval=20', '-i', (Resolve-Path -LiteralPath $IdentityFile).Path)
$tag = "tomato-live-api:$Revision"
$dir = "/opt/tomato-live/releases/$Revision"
Push-Location "$PSScriptRoot/.."
try {
    if ((git remote get-url origin) -ne 'https://github.com/kavya020805/tomato-live.git') {
        throw 'Unexpected origin'
    }
    git fetch --no-tags origin main
    git merge-base --is-ancestor $Revision FETCH_HEAD
    if ((git rev-parse --verify "$Revision^{commit}") -cne $Revision) { throw 'Invalid revision' }
    if ($VerifyOnly) {
        ssh @options $target "sudo -n bash -n /opt/tomato-live/release && sudo -n docker compose version"
        return
    }

    if ($Web) {
        if ($Rollback) {
            ssh @options $target "sudo -n /opt/tomato-live/release-web $Revision rollback"
        } else {
            # The page is built here, so the small server never runs a compiler.
            if ((git rev-parse HEAD) -cne $Revision -or (git status --porcelain)) {
                throw 'Check out the clean revision first'
            }
            if ((node --version) -cne "v$((Get-Content .node-version).Trim())") {
                throw 'Use the pinned Node version'
            }
            corepack pnpm install --frozen-lockfile
            corepack pnpm web:build
            tar -cf - -C apps/web/dist . |
                ssh @options $target "sudo -n /opt/tomato-live/release-web $Revision deploy"
        }
    } elseif ($Rollback) {
        ssh @options $target "sudo -n /opt/tomato-live/release $Revision rollback"
    } else {
        # Native byte pipelines require PowerShell 7.4+. Never archive the working tree.
        $inputs = @('Dockerfile', '.dockerignore', 'package.json', 'pnpm-lock.yaml',
            'pnpm-workspace.yaml', 'tsconfig.base.json', 'apps/api/package.json',
            'apps/api/tsconfig.build.json', 'apps/api/src')
        $present = ssh @options $target "sudo -n docker image ls --format '{{.Repository}}:{{.Tag}}' $tag"
        if ($present -cne $tag) {
            git archive $Revision @inputs |
                docker build --platform linux/amd64 --label "org.opencontainers.image.revision=$Revision" -t $tag -
            docker run --rm $tag sh -ec 'test -f apps/api/dist/db/migrate.js && test -f apps/api/dist/server.js'
            docker save $tag | ssh @options $target 'sudo -n docker load --quiet'
        }
        git archive $Revision compose.production.yaml |
            ssh @options $target "sudo -n install -d -m 0700 $dir && sudo -n tar -xf - -C $dir"
        ssh @options $target "sudo -n /opt/tomato-live/release $Revision deploy"
    }
    foreach ($path in 'health', 'ready') {
        $response = Invoke-WebRequest "https://13.200.89.70/$path" -MaximumRedirection 0 -TimeoutSec 15
        if ($response.StatusCode -ne 200) { throw "Failed $path" }
    }
} finally {
    Pop-Location
}
