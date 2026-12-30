; Inno Setup 6 script (Unicode) for
; «مونتاج دروس الفجر — جامع الرفاعي» — CEP extension for Adobe Premiere Pro.
; Compile with:  tools\build.ps1   (or ISCC.exe installer\fajr-montage.iss)
; The compiler expects ..\extension, ..\library, ..\docs and ..\README.md next to installer\.

#define MyAppName "مونتاج دروس الفجر — جامع الرفاعي"
#define MyAppNameEn "Fajr Montage"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "جامع الرفاعي"
#define MyExtensionDir "com.fajrmontage.panel"

[Setup]
; AppId uniquely identifies this application. Do not change it between versions.
AppId={{0D13C4F8-98B6-4E4E-A6B3-0423BA47960A}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
VersionInfoVersion={#MyAppVersion}.0
VersionInfoProductName={#MyAppName} ({#MyAppNameEn})
VersionInfoProductVersion={#MyAppVersion}
VersionInfoDescription=CEP extension for Adobe Premiere Pro - {#MyAppNameEn}
DefaultDirName={userappdata}\Fajr Montage
; All install targets are fixed per-user locations (APPDATA, Documents, HKCU),
; so the user does not need to choose a directory or program group.
DisableDirPage=yes
DisableProgramGroupPage=yes
DefaultGroupName={#MyAppNameEn}
AllowNoIcons=yes
; Per-user install: no administrator rights, no UAC prompt.
PrivilegesRequired=lowest
UsePreviousAppDir=no
; Never try to close Adobe apps automatically; [Code] prompts the user instead.
CloseApplications=no
OutputDir=..\dist
OutputBaseFilename=FajrMontage-Setup-{#MyAppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
MinVersion=10.0
UninstallDisplayName={#MyAppName}
UninstallDisplayIcon={sys}\notepad.exe

[Languages]
Name: "arabic"; MessagesFile: "compiler:Languages\Arabic.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
english.TaskGroup=Uninstall options
arabic.TaskGroup=خيارات إزالة التثبيت
english.RemoveLibraryTask=Also delete the media library (Documents\Fajr Montage\Library) when the extension is uninstalled. Exports and projects are never deleted.
arabic.RemoveLibraryTask=احذف أيضًا مكتبة الوسائط (Documents\Fajr Montage\Library) عند إزالة التثبيت. لا تُحذف ملفات التصدير أو المشاريع أبدًا.
english.LaunchUserGuide=Open the user guide
arabic.LaunchUserGuide=فتح دليل المستخدم

[Files]
; 1) CEP extension panel: %APPDATA%\Adobe\CEP\extensions\com.fajrmontage.panel
Source: "..\extension\*"; DestDir: "{userappdata}\Adobe\CEP\extensions\{#MyExtensionDir}"; Flags: ignoreversion recursesubdirs createallsubdirs
; 2) Offline asset library: Documents\Fajr Montage\Library (never removed with exports)
Source: "..\library\*"; DestDir: "{userdocs}\Fajr Montage\Library"; Flags: ignoreversion recursesubdirs createallsubdirs
; 3) Local copy of the documentation inside the app folder: %APPDATA%\Fajr Montage\docs
Source: "..\docs\*"; DestDir: "{app}\docs"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion

[Tasks]
Name: "removelibrary"; Description: "{cm:RemoveLibraryTask}"; GroupDescription: "{cm:TaskGroup}"; Flags: unchecked

[Icons]
Name: "{userprograms}\{#MyAppNameEn}\دليل المستخدم - User Guide"; Filename: "{sys}\notepad.exe"; Parameters: """{app}\docs\USER-GUIDE.md"""
Name: "{userprograms}\{#MyAppNameEn}\مكتبة الوسائط - Library Folder"; Filename: "{sys}\explorer.exe"; Parameters: """{userdocs}\Fajr Montage"""
Name: "{userprograms}\{#MyAppNameEn}\إزالة التثبيت - Uninstall"; Filename: "{uninstallexe}"

[Registry]
; CEP debug/unsigned enablement for Premiere Pro 2022-2025 (CEP 9-12).
; Security tradeoff: while PlayerDebugMode=1, Premiere Pro loads unsigned CEP extensions. See docs\INSTALL.md.
Root: HKCU; Subkey: "Software\Adobe\CSXS.9"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Adobe\CSXS.10"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Adobe\CSXS.11"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Adobe\CSXS.12"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue
; Holds the RemoveLibrary flag (written in [Code] from the selected task, cleared on fresh install)
; and is removed together with its values when the product is uninstalled.
Root: HKCU; Subkey: "Software\FajrMontage\Installer"; Flags: uninsdeletekey

[Run]
Filename: "{sys}\notepad.exe"; Parameters: """{app}\docs\USER-GUIDE.md"""; Description: "{cm:LaunchUserGuide}"; Flags: postinstall skipifsilent nowait

[UninstallDelete]
; Remove the extension folder including anything written there at runtime (e.g. logs).
; The library and the user's exports/projects are NOT listed here; the library is handled in [Code].
Type: filesandordirs; Name: "{userappdata}\Adobe\CEP\extensions\{#MyExtensionDir}"

[Code]
var
  GRemoveLibrary: Boolean;

{ Returns True when a process with the exact executable name is running.
  Uses WMI; on any WMI failure returns False so setup is never blocked. }
function IsProcessRunning(const ExeName: string): Boolean;
var
  WbemLocator, WMIService, ProcessSet: Variant;
begin
  Result := False;
  try
    WbemLocator := CreateOleObject('WbemScripting.SWbemLocator');
    WMIService := WbemLocator.ConnectServer('localhost', 'root\CIMV2');
    ProcessSet := WMIService.ExecQuery('SELECT Name FROM Win32_Process WHERE Name = ''' + ExeName + '''');
    Result := ProcessSet.Count > 0;
  except
    Result := False;
  end;
end;

function AnyAdobeAppRunning(): Boolean;
begin
  Result := IsProcessRunning('Adobe Premiere Pro.exe') or
            IsProcessRunning('AfterFX.exe') or
            IsProcessRunning('Adobe Media Encoder.exe');
end;

{ Ask the user to close Premiere / After Effects / Media Encoder before setup copies files. }
function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if WizardSilent then
    Exit;
  while AnyAdobeAppRunning() do
  begin
    if MsgBox('Adobe Premiere Pro أو After Effects أو Media Encoder قيد التشغيل.' + #13#10 +
              'أغلق البرنامج ثم اضغط «إعادة المحاولة» للمتابعة، أو «إلغاء» لإيقاف التثبيت.' + #13#10#13#10 +
              'Adobe Premiere Pro, After Effects or Media Encoder is running.' + #13#10 +
              'Close it, then click Retry to continue, or Cancel to stop setup.',
              mbConfirmation, MB_RETRYCANCEL) = IDCANCEL then
    begin
      Result := 'تم إلغاء التثبيت لأن Adobe Premiere Pro / After Effects / Media Encoder ما زال يعمل.' + #13#10 +
                'Setup was cancelled because Premiere Pro / After Effects / Media Encoder is still running.';
      Exit;
    end;
  end;
end;

function InitializeUninstall(): Boolean;
var
  Flag: DWord;
begin
  GRemoveLibrary := RegQueryDWordValue(HKCU, 'Software\FajrMontage\Installer', 'RemoveLibrary', Flag) and (Flag = 1);
  Result := True;
  if UninstallSilent then
    Exit;
  while AnyAdobeAppRunning() do
  begin
    if MsgBox('Adobe Premiere Pro أو After Effects أو Media Encoder قيد التشغيل.' + #13#10 +
              'أغلقه ثم اضغط «إعادة المحاولة» للمتابعة، أو «إلغاء» لإيقاف الإزالة.' + #13#10#13#10 +
              'Adobe Premiere Pro, After Effects or Media Encoder is running.' + #13#10 +
              'Close it, then click Retry to continue, or Cancel to stop uninstalling.',
              mbConfirmation, MB_RETRYCANCEL) = IDCANCEL then
    begin
      Result := False;
      Exit;
    end;
  end;
end;

{ Remember the "delete library on uninstall" task choice; a fresh install with the task
  unchecked clears a flag left by an earlier install/upgrade. }
procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    if WizardIsTaskSelected('removelibrary') then
      RegWriteDWordValue(HKCU, 'Software\FajrMontage\Installer', 'RemoveLibrary', 1)
    else
      RegDeleteValue(HKCU, 'Software\FajrMontage\Installer', 'RemoveLibrary');
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  LibraryDir: string;
begin
  if CurUninstallStep = usUninstall then
  begin
    if GRemoveLibrary then
    begin
      LibraryDir := ExpandConstant('{userdocs}\Fajr Montage\Library');
      if DirExists(LibraryDir) then
      begin
        { Do not rely on short-circuit evaluation: handle silent mode separately. }
        if UninstallSilent then
          DelTree(LibraryDir, True, True, True)
        else if MsgBox('سيتم حذف مكتبة الوسائط:' + #13#10 + LibraryDir + #13#10#13#10 +
                       'لن تُحذف ملفات التصدير أو المشاريع أو أي ملف آخر خارج مجلد المكتبة.' + #13#10#13#10 +
                       'The media library above will be deleted.' + #13#10 +
                       'Exports, projects and anything outside the Library folder are kept.' + #13#10#13#10 +
                       'هل تريد حذف المكتبة؟ / Delete the library?',
                       mbConfirmation, MB_YESNO) = IDYES then
          DelTree(LibraryDir, True, True, True);
      end;
    end;
  end;
end;
