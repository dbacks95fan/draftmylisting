# Copyright (c) 2026 DPSystems, LLC.
# Lints and format-checks the PowerShell scripts with PSScriptAnalyzer, then checks the
# deploy script's helper functions without contacting the NAS.
#
#   pwsh -NoProfile -File scripts/tests/check-powershell.ps1

$ErrorActionPreference = 'Stop'
Import-Module PSScriptAnalyzer
$scripts = Get-ChildItem -Path (Join-Path $PSScriptRoot '..') -Recurse -Filter '*.ps1'
$failures = 0

function Write-Failure {
    # On GitHub the ::error:: prefix turns the line into an annotation on the run.
    param([string]$Message)
    if ($env:GITHUB_ACTIONS -eq 'true') { Write-Output "::error::$Message" }
    else { Write-Output "  FAIL  $Message" }
    $script:failures++
}

foreach ($file in $scripts) {
    $findings = Invoke-ScriptAnalyzer -Path $file.FullName -Severity Information, Warning, Error
    foreach ($finding in $findings) {
        Write-Failure "$($file.Name):$($finding.Line) $($finding.RuleName): $($finding.Message)"
    }
    $text = Get-Content -LiteralPath $file.FullName -Raw
    if ((Invoke-Formatter -ScriptDefinition $text) -ne $text) {
        Write-Failure "$($file.Name) is not formatted (run Invoke-Formatter)"
    }
    else {
        Write-Output "  ok    $($file.Name) lint and format"
    }
}

# Dot-sourcing defines the functions without deploying.
. (Join-Path $PSScriptRoot '..\deploy-synology.ps1')

function Test-Throw {
    # Passes when the action throws a message matching the pattern.
    param([string]$Name, [string]$Pattern, [scriptblock]$Action)
    try {
        & $Action | Out-Null
        Write-Failure "$Name was accepted"
    }
    catch {
        if ($_.Exception.Message -match $Pattern) { Write-Output "  ok    refuses $Name" }
        else { Write-Failure "${Name}: unexpected error: $($_.Exception.Message)" }
    }
}

$root = '/volume2/docker/draftmylisting'
$settings = '/volume2/Sidecar/draftmylisting/runtime.env'
$paths = Get-RemotePath -AppRoot $root -SettingsPath $settings

$before = $failures
$commands = @{
    prepare             = Get-RemotePrepareCommand -Paths $paths -WithSettings $true
    prepareCodeOnly     = Get-RemotePrepareCommand -Paths $paths -WithSettings $false
    install             = Get-RemoteInstallCommand -Paths $paths -WithSettings $true
    installCodeOnly     = Get-RemoteInstallCommand -Paths $paths -WithSettings $false
    cleanUpAfterFailure = Get-RemoteCleanupCommand -Paths $paths
}
$leftovers = "$root/app.staging $root/app.staging.tar $settings.upload"
$expected = @{
    prepare             = @(
        "rm -rf $leftovers; mkdir -p $root;"
        'umask 077; if [ ! -d /volume2/Sidecar/draftmylisting ]; then sudo -n /usr/local/bin/docker run --rm'
        'chown $U:$G /v/Sidecar /v/Sidecar/draftmylisting && chmod 700 /v/Sidecar /v/Sidecar/draftmylisting'
    )
    install             = @(
        "set -eu; trap 'rm -rf $leftovers' EXIT;"
        "tar xf $root/app.staging.tar -C $root/app.staging;"
        "chmod 600 $settings.upload; mv -f $settings.upload $settings;"
        "DML_ROOT=$root DML_SETTINGS=$settings bash $root/app.staging/scripts/install-on-nas.sh $root/app.staging"
    )
    installCodeOnly     = @("trap 'rm -rf $leftovers' EXIT;")
    cleanUpAfterFailure = @("rm -rf $leftovers")
}
foreach ($name in $expected.Keys) {
    foreach ($part in $expected[$name]) {
        if (-not $commands[$name].Contains($part)) { Write-Failure "$name command is missing: $part" }
    }
}
foreach ($name in $commands.Keys) {
    if ($commands[$name].Contains('"')) { Write-Failure "$name command contains a double quote" }
    if ($commands[$name] -match '/tmp|/volume1|~|\$HOME') { Write-Failure "$name command leaves volume 2" }
}
if ($commands.prepareCodeOnly.Contains('docker run')) {
    Write-Failure 'prepare command touches the settings folder when no settings are uploaded'
}
if ($commands.installCodeOnly.Contains('mv -f')) {
    Write-Failure 'install command moves a settings file that was not uploaded'
}
if ($failures -eq $before) { Write-Output '  ok    remote commands' }

Test-Throw -Name 'settings in the shared docker folder' -Pattern 'must be /volume2/Sidecar/' -Action {
    Get-RemotePath -AppRoot $root -SettingsPath '/volume2/docker/draftmylisting-config/runtime.env'
}
Test-Throw -Name 'an app folder on volume 1' -Pattern 'must be /volume2/docker/' -Action {
    Get-RemotePath -AppRoot '/volume1/docker/draftmylisting' -SettingsPath $settings
}
Test-Throw -Name 'an app folder that climbs out' -Pattern 'must be /volume2/docker/' -Action {
    Get-RemotePath -AppRoot '/volume2/docker/..' -SettingsPath $settings
}

# The NAS address and port (nas-ssh.ps1). 192.0.2.x is reserved for documentation.
$config = (New-TemporaryFile).FullName
try {
    $cases = @(
        @{ Name = 'Host and Port lines'; Text = "Host 192.0.2.1`nPort 2222"; NasHost = ''; SshPort = 0; Want = '192.0.2.1:2222' }
        @{ Name = 'key=value lines'; Text = "# NAS`nhost=192.0.2.1`nport = 2222"; NasHost = ''; SshPort = 0; Want = '192.0.2.1:2222' }
        @{ Name = 'HostName over a nickname'; Text = "Host nas`nHostName 192.0.2.1`nPort 2222"; NasHost = ''; SshPort = 0; Want = '192.0.2.1:2222' }
        @{ Name = 'command-line values first'; Text = "Host 192.0.2.1`nPort 2222"; NasHost = '192.0.2.9'; SshPort = 0; Want = '192.0.2.9:2222' }
    )
    foreach ($case in $cases) {
        Set-Content -LiteralPath $config -Value $case.Text
        $nas = Resolve-NasSsh -Path $config -NasHost $case.NasHost -SshPort $case.SshPort
        if ("$($nas.Host):$($nas.Port)" -eq $case.Want) { Write-Output "  ok    SSH settings: $($case.Name)" }
        else { Write-Failure "SSH settings: $($case.Name) gave $($nas.Host):$($nas.Port)" }
    }
    Set-Content -LiteralPath $config -Value 'Port 2222'
    Test-Throw -Name 'SSH settings with no address' -Pattern 'has no address' -Action { Resolve-NasSsh -Path $config -NasHost '' -SshPort 0 }
    Set-Content -LiteralPath $config -Value "Host 192.0.2.1`nPort 99999"
    Test-Throw -Name 'SSH settings with a bad port' -Pattern 'has no port' -Action { Resolve-NasSsh -Path $config -NasHost '' -SshPort 0 }
}
finally {
    Remove-Item -LiteralPath $config -Force
}
Test-Throw -Name 'a missing SSH settings file' -Pattern 'SSH settings file not found' -Action { Resolve-NasSsh -Path $config -NasHost '' -SshPort 0 }

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$inside = Join-Path $repo 'docker-compose.yml'
try {
    Assert-OutsideRepository -Path $inside -Repo $repo | Out-Null
    Write-Failure 'a settings file inside the repository was accepted'
}
catch {
    Write-Output '  ok    refuses a settings file inside the repository'
}
$outsideFile = New-TemporaryFile
try {
    $accepted = Assert-OutsideRepository -Path $outsideFile.FullName -Repo $repo
    if ($accepted -ne (Resolve-Path -LiteralPath $outsideFile.FullName).Path) {
        Write-Failure 'an outside settings file was not returned as a full path'
    }
    else {
        Write-Output '  ok    accepts a settings file outside the repository'
    }
}
finally {
    Remove-Item -LiteralPath $outsideFile.FullName -Force
}

if ($failures -gt 0) {
    Write-Output "$failures check(s) failed"
    exit 1
}
Write-Output 'all checks passed'
