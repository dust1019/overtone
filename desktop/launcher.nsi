Unicode True
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
Name "overtone"
OutFile "${OUTPUT}"
Icon "${ICON}"
VIProductVersion "1.0.0.0"
VIAddVersionKey /LANG=1033 "ProductName" "us.acekor.overtone Launcher"
VIAddVersionKey /LANG=1033 "FileDescription" "overtone"
VIAddVersionKey /LANG=1033 "FileVersion" "1.0.0.0"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\overtone"

Section
  SetRegView 64
  ReadRegStr $0 HKCU "${KEY}" "PayloadDirectory"
  ReadRegStr $1 HKCU "${KEY}" "InstallLocation"
  ${If} $0 != ""
  ${AndIf} $1 != ""
    ${GetParent} "$0" $2
    GetFullPathName $1 "$1\."
    GetFullPathName $2 "$2\."
  ${EndIf}
  ${If} $0 != ""
  ${AndIf} $1 != ""
  ${AndIf} $1 == $2
    ReadINIStr $3 "$0\.overtone-install.ini" "Install" "Product"
    ReadINIStr $4 "$0\.overtone-install.ini" "Install" "Directory"
    ${If} $3 == "us.acekor.overtone"
    ${AndIf} $4 == $0
    ${AndIf} ${FileExists} "$0\overtone.exe"
      SetOutPath "$0"
      ClearErrors
      Exec '"$0\overtone.exe"'
      ${IfNot} ${Errors}
        SetErrorLevel 0
        Goto done
      ${EndIf}
    ${EndIf}
  ${EndIf}
  MessageBox MB_OK|MB_ICONEXCLAMATION "未找到 overtone 的安装文件，请重新运行安装包。" /SD IDOK
  SetErrorLevel 1
  done:
SectionEnd
