$ErrorActionPreference='Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
  $fx="$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319"
  $flags=@('/nologo','/langversion:5','/platform:x64','/optimize+','/win32icon:Hub.ico',"/lib:$fx\WPF",'/r:PresentationFramework.dll,PresentationCore.dll,WindowsBase.dll,System.Xaml.dll,System.Web.Extensions.dll,System.Windows.Forms.dll,System.Drawing.dll,System.Core.dll')
  & "$fx\csc.exe" @flags /target:winexe /out:CodexHubNext.exe /resource:Hub.ico,Hub.ico Client.cs Session.cs View.cs App.cs Flyouts.cs
  if($LASTEXITCODE){throw 'Compilation failed'}
}finally{Pop-Location}
