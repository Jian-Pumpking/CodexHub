$ErrorActionPreference='Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    $compiler = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    $flags = @('/nologo','/target:winexe','/platform:x64','/optimize+','/win32icon:Hub.ico',
        '/r:System.Management.dll,System.Windows.Forms.dll,System.Drawing.dll,System.Core.dll,Microsoft.CSharp.dll')
    $output = Join-Path $PSScriptRoot 'dist'
    New-Item -ItemType Directory -Path "$output\portable" -Force | Out-Null
    & $compiler @flags /out:dist\portable\CodexHub.exe Hub.cs
    if ($LASTEXITCODE) {throw 'Codex Hub build failed'}
    Copy-Item -LiteralPath 'Hub.ico','使用说明.txt' -Destination "$output\portable" -Force
    $installer = 'CodexHub-Setup-1.0.0-x64.exe'
    $zip = 'CodexHub-Portable-1.0.0-x64.zip'
    & $compiler @flags "/out:dist\$installer" '/resource:dist\portable\CodexHub.exe,CodexHub.exe' '/resource:Hub.ico,Hub.ico' '/resource:使用说明.txt,使用说明.txt' Setup.cs
    if ($LASTEXITCODE) {throw 'Installer build failed'}
    $files = 'CodexHub.exe','Hub.ico','使用说明.txt' | ForEach-Object {Join-Path "$output\portable" $_}
    Compress-Archive -LiteralPath $files -DestinationPath "$output\$zip" -Force
    $installer,$zip | ForEach-Object {
        $hash = Get-FileHash -LiteralPath "$output\$_" -Algorithm SHA256
        "$($hash.Hash.ToLowerInvariant())  $_"
    } | Set-Content -LiteralPath "$output\SHA256SUMS.txt" -Encoding ascii
    Get-Content -LiteralPath "$output\SHA256SUMS.txt"
} finally { Pop-Location }
