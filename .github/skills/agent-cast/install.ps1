# Builds bin\agent-cast.exe if it is missing, then runs its installer. Windows PowerShell 5.1 or pwsh.
# To rebuild after the source changed, delete bin\ first.
# No global 'Stop': 5.1 would turn cargo's progress on stderr into a failure when it is redirected.
$program = Join-Path $PSScriptRoot 'bin\agent-cast.exe'
if (-not (Test-Path -LiteralPath $program -PathType Leaf)) {
    if (-not (Get-Command cargo -CommandType Application -ErrorAction SilentlyContinue)) {
        [Console]::Error.WriteLine("ERROR: $program is missing and cargo was not found. Install Rust from https://rustup.rs, or download the ready package from the repo's CI run on main.")
        exit 1
    }
    # Puts the program in bin\ wherever the user's cargo settings make it build.
    cargo install --path (Join-Path $PSScriptRoot 'rust') --root $PSScriptRoot --locked --no-track
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
# A program that cannot start sets no exit code, so without the catch the script would exit 0.
try {
    & $program install
} catch {
    [Console]::Error.WriteLine("ERROR: cannot run ${program}: $_")
    exit 1
}
exit $LASTEXITCODE
