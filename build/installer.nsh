!include "getProcessInfo.nsh"

!define LOOM_INSTALLER_PROCESS_COORDINATOR "loom-installer-process-coordinator.ps1"
!define LOOM_SHUTDOWN_POLL_MS 500
!define LOOM_GRACEFUL_SHUTDOWN_MS 20000
!define LOOM_MANUAL_SHUTDOWN_MS 20000
!define LOOM_FORCE_SHUTDOWN_MS 5000
!define LOOM_GRACEFUL_SHUTDOWN_TICKS 40
!define LOOM_MANUAL_SHUTDOWN_TICKS 40
!define LOOM_FORCE_SHUTDOWN_TICKS 10

Var pid
Var loomProcessStatus
Var loomShutdownTicks
Var loomShutdownPrompt
Var loomShutdownFailure
!ifndef BUILD_UNINSTALLER
  Var loomUninstallFailure
!endif

; electron-builder uses the same appCannotBeClosed string when a process remains,
; package extraction is locked, or the previous uninstaller returns a non-zero
; result. Keep Retry accurate for the release languages instead of claiming that
; the App is necessarily still running.
!macro customHeader
  ; customHeader expands after electron-builder has emitted every bundled
  ; translation, so these app-specific corrections deterministically win.
  !pragma warning disable 6030
  LangString appCannotBeClosed 1033 "${PRODUCT_NAME} setup could not continue. A related process may still be running, or the previous uninstaller may have failed. Close related processes and click Retry. If Retry returns here again, click Cancel and review the reported error."
  LangString appCannotBeClosed 2052 "${PRODUCT_NAME} 安装无法继续。可能仍有相关进程正在运行，或旧版卸载程序执行失败。请关闭相关进程后点击“重试”；如果重试后仍返回此处，请点击“取消”并查看随后报告的错误。"
  LangString appCannotBeClosed 1028 "${PRODUCT_NAME} 安裝無法繼續。可能仍有相關程序正在執行，或舊版解除安裝程式執行失敗。請關閉相關程序後點擊「重試」；如果重試後仍返回此處，請點擊「取消」並查看隨後回報的錯誤。"
  !pragma warning default 6030
!macroend

!macro LOOM_RUN_PROCESS_COORDINATOR ACTION RESULT
  nsExec::ExecToLog '"$PowerShellPath" -NoLogo -NoProfile -NonInteractive -File "$PLUGINSDIR\${LOOM_INSTALLER_PROCESS_COORDINATOR}" -Action "${ACTION}" -InstallDirectory "$INSTDIR\." -ExecutableName "${APP_EXECUTABLE_FILENAME}" -ExcludeProcessId $pid'
  Pop ${RESULT}
!macroend

!macro LOOM_RUN_PROCESS_COORDINATOR_WAIT TIMEOUT_MS RESULT
  nsExec::ExecToLog '"$PowerShellPath" -NoLogo -NoProfile -NonInteractive -File "$PLUGINSDIR\${LOOM_INSTALLER_PROCESS_COORDINATOR}" -Action "WaitForExit" -InstallDirectory "$INSTDIR\." -ExecutableName "${APP_EXECUTABLE_FILENAME}" -ExcludeProcessId $pid -TimeoutMilliseconds "${TIMEOUT_MS}"'
  Pop ${RESULT}
!macroend

; The App executable plus every sidecar image name this LOOM build ships.
; Detection stays name-exact: nothing is matched by prefix or by a user-supplied
; pattern, and no other product's process is ever considered.
!macro LOOM_FIND_EXACT_IMAGE_NAMES RESULT
  !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" ${RESULT}
  ${if} ${RESULT} != 0
    !insertmacro FIND_PROCESS "Loom.exe" ${RESULT}
  ${endif}
  ${if} ${RESULT} != 0
    !insertmacro FIND_PROCESS "loom-host.exe" ${RESULT}
  ${endif}
  ${if} ${RESULT} != 0
    !insertmacro FIND_PROCESS "loom-core.exe" ${RESULT}
  ${endif}
  ${if} ${RESULT} != 0
    !insertmacro FIND_PROCESS "loom.exe" ${RESULT}
  ${endif}
!macroend

; Return the same convention as electron-builder's FIND_PROCESS macro:
; 0 means at least one relevant process remains; non-zero means quiescent.
!macro LOOM_FIND_INSTALL_PROCESSES RESULT
  ${if} $IsPowerShellAvailable == 0
    !insertmacro LOOM_RUN_PROCESS_COORDINATOR "Status" ${RESULT}
    ${if} ${RESULT} == 0
      StrCpy ${RESULT} 1
    ${elseif} ${RESULT} == 10
      StrCpy ${RESULT} 0
    ${elseif} ${RESULT} == 11
      ; A same-name process whose executable path cannot be read is commonly an
      ; elevated LOOM process. Treat it as running, but never force an unknown
      ; PID.
      StrCpy ${RESULT} 0
    ${else}
      DetailPrint "LOOM process coordinator was unavailable (exit ${RESULT}); using the image-name fallback."
      StrCpy $IsPowerShellAvailable 1
      !insertmacro LOOM_FIND_EXACT_IMAGE_NAMES ${RESULT}
    ${endif}
  ${else}
    ; Path verification is unavailable; only these exact image names are polled.
    !insertmacro LOOM_FIND_EXACT_IMAGE_NAMES ${RESULT}
  ${endif}
!macroend

!macro LOOM_REQUEST_GRACEFUL_CLOSE
  ${if} $IsPowerShellAvailable == 0
    !insertmacro LOOM_RUN_PROCESS_COORDINATOR "RequestClose" $loomProcessStatus
    DetailPrint "LOOM graceful close request returned $loomProcessStatus."
  ${else}
    DetailPrint "Automatic close is unavailable because the exact LOOM process identity could not be verified."
  ${endif}
!macroend

!macro LOOM_FORCE_CLOSE
  ${if} $IsPowerShellAvailable == 0
    !insertmacro LOOM_RUN_PROCESS_COORDINATOR "ForceClose" $loomProcessStatus
    DetailPrint "LOOM force-close request returned $loomProcessStatus."
  ${else}
    DetailPrint "Refusing to force-close a process whose installation path could not be verified."
  ${endif}
!macroend

!macro LOOM_SET_SHUTDOWN_MESSAGES
  ${if} $IsPowerShellAvailable != 0
    ${if} $LANGUAGE == 2052
      StrCpy $loomShutdownPrompt "安装器无法验证 LOOM 进程的安装路径，因此不会自动结束任何进程。请在任务管理器中关闭 LOOM 以及 loom-host、loom-core 和 loom 辅助进程，然后点击“重试”再等待 20 秒；点击“取消”停止安装。"
      StrCpy $loomShutdownFailure "仍检测到 LOOM 进程，或无法验证其安装路径，安装已安全停止。请关闭对应进程，并确认 Windows PowerShell 未被策略禁用，然后重新运行安装程序。"
    ${elseif} $LANGUAGE == 1028
      StrCpy $loomShutdownPrompt "安裝程式無法驗證 LOOM 程序的路徑，因此不會自動結束任何程序。請在工作管理員中關閉 LOOM 以及 loom-host、loom-core 和 loom 輔助程序，然後點擊「重試」再等待 20 秒；點擊「取消」停止安裝。"
      StrCpy $loomShutdownFailure "仍偵測到 LOOM 程序，或無法驗證其安裝路徑，安裝已安全停止。請關閉對應程序，並確認 Windows PowerShell 未被原則停用，然後重新執行安裝程式。"
    ${else}
      StrCpy $loomShutdownPrompt "Setup could not verify the installation path of the LOOM processes, so it will not end any process automatically. Close LOOM and the loom-host, loom-core, and loom helper processes in Task Manager, then click Retry to wait another 20 seconds, or Cancel to stop setup."
      StrCpy $loomShutdownFailure "LOOM processes are still detected, or their installation paths could not be verified, so setup stopped safely. Close them and confirm that Windows PowerShell is not disabled by policy, then run setup again."
    ${endif}
  ${elseif} $LANGUAGE == 2052
    StrCpy $loomShutdownPrompt "LOOM 在 20 秒内尚未完成受控退出。$\r$\n$\r$\n点击“是”仅强制关闭安装目录内仍在运行的 LOOM 进程；点击“否”可再等待 20 秒，以便你手动关闭；点击“取消”停止安装。"
    StrCpy $loomShutdownFailure "LOOM 仍无法退出，安装已安全停止。它可能以管理员身份或在其他 Windows 会话中运行。请在任务管理器中结束对应进程，然后重新运行安装程序。"
  ${elseif} $LANGUAGE == 1028
    StrCpy $loomShutdownPrompt "LOOM 在 20 秒內尚未完成受控退出。$\r$\n$\r$\n點擊「是」僅強制關閉安裝目錄內仍在執行的 LOOM 程序；點擊「否」可再等待 20 秒，以便你手動關閉；點擊「取消」停止安裝。"
    StrCpy $loomShutdownFailure "LOOM 仍無法退出，安裝已安全停止。它可能以系統管理員身分或在其他 Windows 工作階段中執行。請在工作管理員中結束對應程序，然後重新執行安裝程式。"
  ${else}
    StrCpy $loomShutdownPrompt "LOOM did not finish its controlled shutdown within 20 seconds.$\r$\n$\r$\nClick Yes to force-close only LOOM processes inside the installation directory, No to wait another 20 seconds while you close it manually, or Cancel to stop setup."
    StrCpy $loomShutdownFailure "LOOM still could not exit, so setup stopped without replacing files. It may be running as administrator or in another Windows session. End the corresponding processes in Task Manager, then run setup again."
  ${endif}
!macroend

!macro LOOM_WAIT_FOR_QUIESCENCE TIMEOUT_MS TICKS LOOP_ID EXHAUSTED_LABEL
  ${if} $IsPowerShellAvailable == 0
    !insertmacro LOOM_RUN_PROCESS_COORDINATOR_WAIT ${TIMEOUT_MS} $loomProcessStatus
    ${if} $loomProcessStatus == 0
      Goto loom_not_running
    ${elseif} $loomProcessStatus == 10
      Goto ${EXHAUSTED_LABEL}
    ${elseif} $loomProcessStatus == 11
      Goto ${EXHAUSTED_LABEL}
    ${else}
      DetailPrint "LOOM wait coordinator was unavailable (exit $loomProcessStatus); using the image-name fallback."
      StrCpy $IsPowerShellAvailable 1
    ${endif}
  ${endif}

  ; Path verification is unavailable. Poll only the exact image names listed in
  ; LOOM_FIND_EXACT_IMAGE_NAMES and never force them; the elapsed time can
  ; include native task-list overhead.
  StrCpy $loomShutdownTicks 0
  loom_wait_${LOOP_ID}:
    !insertmacro LOOM_FIND_INSTALL_PROCESSES $loomProcessStatus
    ${if} $loomProcessStatus != 0
      Goto loom_not_running
    ${endif}
    ${if} $loomShutdownTicks >= ${TICKS}
      Goto ${EXHAUSTED_LABEL}
    ${endif}
    Sleep ${LOOM_SHUTDOWN_POLL_MS}
    IntOp $loomShutdownTicks $loomShutdownTicks + 1
    Goto loom_wait_${LOOP_ID}
!macroend

!macro customCheckAppRunning
  ${GetProcessInfo} 0 $pid $0 $1 $2 $3
  InitPluginsDir
  File /oname=$PLUGINSDIR\${LOOM_INSTALLER_PROCESS_COORDINATOR} "${BUILD_RESOURCES_DIR}\installer-process-coordinator.ps1"
  !insertmacro IS_POWERSHELL_AVAILABLE

  !insertmacro LOOM_FIND_INSTALL_PROCESSES $loomProcessStatus
  ${if} $loomProcessStatus != 0
    Goto loom_not_running
  ${endif}

  ${IfNot} ${Silent}
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" IDOK loom_begin_shutdown IDCANCEL loom_cancel_setup
  ${EndIf}

  loom_begin_shutdown:
    DetailPrint "Requesting LOOM controlled shutdown and waiting up to 20 seconds."
    !insertmacro LOOM_REQUEST_GRACEFUL_CLOSE
    !insertmacro LOOM_WAIT_FOR_QUIESCENCE ${LOOM_GRACEFUL_SHUTDOWN_MS} ${LOOM_GRACEFUL_SHUTDOWN_TICKS} graceful loom_graceful_timeout

  loom_graceful_timeout:
    ${if} ${Silent}
      Goto loom_force_shutdown
    ${endif}
    !insertmacro LOOM_SET_SHUTDOWN_MESSAGES
    ${if} $IsPowerShellAvailable != 0
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$loomShutdownPrompt" IDRETRY loom_manual_wait
    ${else}
      MessageBox MB_YESNOCANCEL|MB_ICONEXCLAMATION "$loomShutdownPrompt" IDYES loom_force_shutdown IDNO loom_manual_wait
    ${endif}
    Goto loom_cancel_setup

  loom_manual_wait:
    DetailPrint "Waiting another 20 seconds for LOOM to be closed manually."
    !insertmacro LOOM_WAIT_FOR_QUIESCENCE ${LOOM_MANUAL_SHUTDOWN_MS} ${LOOM_MANUAL_SHUTDOWN_TICKS} manual loom_shutdown_failed

  loom_force_shutdown:
    DetailPrint "Controlled shutdown timed out; force-closing only verified processes from $INSTDIR."
    !insertmacro LOOM_FORCE_CLOSE
    !insertmacro LOOM_WAIT_FOR_QUIESCENCE ${LOOM_FORCE_SHUTDOWN_MS} ${LOOM_FORCE_SHUTDOWN_TICKS} force loom_shutdown_failed

  loom_shutdown_failed:
    !insertmacro LOOM_SET_SHUTDOWN_MESSAGES
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "$loomShutdownFailure"
    ${EndIf}
    SetErrorLevel 3
    Quit

  loom_cancel_setup:
    SetErrorLevel 2
    Quit

  loom_not_running:
!macroend

!macro customUnInstallCheck
  IfErrors loom_uninstaller_launch_failed 0
  ${if} $R0 != 0
    DetailPrint "Previous LOOM uninstaller failed with exit code $R0."
    ${if} $LANGUAGE == 2052
      StrCpy $loomUninstallFailure "旧版 LOOM 卸载程序执行失败，错误码：$R0。安装已停止；这不是应用仍在后台的证明。请保存安装日志后重新运行安装程序。"
    ${elseif} $LANGUAGE == 1028
      StrCpy $loomUninstallFailure "舊版 LOOM 解除安裝程式執行失敗，錯誤碼：$R0。安裝已停止；這不代表應用程式仍在背景執行。請儲存安裝記錄後重新執行安裝程式。"
    ${else}
      StrCpy $loomUninstallFailure "The previous LOOM uninstaller failed with exit code $R0. Setup stopped; this does not prove that the App is still running. Save the installer log, then run setup again."
    ${endif}
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "$loomUninstallFailure"
    ${EndIf}
    SetErrorLevel 4
    Quit
  ${endif}
  Goto loom_uninstaller_check_complete

  loom_uninstaller_launch_failed:
    DetailPrint "Previous LOOM uninstaller could not be launched."
    ${if} $LANGUAGE == 2052
      StrCpy $loomUninstallFailure "无法启动旧版 LOOM 卸载程序。安装已停止；这不是应用仍在后台的证明。请保存安装日志后重新运行安装程序。"
    ${elseif} $LANGUAGE == 1028
      StrCpy $loomUninstallFailure "無法啟動舊版 LOOM 解除安裝程式。安裝已停止；這不代表應用程式仍在背景執行。請儲存安裝記錄後重新執行安裝程式。"
    ${else}
      StrCpy $loomUninstallFailure "The previous LOOM uninstaller could not be launched. Setup stopped; this does not prove that the App is still running. Save the installer log, then run setup again."
    ${endif}
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "$loomUninstallFailure"
    ${EndIf}
    SetErrorLevel 4
    Quit

  loom_uninstaller_check_complete:
!macroend

!macro customInstallMode
  ; LOOM ships only as a non-admin, current-user installation.
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customUnInstallSection
  ; LOOM owns exactly one managed data root: `%LOCALAPPDATA%\LOOM`. The userData
  ; directory is produced inside it by the App's own layout, so this opt-in
  ; section deletes that one path and nothing else. No other product's directory
  ; is read, renamed or removed, and a parallel installation keeps its data.
  Section /o "删除 LOOM 用户数据" un.RemoveLoomUserData
    MessageBox MB_ICONEXCLAMATION|MB_YESNO|MB_DEFBUTTON2 \
      "这将永久删除 $LOCALAPPDATA\LOOM 及其中的会话、消息、运行记录和设置。是否继续？" \
      IDNO keepLoomUserData
    RMDir /r "$LOCALAPPDATA\LOOM"
    keepLoomUserData:
  SectionEnd
!macroend
