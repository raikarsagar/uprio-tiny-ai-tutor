#!/usr/bin/env bash
# Downloads the MediaPipe .task models used for gestures into models/ (git-ignored).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p models
base=https://storage.googleapis.com/mediapipe-models
fetch() { [ -s "models/$1" ] && echo "have $1" || curl -fL --progress-bar -o "models/$1" "$2"; }
fetch face_landmarker.task "$base/face_landmarker/face_landmarker/float16/1/face_landmarker.task"
fetch pose_landmarker_lite.task "$base/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task"
ls -l models/*.task
