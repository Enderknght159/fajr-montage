#Requires -Version 5.1
<#
.SYNOPSIS
    تثبيت مطوّر (قابل للتكرار) لإضافة «مونتاج دروس الفجر — جامع الرفاعي» على هذا الجهاز.

.DESCRIPTION
    ينسخ:
      extension\            ->  %APPDATA%\Adobe\CEP\extensions\com.fajrmontage.panel
      library\              ->  Documents\Fajr Montage\Library
    ويكتب PlayerDebugMode = "1" تحت HKCU\Software\Adobe\CSXS.9 .. CSXS.12
    (لازم لأن الإضافة غير موقّعة رقميًا؛ راجع docs\INSTALL.md).

    لا يستخدم هذا السكربت خطأً صامتًا ولا يحذف أي شيء خارج الهدفين أعلاه.
    ملفات التصدير والمشاريع في Documents\Fajr Montage لا تُلمس أبدًا.

.PARAMETER SkipLibrary
    نسخ كود الإضافة فقط دون إعادة نسخ مكتبة الوسائط (أسرع أثناء التطوير).

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File tools\install-dev.ps1
    powershell -ExecutionPolicy Bypass -File tools\install-dev.ps1 -SkipLibrary
#>
[CmdletBinding()]
param(
    [switch]$SkipLibrary
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$ExtensionId = 'com.fajrmontage.panel'
$ExpectedManifestExtensionId = 'com.fajrmontage.panel.panel'
$CsxsVersions = 9..12

function Write-Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message) { Write-Host "    $Message" -ForegroundColor DarkGray }
function Stop-Install([string]$Message) {
    Write-Host "ERROR: $Message" -ForegroundColor Red
    exit 1
}

# robocopy: exit codes 0-7 تعني نجاحًا (1 = تم نسخ ملفات، 2 = ملفات زائدة، ...)؛ 8 وأعلى = فشل.
function Copy-Tree {
    param(
        [string]$Source,
        [string]$Destination,
        [string]$Label
    )
    $src = (Resolve-Path -LiteralPath $Source).ProviderPath
    if (-not (Test-Path -LiteralPath $Destination)) {
        New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    }
    $dst = (Resolve-Path -LiteralPath $Destination).ProviderPath
    & robocopy.exe $src $dst /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NP /NS /NC | Out-Null
    $code = $LASTEXITCODE
    if ($code -ge 8) {
        Stop-Install "فشل نسخ $Label (robocopy exit code $code). قد يكون ملف مقفلًا؛ أغلق Premiere ثم أعد المحاولة.`n  $src -> $dst"
    }
    Write-Ok "$Label -> $dst  (robocopy exit code $code)"
}

$Root = Split-Path -Parent $PSScriptRoot
$ExtensionSrc = Join-Path $Root 'extension'
$ManifestPath = Join-Path $ExtensionSrc 'CSXS\manifest.xml'
$LibrarySrc = Join-Path $Root 'library'
$LibraryIndex = Join-Path $LibrarySrc 'library.json'

$ExtensionDst = Join-Path $env:APPDATA "Adobe\CEP\extensions\$ExtensionId"
$DocumentsDir = [Environment]::GetFolderPath('MyDocuments')
$LibraryDst = Join-Path $DocumentsDir 'Fajr Montage\Library'

Write-Step 'التحقق من ملفات المصدر'
if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
    Stop-Install "ملف manifest غير موجود: $ManifestPath"
}
try {
    [xml]$manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8
}
catch {
    Stop-Install "manifest.xml ليس XML صالحًا: $($_.Exception.Message)"
}

# تحقق غير قاتل من معرّفات الإضافة (قد تتغير أثناء التطوير).
try {
    $extensionNode = @($manifest.ExtensionManifest.ExtensionList.Extension) | Select-Object -First 1
    if ($null -ne $extensionNode) {
        $manifestExtensionId = [string]$extensionNode.Id
        $manifestBundleId = ''
        if ($null -ne $extensionNode.Bundle) { $manifestBundleId = [string]$extensionNode.Bundle.Id }
        if ($manifestExtensionId -and $manifestExtensionId -ne $ExpectedManifestExtensionId) {
            Write-Warning "معرّف الإضافة في manifest.xml هو '$manifestExtensionId' والمتوقع '$ExpectedManifestExtensionId'."
        }
        if ($manifestBundleId -and $manifestBundleId -ne $ExtensionId) {
            Write-Warning "Bundle Id في manifest.xml هو '$manifestBundleId' والمتوقع '$ExtensionId'."
        }
    }
    else {
        Write-Warning 'لم يُعثر على عنصر Extension داخل manifest.xml.'
    }
}
catch {
    Write-Warning "تعذّر قراءة معرّفات الإضافة من manifest.xml: $($_.Exception.Message)"
}

if (-not $SkipLibrary) {
    if (-not (Test-Path -LiteralPath $LibrarySrc -PathType Container)) {
        Stop-Install "مجلد المكتبة غير موجود: $LibrarySrc"
    }
    if (-not (Test-Path -LiteralPath $LibraryIndex -PathType Leaf)) {
        Stop-Install "فهرس المكتبة غير موجود: $LibraryIndex  (شغّل node tools\build-library.mjs إن كان موجودًا)"
    }
}

# فحص Adobe: لا نمنع التثبيت، لكن الإضافة لن تظهر قبل إعادة تشغيل Premiere.
$adobeNames = @('Adobe Premiere Pro', 'AfterFX', 'Adobe Media Encoder')
$running = @()
foreach ($name in $adobeNames) {
    $proc = Get-Process -Name $name -ErrorAction SilentlyContinue
    if ($null -ne $proc) { $running += $name }
}
if ($running.Count -gt 0) {
    Write-Warning ("Adobe قيد التشغيل ($($running -join ', ')). انسخ الملفات الآن ثم أغلق Premiere وأعد تشغيله لتحميل الإضافة.")
}

Write-Step 'نسخ الإضافة (CEP extension)'
Copy-Tree -Source $ExtensionSrc -Destination $ExtensionDst -Label 'extension'

if ($SkipLibrary) {
    Write-Host '==> تم تخطي مكتبة الوسائط (-SkipLibrary).'
}
else {
    Write-Step 'نسخ مكتبة الوسائط'
    Copy-Tree -Source $LibrarySrc -Destination $LibraryDst -Label 'library'
}

Write-Step 'تفعيل PlayerDebugMode (HKCU) للإصدارات CSXS.9 .. CSXS.12'
foreach ($v in $CsxsVersions) {
    $key = "HKCU:\Software\Adobe\CSXS.$v"
    if (-not (Test-Path -LiteralPath $key)) {
        New-Item -Path $key -Force | Out-Null
    }
    New-ItemProperty -LiteralPath $key -Name 'PlayerDebugMode' -Value '1' -PropertyType String -Force | Out-Null
    Write-Ok "$key\PlayerDebugMode = 1"
}

Write-Host ''
Write-Host 'تم التثبيت المطوّر بنجاح.' -ForegroundColor Green
Write-Host "  الإضافة:   $ExtensionDst"
if (-not $SkipLibrary) { Write-Host "  المكتبة:   $LibraryDst" }
Write-Host ''
Write-Host 'الخطوات التالية:'
Write-Host '  1) أغلق Adobe Premiere Pro تمامًا ثم أعد تشغيله.'
Write-Host '  2) من القائمة: Window > Extensions (Legacy) > «مونتاج دروس الفجر — جامع الرفاعي».'
Write-Host '  3) راجع docs\USER-GUIDE.md و docs\TROUBLESHOOTING.md.'
exit 0
