[CmdletBinding()]
param(
  [ValidateSet('Install', 'Uninstall')]
  [string] $Action = 'Install',
  [string] $Configuration = 'Release',
  [string] $Dotnet = '',
  [switch] $SkipPublish
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$moduleRoot = $PSScriptRoot
$project = Join-Path $moduleRoot 'NotifBridge.csproj'
$manifest = Join-Path $moduleRoot 'Package.appxmanifest'
$asset = Join-Path $moduleRoot 'Assets\Logo.png'
$publish = Join-Path $moduleRoot "bin\$Configuration\net8.0-windows10.0.17763.0\win-x64\publish"
$packageRoot = Join-Path $moduleRoot 'bin\package'
$package = Join-Path $moduleRoot 'bin\CARAPACE.NotifBridge.msix'
$certificate = Join-Path $moduleRoot 'bin\CARAPACE.NotifBridge.pfx'
$certificatePublic = Join-Path $moduleRoot 'bin\CARAPACE.NotifBridge.cer'
$subject = 'CN=CARAPACE Development'
$password = ConvertTo-SecureString -String 'carapace-local-dev' -AsPlainText -Force

function Find-WindowsSdkTool([string] $name) {
  $kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  $tool = Get-ChildItem $kits -Recurse -Filter $name -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match '\\x64\\' } |
    Sort-Object FullName -Descending |
    Select-Object -First 1
  if (-not $tool) { throw "Windows SDK tool '$name' was not found under $kits." }
  return $tool.FullName
}

function Invoke-Checked([string] $file, [string[]] $arguments) {
  & $file @arguments
  if ($LASTEXITCODE -ne 0) { throw "Command failed ($LASTEXITCODE): $file $($arguments -join ' ')" }
}

if ($Action -eq 'Uninstall') {
  $installed = Get-AppxPackage -Name 'CARAPACE.NotifBridge' -ErrorAction SilentlyContinue
  if ($installed) {
    Remove-AppxPackage -Package $installed.PackageFullName
    Write-Host "Removed $($installed.PackageFullName)"
  } else {
    Write-Host 'CARAPACE.NotifBridge is not installed for the current user.'
  }
  exit 0
}

foreach ($required in @($project, $manifest, $asset)) {
  if (-not (Test-Path $required)) { throw "Required file is missing: $required" }
}

if (-not $Dotnet) {
  $dotnetCommand = Get-Command dotnet -ErrorAction SilentlyContinue
  if (-not $dotnetCommand) { throw 'dotnet was not found. Pass -Dotnet with a .NET 8 SDK executable.' }
  $Dotnet = $dotnetCommand.Source
}

if (-not $SkipPublish) {
  Invoke-Checked $Dotnet @('publish', $project, '-c', $Configuration, '-r', 'win-x64', '--self-contained', 'true', '-p:PublishSingleFile=true')
}
$bridgeExe = Join-Path $publish 'NotifBridge.exe'
if (-not (Test-Path $bridgeExe)) { throw "Missing published executable: $bridgeExe" }

$makeAppx = Find-WindowsSdkTool 'makeappx.exe'
$signtool = Find-WindowsSdkTool 'signtool.exe'
Remove-Item $packageRoot -Recurse -Force -ErrorAction SilentlyContinue
New-Item $packageRoot -ItemType Directory -Force | Out-Null
Copy-Item (Join-Path $publish '*') $packageRoot -Recurse -Force
New-Item (Join-Path $packageRoot 'Assets') -ItemType Directory -Force | Out-Null
Copy-Item $asset (Join-Path $packageRoot 'Assets\Logo.png') -Force
Copy-Item $manifest (Join-Path $packageRoot 'AppxManifest.xml') -Force

$existingCert = Get-ChildItem Cert:\CurrentUser\My | Where-Object Subject -eq $subject | Select-Object -First 1
if (-not $existingCert) {
  $existingCert = New-SelfSignedCertificate -Type Custom -Subject $subject -CertStoreLocation 'Cert:\CurrentUser\My' -FriendlyName 'CARAPACE NotifBridge Development' -HashAlgorithm SHA256 -KeyAlgorithm RSA -KeyLength 2048 -NotAfter (Get-Date).AddYears(3) -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3')
}
Export-PfxCertificate -Cert $existingCert -FilePath $certificate -Password $password | Out-Null
Export-Certificate -Cert $existingCert -FilePath $certificatePublic -Type CERT | Out-Null

$rootTrusted = Get-ChildItem Cert:\LocalMachine\Root | Where-Object Thumbprint -eq $existingCert.Thumbprint | Select-Object -First 1
if (-not $rootTrusted) {
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin) { throw 'First install requires elevated PowerShell to trust the signing certificate in LocalMachine\Root.' }
  & certutil.exe -addstore Root $certificatePublic | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "Failed to trust certificate in LocalMachine\Root ($LASTEXITCODE)." }
}
& certutil.exe -user -addstore TrustedPeople $certificatePublic | Out-Host
if ($LASTEXITCODE -ne 0) { throw "Failed to trust certificate in CurrentUser\TrustedPeople ($LASTEXITCODE)." }

Remove-Item $package -Force -ErrorAction SilentlyContinue
Invoke-Checked $makeAppx @('pack', '/d', $packageRoot, '/p', $package, '/o')
Invoke-Checked $signtool @('sign', '/fd', 'SHA256', '/a', '/f', $certificate, '/p', 'carapace-local-dev', $package)
Add-AppxPackage -Path $package

Write-Host 'Installed CARAPACE.NotifBridge for the current user.'
Write-Host "Package: $package"
Write-Host "Bridge executable: $bridgeExe"
Write-Host 'Grant notification access in Windows Settings if prompted, then set CARAPACE_WINNOTIF_ENABLED=1 and restart Carapace.'
