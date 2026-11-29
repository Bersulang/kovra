; Tauri NSIS hooks (bundle.windows.nsis.installerHooks).
;
; 1. Tauri's template already deletes HKCU\...\Run\<productName> on every real
;    uninstall, whatever it points to. Kovra's "start at login" value must only go
;    when it points into THIS install: a development build in another folder owns
;    its own value. So PREUNINSTALL remembers the value and POSTUNINSTALL puts it
;    back when it belongs to another exe (and deletes it when it is ours).
;    Updates (/UPDATE) never touch it.
; 2. The "delete application data" checkbox only removes $APPDATA\<identifier> and
;    $LOCALAPPDATA\<identifier>. Kovra keeps its own data (projects, settings, port
;    state, logs) in ~/.kovra, so remove that too. A custom KOVRA_HOME is left
;    alone: it may point anywhere the user chose. Code repositories and worktrees
;    are never touched.

Var KovraRunValue

!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $KovraRunValue ""
  ${If} $UpdateMode <> 1
    ReadRegStr $KovraRunValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Kovra"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
  ${AndIf} $KovraRunValue != ""
    Push $0
    Push $1
    ; The value is `"<exe>"` or `"<exe>" --hidden`: ours when it starts with `"$INSTDIR\`.
    StrLen $0 '"$INSTDIR\'
    StrCpy $1 $KovraRunValue $0
    ${If} $1 == '"$INSTDIR\'
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Kovra"
    ${Else}
      WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Kovra" "$KovraRunValue"
    ${EndIf}
    Pop $1
    Pop $0
  ${EndIf}

  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    RmDir /r "$PROFILE\.kovra"
  ${EndIf}
!macroend
