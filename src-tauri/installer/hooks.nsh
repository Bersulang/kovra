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
; 3. The `kovra` command line is the resource bin\kovra.exe (tauri.windows.conf.json;
;    its own folder because kovra.exe and Kovra.exe are the same name to Windows).
;    AI tools keep `kovra mcp` running for hours, which locks the exe: a running exe
;    can be renamed but not overwritten, and an update must never fail on it. So
;    PREINSTALL moves the old one aside to kovra.exe.old (kovra.exe.<n>.old while
;    an older kovra.exe.old still runs too), and POSTINSTALL deletes those once
;    nothing uses them (otherwise the next install or the uninstall does).
; 4. POSTINSTALL puts $INSTDIR\bin on the user's Path (HKCU\Environment) with
;    `kovra __path add`, which leaves every other entry as it was and adds the
;    folder only once. A real uninstall takes it off again with `kovra __path remove`
;    once it really goes ahead (POSTUNINSTALL: an uninstall cancelled at "Kovra is
;    running" keeps it). bin\ is gone by then, so PREUNINSTALL copies the exe to the
;    uninstaller's temporary folder and that copy is told the folder. An exe a running
;    `kovra mcp` still holds cannot be deleted; /REBOOTOK schedules it only with
;    admin rights, so a per-user uninstall leaves it in bin\. Updates (/UPDATE)
;    keep both.

Var KovraRunValue

!macro NSIS_HOOK_PREINSTALL
  ${If} ${FileExists} "$INSTDIR\bin\kovra.exe"
    Push $0
    ; old copies nothing runs any more (a running one stays)
    Delete "$INSTDIR\bin\kovra*.old"
    ClearErrors
    Rename "$INSTDIR\bin\kovra.exe" "$INSTDIR\bin\kovra.exe.old"
    ; kovra.exe.old still runs since an earlier update: the next free name
    ${If} ${Errors}
      ${For} $0 1 99
        ClearErrors
        Rename "$INSTDIR\bin\kovra.exe" "$INSTDIR\bin\kovra.exe.$0.old"
        ${IfNot} ${Errors}
          ${Break}
        ${EndIf}
      ${Next}
    ${EndIf}
    ClearErrors
    Pop $0
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  nsExec::Exec '"$INSTDIR\bin\kovra.exe" __path add'
  Pop $0 ; the exit code: on a failure Path stays as it was
  Pop $0
  ClearErrors
  Delete "$INSTDIR\bin\kovra*.old"
  ClearErrors
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $KovraRunValue ""
  ${If} $UpdateMode <> 1
    ReadRegStr $KovraRunValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Kovra"
    InitPluginsDir
    CopyFiles /SILENT "$INSTDIR\bin\kovra.exe" "$PLUGINSDIR\kovra-path.exe"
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

  ${If} $UpdateMode <> 1
  ${AndIf} ${FileExists} "$PLUGINSDIR\kovra-path.exe"
    Push $0
    nsExec::Exec '"$PLUGINSDIR\kovra-path.exe" __path remove "$INSTDIR\bin"'
    Pop $0 ; the exit code
    Pop $0
  ${EndIf}

  ${If} $UpdateMode <> 1
    Delete /REBOOTOK "$INSTDIR\bin\kovra.exe"
    Delete /REBOOTOK "$INSTDIR\bin\kovra*.old"
    RMDir "$INSTDIR\bin"
  ${EndIf}

  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    RmDir /r "$PROFILE\.kovra"
  ${EndIf}
!macroend
