# cline-fast one-command installer for Windows PowerShell
# Local usage:
#   .\install.ps1
#   .\install.ps1 --mode mcp --profile ollama-64k
#   .\install.ps1 doctor
#   .\install.ps1 uninstall
# Remote usage:
#   irm https://raw.githubusercontent.com/bianchettim/cline-fast/main/install.ps1 | iex

$__cfScriptPath = ""
if ($null -ne $MyInvocation.MyCommand -and $null -ne $MyInvocation.MyCommand.PSObject.Properties["Path"]) {
  $__cfScriptPath = [string]$MyInvocation.MyCommand.Path
}
$__cfScriptRoot = if ($null -ne $PSScriptRoot) { [string]$PSScriptRoot } else { "" }
$__cfIsFile = -not [string]::IsNullOrEmpty($__cfScriptPath)
$__cfAcceptArgs = $__cfIsFile -or ($MyInvocation.InvocationName -eq "&")
$__cfArgList = New-Object 'System.Collections.Generic.List[string]'
if ($__cfAcceptArgs -and $null -ne $args) {
  foreach ($__cfItem in $args) {
    if ($null -ne $__cfItem) {
      $__cfArgList.Add([string]$__cfItem)
    }
  }
}
[string[]]$__cfRawArgs = $__cfArgList.ToArray()
$__cfState = @{ ExitCode = 0 }

& {
  param(
    [string[]]$InputArgs = @(),
    [string]$ScriptRoot = "",
    [hashtable]$State
  )

  $ErrorActionPreference = "Stop"
  $defaultRepo = "https://github.com/bianchettim/cline-fast.git"

  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error "Node.js >= 22 is required. Install Node.js first: https://nodejs.org/"
    $State.ExitCode = 1
    return
  }

  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $nodeMajorRaw = (& node -p "process.versions.node.split('.')[0]" | Out-String).Trim()
    $nodeCheckExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  $nodeMajor = 0
  if ($nodeCheckExit -ne 0 -or -not [int]::TryParse($nodeMajorRaw, [ref]$nodeMajor) -or $nodeMajor -lt 22) {
    $nodeVer = (& node -v 2>$null | Out-String).Trim()
    Write-Error "Node.js >= 22 is required (found $nodeVer)."
    $State.ExitCode = 1
    return
  }

  $subcommands = @("install", "mcp", "update", "config", "mcp-config", "uninstall", "status", "doctor", "-h", "--help")
  $hasSubcmd = ($InputArgs.Length -gt 0) -and ($subcommands -contains $InputArgs[0])

  $forwardList = New-Object 'System.Collections.Generic.List[string]'
  if (-not $hasSubcmd) {
    $forwardList.Add("install")
  }
  foreach ($a in $InputArgs) {
    $forwardList.Add([string]$a)
  }
  [string[]]$forwardArgs = $forwardList.ToArray()

  function Invoke-NodeInstaller {
    param(
      [string]$InstallerPath,
      [string[]]$ForwardArgs,
      [hashtable]$RunState
    )
    $argList = New-Object 'System.Collections.Generic.List[string]'
    $argList.Add($InstallerPath)
    foreach ($fa in $ForwardArgs) {
      $argList.Add([string]$fa)
    }
    [string[]]$nodeArgs = $argList.ToArray()

    $savedEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      & node @nodeArgs
      $RunState.ExitCode = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $savedEap
    }
  }

  # In `irm ... | iex`, $ScriptRoot is empty. Never infer a local plugin from the
  # current workspace in that case, and verify plugin identity before running local scripts\install.mjs.
  if (-not [string]::IsNullOrEmpty($ScriptRoot)) {
    $localPkg = Join-Path $ScriptRoot "package.json"
    $localInstaller = Join-Path $ScriptRoot "scripts\install.mjs"
    if ((Test-Path -LiteralPath $localPkg) -and (Test-Path -LiteralPath $localInstaller)) {
      $isClineFast = $false
      try {
        $pkgObj = Get-Content -LiteralPath $localPkg -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($null -ne $pkgObj -and [string]$pkgObj.name -eq "cline-fast") {
          $isClineFast = $true
        }
      } catch {
        $isClineFast = $false
      }
      if ($isClineFast) {
        Invoke-NodeInstaller -InstallerPath $localInstaller -ForwardArgs $forwardArgs -RunState $State
        return
      }
    }
  }

  $homeDir = if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
    $env:USERPROFILE
  } elseif (-not [string]::IsNullOrWhiteSpace($HOME)) {
    $HOME
  } else {
    ""
  }
  if ($hasSubcmd -and ($InputArgs[0] -ne "install") -and (-not [string]::IsNullOrWhiteSpace($homeDir))) {
    $defaultTarget = Join-Path $homeDir ".cline\plugins\cline-fast"
    $installedInstaller = Join-Path $defaultTarget "scripts\install.mjs"
    if (Test-Path -LiteralPath $installedInstaller) {
      Invoke-NodeInstaller -InstallerPath $installedInstaller -ForwardArgs $forwardArgs -RunState $State
      return
    }
  }

  $repoUrl = if ($env:CLINE_FAST_REPO) { $env:CLINE_FAST_REPO } else { $defaultRepo }

  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Error "git is required for remote installation."
    $State.ExitCode = 1
    return
  }

  $tmpClone = Join-Path ([System.IO.Path]::GetTempPath()) ("cline-fast-install-" + [System.Guid]::NewGuid().ToString("N"))
  try {
    Write-Host "Cloning cline-fast from $repoUrl..."
    $savedEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      & git clone --depth 1 $repoUrl $tmpClone
      $gitExit = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $savedEap
    }
    if ($gitExit -ne 0) {
      Write-Error "git clone failed with exit code $gitExit."
      $State.ExitCode = $gitExit
      return
    }

    $clonedInstaller = Join-Path $tmpClone "scripts\install.mjs"
    Invoke-NodeInstaller -InstallerPath $clonedInstaller -ForwardArgs $forwardArgs -RunState $State
  } finally {
    if (Test-Path $tmpClone) {
      Remove-Item -Path $tmpClone -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
} -InputArgs $__cfRawArgs -ScriptRoot $__cfScriptRoot -State $__cfState

$__cfFinalExit = $__cfState.ExitCode
$__cfWasFile = $__cfIsFile
Remove-Variable -Name __cfScriptPath, __cfScriptRoot, __cfIsFile, __cfAcceptArgs, __cfArgList, __cfItem, __cfRawArgs, __cfState -ErrorAction SilentlyContinue
if ($__cfWasFile) {
  Remove-Variable -Name __cfWasFile -ErrorAction SilentlyContinue
  exit $__cfFinalExit
}
Remove-Variable -Name __cfFinalExit, __cfWasFile -ErrorAction SilentlyContinue
