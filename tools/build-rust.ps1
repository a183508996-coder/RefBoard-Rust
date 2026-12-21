$ErrorActionPreference = 'Stop'
$source = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$cargo = Get-Command cargo -ErrorAction SilentlyContinue
if ($cargo) {
    $cargoPath = $cargo.Source
} else {
    $cargoPath = Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'
}
$oldFlags = [Environment]::GetEnvironmentVariable('CARGO_ENCODED_RUSTFLAGS')
$oldTarget = [Environment]::GetEnvironmentVariable('CARGO_TARGET_DIR')
$toolCache = [Environment]::GetEnvironmentVariable('CARGO_HOME')
if (-not $toolCache) { $toolCache = Join-Path $env:USERPROFILE '.cargo' }
$map = @(
    "--remap-path-prefix=$source=R:\refboard"
    "--remap-path-prefix=$($source.Replace('\','/'))=R:\refboard"
    "--remap-path-prefix=$env:USERPROFILE=R:\profile"
    "--remap-path-prefix=$toolCache=R:\cargo"
)
$env:CARGO_ENCODED_RUSTFLAGS = $map -join [char]31
$env:CARGO_TARGET_DIR = Join-Path $source 'target\publish'
Push-Location -LiteralPath $source
try {
    & $cargoPath build --release --locked
    if ($LASTEXITCODE -ne 0) { throw 'Rust release build failed.' }
    Write-Output (Join-Path $env:CARGO_TARGET_DIR 'release\refboard.exe')
} finally {
    Pop-Location
    [Environment]::SetEnvironmentVariable('CARGO_ENCODED_RUSTFLAGS', $oldFlags)
    [Environment]::SetEnvironmentVariable('CARGO_TARGET_DIR', $oldTarget)
}
