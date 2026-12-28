# Maakt de SuriRent-achtergrond (1920x1080 jpg) voor installatie, vergrendelscherm en bureaublad.
param([Parameter(Mandatory)][string]$Out)
Add-Type -AssemblyName System.Drawing
$w = 1920; $h = 1080
$bmp = New-Object Drawing.Bitmap $w, $h
$g = [Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'; $g.TextRenderingHint = 'AntiAliasGridFit'; $g.InterpolationMode = 'HighQualityBicubic'

$rect = New-Object Drawing.Rectangle 0, 0, $w, $h
$bg = New-Object Drawing.Drawing2D.LinearGradientBrush $rect, ([Drawing.Color]::FromArgb(255, 252, 245)), ([Drawing.Color]::FromArgb(255, 214, 176)), 45
$g.FillRectangle($bg, $rect)

$logo = [Drawing.Image]::FromFile((Resolve-Path (Join-Path $PSScriptRoot '..\desktop\assets\surirent-logo.png')))
$g.DrawImage($logo, [int](($w - 220) / 2), 280, 220, 220)

$center = New-Object Drawing.StringFormat; $center.Alignment = 'Center'
$navy = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(43, 51, 74))
$orange = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 106, 0))
$big = New-Object Drawing.Font 'Segoe UI Semibold', 84, ([Drawing.FontStyle]::Bold), 'Pixel'
$sm = New-Object Drawing.Font 'Segoe UI', 30, ([Drawing.FontStyle]::Italic), 'Pixel'
$sz1 = $g.MeasureString('Suri', $big); $sz2 = $g.MeasureString('Rent', $big)
$x = ($w - ($sz1.Width + $sz2.Width - 30)) / 2
$g.DrawString('Suri', $big, $navy, $x, 520)
$g.DrawString('Rent', $big, $orange, $x + $sz1.Width - 30, 520)
$g.DrawString('Digitaal Vastgoedbeheer in Suriname', $sm, $navy, ($w / 2), 650, $center)
$g.FillRectangle($orange, 0, $h - 60, $w, 60)
$white = [Drawing.Brushes]::White
$g.DrawString('SuriRent N.V.  |  https://surirent.sr', (New-Object Drawing.Font 'Segoe UI', 22, 'Regular', 'Pixel'), $white, ($w / 2), $h - 45, $center)
$g.Dispose()
$bmp.Save($Out, [Drawing.Imaging.ImageFormat]::Jpeg)
$bmp.Dispose()
