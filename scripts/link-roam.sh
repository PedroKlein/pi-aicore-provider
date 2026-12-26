#!/usr/bin/env bash
# Links the newest Pi Roam runtime the desktop app installed into node_modules, for roam/'s type check and tests: Pi
# Roam itself, and the packages it brings (React's types, Elanor) that npm didn't install here. Links, not an npm
# install: inside this repository, Pi Roam's own files would count as part of the plugin's root and its test server
# would refuse the plugin's imports of the API. Run after `npm install` and after a Pi update.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
base="${PI_RUNTIME_ROOT:-$HOME/Library/Application Support/Pi/runtime}"
runtime="$(ls -td "$base"/*/ 2>/dev/null | head -1)"
[ -n "$runtime" ] || { echo "no Pi Roam runtime under $base" >&2; exit 1; }
modules="${runtime%/}/pi-roam/node_modules"
cd "$root/node_modules"
rm -rf @earendil-works/pi-roam
for entry in "$modules"/*; do
	name=$(basename "$entry")
	if [[ $name == @* ]]; then
		mkdir -p "$name"
		for scoped in "$entry"/*; do
			[ -e "$name/$(basename "$scoped")" ] || ln -s "$scoped" "$name/$(basename "$scoped")"
		done
	else
		[ -e "$name" ] || ln -s "$entry" "$name"
	fi
done
echo "linked ${runtime%/}"
