#!/bin/bash
cd "$(dirname "$0")"
APP="$PWD/Remux.app"
BUILT="$PWD/src-tauri/target/release/bundle/macos/Remux.app"
if [ -d "$APP" ]; then
  open "$APP"
  exit 0
fi
if [ -d "$BUILT" ]; then
  open "$BUILT"
  exit 0
fi
if command -v cargo >/dev/null 2>&1 && [ -f src-tauri/Cargo.toml ]; then
  cd src-tauri && exec cargo tauri dev
fi
NODE="$(command -v node || true)"
if [ -z "$NODE" ]; then
  osascript -e 'display alert "Remux needs the app build or Node.js" message "Run npm run app:build, or install Node."'
  exit 1
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
  osascript -e 'display alert "Remux needs FFmpeg" message "Install it with: brew install ffmpeg"'
  exit 1
fi
exec "$NODE" server.js
