# Draait één keer na de Windows-installatie (via autounattend.xml).
$ErrorActionPreference = 'Continue'
$base = 'https://github.com/SuriRent/App/releases/download/live'
$log = 'C:\SuriRent\install.log'
function Log($m) { "$(Get-Date -Format s) $m" | Add-Content $log }

# SuriRent-voortgangsscherm (volledig scherm, bovenop alles)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$form = New-Object Windows.Forms.Form
$form.FormBorderStyle = 'None'; $form.WindowState = 'Maximized'; $form.TopMost = $true
$form.BackColor = [Drawing.Color]::FromArgb(255, 245, 235)
if (Test-Path 'C:\SuriRent\background.jpg') {
  $form.BackgroundImage = [Drawing.Image]::FromFile('C:\SuriRent\background.jpg'); $form.BackgroundImageLayout = 'Stretch'
}
$status = New-Object Windows.Forms.Label
$status.AutoSize = $false; $status.TextAlign = 'MiddleCenter'; $status.BackColor = [Drawing.Color]::Transparent
$status.ForeColor = [Drawing.Color]::FromArgb(43, 51, 74); $status.Font = New-Object Drawing.Font 'Segoe UI', 20
$status.Dock = 'Bottom'; $status.Height = 220
$form.Controls.Add($status)
$form.Show()
function Step($text) { Log $text; $status.Text = $text; [Windows.Forms.Application]::DoEvents() }
function Wait-Process-Ui($p) { while (-not $p.HasExited) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 200 } }

Step 'SuriRent wordt voorbereid. Een moment geduld...'
# Wacht op internet
for ($i = 0; $i -lt 60; $i++) {
  try { Invoke-WebRequest "$base/launcher.yml" -UseBasicParsing -TimeoutSec 10 | Out-Null; break } catch { Step 'Wachten op internetverbinding...'; Start-Sleep 5 }
}

$ver = ((Invoke-WebRequest "$base/launcher.yml" -UseBasicParsing).Content -split "`n" | Where-Object { $_ -match '^version:' }) -replace 'version:\s*', '' | ForEach-Object { $_.Trim() }
$files = @(
  "SuriRent-Launcher-Setup-$ver-x64.exe"
)
foreach ($app in 'desktop', 'huurder', 'klantenscherm', 'posbridge') {
  $v = ((Invoke-WebRequest "$base/$app.yml" -UseBasicParsing).Content -split "`n" | Where-Object { $_ -match '^version:' }) -replace 'version:\s*', '' | ForEach-Object { $_.Trim() }
  $name = @{ desktop = 'SuriRent'; huurder = 'SuriRent-Huurder'; klantenscherm = 'SuriRent-Klantenscherm'; posbridge = 'SuriRent-POS-Bridge' }[$app]
  $files += "$name-Setup-$v-x64.exe"
}

foreach ($f in $files) {
  $dest = Join-Path $env:TEMP $f
  try {
    Step "Downloaden: $f"
    Invoke-WebRequest "$base/$f" -OutFile $dest -UseBasicParsing
    Step "Installeren: $f"
    $p = Start-Process $dest -ArgumentList '/S' -PassThru
    Wait-Process-Ui $p
    Log "$f exit $($p.ExitCode)"
  } catch { Log "$f FOUT: $_" }
}
Step 'Bijna klaar. Het apparaat herstart zo...'

# Launcher als shell voor dit account (vervangt Verkenner/bureaublad)
$launcher = Join-Path $env:LOCALAPPDATA 'Programs\SuriRent Launcher\SuriRentLauncher.exe'
if (Test-Path $launcher) {
  $key = 'HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Winlogon'
  New-Item -Path $key -Force | Out-Null
  Set-ItemProperty -Path $key -Name Shell -Value "`"$launcher`""
  Log "Shell ingesteld: $launcher"
} else { Log "Launcher niet gevonden: $launcher" }

# Geen herstart-onderbrekingen door Windows Update overdag
# SuriRent-achtergrond en -vergrendelscherm
$bgSrc = 'C:\SuriRent\background.jpg'
if (Test-Path $bgSrc) {
  $bg = 'C:\Windows\Web\Wallpaper\SuriRent.jpg'
  Copy-Item $bgSrc $bg -Force
  Set-ItemProperty 'HKCU:\Control Panel\Desktop' -Name Wallpaper -Value $bg
  $pers = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization'
  New-Item $pers -Force | Out-Null
  Set-ItemProperty $pers -Name LockScreenImage -Value $bg
  Set-ItemProperty $pers -Name NoChangingLockScreen -Value 1 -Type DWord
}

# Windows-bootlogo/spinner verbergen (werkt volledig op Enterprise/IoT; op Pro kan dit falen)
try {
  Enable-WindowsOptionalFeature -Online -FeatureName Client-EmbeddedBootExp -NoRestart -ErrorAction Stop | Out-Null
  bcdedit /set '{globalsettings}' custom:16000067 true | Out-Null
  bcdedit /set '{globalsettings}' custom:16000069 true | Out-Null
  bcdedit /set '{globalsettings}' custom:16000068 true | Out-Null
  bcdedit /set '{current}' bootuxdisabled on | Out-Null
  Log 'Boot-branding verborgen'
} catch { Log "Boot-branding niet beschikbaar op deze editie: $_" }

# Geen herstart-onderbrekingen door Windows Update overdag
$wu = 'HKLM:\SOFTWARE\Microsoft\WindowsUpdate\UX\Settings'
New-Item -Path $wu -Force | Out-Null
Set-ItemProperty $wu -Name ActiveHoursStart -Value 6 -Type DWord
Set-ItemProperty $wu -Name ActiveHoursEnd -Value 23 -Type DWord

Log 'Klaar, herstart'
Restart-Computer -Force
