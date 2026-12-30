#!/usr/bin/env bash
# Prove the way against ads joined to the video end to end on this host: the packaged rules and the
# Rust module read a streaming response, and the bundle of the APK, in a real browser, passes over
# the ads that response declares. Needs the release archive and the bundle.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
crate="$root/engine/content-filter"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
bash "$root/tooling/check-content-filter-module.sh" c++ nm \
  "$crate/target/release/libvireoplay_content_filter.a" "$work" x86_64 1 -pthread
c++ -std=c++17 -O2 -Wall -Wextra -Werror -I"$crate/include" "$crate/tests/stream_reader_host.cc" \
  -L"$work" -lvireoplay_content_filter -Wl,-rpath,"$work" -pthread -o "$work/stream-reader"
node "$root/tests/browser/run-sessions.mjs" --only embedded --stream-reader "$work/stream-reader"
