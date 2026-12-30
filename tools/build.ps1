#Requires -Version 5.1
<#
.SYNOPSIS
    يبني حزمة التوزيع (المُثبّت) لإضافة «مونتاج دروس الفجر — جامع الرفاعي».

.DESCRIPTION
    الخطوات بالترتيب:
      1) التحقق من المتطلبات: node، extension\CSXS\manifest.xml (معرّفات الإضافة)،
         extension\index.html، extension\host\fajr_host.jsx، لقطة البيانات extension\data\*،
         library\library.json، docs\، installer\fajr-montage.iss، README.md
      2) تشغيل tools\test-*.mjs إن وُجدت (يُتخطى مع -SkipTests)
      3) تشغيل tools\build-library.mjs إن وُجد
      4) تصريف installer\fajr-montage.iss بواسطة ISCC.exe (Inno Setup 6)

    الناتج: dist\FajrMontage-Setup-<version>.exe
    لا يحذف هذا السكربت أي شيء خارج dist\ أو build\.

.PARAMETER SkipTests
    تخطي تشغيل tools\test-*.mjs.

.PARAMETER SkipLibrary
    تخطي تشغيل tools\build-library.mjs واستخدام library\ الحالية كما هي
    (مفيد على جهاز لا تتوفر فيه مجلدات المصدر التي يحتاجها build-library).

.NOTES
    أكواد الخروج:
      0  نجاح
      1  متطلب مفقود أو manifest غير صالح
      2  فشل أحد الاختبارات tools\test-*.mjs
      3  فشل بناء المكتبة tools\build-library.mjs أو library.json مفقود بعده
      4  ISCC.exe (Inno Setup 6) غير مثبت — خطوة تصريف المُثبّت غير ممكنة
      5  فشل تصريف المُثبّت (ISCC أخرج خطأً)

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File tools\build.ps1
    powershell -ExecutionPolicy Bypass -File tools\build.ps1 -SkipTests
    powershell -ExecutionPolicy Bypass -File tools\build.ps1 -SkipTests -SkipLibrary
#>
[CmdletBinding()]
param(
    [switch]$SkipTests,
    [switch]$SkipLibrary
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$ExpectedExtensionId = 'com.fajrmontage.panel.panel'
$ExpectedBundleId = 'com.fajrmontage.panel'

$Root = Split-Path -Parent $PSScriptRoot
$ToolsDir = Join-Path $Root 'tools'
$ExtensionDir = Join-Path $Root 'extension'
$LibraryDir = Join-Path $Root 'library'
$DocsDir = Join-Path $Root 'docs'
$ManifestPath = Join-Path $ExtensionDir 'CSXS\manifest.xml'
$IndexPath = Join-Path $ExtensionDir 'index.html'
$HostPath = Join-Path $ExtensionDir 'host\fajr_host.jsx'
$DataDir = Join-Path $ExtensionDir 'data'
$LibraryIndex = Join-Path $LibraryDir 'library.json'
$IssPath = Join-Path $Root 'installer\fajr-montage.iss'
$ReadmePath = Join-Path $Root 'README.md'
$DistDir = Join-Path $Root 'dist'

function Write-Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message) { Write-Host "    $Message" -ForegroundColor DarkGray }
function Stop-Build([string]$Message, [int]$Code) {
    Write-Host "ERROR($Code): $Message" -ForegroundColor Red
    exit $Code
}

# يشغّل برنامجًا خارجيًا (node / ISCC) مع دمج stderr في الخرج دون أن يوقف
# ErrorActionPreference='Stop' التنفيذ بسبب تحذيرات node على stderr (سلوك PowerShell 5.1).
function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [switch]$Quiet
    )
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = @(& $FilePath @Arguments 2>&1 | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previous
    }
    if (-not $Quiet) {
        foreach ($line in $lines) { Write-Host "    $line" }
    }
    return New-Object psobject -Property @{ ExitCode = $code; Output = $lines }
}

# ---------------------------------------------------------------------------
# 1) المتطلبات
# ---------------------------------------------------------------------------
Write-Step 'التحقق من المتطلبات'

$problems = New-Object System.Collections.Generic.List[string]

$node = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $node) {
    $problems.Add('node غير موجود في PATH (مطلوب Node.js 18 أو أحدث).')
}

if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
    $problems.Add("ملف manifest مفقود: $ManifestPath")
}
else {
    try {
        [xml]$manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8
        $extensionNode = @($manifest.ExtensionManifest.ExtensionList.Extension) | Select-Object -First 1
        if ($null -eq $extensionNode) {
            $problems.Add("manifest.xml لا يحتوي عنصر Extension: $ManifestPath")
        }
        else {
            $extId = [string]$extensionNode.Id
            # CEP manifests declare the bundle id as an attribute on ExtensionManifest.
            $bundleId = [string]$manifest.ExtensionManifest.ExtensionBundleId
            if ([string]::IsNullOrEmpty($bundleId) -and $null -ne $extensionNode.Bundle) { $bundleId = [string]$extensionNode.Bundle.Id }
            if ($extId -ne $ExpectedExtensionId) {
                $problems.Add("Extension Id في manifest.xml هو '$extId' والمتوقع '$ExpectedExtensionId'.")
            }
            if ($bundleId -ne $ExpectedBundleId) {
                $problems.Add("Bundle Id في manifest.xml هو '$bundleId' والمتوقع '$ExpectedBundleId'.")
            }
        }
    }
    catch {
        $problems.Add("تعذّر تحليل manifest.xml: $($_.Exception.Message)")
    }
}

if (-not (Test-Path -LiteralPath $IndexPath -PathType Leaf)) { $problems.Add("ملف الواجهة مفقود: $IndexPath") }
if (-not (Test-Path -LiteralPath $HostPath -PathType Leaf)) { $problems.Add("ملف مضيف Premiere (ExtendScript) مفقود: $HostPath") }
if (-not (Test-Path -LiteralPath $DataDir -PathType Container)) { $problems.Add("مجلد لقطة البيانات المدمجة مفقود: $DataDir") }
elseif (@(Get-ChildItem -LiteralPath $DataDir -File -ErrorAction SilentlyContinue).Count -eq 0) { $problems.Add("مجلد لقطة البيانات المدمجة فارغ: $DataDir") }
if (-not (Test-Path -LiteralPath $LibraryDir -PathType Container)) { $problems.Add("مجلد المكتبة مفقود: $LibraryDir") }
elseif (-not (Test-Path -LiteralPath $LibraryIndex -PathType Leaf)) { $problems.Add("فهرس المكتبة مفقود: $LibraryIndex") }
foreach ($doc in @('INSTALL.md', 'USER-GUIDE.md', 'TROUBLESHOOTING.md')) {
    $docPath = Join-Path $DocsDir $doc
    if (-not (Test-Path -LiteralPath $docPath -PathType Leaf)) { $problems.Add("مستند مفقود: $docPath") }
}
if (-not (Test-Path -LiteralPath $IssPath -PathType Leaf)) { $problems.Add("سكربت المُثبّت مفقود: $IssPath") }
if (-not (Test-Path -LiteralPath $ReadmePath -PathType Leaf)) { $problems.Add("ملف README مفقود: $ReadmePath") }

if ($problems.Count -gt 0) {
    foreach ($p in $problems) { Write-Host "    - $p" -ForegroundColor Red }
    Stop-Build "متطلبات ناقصة ($($problems.Count)) — راجع القائمة أعلاه." 1
}

$nodeVersion = Invoke-Native -FilePath $node.Source -Arguments @('--version') -Quiet
if ($nodeVersion.ExitCode -ne 0) { Stop-Build 'node لا يعمل (node --version فشل).' 1 }
$nodeVersionText = ''
if (@($nodeVersion.Output).Count -gt 0) { $nodeVersionText = @($nodeVersion.Output)[0] }
Write-Ok "node $nodeVersionText ($($node.Source))"
Write-Ok "manifest:  $ManifestPath  (Extension Id = $ExpectedExtensionId)"
Write-Ok "host:      $HostPath"
Write-Ok "data:      $DataDir"
Write-Ok "library:   $LibraryIndex"
Write-Ok "installer: $IssPath"

# ---------------------------------------------------------------------------
# 2) الاختبارات tools\test-*.mjs
# ---------------------------------------------------------------------------
if ($SkipTests) {
    Write-Step 'تخطي الاختبارات (-SkipTests)'
}
else {
    Write-Step 'تشغيل الاختبارات (tools\test-*.mjs)'
    $tests = @(Get-ChildItem -LiteralPath $ToolsDir -Filter 'test-*.mjs' -File -ErrorAction SilentlyContinue | Sort-Object Name)
    if ($tests.Count -eq 0) {
        Write-Ok 'لا توجد ملفات tools\test-*.mjs — لا شيء لتشغيله.'
    }
    else {
        $failedTest = $null
        $failedCode = 0
        Push-Location -LiteralPath $Root
        try {
            foreach ($t in $tests) {
                Write-Host "    -> node tools\$($t.Name)"
                $r = Invoke-Native -FilePath $node.Source -Arguments @($t.FullName)
                if ($r.ExitCode -ne 0) {
                    $failedTest = $t
                    $failedCode = $r.ExitCode
                    break
                }
            }
        }
        finally {
            Pop-Location
        }
        if ($null -ne $failedTest) {
            Stop-Build "فشل الاختبار tools\$($failedTest.Name) (exit code $failedCode)." 2
        }
        Write-Ok "نجحت اختبارات $($tests.Count)."
    }
}

# ---------------------------------------------------------------------------
# 3) بناء المكتبة tools\build-library.mjs
# ---------------------------------------------------------------------------
Write-Step 'بناء مكتبة الوسائط (tools\build-library.mjs)'
$buildLibrary = Join-Path $ToolsDir 'build-library.mjs'
if ($SkipLibrary) {
    Write-Ok 'تم تخطي بناء المكتبة (-SkipLibrary) — تُستخدم library\ الحالية كما هي.'
}
elseif (-not (Test-Path -LiteralPath $buildLibrary -PathType Leaf)) {
    Write-Ok 'tools\build-library.mjs غير موجود — تُستخدم library\ الحالية كما هي.'
}
else {
    Push-Location -LiteralPath $Root
    try {
        $r = Invoke-Native -FilePath $node.Source -Arguments @($buildLibrary)
    }
    finally {
        Pop-Location
    }
    if ($r.ExitCode -ne 0) {
        Stop-Build "فشل بناء المكتبة tools\build-library.mjs (exit code $($r.ExitCode))." 3
    }
    if (-not (Test-Path -LiteralPath $LibraryIndex -PathType Leaf)) {
        Stop-Build "بعد بناء المكتبة لم يعد library\library.json موجودًا: $LibraryIndex" 3
    }
    Write-Ok "تم بناء المكتبة: $LibraryIndex"
}

# ---------------------------------------------------------------------------
# 4) تصريف المُثبّت بواسطة ISCC (Inno Setup 6)
# ---------------------------------------------------------------------------
Write-Step 'تصريف المُثبّت (Inno Setup 6 / ISCC.exe)'

$iscc = $null
$isccCmd = Get-Command iscc -ErrorAction SilentlyContinue
if ($null -ne $isccCmd) { $iscc = $isccCmd.Source }

if (-not $iscc) {
    # مسارات التثبيت المعتادة لـ Inno Setup 6 (per-user ثم system-wide).
    $candidates = New-Object System.Collections.Generic.List[string]
    if ($env:LOCALAPPDATA) { $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe')) }
    if (${env:ProgramFiles(x86)}) { $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe')) }
    if ($env:ProgramFiles) { $candidates.Add((Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe')) }
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c -PathType Leaf) { $iscc = $c; break }
    }
}

if (-not $iscc) {
    Write-Host '    الخطوة الناقصة: ISCC.exe (Inno Setup 6) غير مثبت على هذا الجهاز.' -ForegroundColor Yellow
    Write-Host '    ثبّت Inno Setup 6 من https://jrsoftware.org/isdl.php (أو أضف iscc إلى PATH) ثم أعد تشغيل tools\build.ps1.' -ForegroundColor Yellow
    Write-Host '    المنجز: المتطلبات، الاختبارات، المكتبة. الناقص: dist\FajrMontage-Setup-*.exe.' -ForegroundColor Yellow
    Stop-Build 'تعذّر تصريف المُثبّت: ISCC.exe غير موجود.' 4
}
Write-Ok "ISCC: $iscc"

if (-not (Test-Path -LiteralPath $DistDir -PathType Container)) {
    New-Item -ItemType Directory -Path $DistDir -Force | Out-Null
}

Push-Location -LiteralPath $Root
try {
    $r = Invoke-Native -FilePath $iscc -Arguments @($IssPath)
}
finally {
    Pop-Location
}
if ($r.ExitCode -ne 0) {
    Stop-Build "فشل تصريف المُثبّت (ISCC exit code $($r.ExitCode))." 5
}

$installers = @(Get-ChildItem -LiteralPath $DistDir -Filter 'FajrMontage-Setup-*.exe' -File | Sort-Object LastWriteTime -Descending)
if ($installers.Count -eq 0) {
    Stop-Build 'ISCC انتهى دون خطأ لكن لا يوجد dist\FajrMontage-Setup-*.exe.' 5
}
$setup = $installers[0]

Write-Host ''
Write-Host 'تم البناء بنجاح.' -ForegroundColor Green
Write-Host ("  المُثبّت: {0}  ({1:N1} MB)" -f $setup.FullName, ($setup.Length / 1MB))
Write-Host '  ناتج التوزيع: ملف واحد في dist\ (FajrMontage-Setup-<version>.exe).'
exit 0
