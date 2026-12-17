# Copyright (c) 2026 DPSystems, LLC.
# Reads the NAS address and SSH port from the private settings file outside the repository.
# The deploy script dot-sources this file; it only defines functions.

function Read-NasSshConfig {
    # Returns @{ Host; Port } from the file; either is $null when the file does not give it.
    # Lines are "Host <address>" / "Port <number>", or the same with "=".
    param([string]$Path)
    $result = @{ Host = $null; Port = $null }
    $hostName = $null
    foreach ($raw in (Get-Content -LiteralPath $Path -Encoding UTF8)) {
        $line = $raw.Trim().TrimStart([char]0xFEFF)
        if (-not $line -or $line.StartsWith('#')) { continue }
        if ($line -match '^(?<key>[A-Za-z]+)\s*(=|\s)\s*(?<value>\S+)$') {
            $value = $Matches['value']
            switch ($Matches['key'].ToLowerInvariant()) {
                'host' { $result.Host = $value }
                'hostname' { $hostName = $value }
                'port' {
                    $number = 0
                    if ([int]::TryParse($value, [ref]$number) -and $number -ge 1 -and $number -le 65535) {
                        $result.Port = $number
                    }
                }
            }
        }
    }
    # In SSH config style, HostName is the real address and Host may be only a nickname.
    if ($hostName) { $result.Host = $hostName }
    $result
}

function Resolve-NasSsh {
    # The address and port to use: values given on the command line win, the file supplies the rest.
    param([string]$Path, [string]$NasHost, [int]$SshPort)
    $resolved = @{ Host = $NasHost; Port = $SshPort }
    if ($resolved.Host -and $resolved.Port) { return $resolved }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "SSH settings file not found: $Path. Create it with two lines, 'Host <NAS address>' and 'Port <SSH port>', or pass -NasHost and -SshPort."
    }
    $file = Read-NasSshConfig -Path $Path
    if (-not $resolved.Host) { $resolved.Host = $file.Host }
    if (-not $resolved.Port) { $resolved.Port = $file.Port }
    if (-not $resolved.Host) { throw "$Path has no address: add a line 'Host <NAS address>'." }
    if (-not $resolved.Port) { throw "$Path has no port: add a line 'Port <SSH port>' (1 to 65535)." }
    $resolved
}
