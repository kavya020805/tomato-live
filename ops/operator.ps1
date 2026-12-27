#requires -Version 5.1
<#
.SYNOPSIS
Manages the private administrator of Tomato Live from its owner's computer.

.DESCRIPTION
The password is random, never printed and stays on this computer, encrypted by
Windows for the current user. Only its Argon2id hash is sent to the server.

  Create   makes the account once
  Rotate   replaces its password
  Disable  switches the account off, and its open sessions with it
  Verify   signs in and reads the operator routes, changing nothing

Copy the stored password without showing it:
  (Import-Clixml "$HOME\.tomato-live\tomato-operations-owner.xml").GetNetworkCredential().Password | Set-Clipboard
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Create', 'Rotate', 'Disable', 'Verify')][string] $Action,
    [ValidatePattern('^[a-z0-9][a-z0-9._@+-]{0,127}$')][string] $Login = 'tomato-operations-owner',
    [string] $IdentityFile = $env:TOMATO_SSH_KEY,
    [string] $Folder = (Join-Path $HOME '.tomato-live'),
    [string] $Address = 'https://13.200.89.70',
    # Uses a container of a local stack instead of the server.
    [string] $LocalContainer
)
$ErrorActionPreference = 'Stop'
$OutputEncoding = New-Object System.Text.UTF8Encoding $false
$file = Join-Path $Folder "$Login.xml"
$next = "$file.next"
$repository = Split-Path $PSScriptRoot -Parent

$inside = [IO.Path]::GetFullPath($Folder) + '\'
if ($inside.StartsWith([IO.Path]::GetFullPath($repository) + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Keep the credential outside the repository'
}
if ($LocalContainer -and ([Uri]$Address).Host -notin '127.0.0.1', 'localhost') {
    $Address = 'http://127.0.0.1:8080'
}

function Read-Password([string] $Path) {
    (Import-Clixml -LiteralPath $Path).GetNetworkCredential().Password
}

function Save-NewPassword([string] $Path) {
    New-Item -ItemType Directory -Force -Path $Folder | Out-Null
    $bytes = New-Object byte[] 30
    $random = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $random.GetBytes($bytes) } finally { $random.Dispose() }
    $text = [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_')
    $secure = ConvertTo-SecureString $text -AsPlainText -Force
    New-Object Management.Automation.PSCredential $Login, $secure | Export-Clixml -LiteralPath $Path
}

function Send-Request([hashtable] $Request) {
    $json = $Request | ConvertTo-Json -Compress
    if ($LocalContainer) {
        $json | docker exec -i $LocalContainer node apps/api/dist/identity/provision-operator.js
    } else {
        $key = (Resolve-Path -LiteralPath $IdentityFile).Path
        $json | ssh -T -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes `
            -o HostKeyAlgorithms=ssh-ed25519 -o ConnectTimeout=5 -i $key `
            ubuntu@13.200.89.70 'sudo -n /opt/tomato-live/operator'
    }
    if ($LASTEXITCODE -ne 0) { throw "The server did not confirm '$Action'" }
}

function Get-Hash([string] $Path) {
    $hash = Read-Password $Path | node (Join-Path $PSScriptRoot 'hash-password.ts')
    if ($LASTEXITCODE -ne 0 -or $hash -notmatch '^\$argon2id\$') { throw 'Hashing failed' }
    $hash
}

switch ($Action) {
    'Create' {
        # Saved first, so an account can never exist without its password.
        if (-not (Test-Path -LiteralPath $file)) { Save-NewPassword $file }
        Send-Request @{ action = 'create'; login = $Login; password_hash = Get-Hash $file }
        "Created $Login. Its encrypted password is in $file"
    }
    'Rotate' {
        # The old password stays until the server confirms the new one. After a
        # lost connection, run Rotate again. It sends the same new password.
        if (-not (Test-Path -LiteralPath $next)) { Save-NewPassword $next }
        Send-Request @{ action = 'rotate'; login = $Login; password_hash = Get-Hash $next }
        Move-Item -LiteralPath $next -Destination $file -Force
        "Rotated the password of $Login"
    }
    'Disable' {
        Send-Request @{ action = 'disable'; login = $Login }
        "Disabled $Login. Remove $file when it is no longer needed"
    }
    'Verify' {
        $body = @{ login = $Login; password = Read-Password $file } | ConvertTo-Json -Compress
        $session = Invoke-RestMethod "$Address/api/auth/login" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 15
        if ($session.actor.role -ne 'ADMIN') { throw 'This account is not an administrator' }
        $headers = @{ Authorization = "Bearer $($session.access_token)" }
        foreach ($path in '/api/admin/surge', '/api/admin/delays') {
            Invoke-RestMethod "$Address$path" -Headers $headers -TimeoutSec 15 | Out-Null
            "Signed in: $path answers"
            $status = try {
                [int](Invoke-WebRequest "$Address$path" -UseBasicParsing -TimeoutSec 15).StatusCode
            } catch { [int]$_.Exception.Response.StatusCode }
            if ($status -ne 401) { throw "$path answered $status without a sign-in" }
            "Without a sign-in: $path is refused"
        }
    }
}
