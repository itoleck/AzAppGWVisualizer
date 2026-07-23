#!/bin/sh
# Start the Azure WAF & Application Gateway Visualizer from the repo directory.
cd "$(dirname "$0")"

# Create the .venv virtual environment if it doesn't exist yet.
if [ ! -x ".venv/bin/python" ]; then
    python3 -m venv .venv
fi

# Install requirements into the virtual environment.
.venv/bin/python -m pip install -r requirements.txt

# Run the Flask app with the virtual environment's Python.
.venv/bin/python app.py
