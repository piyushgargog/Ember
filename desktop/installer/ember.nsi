; Ember for Windows: a setup file for one user, without administrator rights.
;   makensis -DVERSION=0.1.8 -DFILES=<folder> -DOUT=<setup.exe> ember.nsi
; FILES holds ember.exe, litert-lm.dll, dxcompiler.dll, dxil.dll and the licenses.
; Ember starts it for an update with /S /UPDATE: it waits for Ember to end, replaces it and starts it again.
Unicode true
ManifestDPIAware true
RequestExecutionLevel user
SetCompressor /SOLID lzma

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "x64.nsh"

!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Ember"
!define RUNKEY "Software\Microsoft\Windows\CurrentVersion\Run"

Name "Ember"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\Ember"
BrandingText "Ember ${VERSION}"
VIProductVersion "${VERSION4}"
VIAddVersionKey "ProductName" "Ember"
VIAddVersionKey "FileDescription" "Ember setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "(c) 2026 Piyush Garg. All rights reserved."

!define MUI_ICON "ember.ico"
!define MUI_UNICON "ember.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "Ember ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "Your tasks, money, notes and passwords, sealed on this laptop.$\r$\n$\r$\nEmber is installed only for you. No administrator password is needed."
!define MUI_FINISHPAGE_RUN "$INSTDIR\ember.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Open Ember"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!define MUI_UNCONFIRMPAGE_TEXT_TOP "Ember is removed. Your sealed vault on this laptop stays, so that you can come back to it. Your phone and your server are not touched."
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var Update

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "Ember needs a 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/UPDATE" $1
  ${IfNot} ${Errors}
    StrCpy $Update 1
  ${EndIf}
FunctionEnd

; Goes on when the program file can be written, which means that Ember has ended. $R9 is 1 if it still runs.
!macro WAIT un
Function ${un}WaitForEmber
  StrCpy $R8 0
  again:
    StrCpy $R9 0
    IfFileExists "$INSTDIR\ember.exe" 0 done
    ClearErrors
    FileOpen $R7 "$INSTDIR\ember.exe" a
    IfErrors busy
    FileClose $R7
    Goto done
  busy:
    StrCpy $R9 1
    IntOp $R8 $R8 + 1
    IntCmp $R8 40 ask 0 ask
    Sleep 500
    Goto again
  ask:
    IfSilent done
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Ember is still running. Right-click its icon beside the clock, choose Quit, and try again." IDRETRY retry
    Goto done
  retry:
    StrCpy $R8 36
    Goto again
  done:
FunctionEnd
!macroend
!insertmacro WAIT ""
!insertmacro WAIT "un."

Section
  Call WaitForEmber
  ${If} $R9 = 1
    SetErrorLevel 3
    Abort "Ember is still running. Nothing was changed."
  ${EndIf}
  SetOutPath "$INSTDIR"
  File "${FILES}\ember.exe"
  File "${FILES}\litert-lm.dll"
  File "${FILES}\dxcompiler.dll"
  File "${FILES}\dxil.dll"
  File "${FILES}\LICENSE.txt"
  File "${FILES}\THIRD-PARTY.txt"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  CreateShortcut "$SMPROGRAMS\Ember.lnk" "$INSTDIR\ember.exe"

  WriteRegStr HKCU "${KEY}" "DisplayName" "Ember"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "Publisher" "Piyush Garg"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\ember.exe"
  WriteRegStr HKCU "${KEY}" "URLInfoAbout" "https://github.com/piyushgargog/Ember"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${KEY}" "EstimatedSize" "$0"

  ${If} $Update = 1
    Exec '"$INSTDIR\ember.exe"'
  ${EndIf}
SectionEnd

Section "Uninstall"
  Call un.WaitForEmber
  ${If} $R9 = 1
    SetErrorLevel 3
    Abort "Ember is still running. Nothing was removed."
  ${EndIf}
  ; Only the files that setup wrote. The vault lives elsewhere and stays.
  Delete "$INSTDIR\ember.exe"
  Delete "$INSTDIR\litert-lm.dll"
  Delete "$INSTDIR\dxcompiler.dll"
  Delete "$INSTDIR\dxil.dll"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\THIRD-PARTY.txt"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\Ember.lnk"
  DeleteRegValue HKCU "${RUNKEY}" "Ember"
  DeleteRegKey HKCU "${KEY}"
SectionEnd
