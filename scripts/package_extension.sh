#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Ele-in Chrome Extension Production Packaging Script
# Generates a Google Chrome Web Store compliant .zip distribution bundle.
# ==============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXTENSION_DIR="$ROOT_DIR/extension"
DIST_DIR="$ROOT_DIR/dist/extension"
MANIFEST="$EXTENSION_DIR/manifest.json"

echo "=== Packaging Ele-in Chrome Extension for Production ==="

# 1. Paranoia Check: Manifest validity
if [ ! -f "$MANIFEST" ]; then
  echo "[-] ERROR: manifest.json not found in $EXTENSION_DIR" >&2
  exit 1
fi

python3 -c "import json; json.load(open('$MANIFEST'))" || {
  echo "[-] ERROR: manifest.json is invalid JSON" >&2
  exit 1
}

VERSION=$(python3 -c "import json; print(json.load(open('$MANIFEST')).get('version', '0.0.0'))")
echo "[+] Validated manifest.json (v$VERSION)"

# 2. Paranoia Check: Required icons
for size in 16 32 48 128; do
  ICON_FILE="$EXTENSION_DIR/icons/icon-$size.png"
  if [ ! -f "$ICON_FILE" ]; then
    echo "[-] ERROR: Missing icon-$size.png in $EXTENSION_DIR/icons" >&2
    exit 1
  fi
done
echo "[+] All required icon assets verified (16, 32, 48, 128)"

# 3. Paranoia Check: Disallow broad wildcard permissions
if grep -q '"https://\*/\*"' "$MANIFEST"; then
  echo "[-] ERROR: Broad wildcard https://*/* detected in manifest.json. Google Web Store will reject this." >&2
  exit 1
fi
echo "[+] Host permissions verified against Chrome Web Store least-privilege standards"

# 4. Prepare Staging Directory
rm -rf "$DIST_DIR"
mkdir -p "$DIST_DIR"

# Copy verified files
cp "$EXTENSION_DIR/manifest.json" "$DIST_DIR/"
cp "$EXTENSION_DIR/background.js" "$DIST_DIR/"
cp "$EXTENSION_DIR/content-bridge.js" "$DIST_DIR/"
cp "$EXTENSION_DIR/popup.html" "$DIST_DIR/"
cp "$EXTENSION_DIR/popup.js" "$DIST_DIR/"
cp -r "$EXTENSION_DIR/icons" "$DIST_DIR/"

# Strip localhost / loopback dev origins from the packaged Chrome Web Store staging copy
python3 - <<PY
import json, pathlib, re
dist_dir = pathlib.Path("$DIST_DIR")
manifest_path = dist_dir / "manifest.json"
m = json.loads(manifest_path.read_text(encoding="utf-8"))
for key in ("content_scripts",):
    for item in m.get(key, []):
        if "matches" in item:
            item["matches"] = [u for u in item["matches"] if "localhost" not in u and "127.0.0.1" not in u]
if "externally_connectable" in m and "matches" in m["externally_connectable"]:
    m["externally_connectable"]["matches"] = [
        u for u in m["externally_connectable"]["matches"]
        if "localhost" not in u and "127.0.0.1" not in u
    ]
manifest_path.write_text(json.dumps(m, indent=2) + "\n", encoding="utf-8")

for fname in ("background.js", "content-bridge.js", "popup.js"):
    p = dist_dir / fname
    lines = p.read_text(encoding="utf-8").splitlines(keepends=True)
    cleaned = [ln for ln in lines if not re.search(r"http://(?:localhost|127\.0\.0\.1):", ln)]
    p.write_text("".join(cleaned), encoding="utf-8")
PY

# 5. Create Distribution Zip
ZIP_NAME="ele-in-chrome-extension-v${VERSION}.zip"
ZIP_PATH="$ROOT_DIR/dist/$ZIP_NAME"
rm -f "$ZIP_PATH"

(cd "$DIST_DIR" && zip -q -r "$ZIP_PATH" ./*)

FILE_SIZE=$(du -h "$ZIP_PATH" | cut -f1)
SHA256=$(shasum -a 256 "$ZIP_PATH" | cut -d ' ' -f 1)

echo "=========================================================="
echo "[+] PRODUCTION PACKAGE BUILT SUCCESSFULLY!"
echo "    Archive:  dist/$ZIP_NAME"
echo "    Size:     $FILE_SIZE"
echo "    SHA-256:  $SHA256"
echo "=========================================================="
