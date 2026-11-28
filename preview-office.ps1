$ErrorActionPreference = 'Stop'
$source = $env:GETY_PREVIEW_SOURCE
$output = $env:GETY_PREVIEW_OUTPUT
$format = $env:GETY_PREVIEW_FORMAT

switch ($format) {
    'word' { $program = 'Word.Application'; $processName = 'WINWORD' }
    'excel' { $program = 'Excel.Application'; $processName = 'EXCEL' }
    'powerpoint' { $program = 'PowerPoint.Application'; $processName = 'POWERPNT' }
    'tiff' {
        Add-Type -AssemblyName System.Drawing
        $image = [System.Drawing.Image]::FromFile($source)
        try { $image.Save($output, [System.Drawing.Imaging.ImageFormat]::Png) }
        finally { $image.Dispose() }
        exit 0
    }
    default { throw 'Unsupported preview format' }
}

$alreadyRunning = [bool](Get-Process -Name $processName -ErrorAction SilentlyContinue)
$app = $null
$document = $null
$missing = [Type]::Missing
try {
    $app = New-Object -ComObject $program
    $security = $app.AutomationSecurity
    $alerts = $app.DisplayAlerts
    $updateLinks = $null
    try {
        $app.AutomationSecurity = 3
        switch ($format) {
            'word' {
                $app.DisplayAlerts = 0
                $updateLinks = $app.Options.UpdateLinksAtOpen
                $app.Options.UpdateLinksAtOpen = $false
                $document = $app.Documents.Open([ref]$source, [ref]$false, [ref]$true, [ref]$false, [ref]'', [ref]'')
            }
            'excel' {
                $app.DisplayAlerts = $false
                $document = $app.Workbooks.Open($source, 0, $true, $missing, '', '', $true,
                    $missing, $missing, $false, $false, $missing, $false)
            }
            'powerpoint' {
                $app.DisplayAlerts = 1
                $document = $app.Presentations.Open($source, -1, 0, 0)
            }
        }
    } finally {
        $app.AutomationSecurity = $security
        $app.DisplayAlerts = $alerts
        if ($null -ne $updateLinks) { $app.Options.UpdateLinksAtOpen = $updateLinks }
    }
    switch ($format) {
        'word' { $document.ExportAsFixedFormat($output, 17) }
        'excel' { $document.ExportAsFixedFormat(0, $output) }
        'powerpoint' { $document.SaveAs($output, 32, 0) }
    }
} finally {
    try {
        if ($document) {
            try {
                switch ($format) {
                    'word' { $document.Close([ref]0) }
                    'excel' { $document.Close($false) }
                    'powerpoint' { $document.Saved = -1; $document.Close() }
                }
            } finally {
                $null = [Runtime.InteropServices.Marshal]::FinalReleaseComObject($document)
            }
        }
    } finally {
        if ($app) {
            try {
                switch ($format) {
                    'word' { if ($app.Documents.Count -eq 0) { $app.Quit([ref]0) } }
                    'excel' { if ($app.Workbooks.Count -eq 0) { $app.Quit() } }
                    'powerpoint' { if (!$alreadyRunning -and $app.Presentations.Count -eq 0) { $app.Quit() } }
                }
            } finally {
                $null = [Runtime.InteropServices.Marshal]::FinalReleaseComObject($app)
            }
        }
    }
}
