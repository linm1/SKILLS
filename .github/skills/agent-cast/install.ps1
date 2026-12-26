# Builds bin\agent-cast.exe if it is missing, then runs its installer. Windows PowerShell 5.1 or pwsh.
# To rebuild after the source changed, delete bin\ first.
# No global 'Stop': 5.1 would turn cargo's progress on stderr into a failure when it is redirected.
$bin = Join-Path $PSScriptRoot 'bin'
$program = Join-Path $bin 'agent-cast.exe'
if (-not (Test-Path -LiteralPath $program -PathType Leaf)) {
    if (-not (Get-Command cargo -CommandType Application -ErrorAction SilentlyContinue)) {
        [Console]::Error.WriteLine("ERROR: $program is missing and cargo was not found. Install Rust from https://rustup.rs, or download the ready package from the repo's CI run on main.")
        exit 1
    }
    # From rust\, so that .cargo\config.toml applies and a relative CARGO_TARGET_DIR means the same here.
    Push-Location -LiteralPath (Join-Path $PSScriptRoot 'rust') -ErrorAction Stop
    try {
        cargo build --release --locked
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        $target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { 'target' }
        [void][IO.Directory]::CreateDirectory($bin)
        # Copy, then rename: a cut-off copy must not pass for the program next time.
        Copy-Item -LiteralPath (Join-Path $target 'release\agent-cast.exe') -Destination "$program.tmp" -ErrorAction Stop
        Move-Item -LiteralPath "$program.tmp" -Destination $program -ErrorAction Stop
    } catch {
        [Console]::Error.WriteLine("ERROR: $_")
        exit 1
    } finally {
        Pop-Location
    }
}
# A program that cannot start sets no exit code, so without the catch the script would exit 0.
try {
    & $program install
} catch {
    [Console]::Error.WriteLine("ERROR: cannot run ${program}: $_")
    exit 1
}
exit $LASTEXITCODE
