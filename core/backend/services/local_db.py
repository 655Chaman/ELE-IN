import os
import json
import uuid
from typing import List, Dict, Any

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../../local_db")
os.makedirs(DATA_DIR, exist_ok=True)

def _safe_path(filename: str) -> str:
    if not filename or not isinstance(filename, str) or "\x00" in filename:
        raise ValueError("Invalid local_db filename")
    base = os.path.realpath(DATA_DIR)
    target = os.path.realpath(os.path.join(base, filename))
    if os.path.commonpath([base, target]) != base or target == base:
        raise ValueError(f"Path traversal rejected for local_db filename: {filename}")
    return target


def load_json(filename: str, default: Any) -> Any:
    path = _safe_path(filename)
    if os.path.exists(path):
        with open(path, "r") as f:
            try:
                return json.load(f)
            except:
                pass
    return default

def save_json(filename: str, data: Any):
    path = _safe_path(filename)
    with open(path, "w") as f:
        json.dump(data, f, indent=2)

