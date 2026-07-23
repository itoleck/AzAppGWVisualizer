import os
import subprocess
import sys

APP_DIR = os.path.dirname(os.path.abspath(__file__))
VENV_DIR = os.path.join(APP_DIR, ".venv")

if os.name == "nt":
    VENV_PYTHON = os.path.join(VENV_DIR, "Scripts", "python.exe")
else:
    VENV_PYTHON = os.path.join(VENV_DIR, "bin", "python")

# Create the .venv virtual environment if it doesn't exist yet.
if not os.path.exists(VENV_PYTHON):
    subprocess.check_call([sys.executable, "-m", "venv", VENV_DIR])

# Install requirements into the virtual environment.
subprocess.check_call([
    VENV_PYTHON, "-m", "pip", "install", "-r",
    os.path.join(APP_DIR, "requirements.txt"),
])

# Run the Flask app with the virtual environment's Python.
subprocess.check_call([VENV_PYTHON, os.path.join(APP_DIR, "app.py")])
