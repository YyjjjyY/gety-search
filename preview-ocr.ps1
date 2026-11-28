param([string]$Language = $env:GETY_SEARCH_OCR_LANGUAGE)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object {
        $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and
        $_.GetParameters().Length -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    } | Select-Object -First 1

function Receive-WinRtResult($Operation, [Type]$Type) {
    $task = $asTask.MakeGenericMethod($Type).Invoke($null, @($Operation))
    $task.GetAwaiter().GetResult()
}

$memory = [System.IO.MemoryStream]::new()
$stream = [Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]::new()
try {
    [Console]::OpenStandardInput().CopyTo($memory)
    $writer = [Windows.Storage.Streams.DataWriter,Windows.Storage.Streams,ContentType=WindowsRuntime]::new($stream)
    try {
        $writer.WriteBytes($memory.ToArray())
        $null = Receive-WinRtResult ($writer.StoreAsync()) ([uint32])
        $null = $writer.DetachStream()
    } finally {
        $writer.Dispose()
    }
    $stream.Seek(0)
    $decoderType = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
    $decoder = Receive-WinRtResult ($decoderType::CreateAsync($stream)) $decoderType
    $bitmapType = [Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
    $bitmap = Receive-WinRtResult ($decoder.GetSoftwareBitmapAsync(
        [Windows.Graphics.Imaging.BitmapPixelFormat,Windows.Graphics.Imaging,ContentType=WindowsRuntime]::Bgra8,
        [Windows.Graphics.Imaging.BitmapAlphaMode,Windows.Graphics.Imaging,ContentType=WindowsRuntime]::Ignore
    )) $bitmapType
    try {
        $engineType = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
        $locale = [Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime]::new($Language)
        $engine = $engineType::TryCreateFromLanguage($locale)
        if (!$engine) { $engine = $engineType::TryCreateFromUserProfileLanguages() }
        if (!$engine) { exit 1 }
        $result = Receive-WinRtResult ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime])
        $lines = @(
            foreach ($line in $result.Lines) {
                @{
                    words = @(
                        foreach ($word in $line.Words) {
                            $rect = $word.BoundingRect
                            @{ text = $word.Text; x = $rect.X; y = $rect.Y; width = $rect.Width; height = $rect.Height }
                        }
                    )
                }
            }
        )
        [Console]::Write((ConvertTo-Json -InputObject $lines -Depth 5 -Compress))
    } finally {
        $bitmap.Dispose()
    }
} finally {
    $stream.Dispose()
    $memory.Dispose()
}
