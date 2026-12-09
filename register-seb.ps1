#Requires -Version 5.1
[CmdletBinding(SupportsShouldProcess)]
param()

$ErrorActionPreference = 'Stop'

$deno = (Get-Command deno.exe -CommandType Application -ErrorAction Stop).Source
$config = Join-Path $PSScriptRoot 'deno.json'
if (-not (Test-Path -LiteralPath $config -PathType Leaf)) {
    throw "Deno configuration not found: $config"
}

$progId = 'lsearch.SemanticEbook'
$classes = 'HKCU:\Software\Classes'
$command = '"{0}" task --config "{1}" --cwd "{2}" gui "%1"' -f $deno, $config, $PSScriptRoot

if (-not $PSCmdlet.ShouldProcess('Current user .seb file association', "Register $command")) {
    return
}

if (-not ('LSearch.Shell' -as [type])) {
    Add-Type -Namespace LSearch -Name Shell -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("shell32.dll")]
public static extern void SHChangeNotify(uint eventId, uint flags, System.IntPtr item1, System.IntPtr item2);
'@
}

$entries = @(
    @{ Path = "$classes\$progId"; Value = 'Semantic Ebook (lsearch)' }
    @{ Path = "$classes\$progId\shell"; Value = 'open' }
    @{ Path = "$classes\$progId\shell\open\command"; Value = $command }
    @{ Path = "$classes\.seb"; Value = $progId }
)
foreach ($entry in $entries) {
    New-Item -Path $entry.Path -Force | Out-Null
    Set-Item -LiteralPath $entry.Path -Value $entry.Value
}

$openWith = "$classes\.seb\OpenWithProgids"
New-Item -Path $openWith -Force | Out-Null
New-ItemProperty -LiteralPath $openWith -Name $progId -Value '' -PropertyType String -Force | Out-Null

[LSearch.Shell]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Host 'Registered .seb files with Semantic Ebook (lsearch) for the current user.'

$userChoice = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.seb\UserChoice'
if (Test-Path -LiteralPath $userChoice) {
    $current = (Get-ItemProperty -LiteralPath $userChoice).ProgId
    if ($current -and $current -ne $progId) {
        Write-Warning 'Windows has an explicit default for .seb files. Use Open with > Choose another app to select Semantic Ebook (lsearch) as the default.'
    }
}
