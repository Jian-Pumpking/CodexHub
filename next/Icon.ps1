$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
$images=@()
foreach($size in 16,24,32,48,64,128,256){
    $bitmap=[Drawing.Bitmap]::new($size,$size)
    $g=[Drawing.Graphics]::FromImage($bitmap)
    $g.SmoothingMode='AntiAlias'
    $g.ScaleTransform($size/128.0,$size/128.0)
    $path=[Drawing.Drawing2D.GraphicsPath]::new()
    $path.AddArc(2,2,54,54,180,90); $path.AddArc(72,2,54,54,270,90)
    $path.AddArc(72,72,54,54,0,90); $path.AddArc(2,72,54,54,90,90);$path.CloseFigure()
    $bg=[Drawing.Drawing2D.LinearGradientBrush]::new([Drawing.Point]::new(8,1),[Drawing.Point]::new(124,126),[Drawing.ColorTranslator]::FromHtml('#203450'),[Drawing.ColorTranslator]::FromHtml('#0B1120'))
    $g.FillPath($bg,$path)
    $blue=[Drawing.Drawing2D.LinearGradientBrush]::new([Drawing.Point]::new(17,18),[Drawing.Point]::new(76,106),[Drawing.ColorTranslator]::FromHtml('#75C8FF'),[Drawing.ColorTranslator]::FromHtml('#2465FF'))
    $teal=[Drawing.Drawing2D.LinearGradientBrush]::new([Drawing.Point]::new(97,23),[Drawing.Point]::new(46,105),[Drawing.ColorTranslator]::FromHtml('#85FFF0'),[Drawing.ColorTranslator]::FromHtml('#00B68B'))
    $g.FillPolygon($blue,[Drawing.Point[]]@('21,49','55,24','78,40','60,54','54,50','42,59','42,99','21,84'))
    $g.FillPolygon($teal,[Drawing.Point[]]@('49,64','71,79','86,68','86,29','107,44','107,79','72,105','49,89'))
    $g.FillPolygon([Drawing.Brushes]::White,[Drawing.Point[]]@('52,60','71,46','82,54','64,68'))
    $stream=[IO.MemoryStream]::new();$bitmap.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
    $images+=@([pscustomobject]@{Size=$size;Bytes=$stream.ToArray()})
    foreach($obj in @($g,$bitmap,$path,$bg,$blue,$teal,$stream)){$obj.Dispose()}
}
$file=[IO.BinaryWriter]::new([IO.File]::Create((Join-Path $PSScriptRoot 'Hub.ico')))
try{
    $file.Write([uint16]0);$file.Write([uint16]1);$file.Write([uint16]$images.Count)
    $offset=6+16*$images.Count
    foreach($image in $images){
        $file.Write([byte]($image.Size%256));$file.Write([byte]($image.Size%256));$file.Write([uint16]0)
        $file.Write([uint16]1);$file.Write([uint16]32);$file.Write([uint32]$image.Bytes.Length);$file.Write([uint32]$offset)
        $offset+=$image.Bytes.Length
    }
    foreach($image in $images){$file.Write([byte[]]$image.Bytes)}
}finally{$file.Dispose()}
