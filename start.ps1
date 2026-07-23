$ErrorActionPreference = 'Stop'

# Start the Azure WAF & Application Gateway Visualizer from the repo directory.
Set-Location -Path $PSScriptRoot

$venvDir    = Join-Path $PSScriptRoot ".venv"
$venvPython = Join-Path $venvDir "Scripts\python.exe"

# The venv's python.exe is only a stub that launches the base interpreter
# recorded in .venv\pyvenv.cfg. If the venv was copied from another machine
# (or the base Python was uninstalled), the stub exists but fails with
# "did not find executable at ...". So don't just Test-Path it - actually
# run it, and recreate the venv when it is missing or broken.
$venvOk = $false
if (Test-Path $venvPython) {
    & $venvPython --version | Out-Null
    $venvOk = ($LASTEXITCODE -eq 0)
}

if (-not $venvOk) {
    if (Test-Path $venvDir) {
        Write-Output "Existing .venv is broken (base interpreter not found). Recreating it."
        Remove-Item -Recurse -Force $venvDir
    }
    else {
        Write-Output "Creating the .venv virtual environment."
    }
    python -m venv .venv
    if (-not (Test-Path $venvPython)) {
        throw "Failed to create the virtual environment. Is Python installed and on PATH?"
    }
}

# Install requirements into the virtual environment.
& $venvPython -m pip install -r requirements.txt

# Run the Flask app with the virtual environment's Python.
& $venvPython app.py
