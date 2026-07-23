import json
import os
from datetime import datetime

from flask import Flask, jsonify, render_template, request

from graph_builder import build_graph

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 64 * 1024 * 1024  # 64 MB uploads


def _sample_files():
    if not os.path.isdir(DATA_DIR):
        return []
    return sorted(
        f for f in os.listdir(DATA_DIR) if f.lower().endswith(".json")
    )


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/samples")
def samples():
    return jsonify({"files": _sample_files()})


@app.route("/api/sample/<path:name>")
def sample(name):
    # Only serve files that are actually in the data directory listing,
    # which also rules out any path traversal.
    if name not in _sample_files():
        return jsonify({"error": f"Unknown sample file: {name}"}), 404
    full_path = os.path.join(DATA_DIR, name)
    with open(full_path, encoding="utf-8-sig") as fh:
        try:
            data = json.load(fh)
        except ValueError as exc:
            return jsonify({"error": f"Could not parse {name}: {exc}"}), 400
    graph = build_graph(data, name)
    # local-time ISO string of the file's last-modified timestamp
    graph["modified"] = (
        datetime.fromtimestamp(os.path.getmtime(full_path)).astimezone().isoformat()
    )
    return jsonify(graph)


@app.route("/api/upload", methods=["POST"])
def upload():
    file = request.files.get("file")
    if file is None or not file.filename:
        return jsonify({"error": "No file selected."}), 400
    if not file.filename.lower().endswith(".json"):
        return jsonify({"error": "Only .json files are supported."}), 400
    try:
        data = json.loads(file.read().decode("utf-8-sig"))
    except (UnicodeDecodeError, ValueError) as exc:
        return jsonify({"error": f"Could not parse JSON: {exc}"}), 400
    return jsonify(build_graph(data, os.path.basename(file.filename)))


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5999, debug=True)