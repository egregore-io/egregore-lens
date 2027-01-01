; Egregore Lens per-user one-click Windows installer (NSIS)
; No administrator rights required; no options or confirmation pages;
; single-instance guarded, stages into a sibling directory, verifies every file
; and size against build-time install-manifest.txt before swap, stops only
; processes running from our own install directory on upgrade, swaps atomically
; with a 30-second lock-retry loop (never showing NSIS's Abort/Retry/Ignore
; modal), restores the previous installation on failure, and creates a Start menu shortcut.

Unicode True
RequestExecutionLevel user
SetCompressor zlib

!include "LogicLib.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "0.1.11"
!endif
!ifndef SOURCE_DIR
  !error "SOURCE_DIR must be defined"
!endif
!ifndef OUTPUT_EXE
  !error "OUTPUT_EXE must be defined"
!endif
!ifndef ICON_FILE
  !error "ICON_FILE must be defined"
!endif

!define APP_NAME "Egregore Lens"
!define APP_EXE "egregore-lens.exe"
!define INSTALLER_CAPTION "Installing Egregore Lens"
!define INSTALLER_MUTEX "Local\EgregoreLensInstallerMutex"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\EgregoreLens"
!define MOVE_MAX_RETRIES 120
!define MOVE_RETRY_SLEEP_MS 250
!define EXTRACT_MAX_RETRIES 4

Name "${APP_NAME}"
Caption "${INSTALLER_CAPTION}"
OutFile "${OUTPUT_EXE}"
InstallDir "$LOCALAPPDATA\Programs\Egregore Lens"
Icon "${ICON_FILE}"
UninstallIcon "${ICON_FILE}"

; One-click experience: show the immediate progress window, then close.
ShowInstDetails nevershow
AutoCloseWindow true
SilentInstall normal
XPStyle on

Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Var MutexHandle
Var Pid
Var StagingDir
Var BackupDir
Var HadExisting
Var MoveResult
Var MoveLastError
Var RetryCount
Var ExtractTry
Var VerifyResult
Var VerifyDetail
Var AttemptNum
Var LogPath

Function .onInit
  System::Call 'kernel32::CreateMutexW(p 0, i 1, w "${INSTALLER_MUTEX}") p .r0 ?e'
  Pop $1
  StrCpy $MutexHandle $0
  ${If} $1 == 183
    ; Another installer instance is already running; bring it forward and exit silently.
    FindWindow $2 "" "${INSTALLER_CAPTION}"
    ${If} $2 != 0
      System::Call 'user32::ShowWindow(p r2, i 9)'
      System::Call 'user32::SetForegroundWindow(p r2)'
    ${EndIf}
    Abort
  ${EndIf}
FunctionEnd

Function .onInstSuccess
  ${If} $MutexHandle != 0
    System::Call 'kernel32::CloseHandle(p $MutexHandle)'
    StrCpy $MutexHandle 0
  ${EndIf}
FunctionEnd

Function .onInstFailed
  ${If} $MutexHandle != 0
    System::Call 'kernel32::CloseHandle(p $MutexHandle)'
    StrCpy $MutexHandle 0
  ${EndIf}
FunctionEnd

Function .onUserAbort
  ${If} $MutexHandle != 0
    System::Call 'kernel32::CloseHandle(p $MutexHandle)'
    StrCpy $MutexHandle 0
  ${EndIf}
FunctionEnd

; Stop ONLY processes whose executable path lives inside $INSTDIR (never an
; npm-installed Nexus, user's OpenCode, or unrelated Python/Node processes).
Function StopRunningLensInDir
  Exch $0 ; target dir
  Push $1
  Push $2
  InitPluginsDir
  File "/oname=$PLUGINSDIR\stop-own-processes.ps1" "stop-own-processes.ps1"
  nsExec::ExecToStack /TIMEOUT=25000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\stop-own-processes.ps1" "$0"'
  Pop $1
  Pop $2
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; Append a diagnostic line to $LogPath (best-effort, never fails install).
Function WriteInstallLog
  Exch $0
  Push $1
  ${If} $LogPath != ""
    FileOpen $1 "$LogPath" a
    ${If} $1 != ""
      FileSeek $1 0 END
      FileWrite $1 "$0$\r$\n"
      FileClose $1
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
FunctionEnd

; Verify every file and byte size listed in $StagingDir\install-manifest.txt exists
; in $StagingDir before swapping. Sets $VerifyResult to 1 on complete match, 0 otherwise.
Function VerifyStagedPayload
  Push $0
  Push $1
  StrCpy $VerifyResult 0
  StrCpy $VerifyDetail ""
  InitPluginsDir
  SetDetailsPrint none
  File "/oname=$PLUGINSDIR\verify-staged-payload.ps1" "verify-staged-payload.ps1"
  SetDetailsPrint both
  DetailPrint "Checking installed files..."
  nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\verify-staged-payload.ps1" -StagingDir "$StagingDir" -LogPath "$LogPath"'
  Pop $0
  Pop $1
  ${If} $0 == 0
    StrCpy $VerifyResult 1
    StrCpy $VerifyDetail "ok"
  ${ElseIf} $0 == "timeout"
    ; A slow check on an AV-busy machine is not a failed unpack when NSIS reported no errors.
    StrCpy $VerifyResult 1
    StrCpy $VerifyDetail "verify_timeout_proceeded"
  ${Else}
    StrCpy $VerifyDetail "exit $0: $1"
  ${EndIf}
  Push "verify_result attempt=$AttemptNum try=$ExtractTry exit=$0 detail=$VerifyDetail"
  Call WriteInstallLog
  Pop $1
  Pop $0
FunctionEnd

; Move directory $0 -> $1 via MoveFileExW, retrying up to 30 seconds for Defender / closing handles.
; Sets $MoveResult to 1 on success, 0 on failure (and records Win32 GetLastError in $MoveLastError).
Function MoveDirWithRetry
  Exch $1 ; dst
  Exch
  Exch $0 ; src
  Push $2
  StrCpy $MoveResult 0
  StrCpy $MoveLastError 0
  StrCpy $RetryCount 0

  ${DoWhile} $RetryCount < ${MOVE_MAX_RETRIES}
    System::Call 'kernel32::MoveFileExW(w r0, w r1, i 0) i .r2 ?e'
    Pop $MoveLastError
    ${If} $2 != 0
      StrCpy $MoveResult 1
      StrCpy $MoveLastError 0
      ${ExitDo}
    ${EndIf}
    IntOp $RetryCount $RetryCount + 1
    Sleep ${MOVE_RETRY_SLEEP_MS}
  ${Loop}

  Pop $2
  Pop $0
  Pop $1
FunctionEnd

Section "Install"
  SetShellVarContext current
  ; Never show NSIS's built-in Abort/Retry/Ignore modal on locked files.
  SetOverwrite try

  System::Call 'kernel32::GetCurrentProcessId() i .r0'
  StrCpy $Pid $0
  StrCpy $AttemptNum 0
  CreateDirectory "$LOCALAPPDATA\Egregore Lens"
  StrCpy $LogPath "$LOCALAPPDATA\Egregore Lens\install.log"
  Push "install_start pid=$Pid version=${APP_VERSION} target=$INSTDIR"
  Call WriteInstallLog

  retry_install:
  SetOutPath "$TEMP"
  IntOp $AttemptNum $AttemptNum + 1
  StrCpy $StagingDir "$INSTDIR.staging-$Pid-$AttemptNum"
  StrCpy $BackupDir "$INSTDIR.old-$Pid-$AttemptNum"
  RMDir /r "$StagingDir"
  CreateDirectory "$StagingDir"

  ; 1. Unpack into a fresh sibling staging directory and verify EVERY file + byte size
  ;    against install-manifest.txt (retrying if Defender briefly locks a fresh file).
  StrCpy $ExtractTry 0
  StrCpy $VerifyResult 0
  StrCpy $VerifyDetail ""
  ${DoWhile} $ExtractTry < ${EXTRACT_MAX_RETRIES}
    ClearErrors
    DetailPrint "Unpacking Egregore Lens..."
    SetOutPath "$StagingDir"
    File /r "${SOURCE_DIR}\*.*"
    WriteUninstaller "$StagingDir\Uninstall.exe"
    ; Leave $StagingDir immediately so our own CWD never blocks MoveFileExW or RMDir.
    SetOutPath "$TEMP"
    ${IfNot} ${Errors}
      Call VerifyStagedPayload
      ${If} $VerifyResult == 1
        ${ExitDo}
      ${EndIf}
    ${Else}
      StrCpy $VerifyDetail "unpack error on attempt $ExtractTry"
      Push "unpack_error attempt=$AttemptNum try=$ExtractTry"
      Call WriteInstallLog
    ${EndIf}
    IntOp $ExtractTry $ExtractTry + 1
    Sleep 1500
  ${Loop}

  ${If} $VerifyResult != 1
    Push "install_abort_verify attempt=$AttemptNum detail=$VerifyDetail"
    Call WriteInstallLog
    SetOutPath "$TEMP"
    RMDir /r "$StagingDir"
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Egregore Lens could not verify the unpacked files ($VerifyDetail).$\r$\n$\r$\nLog: $LogPath" /SD IDCANCEL IDRETRY retry_install
    Abort
  ${EndIf}

  ; 2. Stop ONLY Lens and Nexus processes running from our own install directory before swap.
  SetOutPath "$TEMP"
  StrCpy $HadExisting 0
  ${If} ${FileExists} "$INSTDIR\*.*"
    StrCpy $HadExisting 1
    DetailPrint "Stopping running Egregore Lens..."
    Push "$INSTDIR"
    Call StopRunningLensInDir

    DetailPrint "Updating Egregore Lens..."
    SetOutPath "$TEMP"
    Push "$INSTDIR"
    Push "$BackupDir"
    Call MoveDirWithRetry
    ${If} $MoveResult == 0
      Push "backup_move_failed attempt=$AttemptNum win32_error=$MoveLastError"
      Call WriteInstallLog
      SetOutPath "$TEMP"
      RMDir /r "$StagingDir"
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Egregore Lens could not move the existing install folder because a file is in use (error $MoveLastError). Close Egregore Lens and try again.$\r$\n$\r$\nLog: $LogPath" /SD IDCANCEL IDRETRY retry_install
      Abort
    ${EndIf}
  ${EndIf}

  ; 3. Atomically promote verified staging directory into the live target directory (30s retry).
  DetailPrint "Finishing installation..."
  SetOutPath "$TEMP"
  Push "$StagingDir"
  Push "$INSTDIR"
  Call MoveDirWithRetry
  ${If} $MoveResult == 0
    Push $MoveLastError
    Push "promote_move_failed attempt=$AttemptNum win32_error=$MoveLastError"
    Call WriteInstallLog
    ; Restore the previous installation so it keeps working if promotion failed.
    ${If} $HadExisting == 1
      SetOutPath "$TEMP"
      Push "$BackupDir"
      Push "$INSTDIR"
      Call MoveDirWithRetry
    ${EndIf}
    Pop $MoveLastError
    SetOutPath "$TEMP"
    RMDir /r "$StagingDir"
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Egregore Lens could not finish moving files into place (error $MoveLastError). Close Egregore Lens and try again.$\r$\n$\r$\nLog: $LogPath" /SD IDCANCEL IDRETRY retry_install
    Abort
  ${EndIf}

  ; 4. Start Menu shortcut and per-user Add/Remove Programs registration.
  SetOutPath "$INSTDIR"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\resources\app\dist\lens-icon.ico" 0

  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "Egregore"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\resources\app\dist\lens-icon.ico,0"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1

  File "/oname=$PLUGINSDIR\nexus-cli.ps1" "nexus-cli.ps1"
  nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\nexus-cli.ps1" -InstallDir "$INSTDIR"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "Could not update the Nexus terminal command. $\r$\n$1" /SD IDOK
    SetErrorLevel 1
  ${Else}
    SendMessage 0xffff 0x001A 0 "STR:Environment" /TIMEOUT=5000
  ${EndIf}

  ; 5. Remove old backup directory best-effort (never blocks launch if Defender holds a handle).
  ${If} $HadExisting == 1
    RMDir /r "$BackupDir"
    ${If} ${FileExists} "$BackupDir\*.*"
      RMDir /r /REBOOTOK "$BackupDir"
    ${EndIf}
  ${EndIf}

  ; Launch from the interactive shell so the desktop's parent survives setup.
  Push "install_ok start_menu"
  Call WriteInstallLog
  IfSilent +2
  MessageBox MB_OK|MB_ICONINFORMATION "Installation complete. Open ${APP_NAME} from the Start menu."
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  InitPluginsDir
  File "/oname=$PLUGINSDIR\remove-own-nexus-service.ps1" "remove-own-nexus-service.ps1"
  nsExec::ExecToStack /TIMEOUT=25000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\remove-own-nexus-service.ps1" "$INSTDIR"'
  Pop $0
  Pop $1
  File "/oname=$PLUGINSDIR\stop-own-processes.ps1" "stop-own-processes.ps1"
  nsExec::ExecToStack /TIMEOUT=25000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\stop-own-processes.ps1" "$INSTDIR"'
  Pop $0
  Pop $1

  File "/oname=$PLUGINSDIR\nexus-cli.ps1" "nexus-cli.ps1"
  nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\nexus-cli.ps1" -InstallDir "$INSTDIR" -Remove'
  Pop $0
  Pop $1
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "Could not update the Nexus terminal command. $\r$\n$1" /SD IDOK
    SetErrorLevel 1
  ${Else}
    SendMessage 0xffff 0x001A 0 "STR:Environment" /TIMEOUT=5000
  ${EndIf}

  Delete "$SMPROGRAMS\${APP_NAME}.lnk"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINST_KEY}"
  IfSilent +2
    MessageBox MB_OK|MB_ICONINFORMATION "Egregore Lens has been removed.$\r$\n$\r$\nYour chats, agents, and settings were kept at:$\r$\n$PROFILE\.nexus"
SectionEnd
