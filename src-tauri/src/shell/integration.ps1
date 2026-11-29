# Kovra shell integration for PowerShell (VS Code style OSC 633). Runs once, after the profile, in the shell of a service
# or a terminal. It tells Kovra when a prompt is shown, which command line starts and how it ended.
try {
    # what programs print arrives as UTF-8 (a program that writes UTF-8 bytes, Python with PYTHONIOENCODING among them)
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch { }
$global:__thk = @{ ran = $false; ok = $false; osc = [string][char]27 + ']633;'; bel = [string][char]7 }
$global:__thk_prompt = $function:prompt
function global:prompt {
    $ok = $?
    $le = $global:LASTEXITCODE
    $t = $global:__thk
    $out = ''
    if ($t.ok) {
        if ($t.ran) {
            $t.ran = $false
            $code = 0
            if (-not $ok) {
                $code = 1
                if (($le -is [int]) -and ($le -ne 0)) { $code = $le }
            }
            $out += $t.osc + 'D;' + $code + $t.bel
        }
        $out += $t.osc + 'A' + $t.bel
    }
    $p = $null
    try { $p = & $global:__thk_prompt } catch { }
    if ($null -eq $p) { $p = 'PS ' + $PWD.Path + '> ' }
    if ($t.ok) {
        $out + $p + $t.osc + 'B' + $t.bel
    } else {
        $p
    }
}
try {
    Set-PSReadLineKeyHandler -Chord Enter -ScriptBlock {
        $line = $null
        $cursor = $null
        [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
        if ($line -and $line.Trim().Length -gt 0) {
            $t = $global:__thk
            $t.ran = $true
            $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($line))
            [Console]::Write($t.osc + 'E;' + $b64 + $t.bel + $t.osc + 'C' + $t.bel)
        }
        [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
    }
    $global:__thk.ok = $true
} catch { }
