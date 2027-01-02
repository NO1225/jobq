# Read Core Temp's shared memory and Windows page-file usage for the worker.
param([Parameter(Mandatory)][string]$FilePath)
function Read-CpuTemp {
  try { $m = [IO.MemoryMappedFiles.MemoryMappedFile]::OpenExisting('CoreTempMappingObjectEx', [IO.MemoryMappedFiles.MemoryMappedFileRights]::Read) } catch { return $null }
  try {
    # CORE_TEMP_SHARED_DATA_EX: uiTjMax[0] @1024, uiCoreCnt @1536, uiCPUCnt @1540, fTemp[] @1544,
    # ucFahrenheit @2684, ucDeltaToTjMax @2685.
    $a = $m.CreateViewAccessor(0, 2688, [IO.MemoryMappedFiles.MemoryMappedFileAccess]::Read)
    $n = [math]::Min(256, $a.ReadUInt32(1536) * [math]::Max(1, $a.ReadUInt32(1540)))
    $tj = $a.ReadUInt32(1024); $fahr = $a.ReadByte(2684); $delta = $a.ReadByte(2685)
    $max = $null
    for ($i = 0; $i -lt $n; $i++) {
      $t = $a.ReadSingle(1544 + 4 * $i)
      if ($delta) { $t = $tj - $t }
      if ($null -eq $max -or $t -gt $max) { $max = $t }
    }
    $a.Dispose()
    if ($null -eq $max) { return $null }
    if ($fahr) { $max = ($max - 32) * 5 / 9 }
    return [int][math]::Round($max)
  } finally { $m.Dispose() }
}

[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($FilePath)) | Out-Null
while ($true) {
  $t = try { Read-CpuTemp } catch { $null }
  $swap = try {
    $files = Get-CimInstance Win32_PageFileUsage -ErrorAction Stop
    [int](($files | Measure-Object CurrentUsage -Sum).Sum)
  } catch { $null }
  $at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $json = @{at=$at; cpu_temp=$t; swapMB=$swap} | ConvertTo-Json -Compress
  try {
    [IO.File]::WriteAllText("$FilePath.tmp", $json)
    if ([IO.File]::Exists($FilePath)) { [IO.File]::Replace("$FilePath.tmp", $FilePath, [NullString]::Value) }
    else { [IO.File]::Move("$FilePath.tmp", $FilePath) }
  } catch { Write-Warning $_ }
  Start-Sleep 30
}
