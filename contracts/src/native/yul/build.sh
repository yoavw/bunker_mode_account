#!/usr/bin/env bash
# Compiles the Yul helper with the pinned solc (0.8.28) in strict-assembly mode and records the creation code and its hash.
set -euo pipefail
cd "$(dirname "$0")"
SOLC="${SOLC:-$HOME/.local/share/svm/0.8.28/solc-0.8.28}"
"$SOLC" --version | tail -1
"$SOLC" --strict-assembly --optimize --bin FrameHelper.yul | tail -1 | tr -d '\n' > FrameHelper.bin
echo "creation code: $(wc -c < FrameHelper.bin | awk '{print $1/2}') bytes"
