# Installs (or with -Uninstall removes) the plugin WITHOUT the Creative Cloud desktop app.
#
# Premiere loads third-party UXP plugins that are
#   1. unpacked under  %APPDATA%\Adobe\UXP\Plugins\External\<id>_<version>
#   2. listed in       %APPDATA%\Adobe\UXP\PluginsInfo\v1\premierepro.json
# This is what Creative Cloud's own installer does. Adobe does not document the
# layout, so treat this as an unsupported fallback. It only touches those two
# places, for the current Windows user, and needs no administrator rights.
#
# Keep this file plain ASCII: Windows PowerShell 5.1 misreads other characters.
param([switch]$Uninstall)

$ErrorActionPreference = "Stop"
$word = "INSTALLED"
if ($Uninstall) { $word = "REMOVED" }

function Remove-PluginFolder([System.IO.DirectoryInfo]$Folder) {
  # A junction or symlink is removed as a link, never emptied through.
  if ($Folder.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
    [System.IO.Directory]::Delete($Folder.FullName)
  } else {
    Remove-Item -LiteralPath $Folder.FullName -Recurse -Force
  }
}

try {
  # --- the package next to this script ---------------------------------------
  $ccx = Get-ChildItem -LiteralPath $PSScriptRoot -Filter "*.ccx" | Select-Object -First 1
  if ($null -eq $ccx) { throw "No .ccx file found next to this script. Extract the whole zip first." }

  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem

  $zip = [System.IO.Compression.ZipFile]::OpenRead($ccx.FullName)
  try {
    $manifestEntry = $zip.GetEntry("manifest.json")
    if ($null -eq $manifestEntry) { throw "The package has no manifest.json." }
    $reader = New-Object System.IO.StreamReader($manifestEntry.Open(), [System.Text.Encoding]::UTF8)
    $manifestText = $reader.ReadToEnd()
    $reader.Dispose()
    $manifest = $manifestText | ConvertFrom-Json

    $id      = [string]$manifest.id
    $version = [string]$manifest.version
    $name    = [string]$manifest.name
    $minHost = [string]$manifest.host.minVersion
    if (-not $id -or -not $version) { throw "manifest.json has no id or version." }

    $uxpRoot  = Join-Path (Join-Path $env:APPDATA "Adobe") "UXP"
    $external = Join-Path (Join-Path $uxpRoot "Plugins") "External"
    $infoDir  = Join-Path (Join-Path $uxpRoot "PluginsInfo") "v1"
    $info     = Join-Path $infoDir "premierepro.json"
    $folder   = $id + "_" + $version
    $dest     = Join-Path $external $folder
    $staging  = $dest + ".installing"

    Write-Host ("{0} {1}" -f $name, $version)
    Write-Host ""

    if (Get-Process -Name "Adobe Premiere Pro" -ErrorAction SilentlyContinue) {
      throw "Premiere Pro is running. Close it, then run this again."
    }

    # --- which Premiere is on this PC (warning only) --------------------------
    if (-not $Uninstall) {
      $found = @()
      foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if (-not $root) { continue }
        $adobe = Join-Path $root "Adobe"
        if (-not (Test-Path -LiteralPath $adobe)) { continue }
        foreach ($dir in @(Get-ChildItem -LiteralPath $adobe -Directory -Filter "Adobe Premiere Pro*" -ErrorAction SilentlyContinue)) {
          $exe = Join-Path $dir.FullName "Adobe Premiere Pro.exe"
          if (Test-Path -LiteralPath $exe) { $found += [string](Get-Item -LiteralPath $exe).VersionInfo.ProductVersion }
        }
      }
      if ($found.Count -eq 0) {
        Write-Host "Note: could not find Premiere Pro in Program Files. Installing anyway."
      } else {
        Write-Host ("Premiere Pro found: " + ($found -join ", "))
        $supported = $false
        foreach ($v in $found) {
          if ($v -match '^(\d+)\.(\d+)') {
            $major = [int]$Matches[1]
            $minor = [int]$Matches[2]
            if ($major -gt 25 -or ($major -eq 25 -and $minor -ge 6)) { $supported = $true }
          }
        }
        if (-not $supported) {
          Write-Host ("WARNING: this plugin needs Premiere Pro " + $minHost + " or newer.") -ForegroundColor Yellow
          Write-Host "         Older versions cannot load it. Installing anyway." -ForegroundColor Yellow
        }
      }
      Write-Host ""
    }

    # --- 1. the plugin files ---------------------------------------------------
    New-Item -ItemType Directory -Force -Path $external | Out-Null
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }

    if (-not $Uninstall) {
      foreach ($e in $zip.Entries) {
        if ($e.FullName.EndsWith("/")) { continue }
        $rel = $e.FullName.Replace("/", "\")
        if ($rel.Contains("..") -or [System.IO.Path]::IsPathRooted($rel)) { throw ("Unsafe path in the package: " + $e.FullName) }
        $target = Join-Path $staging $rel
        $targetDir = Split-Path -Parent $target
        if (-not (Test-Path -LiteralPath $targetDir)) { New-Item -ItemType Directory -Force -Path $targetDir | Out-Null }
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, $target, $true)
      }
      if (-not (Test-Path -LiteralPath (Join-Path $staging "manifest.json"))) { throw "Unpacking the package failed." }
    }

    # Earlier copies of this plugin (any version) go away first.
    $prefix = $id + "_"
    foreach ($old in @(Get-ChildItem -LiteralPath $external -Directory -Force)) {
      if ($old.Name.StartsWith($prefix) -and $old.FullName -ne $staging) { Remove-PluginFolder $old }
    }
    if (-not $Uninstall) {
      Move-Item -LiteralPath $staging -Destination $dest
      Write-Host ("Files:      " + $dest)
    }

    # --- 2. Premiere's plugin list, keeping every other plugin in it ----------
    New-Item -ItemType Directory -Force -Path $infoDir | Out-Null
    $data = $null
    if (Test-Path -LiteralPath $info) {
      $raw = [System.IO.File]::ReadAllText($info)
      if (-not [string]::IsNullOrWhiteSpace($raw)) {
        try {
          $data = $raw | ConvertFrom-Json
        } catch {
          throw ("Premiere's plugin list exists but cannot be read, so it was left alone: " + $info)
        }
        if ($data -is [System.Array]) { throw ("Premiere's plugin list has an unexpected format, so it was left alone: " + $info) }
        Copy-Item -LiteralPath $info -Destination ($info + ".bak") -Force
      }
    }
    if ($null -eq $data) { $data = New-Object PSObject }
    if ($null -eq $data.PSObject.Properties["plugins"]) {
      $data | Add-Member -NotePropertyName plugins -NotePropertyValue @()
    }

    $plugins = @()
    foreach ($p in @($data.plugins)) {
      if ($null -ne $p -and $p.pluginId -ne $id) { $plugins += $p }
    }
    if (-not $Uninstall) {
      # Single quotes: $localPlugins is Premiere's own placeholder, and on Windows
      # the path after it must use backslashes.
      $entry = New-Object PSObject -Property ([ordered]@{
        hostMinVersion = $minHost
        name           = $name
        path           = '$localPlugins\External\' + $folder
        pluginId       = $id
        status         = "enabled"
        type           = "uxp"
        versionString  = $version
      })
      $plugins += $entry
    }
    $data.plugins = @($plugins)

    # UTF-8 without a byte-order mark; written to a temp file, then swapped in.
    $json = ConvertTo-Json -InputObject $data -Depth 8
    $tmp = $info + ".tmp"
    [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $info -Force
    Write-Host ("Registered: " + $info)
  } finally {
    $zip.Dispose()
  }

  Write-Host ""
  if ($Uninstall) {
    Write-Host ("REMOVED: " + $name + ". Your stories and settings were not touched.") -ForegroundColor Green
  } else {
    Write-Host ("INSTALLED: " + $name + " " + $version) -ForegroundColor Green
    Write-Host ""
    Write-Host "Start Premiere Pro, then open  Window > UXP Plugins > $name"
    Write-Host "(on some versions it is listed under Window > Extensions)."
    Write-Host "Installed for this Windows user only. It will not appear in the"
    Write-Host "Creative Cloud app; to remove it, run the Uninstall script."
  }
  exit 0
} catch {
  Write-Host ""
  Write-Host ("NOT " + $word + ": " + $_.Exception.Message) -ForegroundColor Red
  exit 1
}
