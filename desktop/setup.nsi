Unicode True
RequestExecutionLevel user
SetCompressor zlib
Name "overtone"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\overtone"
AllowRootDirInstall true
ShowInstDetails nevershow
ShowUninstDetails nevershow
Icon "${ICON}"
UninstallIcon "${ICON}"
VIProductVersion "${VERSION}.${CODE}"
VIAddVersionKey /LANG=1033 "ProductName" "overtone"
VIAddVersionKey /LANG=1033 "FileDescription" "overtone Windows x64 Installer"
VIAddVersionKey /LANG=1033 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "FileVersion" "${VERSION}.${CODE}"
VIAddVersionKey /LANG=1033 "WindowsVersionCode" "${CODE}"
VIAddVersionKey /LANG=1033 "LegalCopyright" "overtone"
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "StrFunc.nsh"
!include "x64.nsh"
${StrStr}

Var Payload
Var OldRoot
Var OldPayload
Var OldCleanupRoot
Var OldLegacy
Var OldOwned
Var OwnedRoot
Var Lock
Var CleanupDir
Var CleanupError
Var Replaced
Var OldCode
Var OwnsUninstaller
Var SavedUninstaller
Var LauncherDir
Var Launcher
Var OwnsLauncher
Var NewLauncher
Var StageFailureMessage
!define OWNER "us.acekor.overtone"
!define LAUNCHER_DIR "$LOCALAPPDATA\us.acekor.overtone.launcher"
!define MARKER ".overtone-install.ini"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\overtone"
!tempfile INVENTORY
!system 'python3 "${__FILEDIR__}/nsis-inventory.py" "${STAGE}" "${INVENTORY}"' = 0
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_FINISHPAGE_RUN "$Launcher"
!define MUI_FINISHPAGE_RUN_TEXT "运行 overtone"
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE VerifyChoice
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

!macro Fail TEXT
  SetErrorLevel 1
  MessageBox MB_OK|MB_ICONSTOP "${TEXT}" /SD IDOK
  Abort
!macroend
!macro TakeLock
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\overtone-install") p .r0 ?e'
  Pop $1
  StrCpy $Lock $0
  ${If} $Lock = 0
  ${OrIf} $1 = 183
    !insertmacro Fail "另一个 overtone 安装或卸载程序正在运行。"
  ${EndIf}
!macroend
!macro BeginRegularDirectory DIR
  System::Call 'kernel32::GetFileAttributesW(w "${DIR}") i .r8'
  IntOp $8 $8 & 0x410
  ${If} $8 = 0x10
!macroend
!macro EndRegularDirectory
  ${EndIf}
!macroend
!macro DeleteRegularFile FILE
  System::Call 'kernel32::GetFileAttributesW(w "${FILE}") i .r8'
  IntOp $8 $8 & 0x410
  ${If} $8 == 0
    ClearErrors
    Delete "${FILE}"
    ${If} ${Errors}
      StrCpy $CleanupError 1
    ${EndIf}
  ${EndIf}
!macroend
!include "${INVENTORY}"

; Opening a running Windows image for writing fails. Allow the update launcher time to exit.
!macro RequireClosed DIR
  ${If} ${FileExists} "${DIR}\overtone.exe"
    StrCpy $4 0
    ${Do}
      System::Call 'kernel32::CreateFileW(w "${DIR}\overtone.exe", i 0x40000000, i 7, p 0, i 3, i 128, p 0) p .r5'
      ${If} $5 != -1
        System::Call 'kernel32::CloseHandle(p r5)'
        ${ExitDo}
      ${EndIf}
      IntOp $4 $4 + 1
      ${If} $4 >= 15
        !insertmacro Fail "请退出正在运行的 overtone 后重试。"
      ${EndIf}
      Sleep 300
    ${Loop}
  ${EndIf}
!macroend

!macro IdentifyUninstaller FILE BUILD
  StrCpy $OwnsUninstaller 0
  System::Store "s"
  System::Call 'kernel32::GetFileAttributesW(w "${FILE}") i .r0'
  IntOp $0 $0 & 0x410
  ${If} $0 == 0
    System::Call 'version::GetFileVersionInfoSizeW(w "${FILE}", p 0) i .r0'
    ${If} $0 > 0
    ${AndIf} $0 < 1048576
      System::Alloc $0
      Pop $1
      System::Call 'version::GetFileVersionInfoW(w "${FILE}", i 0, i r0, p r1) i .r2'
      ${If} $2 != 0
        System::Call 'version::VerQueryValueW(p r1, w "\StringFileInfo\040904b0\ProductName", *p .r3, *i .r4) i .r2'
        ${If} $2 != 0
          System::Call 'kernel32::lstrcmpW(p r3, w "overtone") i .r4'
          ${If} $4 == 0
            System::Call 'version::VerQueryValueW(p r1, w "\StringFileInfo\040904b0\WindowsVersionCode", *p .r3, *i .r4) i .r2'
            ${If} $2 != 0
              System::Call 'kernel32::lstrcmpW(p r3, w "${BUILD}") i .r4'
              ${If} $4 == 0
                StrCpy $OwnsUninstaller 1
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
      System::Free $1
    ${EndIf}
  ${EndIf}
  System::Store "l"
!macroend

; Only reuse or remove a regular executable carrying our stable launcher's product identity.
!macro IdentifyLauncher FILE
  StrCpy $OwnsLauncher 0
  System::Store "s"
  System::Call 'kernel32::GetFileAttributesW(w "${FILE}") i .r0'
  IntOp $0 $0 & 0x410
  ${If} $0 == 0
    System::Call 'version::GetFileVersionInfoSizeW(w "${FILE}", p 0) i .r0'
    ${If} $0 > 0
    ${AndIf} $0 < 1048576
      System::Alloc $0
      Pop $1
      System::Call 'version::GetFileVersionInfoW(w "${FILE}", i 0, i r0, p r1) i .r2'
      ${If} $2 != 0
        System::Call 'version::VerQueryValueW(p r1, w "\StringFileInfo\040904b0\ProductName", *p .r3, *i .r4) i .r2'
        ${If} $2 != 0
          System::Call 'kernel32::lstrcmpW(p r3, w "us.acekor.overtone Launcher") i .r4'
          ${If} $4 == 0
            StrCpy $OwnsLauncher 1
          ${EndIf}
        ${EndIf}
      ${EndIf}
      System::Free $1
    ${EndIf}
  ${EndIf}
  System::Store "l"
!macroend

Function InstallStableLauncher
  StrCpy $LauncherDir "${LAUNCHER_DIR}"
  StrCpy $Launcher "$LauncherDir\overtone.exe"
  System::Call 'kernel32::GetFileAttributesW(w "$LauncherDir") i .r8'
  ${If} $8 == -1
    ClearErrors
    CreateDirectory "$LauncherDir"
    IfErrors launcherFailed
  ${EndIf}
  System::Call 'kernel32::GetFileAttributesW(w "$LauncherDir") i .r8'
  IntOp $8 $8 & 0x410
  ; IntOp writes decimal strings, so compare the bit mask numerically.
  ${If} $8 <> 0x10
    Goto launcherFailed
  ${EndIf}
  System::Call 'kernel32::GetFileAttributesW(w "$Launcher") i .r8'
  ${If} $8 == -1
    InitPluginsDir
    ClearErrors
    File /oname=$PLUGINSDIR\overtone-launcher.exe "${LAUNCHER}"
    IfErrors launcherFailed
    !insertmacro IdentifyLauncher "$PLUGINSDIR\overtone-launcher.exe"
    ${If} $OwnsLauncher != 1
      Goto launcherFailed
    ${EndIf}
    System::Call 'kernel32::CopyFileW(w "$PLUGINSDIR\overtone-launcher.exe", w "$Launcher", i 1) i .r0'
    ${If} $0 == 0
      Goto launcherFailed
    ${EndIf}
    StrCpy $NewLauncher 1
  ${Else}
    !insertmacro IdentifyLauncher "$Launcher"
    ${If} $OwnsLauncher != 1
      Goto launcherFailed
    ${EndIf}
  ${EndIf}
  ClearErrors
  Return
  launcherFailed:
  SetErrors
FunctionEnd

Function CheckLegacyApp
  ; 1.8.0 can have a missing uninstaller. Recognize its registered package independently.
  ${IfNot} ${FileExists} "$OldPayload\overtone.exe"
  ${OrIfNot} ${FileExists} "$OldPayload\resources\app\update-public.pem"
    Return
  ${EndIf}
  ClearErrors
  FileOpen $4 "$OldPayload\resources\app\package.json" r
  IfErrors legacyDone
  StrCpy $5 0
  StrCpy $6 0
  StrCpy $7 0
  ${Do}
    ClearErrors
    FileRead $4 $8
    ${If} ${Errors}
      ${ExitDo}
    ${EndIf}
    ${StrStr} $9 $8 '"name": "overtone"'
    ${If} $9 != ""
      StrCpy $5 1
    ${EndIf}
    ${StrStr} $9 $8 '"version": "1.8.0"'
    ${If} $9 != ""
      StrCpy $6 1
    ${EndIf}
    ${StrStr} $9 $8 '"versionCode": 1,'
    ${If} $9 != ""
      StrCpy $7 1
    ${EndIf}
  ${Loop}
  FileClose $4
  ${If} $5 == 1
  ${AndIf} $6 == 1
  ${AndIf} $7 == 1
    StrCpy $OldCleanupRoot $OldRoot
  ${EndIf}
  legacyDone:
FunctionEnd

Function .onInit
  ${IfNot} ${RunningX64}
    !insertmacro Fail "此安装包需要 64 位 Windows。"
  ${EndIf}
  !insertmacro TakeLock
  SetRegView 64
  ReadRegDWORD $OldCode HKCU "${KEY}" "VersionCode"
  ${If} $OldCode > ${CODE}
    !insertmacro Fail "本机已安装更新的版本。"
  ${EndIf}
  ReadRegStr $OldRoot HKCU "${KEY}" "InstallLocation"
  ReadRegStr $OldPayload HKCU "${KEY}" "PayloadDirectory"
  ReadRegDWORD $OldOwned HKCU "${KEY}" "RemoveEmptyLocation"
  ${If} $OldRoot == ""
  ${AndIf} $OldCode == 1
    ; 1.8.0 registered a quoted UninstallString, including for /D= installs.
    ReadRegStr $1 HKCU "${KEY}" "UninstallString"
    StrCpy $2 $1 1
    ${If} $2 == '"'
      StrCpy $1 $1 -1 1
    ${EndIf}
    ${GetFileName} "$1" $2
    ${If} $2 == "Uninstall.exe"
      ${GetParent} "$1" $OldRoot
      StrCpy $OldPayload "$OldRoot\app"
      Call CheckLegacyApp
      StrCpy $OldLegacy 1
      ${If} $OldRoot == "$LOCALAPPDATA\Programs\overtone"
        StrCpy $OldOwned 1
      ${EndIf}
    ${EndIf}
  ${ElseIf} $OldRoot != ""
    ${GetParent} "$OldPayload" $2
    ${If} $2 == $OldRoot
      ReadINIStr $3 "$OldPayload\${MARKER}" "Install" "Product"
      ReadINIStr $4 "$OldPayload\${MARKER}" "Install" "Directory"
      ${If} $3 == "${OWNER}"
      ${AndIf} $4 == $OldPayload
        StrCpy $OldCleanupRoot $OldPayload
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ; The NSIS runtime has already applied /D=. Its sanitized $CMDLINE omits it.
  System::Call 'kernel32::GetCommandLineW() w .r1'
  ${StrStr} $2 $1 " /D="
  ${If} $2 == ""
  ${AndIf} $OldRoot != ""
    StrCpy $INSTDIR $OldRoot
  ${EndIf}
FunctionEnd

Function VerifyChoice
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\Uninstall.exe") i .r8'
  ${If} $8 != -1
    StrCpy $OwnsUninstaller 0
    ${If} $INSTDIR == $OldRoot
    ${AndIf} $OldCleanupRoot != ""
      !insertmacro IdentifyUninstaller "$INSTDIR\Uninstall.exe" $OldCode
    ${EndIf}
    ${If} $OwnsUninstaller != 1
      !insertmacro Fail "这个文件夹已有其他卸载程序。请选择单独的 overtone 安装文件夹。"
    ${EndIf}
  ${EndIf}
  ${If} $OldPayload != ""
    GetFullPathName $0 "$INSTDIR"
    GetFullPathName $1 "$OldPayload"
    StrCpy $0 "$0\"
    StrCpy $1 "$1\"
    StrLen $2 $1
    StrCpy $0 $0 $2
    ${If} $0 == $1
      !insertmacro Fail "请选择旧程序目录以外的安装位置。"
    ${EndIf}
  ${EndIf}
FunctionEnd

Section "overtone"
  SetRegView 64
  SetShellVarContext current
  Call VerifyChoice
  ${If} $OldCleanupRoot != ""
    !insertmacro RequireClosed $OldPayload
  ${EndIf}
  StrCpy $OwnedRoot 0
  ${If} $INSTDIR == $OldRoot
    StrCpy $OwnedRoot $OldOwned
  ${EndIf}
  ${IfNot} ${FileExists} "$INSTDIR\."
    ClearErrors
    CreateDirectory "$INSTDIR"
    IfErrors failed
    StrCpy $OwnedRoot 1
  ${EndIf}
  ; Claim a fresh child atomically. Never reuse a colliding file or directory.
  StrCpy $3 0
  StrCpy $Payload "$INSTDIR\overtone-${VERSION}"
  claim:
  System::Call 'kernel32::CreateDirectoryW(w "$Payload", p 0) i .r1 ?e'
  Pop $2
  ${If} $1 == 0
    ${If} $2 != 183
      Goto failed
    ${EndIf}
    IntOp $3 $3 + 1
    StrCpy $Payload "$INSTDIR\overtone-${VERSION}-$3"
    Goto claim
  ${EndIf}
  ClearErrors
  SetOutPath "$Payload"
  File /r "${STAGE}/*"
  WriteUninstaller "$Payload\Uninstall.exe"
  WriteINIStr "$Payload\${MARKER}" "Install" "Product" "${OWNER}"
  WriteINIStr "$Payload\${MARKER}" "Install" "Directory" "$Payload"
  WriteINIStr "$Payload\${MARKER}" "Install" "Code" "${CODE}"
  CreateShortcut "$Payload\卸载 overtone.lnk" "$INSTDIR\Uninstall.exe"
  IfErrors stageFailed
  System::Call 'kernel32::CopyFileW(w "$Payload\Uninstall.exe", w "$Payload\root-uninstall.tmp", i 1) i .r0'
  ${If} $0 == 0
    Goto stageFailed
  ${EndIf}
  !insertmacro IdentifyUninstaller "$Payload\root-uninstall.tmp" ${CODE}
  ${If} $OwnsUninstaller != 1
    Goto stageFailed
  ${EndIf}
  Call InstallStableLauncher
  ${If} ${Errors}
    StrCpy $StageFailureMessage "无法安装稳定启动入口。请检查当前用户的本地应用数据目录后重试。"
    Goto stageFailed
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\Uninstall.exe"
    !insertmacro IdentifyUninstaller "$INSTDIR\Uninstall.exe" $OldCode
    ${If} $OwnsUninstaller != 1
    ${OrIf} $INSTDIR != $OldRoot
      Goto stageFailed
    ${EndIf}
    ClearErrors
    Rename "$INSTDIR\Uninstall.exe" "$Payload\previous-uninstall.tmp"
    IfErrors stageFailed
    StrCpy $SavedUninstaller 1
  ${EndIf}
  ClearErrors
  Rename "$Payload\root-uninstall.tmp" "$INSTDIR\Uninstall.exe"
  IfErrors stageFailed
  SetOutPath "$TEMP"
  ; Switch launch and uninstall entries only after the entire replacement exists.
  WriteRegStr HKCU "${KEY}" "DisplayName" "overtone"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$Launcher,0"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "PayloadDirectory" "$Payload"
  WriteRegDWORD HKCU "${KEY}" "RemoveEmptyLocation" $OwnedRoot
  WriteRegDWORD HKCU "${KEY}" "VersionCode" ${CODE}
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  CreateShortcut "$SMPROGRAMS\overtone.lnk" "$Launcher" "" "$Launcher" 0
  CreateShortcut "$DESKTOP\overtone.lnk" "$Launcher" "" "$Launcher" 0
  ${If} $OldCleanupRoot != ""
    StrCpy $CleanupError 0
    ${If} $OldLegacy == 1
      ; Only the old registered app tree and its versioned uninstaller are owned.
      ; Adjacent app/staging/previous directories at other destinations remain untouched.
      StrCpy $CleanupDir $OldPayload
      !insertmacro CleanLegacyFiles
    ${Else}
      ; The old generated uninstaller knows its own exact packaged filenames.
      ClearErrors
      ExecWait '"$OldPayload\Uninstall.exe" /S /REPLACED _?=$OldPayload' $3
      ${If} ${Errors}
      ${OrIf} $3 != 0
        StrCpy $CleanupError 1
      ${Else}
        !insertmacro DeleteRegularFile "$OldPayload\Uninstall.exe"
      ${EndIf}
    ${EndIf}
    ${If} $OldRoot != $INSTDIR
      !insertmacro IdentifyUninstaller "$OldRoot\Uninstall.exe" $OldCode
      ${If} $OwnsUninstaller == 1
        !insertmacro DeleteRegularFile "$OldRoot\Uninstall.exe"
      ${EndIf}
    ${EndIf}
    ${If} $CleanupError == 0
      RMDir "$OldPayload"
      ${If} $OldOwned == 1
      ${AndIf} $OldRoot != $INSTDIR
        RMDir "$OldRoot"
      ${EndIf}
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "新版已安装。旧目录里的部分文件仍在使用，请关闭程序后检查旧目录。" /SD IDOK
    ${EndIf}
  ${EndIf}
  ${If} $SavedUninstaller == 1
    !insertmacro DeleteRegularFile "$Payload\previous-uninstall.tmp"
  ${EndIf}
  Goto done
  stageFailed:
  ${If} $NewLauncher == 1
    !insertmacro IdentifyLauncher "$Launcher"
    ${If} $OwnsLauncher == 1
      !insertmacro DeleteRegularFile "$Launcher"
      RMDir "$LauncherDir"
    ${EndIf}
  ${EndIf}
  ${If} $SavedUninstaller == 1
    Rename "$Payload\previous-uninstall.tmp" "$INSTDIR\Uninstall.exe"
  ${EndIf}
  !insertmacro DeleteRegularFile "$Payload\root-uninstall.tmp"
  !insertmacro DeleteRegularFile "$Payload\卸载 overtone.lnk"
  SetOutPath "$TEMP"
  StrCpy $CleanupDir $Payload
  !insertmacro CleanCurrentFiles
  !insertmacro DeleteRegularFile "$Payload\Uninstall.exe"
  !insertmacro DeleteRegularFile "$Payload\${MARKER}"
  RMDir "$Payload"
  failed:
  ${If} $StageFailureMessage == ""
    StrCpy $StageFailureMessage "安装未完成，请检查目录权限和可用空间。"
  ${EndIf}
  !insertmacro Fail "$StageFailureMessage"
  done:
  SetErrorLevel 0
SectionEnd

Function un.onInit
  SetRegView 64
  ReadRegStr $OldRoot HKCU "${KEY}" "InstallLocation"
  ${If} $INSTDIR == $OldRoot
    ReadRegStr $OldPayload HKCU "${KEY}" "PayloadDirectory"
    ${GetParent} "$OldPayload" $3
    ${If} $3 != $OldRoot
      !insertmacro Fail "未能确认此目录属于 overtone。"
    ${EndIf}
    StrCpy $INSTDIR $OldPayload
  ${EndIf}
  ReadINIStr $1 "$INSTDIR\${MARKER}" "Install" "Product"
  ReadINIStr $2 "$INSTDIR\${MARKER}" "Install" "Directory"
  ReadINIStr $3 "$INSTDIR\${MARKER}" "Install" "Code"
  ${If} $3 != "${CODE}"
  ${OrIf} $1 != "${OWNER}"
  ${OrIf} $2 != $INSTDIR
    !insertmacro Fail "未能确认此目录属于 overtone。"
  ${EndIf}
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} "$0" "/REPLACED" $1
  ${IfNot} ${Errors}
    ReadRegStr $2 HKCU "${KEY}" "PayloadDirectory"
    ${If} $2 == $INSTDIR
      !insertmacro Fail "当前版本仍在使用此安装目录。"
    ${EndIf}
    StrCpy $Replaced 1
  ${Else}
    !insertmacro TakeLock
  ${EndIf}
FunctionEnd

Section "Uninstall"
  SetRegView 64
  SetShellVarContext current
  SetOutPath "$TEMP"
  ReadRegStr $OldRoot HKCU "${KEY}" "InstallLocation"
  ReadRegStr $OldPayload HKCU "${KEY}" "PayloadDirectory"
  ReadRegDWORD $OldOwned HKCU "${KEY}" "RemoveEmptyLocation"
  !insertmacro RequireClosed $INSTDIR
  StrCpy $CleanupDir $INSTDIR
  StrCpy $CleanupError 0
  !insertmacro CleanCurrentFiles
  ${If} $CleanupError != 0
    !insertmacro Fail "部分文件仍在使用，卸载未完成。请关闭程序后重试。"
  ${EndIf}
  !insertmacro DeleteRegularFile "$INSTDIR\卸载 overtone.lnk"
  ${If} $Replaced != 1
    !insertmacro DeleteRegularFile "$INSTDIR\Uninstall.exe"
  ${EndIf}
  !insertmacro DeleteRegularFile "$INSTDIR\${MARKER}"
  ${If} $INSTDIR == $OldPayload
    !insertmacro IdentifyUninstaller "$OldRoot\Uninstall.exe" ${CODE}
    ${If} $OwnsUninstaller == 1
      !insertmacro DeleteRegularFile "$OldRoot\Uninstall.exe"
    ${EndIf}
    Delete "$SMPROGRAMS\overtone.lnk"
    Delete "$DESKTOP\overtone.lnk"
    !insertmacro BeginRegularDirectory "${LAUNCHER_DIR}"
      !insertmacro IdentifyLauncher "${LAUNCHER_DIR}\overtone.exe"
      ${If} $OwnsLauncher == 1
        !insertmacro DeleteRegularFile "${LAUNCHER_DIR}\overtone.exe"
        RMDir "${LAUNCHER_DIR}"
      ${EndIf}
    !insertmacro EndRegularDirectory
    DeleteRegKey HKCU "${KEY}"
  ${EndIf}
  RMDir "$INSTDIR"
  ${If} $INSTDIR == $OldPayload
  ${AndIf} $OldOwned == 1
    RMDir "$OldRoot"
  ${EndIf}
SectionEnd
!delfile "${INVENTORY}"
