# M2 上限探针(Windows PowerShell):单滤镜图可承受的输入数。
# 用法:powershell -ExecutionPolicy Bypass -File probe.ps1 [ffmpeg 路径]
param([string]$Ff = "ffmpeg")

$dir = Join-Path $env:TEMP ("mircut-probe-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $dir | Out-Null
& $Ff -y -v error -f lavfi -i "testsrc=duration=2:size=320x240:rate=30" -c:v libx264 -preset ultrafast "$dir\src.mp4"

foreach ($n in 256, 512, 768, 1024, 1536, 2048) {
  $ins = @()
  $fc = ""
  $cat = ""
  for ($i = 0; $i -lt $n; $i++) {
    $ins += @("-ss", "1", "-i", "$dir\src.mp4")
    $fc += "[$i`:v]trim=start=0:duration=1,setpts=PTS-STARTPTS[v$i];"
    $cat += "[v$i]"
  }
  $fc += "$cat concat=n=$n`:v=1:a=0,fps=30[v]".Replace(" ", "")
  & $Ff -y -v error @ins -filter_complex $fc -map "[v]" -frames:v 1 "$dir\out.mp4" 2> "$dir\err"
  if ($LASTEXITCODE -eq 0) {
    Write-Host "N=$n OK"
  } else {
    $reason = (Get-Content "$dir\err" -TotalCount 1)
    Write-Host "N=$n FAIL: $reason"
    break
  }
}
Remove-Item -Recurse -Force $dir
