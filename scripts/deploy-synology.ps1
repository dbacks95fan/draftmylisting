# Copyright (c) 2026 DPSystems, LLC.
# Deploys a committed revision of DraftMyListing to the Synology NAS over SSH: ships the code,
# optionally the settings file, then runs scripts/install-on-nas.sh there.
#
#   .\scripts\deploy-synology.ps1
#   .\scripts\deploy-synology.ps1 -SettingsFile C:\Sidecar\draftmylisting\runtime.env
#
# The NAS address and SSH port come from C:\Sidecar\nas-ssh\.config (see nas-ssh.ps1), so neither
# is ever written into this public repository. Everything sent to the NAS stays on volume 2, and
# the settings never pass through a shared folder or /tmp.

[CmdletBinding()]
param(
    # Either one given here wins over the SSH settings file.
    [string]$NasHost = '',
    [int]$SshPort = 0,
    [string]$SshConfigPath = 'C:\Sidecar\nas-ssh\.config',
    [string]$SshKeyPath = (Join-Path ([Environment]::GetFolderPath('UserProfile')) '.ssh\nas_key'),
    [string]$Ref = 'HEAD',
    [string]$RemoteUser = 'DockerDeploy',
    # Holds app/ (the code, replaced on every deploy) and data/ (kept).
    [string]$AppRoot = '/volume2/docker/draftmylisting',
    # Outside every shared folder, so File Station and SMB never show it.
    [string]$SettingsPath = '/volume2/Sidecar/draftmylisting/runtime.env',
    # A local settings file to upload first. Must live outside the repository.
    [string]$SettingsFile = ''
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'WindowsTools.ps1')
. (Join-Path $PSScriptRoot 'nas-ssh.ps1')

# The remote commands below hold no double quotes: Windows PowerShell strips them from arguments
# to native programs. Get-RemotePath only lets through paths that need no quoting.

function Get-RemotePath {
    # Every path a deploy uses on the NAS. Refuses one outside the project's own folders, because
    # the commands below delete and replace what is there.
    param([string]$AppRoot, [string]$SettingsPath)
    $name = '[A-Za-z0-9][A-Za-z0-9._-]*'
    if ($AppRoot -cnotmatch "^/volume2/docker/$name\z") {
        throw "The app folder must be /volume2/docker/<folder>, not $AppRoot."
    }
    if ($SettingsPath -cnotmatch "^/volume2/Sidecar/$name/$name\z") {
        throw "The settings file must be /volume2/Sidecar/<folder>/<file>, not $SettingsPath."
    }
    @{
        Root           = $AppRoot
        Staging        = "$AppRoot/app.staging"
        Release        = "$AppRoot/app.staging.tar"
        Settings       = $SettingsPath
        SettingsFolder = $SettingsPath.Substring(0, $SettingsPath.LastIndexOf('/'))
        SettingsUpload = "$SettingsPath.upload"
    }
}

function Get-RemoteCleanupCommand {
    # Removes what a deploy uploads or unpacks, never the installed app, its data or its settings.
    param([hashtable]$Paths)
    "rm -rf $($Paths.Staging) $($Paths.Release) $($Paths.SettingsUpload)"
}

function Get-RemotePrepareCommand {
    # Clears leftovers of an interrupted deploy and makes the folders the uploads go into.
    param([hashtable]$Paths, [bool]$WithSettings)
    $command = "set -eu; $(Get-RemoteCleanupCommand -Paths $Paths); mkdir -p $($Paths.Root); "
    if ($WithSettings) {
        # /volume2 itself belongs to root and DockerDeploy's sudo covers docker only, so a missing
        # folder is made by a one-off root container, then handed to the deploy user (700).
        $folder = $Paths.SettingsFolder
        $inner = $folder -replace '^/volume2', '/v'
        $command += ('umask 077; if [ ! -d {0} ]; then sudo -n /usr/local/bin/docker run --rm ' +
            '-e U=$(id -u) -e G=$(id -g) -v /volume2:/v alpine sh -c ''mkdir -p {1} && ' +
            'chown $U:$G /v/Sidecar {1} && chmod 700 /v/Sidecar {1}''; fi; ') -f $folder, $inner
    }
    $command
}

function Get-RemoteInstallCommand {
    # Unpacks the uploaded release and runs the installer from it. The EXIT trap clears the uploads
    # whether the install passes or fails, and keeps its exit status.
    param([hashtable]$Paths, [bool]$WithSettings)
    $staging = $Paths.Staging
    $command = "set -eu; trap '$(Get-RemoteCleanupCommand -Paths $Paths)' EXIT; " +
    "mkdir -p $staging; tar xf $($Paths.Release) -C $staging; "
    if ($WithSettings) {
        $command += "chmod 600 $($Paths.SettingsUpload); mv -f $($Paths.SettingsUpload) $($Paths.Settings); "
    }
    $command += "DML_ROOT=$($Paths.Root) DML_SETTINGS=$($Paths.Settings) " +
    "bash $staging/scripts/install-on-nas.sh $staging"
    $command
}

function Assert-OutsideRepository {
    # A settings file inside the repo is one `git add` away from publishing the password.
    param([string]$Path, [string]$Repo)
    $full = (Resolve-Path -LiteralPath $Path).Path
    $root = (Resolve-Path -LiteralPath $Repo).Path.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
    if ($full.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "The settings file $full is inside the repository. Keep it outside, e.g. C:\Sidecar\draftmylisting\runtime.env."
    }
    $full
}

# Dot-sourcing this file (as tests would) only defines the functions above.
if ($MyInvocation.InvocationName -ne '.') {
    $nas = Resolve-NasSsh -Path $SshConfigPath -NasHost $NasHost -SshPort $SshPort
    $paths = Get-RemotePath -AppRoot $AppRoot -SettingsPath $SettingsPath
    $repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
    $dirty = git -C $repo status --porcelain
    if ($dirty) {
        Write-Warning 'There are uncommitted changes. Only committed files are deployed.'
    }
    $settingsLocal = ''
    if ($SettingsFile -ne '') {
        $settingsLocal = Assert-OutsideRepository -Path $SettingsFile -Repo $repo
    }
    $withSettings = $settingsLocal -ne ''

    $scp = Get-WindowsTool scp
    $ssh = Get-WindowsTool ssh
    $target = "$RemoteUser@$($nas.Host)"
    $release = Join-Path ([System.IO.Path]::GetTempPath()) ('draftmylisting-' + [guid]::NewGuid().ToString() + '.tar')
    $uploading = $false
    try {
        # git archive ships only committed files, so an uncommitted secret can never be deployed.
        git -C $repo archive --format=tar --output=$release $Ref
        if ($LASTEXITCODE -ne 0) { throw 'git archive failed' }

        & $ssh -p $nas.Port -i $SshKeyPath $target (Get-RemotePrepareCommand -Paths $paths -WithSettings $withSettings)
        if ($LASTEXITCODE -ne 0) { throw 'Preparing the folders on the NAS failed' }

        $uploading = $true
        # -O: the classic SCP protocol. OpenSSH 9+ defaults to SFTP, which this NAS has off.
        & $scp -O -P $nas.Port -i $SshKeyPath $release "${target}:$($paths.Release)"
        if ($LASTEXITCODE -ne 0) { throw 'Copying the release to the NAS failed' }
        if ($withSettings) {
            # Straight into the owner-only folder, so nobody else can read it at any point.
            & $scp -O -P $nas.Port -i $SshKeyPath $settingsLocal "${target}:$($paths.SettingsUpload)"
            if ($LASTEXITCODE -ne 0) { throw 'Copying the settings to the NAS failed' }
        }
        # From here the install command clears the uploads itself.
        $uploading = $false

        & $ssh -p $nas.Port -i $SshKeyPath $target (Get-RemoteInstallCommand -Paths $paths -WithSettings $withSettings)
        if ($LASTEXITCODE -ne 0) { throw "Install on the NAS failed (exit $LASTEXITCODE)" }
    }
    finally {
        Remove-Item -LiteralPath $release -Force -ErrorAction SilentlyContinue
        if ($uploading) {
            & $ssh -p $nas.Port -i $SshKeyPath $target (Get-RemoteCleanupCommand -Paths $paths)
            if ($LASTEXITCODE -ne 0) {
                Write-Warning "Could not remove the partial upload from the NAS. The next deploy removes it, or delete $($paths.Release) and $($paths.SettingsUpload) there."
            }
        }
    }
}
