# the async-migration WIP parking lot

These patch files are the PARKED async-migration re-leaks moved out of the
DEPLOYED dots checkout (`dots/opencode/.local/share/opencode-engage`) on
2026-12-22 — exported with `git stash show -p` and then cleared from that
checkout's stash list (the deployment must stay clean; the WIP travels with
this dev repo instead).

They are stored as patches ONLY — nothing here is applied. Pop each one as a
REVIEWABLE COMMIT on a wip branch (never directly onto main, never into the
deployed tree).

- `leek1.patch` — stash@{0}: async-migration re-leak #4 (adoptPrompt hunk, repaired stray quote 15:07) — continuation in personal repo
- `leek2.patch` — stash@{1}: async-migration re-leak #3 (adoptPrompt 15:05)
- `leek3.patch` — stash@{2}: async-migration re-leak #2 (tag.ts 15:04) — continuation belongs in personal/opencode-engage per the B-004 doctrine
- `leek4.patch` — stash@{3}: WIP async-migration re-leak 15:00 (before [B-009] restore to fb4f134)
- `leek5.patch` — stash@{4}: WIP before restoring fb4f134 (2026-12-22 async-migration incomplete, plugin load break) — the large one (~2.2k diff lines); NOTE: only four entries were expected by the migration ticket (0..3); the fifth existed in the stash list, parked alongside rather than orphaned.

Apply against a base at or before 3dc33db (v0.2.1-beta.2 is the current main);
expect context conflicts after b473f41 only if these touch src/ files the
dependency refresh did not touch (it touched only package.json + bun.lock).
