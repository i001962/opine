#!/bin/bash
# Pull latest, build for the simulator, and launch it — one command.
# Run on a Mac with Xcode 27 or later, from this repo's ios/ directory:
#   bash scripts/sim.sh
# (bash works even on a fresh clone where the script is not executable yet.)
#
# Adapted from Final Whistle's scripts/sim.sh. Differences: the project
# lives in ios/ (not the repo root), the app is Opine (bundle app.opine),
# and there is no Secrets.swift step — Opine iOS v1 needs no keys.
#
# This removes the three manual steps after a pull:
#   1. Resetting the project — Xcode rewrites project.pbxproj locally
#      (reordering sections), which used to abort `git pull`. If the
#      local diff has no signing changes, this script discards it and
#      pulls. If it DOES contain a DEVELOPMENT_TEAM / CODE_SIGN change,
#      it stashes the file, pulls, and pops the stash back.
#      project.pbxproj is NEVER merged: when the stash pop conflicts
#      (it does whenever the remote pbxproj changed the same regions,
#      i.e. every new-file commit), the script heals it itself — abort
#      the merge, drop the leftover stash, take the remote pbxproj.
#      The same stash also covers scripts/sim.sh itself: the Mac's
#      copy is usually mode-only (the executable bit, from the zip),
#      which used to block the pull whenever the script changed
#      remotely. The cost is the team selection, which lives in the discarded
#      copy; re-select it once in Xcode for phone builds. The same
#      heal runs at startup for a conflict an earlier run left behind.
#   2. Adding the team — not needed for the simulator at all. Simulator
#      builds run with signing off (CODE_SIGNING_ALLOWED=NO), so there
#      is no "requires a development team" step. The team only matters
#      for a real phone; that is Xcode GUI, not this script.
#   3. Building and launching by hand — this script picks a simulator
#      (the booted one, else the newest available iPhone), downloads
#      the iOS runtime first if it is missing, builds, installs, and
#      launches the app.
set -euo pipefail
cd "$(dirname "$0")/.."
APP=Opine
BUNDLE=app.opine
PBXPROJ=Opine.xcodeproj/project.pbxproj
OUT=DerivedData.noindex
LOG=$OUT/sim.log; mkdir -p "$OUT"
# Fresh log every run: the build appends below, so without this the
# failure report greps errors from earlier builds too — a fixed
# error would keep showing up forever (that is how the Expiry
# errors from the pre-fix build reappeared on 2026-12-04).
: > "$LOG"
fail() { grep -E 'error:|ERROR:|FailureReason' "$LOG" | sort -u | head -20 || true; echo "$1 failed. Log: $LOG" >&2; exit 1; }

# 1. Pull, handling Xcode's local rewrite of project.pbxproj.
#
# Heal a conflicted project.pbxproj by taking the remote version.
# Only ever called for that one file: any other unmerged file stops
# the script instead. The team selection is lost with the discarded
# copy — the note says so, and the simulator does not need it.
heal_pbxproj_conflict() {
  # A plain `git pull` conflict leaves MERGE_HEAD, so abort that too;
  # a `git stash pop` conflict does NOT (modern git leaves unmerged
  # index entries with no merge state), so the abort is skipped there
  # and the line below does the resolving. Plain `git checkout --`
  # refuses an unmerged path; `git checkout HEAD --` takes HEAD's
  # version and clears the unmerged stages.
  if git rev-parse -q --verify MERGE_HEAD >/dev/null; then
    git merge --abort
  fi
  if [ -n "$(git stash list)" ] \
     && [ -z "$(git stash show --name-only 'stash@{0}' | grep -v -e "^ios/$PBXPROJ$" -e '^ios/scripts/sim.sh$')" ]; then
    git stash drop
  fi
  git checkout HEAD -- "ios/$PBXPROJ"
  echo "project.pbxproj was conflicted; took the remote version. If you build for a real phone, re-select your team once in Xcode (Signing & Capabilities) — the simulator does not need it." >&2
}

# Git commands run from the repo root (one level above ios/).
cd ..
if git ls-files -u | grep -q .; then
  if [ -z "$(git ls-files -u | awk '{print $4}' | sort -u | grep -v "^ios/$PBXPROJ$")" ]; then
    echo "Found a leftover project.pbxproj conflict; healing it."
    heal_pbxproj_conflict
  else
    echo "Unmerged files other than project.pbxproj; resolve them, then re-run." >&2
    git ls-files -u | awk '{print $4}' | sort -u >&2
    exit 1
  fi
fi

STASH_PATHS=()
if ! git diff --quiet -- "ios/$PBXPROJ"; then
  if git diff -- "ios/$PBXPROJ" | grep -qE 'DEVELOPMENT_TEAM|CODE_SIGN'; then
    echo "project.pbxproj has local signing changes; stashing them for the pull."
    STASH_PATHS+=("ios/$PBXPROJ")
  else
    echo "Discarding Xcode's local reorder of project.pbxproj."
    git checkout -- "ios/$PBXPROJ"
  fi
fi
# The script itself: the Mac's copy is usually mode-only (the executable
# bit, from the zip), but a remote change to the script still blocks
# the pull — that is what stopped the 2026-12-04 run after the log
# fix landed. Stash it with the project file; one stash, one pop.
if ! git diff --quiet -- "ios/scripts/sim.sh"; then
  echo "scripts/sim.sh has local changes (usually just the executable bit); stashing them for the pull."
  STASH_PATHS+=("ios/scripts/sim.sh")
fi
STASHED=""
if [ "${#STASH_PATHS[@]}" -gt 0 ]; then
  git stash push -- "${STASH_PATHS[@]}"
  STASHED=1
fi
# Pull the branch you are on; ios_fun until the fork's default changes.
BRANCH=$(git branch --show-current)
git pull --ff-only origin "$BRANCH" || { echo "git pull failed (local changes elsewhere?). Resolve them, then re-run." >&2; exit 1; }
if [ -n "$STASHED" ]; then
  if ! git stash pop; then
    echo "Stash pop conflicted; healing it the same way (remote pbxproj wins)." >&2
    heal_pbxproj_conflict
  fi
fi
echo "Pulled $(git rev-parse --short HEAD)."
cd ios

# 2. Make sure an iOS simulator runtime exists.
if ! xcrun simctl list runtimes 2>/dev/null | grep -qi 'iOS.*available'; then
  echo "No iOS simulator runtime found; downloading it (this takes a while)..."
  xcodebuild -downloadPlatform iOS
fi

# 3. Pick a simulator: the booted iPhone if there is one, else the newest
# available iPhone. Boot it and show the Simulator app.
DEVICE=$(xcrun simctl list devices --json | python3 -c '
import json, sys
cands = []
for runtime, devs in json.load(sys.stdin)["devices"].items():
    for d in devs:
        if d.get("isAvailable") and "iPhone" in d.get("name", ""):
            cands.append((runtime, d))
if not cands:
    sys.exit(1)
booted = [c for c in cands if c[1].get("state") == "Booted"]
pool = booted if booted else cands
# Newest runtime first, then iPhone 17, then any iPhone.
pool.sort(key=lambda c: (c[0], "17" in c[1]["name"]), reverse=True)
print(pool[0][1]["udid"])
' 2>/dev/null) || { echo "No available iPhone simulator found." >&2; exit 1; }
DEVICE_NAME=$(xcrun simctl list devices --json | python3 -c "
import json, sys
for devs in json.load(sys.stdin)['devices'].values():
    for d in devs:
        if d['udid'] == '$DEVICE':
            print(d['name']); sys.exit()
")
xcrun simctl boot "$DEVICE" 2>/dev/null || true
# Open the Simulator window. `open -b` finds Simulator.app by bundle
# ID whatever Xcode's install path is — the path guesses and the
# Spotlight lookup both missed on this Mac, so that is the primary
# route now, with the path search as the fallback. The GUI open only
# shows the window — the boot/install/launch below work without it —
# so never let it abort the run; if nothing is found, say exactly
# what was tried.
if ! open -b com.apple.iphonesimulator 2>/dev/null; then
    SIM_APP=""
    for cand in \
        "$(xcode-select -p 2>/dev/null)/Applications/Simulator.app" \
        /Applications/Xcode.app/Contents/Developer/Applications/Simulator.app \
        "$HOME/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app" \
        /Applications/Xcode-beta.app/Contents/Developer/Applications/Simulator.app; do
        if [[ -d "$cand" ]]; then SIM_APP="$cand"; break; fi
    done
    if [[ -z "$SIM_APP" ]]; then
        SIM_APP=$(mdfind "kMDItemCFBundleIdentifier == 'com.apple.iphonesimulator'" 2>/dev/null | head -n 1)
    fi
    if [[ -n "$SIM_APP" ]]; then
        open "$SIM_APP" || echo "Warning: could not open $SIM_APP." >&2
    elif open -a Simulator 2>/dev/null; then
        : # Opened by name; Launch Services found it.
    else
        echo "Warning: Simulator.app not found (xcode-select: $(xcode-select -p 2>/dev/null)). The build/install/launch below still run; open Simulator from Xcode's Open Developer Tool menu to see the app." >&2
    fi
fi
echo "Simulator: $DEVICE_NAME ($DEVICE)"

# 4. Build for the simulator, signing off (no team needed).
xcodebuild -scheme "$APP" -destination "platform=iOS Simulator,id=$DEVICE" \
  -derivedDataPath "$OUT" build CODE_SIGNING_ALLOWED=NO >>"$LOG" 2>&1 || fail Build

# 5. Install over the old copy and launch. Terminate first: if the
# app is already running, `simctl launch` just foregrounds the old
# process instead of starting the new build, so a re-run would keep
# showing the previous version — that is how a fixed build can look
# unfixed. Terminating only stops the process; it does not touch the
# app's data.
xcrun simctl terminate "$DEVICE" "$BUNDLE" 2>/dev/null || true
xcrun simctl install "$DEVICE" \
  "$OUT/Build/Products/Debug-iphonesimulator/$APP.app" >>"$LOG" 2>&1 || fail Install
PID=$(xcrun simctl launch "$DEVICE" "$BUNDLE" 2>>"$LOG") || fail Launch
echo "$APP is running on $DEVICE_NAME (pid ${PID##*: })."
echo "Built from $(git rev-parse --short HEAD). If what you see does not match this build, the Simulator window is on another device — pick $DEVICE_NAME in the Device menu."
