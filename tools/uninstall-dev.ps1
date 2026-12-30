#Requires -Version 5.1
<#
.SYNOPSIS
    إزالة تثبيت المطوّر لإضافة «مونتاج دروس الفجر — جامع الرفاعي» (عكس tools\install-dev.ps1).

.DESCRIPTION
    يحذف:
      %APPDATA%\Adobe\CEP\extensions\com.fajrmontage.panel
    ومع -RemoveLibrary يحذف أيضًا:
      Documents\Fajr Montage\Library   (ولا يحذف شيئًا آخر من Documents\Fajr Montage أبدًا)

    لا يلمس PlayerDebugMode افتراضيًا (قد تستخدمه إضافات تطوير أخرى)؛
    استخدم -RemoveDebugMode لحذف القيمة من CSXS.9 .. CSXS.12.

.PARAMETER RemoveLibrary
    احذف أيضًا مكتبة الوسائط المنسوخة إلى Documents\Fajr Montage\Library.
    ملفات التصدير (.mp4) والمشاريع تبقى كما هي.

.PARAMETER RemoveDebugMode
    احذف قيمة PlayerDebugMode تحت HKCU\Software\Adobe\CSXS.9 .. CSXS.12.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File tools\uninstall-dev.ps1
    powershell -ExecutionPolicy Bypass -File tools\uninstall-dev.ps1 -RemoveLibrary -RemoveDebugMode
#>
[CmdletBinding()]
param(
    [switch]$RemoveLibrary,
    [switch]$RemoveDebugMode
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$ExtensionId = 'com.fajrmontage.panel'
$CsxsVersions = 9..12

function Write-Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message) { Write-Host "    $Message" -ForegroundColor DarkGray }
function Stop-Uninstall([string]$Message) {
    Write-Host "ERROR: $Message" -ForegroundColor Red
    exit 1
}

$ExtensionDst = Join-Path $env:APPDATA "Adobe\CEP\extensions\$ExtensionId"
$DocumentsDir = [Environment]::GetFolderPath('MyDocuments')
$LibraryRoot = Join-Path $DocumentsDir 'Fajr Montage'
$LibraryDst = Join-Path $LibraryRoot 'Library'

# ملفات الإضافة قد تكون مفتوحة في Premiere؛ نرفض المتابعة بدل حذف جزئي.
$adobeNames = @('Adobe Premiere Pro', 'AfterFX', 'Adobe Media Encoder')
$running = @()
foreach ($name in $adobeNames) {
    $proc = Get-Process -Name $name -ErrorAction SilentlyContinue
    if ($null -ne $proc) { $running += $name }
}
if ($running.Count -gt 0) {
    Stop-Uninstall "أغلق Adobe أولًا ($($running -join ', ')) ثم أعد تشغيل هذا السكربت."
}

Write-Step 'حذف الإضافة (CEP extension)'
if (Test-Path -LiteralPath $ExtensionDst) {
    try {
        Remove-Item -LiteralPath $ExtensionDst -Recurse -Force
    }
    catch {
        Stop-Uninstall "تعذّر حذف $ExtensionDst : $($_.Exception.Message)"
    }
    Write-Ok "تم حذف $ExtensionDst"
}
else {
    Write-Ok "غير مثبتة أصلًا: $ExtensionDst"
}

if ($RemoveLibrary) {
    Write-Step 'حذف مكتبة الوسائط (-RemoveLibrary)'
    if (Test-Path -LiteralPath $LibraryDst) {
        try {
            Remove-Item -LiteralPath $LibraryDst -Recurse -Force
        }
        catch {
            Stop-Uninstall "تعذّر حذف $LibraryDst : $($_.Exception.Message)"
        }
        Write-Ok "تم حذف $LibraryDst"
    }
    else {
        Write-Ok "المكتبة غير موجودة: $LibraryDst"
    }
    # احذف المجلد الأب فقط إن أصبح فارغًا تمامًا (لن يحدث إن وُجدت صادرات أو مشاريع).
    if ((Test-Path -LiteralPath $LibraryRoot -PathType Container) -and
        (@(Get-ChildItem -LiteralPath $LibraryRoot -Force).Count -eq 0)) {
        Remove-Item -LiteralPath $LibraryRoot -Force
        Write-Ok "تم حذف المجلد الفارغ $LibraryRoot"
    }
}
else {
    Write-Host '==> المكتبة باقية كما هي (استخدم -RemoveLibrary لحذفها).'
}

if ($RemoveDebugMode) {
    Write-Step 'حذف PlayerDebugMode (HKCU)'
    foreach ($v in $CsxsVersions) {
        $key = "HKCU:\Software\Adobe\CSXS.$v"
        if (Test-Path -LiteralPath $key) {
            $value = Get-ItemProperty -LiteralPath $key -Name 'PlayerDebugMode' -ErrorAction SilentlyContinue
            if ($null -ne $value) {
                Remove-ItemProperty -LiteralPath $key -Name 'PlayerDebugMode' -ErrorAction SilentlyContinue
                Write-Ok "$key\PlayerDebugMode removed"
            }
        }
    }
    # المفتاح الذي كتبه install-dev.ps1 لا نحذف مفاتيح CSXS نفسها لأنها ليست ملكنا.
}
else {
    Write-Host '==> PlayerDebugMode بقي كما هو (استخدم -RemoveDebugMode لحذفه).'
}

Write-Host ''
Write-Host 'تمت إزالة التثبيت المطوّر.' -ForegroundColor Green
Write-Host '  ملاحظة: أي ملفات تصدير أو مشاريع داخل Documents\Fajr Montage لم تُلمس.'
exit 0
