# cline-fast one-command installer for Windows PowerShell
# Local usage:
#   .\install.ps1
#   .\install.ps1 --mode mcp --context-profile ollama-64k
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
    [bool]$IsFile = $false,
    [hashtable]$State
  )

  $ErrorActionPreference = "Stop"
  $defaultRepo = "https://github.com/bianchettim/cline-fast.git"

  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error "Node.js >= 22 is required. Install Node.js first: https://nodejs.org/" -ErrorAction Continue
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
    Write-Error "Node.js >= 22 is required (found $nodeVer)." -ErrorAction Continue
    $State.ExitCode = 1
    return
  }

  $subcommands = @("install", "mcp", "update", "config", "mcp-config", "uninstall", "status", "doctor")
  $valueFlags = @("--mode", "--context-profile", "--profile", "--target", "--project", "--bin-shim-dir", "--max-bytes", "--auto-update", "--interval", "--channel", "--repo", "--node-path", "--spill", "--skip-version", "--tools", "--schema-compat")
  $hasSubcmd = $false
  $subcmd = ""
  $expectVal = $false
  foreach ($arg in $InputArgs) {
    if ($expectVal) {
      $expectVal = $false
      continue
    }
    if ($arg -ceq "--") {
      break
    }
    if ($valueFlags -ccontains $arg) {
      $expectVal = $true
      continue
    }
    if ($arg -ceq "-h" -or $arg -ceq "--help") {
      $hasSubcmd = $true
      $subcmd = $arg
      break
    }
    if ($arg.StartsWith("-")) {
      continue
    }
    if ($subcommands -ccontains $arg) {
      $hasSubcmd = $true
      $subcmd = $arg
      break
    }
    break
  }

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
    # Always build a >= 2 element [string[]] so Windows PowerShell 5.1 never
    # unwraps a 1-element array to a scalar [string] and splats it char-by-char.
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

  function Test-LocalClineFastRepo {
    param(
      [string]$Candidate
    )
    if ([string]::IsNullOrWhiteSpace($Candidate)) {
      return $false
    }
    $pkgPath = Join-Path $Candidate "package.json"
    $installerPath = Join-Path (Join-Path $Candidate "scripts") "install.mjs"
    if (-not (Test-Path -LiteralPath $pkgPath -PathType Leaf) -or -not (Test-Path -LiteralPath $installerPath -PathType Leaf)) {
      return $false
    }
    try {
      $rawPkg = Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 -ErrorAction Stop
      if ([string]::IsNullOrWhiteSpace($rawPkg)) {
        return $false
      }
      $trimmedPkg = $rawPkg.TrimStart([char]0xFEFF).TrimStart()
      if (-not $trimmedPkg.StartsWith("{")) {
        return $false
      }
      $pkgObj = ConvertFrom-Json -InputObject $trimmedPkg -ErrorAction Stop
      if (-not ($pkgObj -is [pscustomobject])) {
        return $false
      }
      foreach ($prop in $pkgObj.PSObject.Properties) {
        if (($prop.Name -ceq "name") -and ($prop.Value -is [string]) -and ($prop.Value -ceq "cline-fast")) {
          return $true
        }
      }
      return $false
    } catch {
      return $false
    }
  }

  # Never fall back to CWD when invoked via `irm ... | iex` ($IsFile is $false).
  # Only trust a local scripts/install.mjs when running an explicit install.ps1 file
  # whose sibling package.json strictly identifies name === "cline-fast".
  if ($IsFile -and -not [string]::IsNullOrWhiteSpace($ScriptRoot) -and (Test-LocalClineFastRepo -Candidate $ScriptRoot)) {
    $localInstaller = Join-Path (Join-Path $ScriptRoot "scripts") "install.mjs"
    Invoke-NodeInstaller -InstallerPath $localInstaller -ForwardArgs $forwardArgs -RunState $State
    return
  }

  $isWin = ($PSVersionTable.PSVersion.Major -lt 6) -or $IsWindows
  $userHome = if ($isWin) {
    if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
      $env:USERPROFILE
    } elseif ((-not [string]::IsNullOrWhiteSpace($env:HOMEDRIVE)) -and (-not [string]::IsNullOrWhiteSpace($env:HOMEPATH))) {
      ($env:HOMEDRIVE + $env:HOMEPATH).Trim()
    } elseif (-not [string]::IsNullOrWhiteSpace($env:HOME)) {
      $env:HOME
    } else {
      [Environment]::GetFolderPath('UserProfile')
    }
  } else {
    if (-not [string]::IsNullOrWhiteSpace($env:HOME)) {
      $env:HOME
    } elseif (-not [string]::IsNullOrWhiteSpace($HOME)) {
      $HOME
    } elseif (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
      $env:USERPROFILE
    } else {
      [Environment]::GetFolderPath('UserProfile')
    }
  }
  $defaultTarget = if (-not [string]::IsNullOrWhiteSpace($userHome)) {
    Join-Path $userHome (Join-Path ".cline" (Join-Path "plugins" "cline-fast"))
  } else {
    ""
  }
  $installedInstaller = if (-not [string]::IsNullOrWhiteSpace($defaultTarget)) {
    Join-Path (Join-Path $defaultTarget "scripts") "install.mjs"
  } else {
    ""
  }
  if ($hasSubcmd -and ($subcmd -cne "install") -and (-not [string]::IsNullOrEmpty($installedInstaller)) -and (Test-Path -LiteralPath $installedInstaller -PathType Leaf)) {
    Invoke-NodeInstaller -InstallerPath $installedInstaller -ForwardArgs $forwardArgs -RunState $State
    return
  }

  $repoUrl = if (-not [string]::IsNullOrWhiteSpace($env:CLINE_FAST_REPO)) { $env:CLINE_FAST_REPO.Trim() } else { $defaultRepo }
  if ($repoUrl.StartsWith("-")) {
    Write-Error "Invalid CLINE_FAST_REPO value: repository URL must not start with '-'." -ErrorAction Continue
    $State.ExitCode = 1
    return
  }

  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Error "git is required for remote installation." -ErrorAction Continue
    $State.ExitCode = 1
    return
  }

  $tmpClone = Join-Path ([System.IO.Path]::GetTempPath()) ("cline-fast-install-" + [System.Guid]::NewGuid().ToString("N"))
  try {
    Write-Host "Cloning cline-fast from $repoUrl..."
    $savedEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      & git clone --depth 1 -- $repoUrl $tmpClone
      $gitExit = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $savedEap
    }
    if ($gitExit -ne 0) {
      Write-Error "git clone failed with exit code $gitExit." -ErrorAction Continue
      $State.ExitCode = $gitExit
      return
    }

    $clonedInstaller = Join-Path (Join-Path $tmpClone "scripts") "install.mjs"
    Invoke-NodeInstaller -InstallerPath $clonedInstaller -ForwardArgs $forwardArgs -RunState $State
  } finally {
    if (Test-Path -LiteralPath $tmpClone) {
      Remove-Item -LiteralPath $tmpClone -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
} -InputArgs $__cfRawArgs -ScriptRoot $__cfScriptRoot -IsFile $__cfIsFile -State $__cfState

$__cfFinalExit = $__cfState.ExitCode
$__cfWasFile = $__cfIsFile
Remove-Variable -Name __cfScriptPath, __cfScriptRoot, __cfIsFile, __cfAcceptArgs, __cfArgList, __cfItem, __cfRawArgs, __cfState -ErrorAction SilentlyContinue
if ($__cfWasFile) {
  Remove-Variable -Name __cfWasFile -ErrorAction SilentlyContinue
  exit $__cfFinalExit
}
Remove-Variable -Name __cfFinalExit, __cfWasFile -ErrorAction SilentlyContinue
