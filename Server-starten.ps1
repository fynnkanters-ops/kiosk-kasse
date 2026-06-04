# ============================================================
#  Kiosk-Kasse - lokaler Mini-Webserver
#  Startet die App, damit du sie am PC und am Handy (gleiches
#  WLAN) im Browser oeffnen kannst. Kein Internet noetig.
#  Beenden: dieses Fenster schliessen oder Strg + C.
# ============================================================
param([switch]$NoBrowser)

$port = 8000
$root = $PSScriptRoot
if (-not $root) { $root = (Get-Location).Path }

# Lokale IP-Adresse ermitteln (fuer den Handy-Zugriff)
$ip = $null
try {
  $ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
         Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254*' -and $_.PrefixOrigin -ne 'WellKnown' } |
         Select-Object -First 1).IPAddress
} catch {}
if (-not $ip) {
  try { $ip = ([System.Net.Dns]::GetHostAddresses([System.Net.Dns]::GetHostName()) |
               Where-Object { $_.AddressFamily -eq 'InterNetwork' -and $_.IPAddressToString -notlike '127.*' } |
               Select-Object -First 1).IPAddressToString } catch {}
}

$mime = @{
  '.html'='text/html; charset=utf-8'; '.htm'='text/html; charset=utf-8';
  '.js'='text/javascript; charset=utf-8'; '.css'='text/css; charset=utf-8';
  '.svg'='image/svg+xml'; '.json'='application/json; charset=utf-8';
  '.webmanifest'='application/manifest+json; charset=utf-8';
  '.png'='image/png'; '.ico'='image/x-icon'; '.txt'='text/plain; charset=utf-8'
}

try {
  $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Any, $port)
  $listener.Start()
} catch {
  Write-Host ""
  Write-Host "Konnte Port $port nicht oeffnen. Laeuft der Server schon?" -ForegroundColor Red
  Write-Host $_.Exception.Message
  Write-Host "Druecke eine Taste zum Beenden..."
  [void][System.Console]::ReadKey($true)
  return
}

Write-Host ""
Write-Host "==================================================" -ForegroundColor Cyan
Write-Host "  Kiosk-Kasse laeuft!" -ForegroundColor Green
Write-Host "==================================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "  Auf diesem PC:   http://localhost:$port"
if ($ip) { Write-Host "  Auf dem Handy:   http://$($ip):$port   (gleiches WLAN!)" -ForegroundColor Yellow }
Write-Host ""
Write-Host "  Beenden: dieses Fenster schliessen." -ForegroundColor DarkGray
Write-Host ""

# Eine Verbindung bearbeiten (laeuft pro Verbindung in einem eigenen Thread,
# damit "Vorrats"-Verbindungen des Browsers den Server nicht blockieren).
$handler = {
  param($client, $root, $mime)
  try {
    $client.ReceiveTimeout = 5000
    $client.SendTimeout = 5000
    $stream = $client.GetStream()
    $buffer = New-Object byte[] 8192
    $count = $stream.Read($buffer, 0, $buffer.Length)   # bei Timeout -> Exception -> finally
    if ($count -le 0) { return }
    $request = [System.Text.Encoding]::ASCII.GetString($buffer, 0, $count)
    $firstLine = ($request -split "`r`n")[0]
    $parts = $firstLine -split ' '
    $url = if ($parts.Length -ge 2) { $parts[1] } else { '/' }
    $url = ($url -split '\?')[0]
    $url = [System.Uri]::UnescapeDataString($url)
    if ($url -eq '/' -or $url -eq '') { $url = '/index.html' }

    $rel = $url.TrimStart('/') -replace '/', '\'
    $path = Join-Path $root $rel
    $full = $null
    try { $full = [System.IO.Path]::GetFullPath($path) } catch {}

    if ($full -and $full.StartsWith($root) -and (Test-Path $full) -and -not (Get-Item $full).PSIsContainer) {
      $bytes = [System.IO.File]::ReadAllBytes($full)
      $ext = [System.IO.Path]::GetExtension($full).ToLower()
      $ct = if ($mime.ContainsKey($ext)) { $mime[$ext] } else { 'application/octet-stream' }
      $header = "HTTP/1.1 200 OK`r`nContent-Type: $ct`r`nContent-Length: $($bytes.Length)`r`nCache-Control: no-cache`r`nConnection: close`r`n`r`n"
      $hb = [System.Text.Encoding]::ASCII.GetBytes($header)
      $stream.Write($hb, 0, $hb.Length)
      $stream.Write($bytes, 0, $bytes.Length)
    } else {
      $body = [System.Text.Encoding]::UTF8.GetBytes("404 - Nicht gefunden")
      $header = "HTTP/1.1 404 Not Found`r`nContent-Type: text/plain; charset=utf-8`r`nContent-Length: $($body.Length)`r`nConnection: close`r`n`r`n"
      $hb = [System.Text.Encoding]::ASCII.GetBytes($header)
      $stream.Write($hb, 0, $hb.Length)
      $stream.Write($body, 0, $body.Length)
    }
    $stream.Flush()
  } catch {
    # Verbindung abgebrochen / Timeout - ignorieren
  } finally {
    try { $client.Close() } catch {}
  }
}

# Runspace-Pool fuer gleichzeitige Verbindungen
$pool = [runspacefactory]::CreateRunspacePool(1, 24)
$pool.Open()
$active = New-Object System.Collections.ArrayList

# Browser am PC automatisch oeffnen
if (-not $NoBrowser) { try { Start-Process "http://localhost:$port" } catch {} }

while ($true) {
  $client = $listener.AcceptTcpClient()
  $ps = [powershell]::Create()
  $ps.RunspacePool = $pool
  [void]$ps.AddScript($handler).AddArgument($client).AddArgument($root).AddArgument($mime)
  $h = $ps.BeginInvoke()
  [void]$active.Add([pscustomobject]@{ PS = $ps; Handle = $h })

  # abgeschlossene Verbindungen aufraeumen (kein Speicherleck)
  if ($active.Count -gt 8) {
    for ($i = $active.Count - 1; $i -ge 0; $i--) {
      if ($active[$i].Handle.IsCompleted) {
        try { $active[$i].PS.EndInvoke($active[$i].Handle) } catch {}
        try { $active[$i].PS.Dispose() } catch {}
        $active.RemoveAt($i)
      }
    }
  }
}
