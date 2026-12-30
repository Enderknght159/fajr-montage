# Export presets

## default.epr

| | |
|---|---|
| File | `library/presets/default.epr` |
| Source name | `01 - Match Source - High bitrate.epr` |
| Source folder | `C:\Program Files\Adobe\Adobe Premiere Pro 2022\MediaIO\systempresets\4E49434B_48323634\` (H.264 system presets of the installed Premiere Pro 2022) |
| Size | 80,131 bytes (format: Adobe `.epr` XML preset) |
| Copied by | `python tools/build-templates.py` (byte-for-byte copy) |

`01 - Match Source - High bitrate.epr` is the H.264 encoder preset Premiere ships
for "Match Source - High bitrate": it keeps the sequence's frame size and frame
rate (the template sequences are 1920x1080 at 30 fps) and encodes at the high
bitrate tier. It is the preset the Fajr Montage export step hands to Premiere
for the final render of a lesson sequence.

### How it is bundled

`tools/build-templates.py` tries these sources, in order, and stops at the
first one that exists and is at least 20 KB:

1. `...\4E49434B_48323634\01 - Match Source - High bitrate.epr` (used)
2. `...\4E49434B_48323634\00 - Match Source - High bitrate.epr`
3. `...\4E49434B_48323634\YouTube 1080p HD.epr`

The copy is taken from the local Premiere installation on the build machine; it
is not downloaded. Re-run the build script after installing or updating
Premiere to refresh the bundled copy.

### Notes

- Do not hand-edit `default.epr`: the build overwrites it on every run.
- `node tools/test-templates.mjs` checks that the file exists, is at least
  20 KB and still has a Premiere `.epr` header (XML or MZ).
- No preset has been applied to a live export yet (the Premiere MCP bridge was
  unavailable during this build); see `docs/TEMPLATES.md`.
