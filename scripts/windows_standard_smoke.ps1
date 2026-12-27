#requires -Version 7.2
# Only run on an empty, disposable, GitHub-hosted Windows runner.
# Both NSIS and the entire picker flow run as the new user, never as the runner.
[CmdletBinding()]
param([string] $Installer, [switch] $ConfirmDisposable, [switch] $Child, [switch] $PrepareVm)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$ConfirmDisposable -or !$IsWindows -or ![Environment]::Is64BitProcess -or
    $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Expected an explicitly confirmed disposable GitHub-hosted Windows x64 runner.'
}
if (Get-Process -Name thousandponds -ErrorAction SilentlyContinue) {
    throw 'Another application instance is running.'
}
if ($PrepareVm -and ([Environment]::OSVersion.Version.Build -ne 20348 -or
    (!$Child -and ($env:GITHUB_REPOSITORY_ID -ne '1500988729' -or $env:GITHUB_EVENT_NAME -ne 'pull_request')))) {
    throw 'The installed guest test requires the disposable Windows Server 2022 PR job.'
}

function Invoke-Setup([string]$Program) {
    $process = Start-Process -FilePath $Program -ArgumentList '/S' -Wait -PassThru
    if ($process.ExitCode) { throw "NSIS failed with code $($process.ExitCode)" }
}

if ($Child) {
    $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    $name = Split-Path $PSScriptRoot -Leaf
    if ($Installer -or $PSScriptRoot -notmatch '^[A-Z]:\\PondWeb[0-9a-f]{10}$' -or
        $me.Name -ne "$env:COMPUTERNAME\$name" -or
        $me.Groups.Value -contains 'S-1-5-32-544' -or
        $me.Groups.Value -notcontains 'S-1-5-32-545') {
        throw 'Expected the disposable local user with Users membership and no Administrators membership.'
    }
    $profiles = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList'
    $profileDir = Get-ItemPropertyValue "$profiles\$($me.User.Value)" ProfileImagePath
    if ((Split-Path $profileDir -Leaf) -ne $name) { throw 'Unexpected profile for the test SID.' }
    $env:USERPROFILE = $env:HOME = $profileDir
    $env:APPDATA = Join-Path $profileDir 'AppData\Roaming'
    $env:LOCALAPPDATA = Join-Path $profileDir 'AppData\Local'
    $env:TEMP = $env:TMP = [IO.Directory]::CreateDirectory((Join-Path $env:LOCALAPPDATA 'Temp')).FullName
    if ([Environment]::GetFolderPath('LocalApplicationData') -ne $env:LOCALAPPDATA) {
        throw 'The current user folder is not the disposable test profile.'
    }
    $install = Join-Path $env:LOCALAPPDATA '千潭阁'
    $state = Join-Path $env:LOCALAPPDATA 'com.water555.thousandponds'
    $exe = Join-Path $install 'thousandponds.exe'
    $uninstall = Join-Path $install 'uninstall.exe'
    $key = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\千潭阁'
    $registration = "HKCU:\$key"
    foreach ($path in $install, $state, $registration, "HKLM:\$key", (Join-Path $env:APPDATA 'com.water555.thousandponds')) {
        if (Test-Path -LiteralPath $path) { throw 'Existing installation or profile.' }
    }
    Write-Output 'PASS  Fresh standard account and profile'
    Invoke-Setup "$PSScriptRoot\ponds-setup.exe"
    $entry = Get-ItemProperty -LiteralPath $registration
    if ($entry.InstallLocation.Trim('"') -ne $install -or $entry.UninstallString.Trim('"') -ne $uninstall -or
        !(Test-Path -LiteralPath $exe -PathType Leaf) -or !(Test-Path -LiteralPath $uninstall -PathType Leaf)) {
        throw 'Unexpected current-user installation layout or registration.'
    }
    try {
        Write-Output 'PASS  Standard user installed the NSIS package under LocalAppData'
        $options = @()
        if ($PrepareVm) { $options += '--prepare-vm' }
        & $env:PONDS_TEST_PYTHON -IBS "$PSScriptRoot\scripts\test_windows_launcher.py" @options
        if ($LASTEXITCODE) { throw 'Standard user launcher and browser picker check failed.' }
    } finally {
        Invoke-Setup $uninstall
        if ((Test-Path -LiteralPath $registration) -or (Test-Path -LiteralPath $exe) -or (Test-Path -LiteralPath $uninstall)) {
            throw 'Current-user uninstall did not remove the registration and binaries.'
        }
    }
    $db = Join-Path $state 'local-v1\thousandponds.sqlite3'
    if (!(Test-Path -LiteralPath $db -PathType Leaf)) {
        throw 'The normal uninstall did not retain the disposable SQLite profile.'
    }
    # Inspect only the synthetic assistant and record counts. Never read credentials.
    @'
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync(process.argv[2], { readOnly: true })
try {
  const assistants = db.prepare('SELECT name FROM assistants').all()
  if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok' ||
      assistants.length !== 1 || assistants[0].name !== '选择验收' ||
      db.prepare('SELECT count(*) n FROM desktop_project_trust').get().n !== 1 ||
      db.prepare('SELECT count(*) n FROM pond_environments').get().n !== 0 ||
      db.prepare('SELECT count(*) n FROM tasks').get().n !== 0) throw Error('Unexpected SQLite state')
} finally { db.close() }
'@ | & "$PSScriptRoot\node.exe" '--input-type=module' '-' $db
    if ($LASTEXITCODE) { throw 'Retained SQLite profile did not pass verification.' }
    Write-Output 'PASS  Uninstalled the test application and retained the assistant and single remaining trust entry'
    exit 0
}

$setup = Get-Item -LiteralPath $Installer
if ($setup.PSIsContainer -or $setup.Name -notlike '*-setup.exe' -or
    $setup.DirectoryName -ne [IO.Path]::GetFullPath((Join-Path $env:CARGO_TARGET_DIR 'release\bundle\nsis'))) {
    throw 'Expected the ordinary NSIS package from the current runner build.'
}
$name = 'PondWeb' + [guid]::NewGuid().ToString('N').Substring(0, 10)
$root = (New-Item -Type Directory (Join-Path "$env:SystemDrive\" $name)).FullName
$user = $null
try {
    $password = ConvertTo-SecureString ('a9!' + [guid]::NewGuid().ToString('N').ToUpperInvariant()) -AsPlainText -Force
    $user = New-LocalUser -Name $name -Password $password
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
    # Nothing under the staged test root is writable by this user. No grants
    # on the checkout, the build tree, the original installation or the runner profile.
    icacls.exe $root /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*$($user.SID):(OI)(CI)RX" | Out-Null
    if ($LASTEXITCODE) { throw 'Failed to configure read-only staging.' }
    $desktop = Join-Path (Split-Path $PSScriptRoot -Parent) 'desktop'
    $null = New-Item -ItemType Directory -Path "$root\scripts", "$root\desktop\tests", "$root\node_modules\@playwright"
    Copy-Item -LiteralPath $PSCommandPath -Destination "$root\run.ps1"
    Copy-Item -LiteralPath $setup.FullName -Destination "$root\ponds-setup.exe"
    Copy-Item -LiteralPath (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source -Destination "$root\node.exe"
    foreach ($file in 'windows_picker.ps1', 'windows_api_confirmation.ps1', 'codex.json',
        'test_native_pty.py', 'test_windows_launcher.py') {
        Copy-Item -LiteralPath "$PSScriptRoot\$file" -Destination "$root\scripts"
    }
    if ($PrepareVm) {
        Copy-Item -LiteralPath "$PSScriptRoot\pond_vm\image.json" -Destination "$root\scripts\image.json"
    }
    foreach ($file in 'windows-browser.mjs', 'windows-picker.mjs', 'native-pty.mjs', 'installed-environment.mjs') {
        Copy-Item -LiteralPath "$desktop\tests\$file" -Destination "$root\desktop\tests"
    }
    foreach ($package in '@playwright\test', 'playwright', 'playwright-core') {
        $source = Get-Item -LiteralPath "$desktop\node_modules\$package"
        if ($source.LinkType -or (Get-ChildItem -LiteralPath $source.FullName -Force -Recurse -Attributes ReparsePoint)) {
            throw 'Refusing to stage linked dependencies.'
        }
        Copy-Item -LiteralPath $source.FullName -Recurse -Destination "$root\node_modules\$package"
    }

    # Load the user's registry hive. Only pass required machine paths and the
    # actual runner markers; never forward a job token or the runner's home.
    $start = [Diagnostics.ProcessStartInfo]::new("$PSHOME\pwsh.exe")
    $start.UseShellExecute = $false
    $start.WorkingDirectory = $root
    $start.UserName = $name
    $start.Domain = '.'
    $start.Password = $password
    $start.LoadUserProfile = $true
    $start.Environment.Clear()
    foreach ($key in 'GITHUB_ACTIONS', 'RUNNER_ENVIRONMENT', 'SystemDrive', 'SystemRoot', 'WINDIR', 'COMSPEC',
        'COMPUTERNAME', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'PROCESSOR_ARCHITECTURE') {
        $start.Environment[$key] = [Environment]::GetEnvironmentVariable($key)
    }
    $start.Environment['USERNAME'] = $name
    $start.Environment['PONDS_TEST_PYTHON'] = (Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
    $start.Environment['USERDOMAIN'] = $env:COMPUTERNAME
    $start.Environment['PATH'] = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0;$env:ProgramFiles\Git\cmd;$PSHOME"
    foreach ($arg in '-NoProfile', '-NonInteractive', '-File', "$root\run.ps1", '-ConfirmDisposable', '-Child') {
        $start.ArgumentList.Add($arg)
    }
    if ($PrepareVm) { $start.ArgumentList.Add('-PrepareVm') }
    $start.RedirectStandardOutput = $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    $out = $process.StandardOutput.ReadToEndAsync()
    $err = $process.StandardError.ReadToEndAsync()
    $timeout = if ($PrepareVm) { 1620000 } else { 300000 }
    if (!$process.WaitForExit($timeout)) {
        $process.Kill($true)
        throw 'Timed out during standard-user NSIS smoke test.'
    }
    Write-Output ($out.GetAwaiter().GetResult())
    Write-Output ($err.GetAwaiter().GetResult())
    if ($process.ExitCode) { throw 'Standard-user NSIS smoke test failed.' }
} finally {
    if ($user) { Remove-LocalUser -SID $user.SID }
    Remove-Item -LiteralPath $root -Recurse -Force
}
