; Alpha 1-3 shared the classic desktop link name. Repair only a verified
; collision. Leave unrelated links, custom portable installs and absent links alone.
!macro NSIS_HOOK_POSTINSTALL
  Push $R8
  Push $R9
  ReadRegStr $R8 HKCU "Software\codexhub\Codex Hub" ""
  ReadRegStr $R9 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Codex Hub" "MainBinaryName"
  ${If} $R8 != ""
  ${AndIf} $R9 == "codex-hub.exe"
  ${AndIf} ${FileExists} "$LOCALAPPDATA\Programs\CodexHub\CodexHub.exe"
  ${AndIf} ${FileExists} "$DESKTOP\Codex Hub.lnk"
    !insertmacro IsShortcutTarget "$DESKTOP\Codex Hub.lnk" "$R8\codex-hub.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      SetOutPath "$LOCALAPPDATA\Programs\CodexHub"
      CreateShortcut "$DESKTOP\Codex Hub.lnk" "$LOCALAPPDATA\Programs\CodexHub\CodexHub.exe" "" "$LOCALAPPDATA\Programs\CodexHub\CodexHub.exe" 0
      SetOutPath "$INSTDIR"
    ${EndIf}
  ${EndIf}
  Pop $R9
  Pop $R8
!macroend
