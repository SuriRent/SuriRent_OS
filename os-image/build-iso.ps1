# Bouwt een SuriRent-installatie-ISO uit een officiële Windows 11-ISO.
# Gebruik: .\build-iso.ps1 -SourceIso C:\iso\Win11.iso -OutIso C:\iso\SuriRent-OS.iso
# Vereist: Windows ADK (Deployment Tools) voor oscdimg.exe, uitvoeren als beheerder.
param(
  [Parameter(Mandatory)][string]$SourceIso,
  [Parameter(Mandatory)][string]$OutIso
)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$work = Join-Path $env:TEMP 'surirent-iso'

$oscdimg = (Get-Command oscdimg.exe -ErrorAction SilentlyContinue).Source
if (-not $oscdimg) {
  $oscdimg = "${env:ProgramFiles(x86)}\Windows Kits\10\Assessment and Deployment Kit\Deployment Tools\amd64\Oscdimg\oscdimg.exe"
}
if (-not (Test-Path $oscdimg)) { throw 'oscdimg.exe niet gevonden. Installeer de Windows ADK (Deployment Tools).' }

if (Test-Path $work) { Remove-Item $work -Recurse -Force }
New-Item -ItemType Directory $work | Out-Null

$img = Mount-DiskImage -ImagePath $SourceIso -PassThru
try {
  $drive = ($img | Get-Volume).DriveLetter + ':'
  Write-Host "Kopieer Windows-bestanden van $drive ..."
  robocopy "$drive\" $work /E /NFL /NDL /NJH /NJS /NP | Out-Null
} finally {
  Dismount-DiskImage -ImagePath $SourceIso | Out-Null
}
Get-ChildItem $work -Recurse -File | ForEach-Object { $_.IsReadOnly = $false }

Copy-Item (Join-Path $here 'autounattend.xml') $work -Force

# $OEM$\$1 wordt door Setup naar C:\ gekopieerd
$oem = Join-Path $work 'sources\$OEM$\$1\SuriRent'
New-Item -ItemType Directory $oem -Force | Out-Null
Copy-Item (Join-Path $here 'first-logon.ps1') $oem -Force

$etfs = Join-Path $work 'boot\etfsboot.com'
$efi = Join-Path $work 'efi\microsoft\boot\efisys.bin'
& $oscdimg -m -o -u2 -udfver102 -l'SURIRENT_OS' "-bootdata:2#p0,e,b$etfs#pEF,e,b$efi" $work $OutIso
if ($LASTEXITCODE -ne 0) { throw "oscdimg faalde ($LASTEXITCODE)" }

Remove-Item $work -Recurse -Force
Write-Host "Klaar: $OutIso"
