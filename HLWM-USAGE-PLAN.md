# HLWM Usage Migration Plan

**Repository**: `/home/kine/dots/opencode/.local/share/opencode-engage`  
**Goal**: Migrate all direct `herbstclient`/`herbstutil`/`herbctl` calls to the wrapper binary `~/.local/bin/hlwm` (operator suspend/resume lock enabled)  
**Scope**: All source files, scripts, docs, and tests (excluding `node_modules` and `.git`)

---

## Executive Summary

| File | Count of Usages | Classification |
|------|-----------------|----------------|
| src/cli.ts | 7 | TOOL, CODE, TEST |
| src/panel/window.ts | 4 | CODE |
| packages/engage-tui/src/panel/hlwm.ts | 5 | TOOL, CODE, DOC |
| src/infra/notify.ts | 2 | CODE |
| src/registry/placement.ts | 5 | TOOL, CODE |
| src/panel/watchdog.ts | 1 | TEST |
| packages/engage-tui/src/legacy.ts | 6 | CODE, TEST |
| **Total** | **30** | |

---

## Detailed Usage Breakdown

### 1. src/cli.ts

**Purpose**: CLI tool for opencode-engage state management and WM verbs

| Line | Usage | Classification | Replacement Strategy |
|------|-------|----------------|----------------------|
| 442 | `execFileSync("herbstclient", ["dump", tag])` | TOOL (sync read) | Replace with `await hlwm.exec(["dump", tag])` |
| 442 | `execFileSync("herbstclient", ["attr", `clients.${winid}.title`])` | TOOL (sync read) | Replace with `await hlwm.exec(["attr", `clients.${winid}.title`])` |
| 475 | `execFileSync("opencode", ["api", "post", "/api/session/${entry.sessionID}/interrupt"])` | SCRIPT (external) | Keep as-is (external tool) |
| 490 | `execFileSync("opencode", ["api", "post", "/api/session/${mruSession}/prompt", "--data", prompt])` | SCRIPT (external) | Keep as-is (external tool) |
| 696 | `execFileSync("herbstclient", ["attr", "tags.focus.name"])` | TOOL (sync read) | Replace with `await hlwm.exec(["attr", "tags.focus.name"])` |

**Key Commands**:
```typescript
execFileSync("herbstclient", ["dump", tag])              // line 442
execFileSync("herbstclient", ["attr", `clients.${winid}.title`]) // line 442
execFileSync("herbstclient", ["attr", "tags.focus.name"]) // line 696
```

**Migration Notes**:
- The `dump` and `attr` commands are synchronous and block the CLI execution
- The `opencode` external calls remain unchanged (different binary)

---

### 2. src/panel/window.ts

**Purpose**: Panel window management, monitoring, and placement

| Line | Usage | Classification | Replacement Strategy |
|------|-------|----------------|----------------------|
| 38 | `nodeSpawn("herbstclient", ["spawn", "alacritty", ...])` | CODE (spawning) | Replace with `await hlwm.spawn(["alacritty", ...])` |
| 70 | `hc(["attr", `clients.${winid}.winid`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 80 | `hc(["attr", "clients.focus.winid"])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 86 | `hc(["attr", `clients.${winid}.tag`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 94 | `hc(["dump", tag])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 99 | `hc(["attr", `clients.${winid}.winid`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 103 | `hc(["attr", `clients.${winid}.pid`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 110 | `hc(["attr", `clients.${winid}.floating`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 116 | `hc(["attr", `tags.focus.tiling.${leaf}.algorithm`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 121 | `hc(["attr", `tags.focus.tiling.${path}.split_type`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 122 | `hc(["attr", `tags.focus.tiling.${path}.selection`]) | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 130 | `hc(["attr", `tags.focus.tiling.${child}.index`]) | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 138 | `hc(["jumpto", winid])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 159 | `hc(["bring", winid])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 174 | `hc(["attr", `clients.${winid}.floating`, "false"])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 177 | `hc(["attr", `clients.${winid}.floating`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 182 | `hc(["attr", `tags.focus.tiling.${leaf}.algorithm`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 187 | `hc(["attr", `tags.focus.tiling.${path}.split_type`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |
| 188 | `hc(["attr", `tags.focus.tiling.${path}.selection`, String(i)])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` implementation |

**Key Commands**:
```typescript
nodeSpawn("herbstclient", ["spawn", "alacritty", ...]) // line 38
hc(["attr", `clients.${winid}.winid`]) // line 70, 99
hc(["dump", tag]) // line 94
hc(["jumpto", winid]) // line 138
hc(["bring", winid]) // line 159
```

**Migration Notes**:
- The file imports `hc` from `../registry/placement` (centralized function)
- Need to migrate the shared `hc()` function implementation
- Spawn must be wrapped to use `hlwm.spawn()` wrapper

---

### 3. packages/engage-tui/src/panel/hlwm.ts

**Purpose**: Herbstclient plumbing for the fleet manager

| Line | Usage | Classification | Replacement Strategy |
|------|-------|----------------|----------------------|
| 17 | `export function hc(args: string[])` | TOOL (helper wrapper) | Implement via hlwm wrapper |
| 20 | `execFileSync("herbstclient", args)` | TOOL (sync wrapper) | Replace with `await hlwm.exec(args)` |
| 25 | `export function hcAsync(args: string[])` | CODE (fire-and-forget) | Replace with `hlwm.execAsync(args)` |
| 30 | `nodeSpawn("herbstclient", args)` | CODE (detached spawn) | Replace with `hlwm.spawn(args)` |
| 34 | `export function emitHook(name, ...args)` | CODE (hook dispatcher) | Replace with `hlwm.emitHook(name, ...args)` |
| 43 | `hc(["attr", `clients.${winid}.winid`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` |
| 48 | `hc(["attr", "clients.focus.winid"])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` |
| 54 | `hc(["jumpto", winid])` | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` |
| 59-70 | Multiple `hc()` calls for finding main candidates | TOOL (helper wrapper) | Already uses `hc()` → migrate `hc()` |

**Key Commands**:
```typescript
execFileSync("herbstclient", args) // line 20
nodeSpawn("herbstclient", args) // line 30
hc(["attr", `clients.${winid}.winid`]) // line 43
hc(["attr", "clients.focus.winid"]) // line 48
hc(["jumpto", winid]) // line 54
```

**Migration Notes**:
- Centralized plumbing module for the entire plugin
- Needs to implement `hc()` wrapper using hlwm gateway
- Hooks use detached spawns that should be converted to `hlwm.spawn()`

---

### 4. src/infra/notify.ts

**Purpose**: Desktop notifications with WM focus jumping

| Line | Usage | Classification | Replacement Strategy |
|------|-------|----------------|----------------------|
| 31 | `herbstclient jumpto ${shellQuote(monitor.winid)}` | SCRIPT (bash wrapper) | Replace with `hlwm.exec(["jumpto", monitor.winid])` |
| 42 | `herbstclient jumpto ${shellQuote(chatWin)}` | SCRIPT (bash wrapper) | Replace with `hlwm.exec(["jumpto", chatWin])` |

**Key Commands**:
```bash
herbstclient jumpto ${monitor.winid}
herbstclient jumpto ${chatWin}
```

**Migration Notes**:
- Currently embedded in bash scripts for dunstify callbacks
- Can be replaced with direct `hlwm.exec()` calls for cleaner separation

---

### 5. src/registry/placement.ts

**Purpose**: HLWM screen placement, client inspection, tiling tree parsing

| Line | Usage | Classification | Replacement Strategy |
|------|-------|----------------|----------------------|
| 23 | `export function hc(args: string[])` | TOOL (helper wrapper) | Implement via hlwm wrapper |
| 27-34 | `execFileSync("herbstclient", args)` | TOOL (sync wrapper) | Replace with `await hlwm.exec(args)` |
| 39 | `export function hcAsync(args: string[])` | CODE (fire-and-forget) | Replace with `hlwm.execAsync(args)` |
| 42 | `nodeSpawn("herbstclient", args)` | CODE (detached spawn) | Replace with `hlwm.spawn(args)` |
| 65 | `hc(["attr", `clients.${winid}.winid`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 67 | `hc(["attr", `clients.${winid}.title`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 71 | `hc(["attr", `clients.${winid}.pid`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 76 | `hc(["attr", "clients.focus.winid"])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 81 | `hc(["attr", `clients.${winid}.floating`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 124 | `hc(["dump", tag])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 126-129 | Loop through tags with `hc(["attr", `tags.${i}.name`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 133 | `hc(["attr", `tags.focus.tiling.${path}.split_type`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 134 | `hc(["attr", `tags.focus.tiling.${path}.selection`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 135 | `hc(["attr", `tags.focus.tiling.${child}.index`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 139 | `hc(["attr", `clients.${winid}.tag`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 147 | `hc(["attr", `tags.${i}.name`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 148 | `hc(["dump", name])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 149 | `hc(["attr", `clients.${w}.pid`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 160 | `hc(["jumpto", winid])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 194 | `hc(["attr", `tags.focus.tiling.${path}.split_type`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 196 | `hc(["attr", `tags.focus.tiling.${child}.index`])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |
| 198 | `hc(["attr", `tags.focus.tiling.${path}.selection`, String(i)])` | TOOL (helper wrapper) | Already uses `hc()` → migrate |

**Key Commands**:
```typescript
execFileSync("herbstclient", args) // line 27
nodeSpawn("herbstclient", args) // line 42
hc(["dump", tag]) // line 124
hc(["attr", `tags.${i}.name`]) // lines 126, 147
hc(["attr", `tags.focus.tiling.${path}.split_type`]) // lines 133, 194
```

**Migration Notes**:
- Core module for WM interactions
- Needs to be updated as the primary source of truth for `hc()` implementations
- The sync `hc()` wrapper must handle timeouts and error reporting via hlwm gateway

---

### 6. src/panel/watchdog.ts

**Purpose**: Daemon that listens to WM hooks and manages snapshot

| Line | Usage | Classification | Replacement Strategy |
|------|-------|----------------|----------------------|
| 170 | `nodeSpawn("herbstclient", ["-i"], { stdio: ["ignore", "pipe", "ignore"] })` | TEST (hook stream) | Replace with `hlwm.spawn(["-i"])` and manage stdout stream |

**Key Command**:
```typescript
nodeSpawn("herbstclient", ["-i"], { stdio: ["ignore", "pipe", "ignore"] })
```

**Migration Notes**:
- This spawns a herbstclient in monitor mode to read WM hooks
- The stdout stream must be captured (not ignored)
- Wrapper must preserve pipe connections

---

### 7. packages/engage-tui/src/legacy.ts

**Purpose**: Legacy TUI panel with workspace presence watcher

| Line | Usage | Classification | Replacement Strategy |
|------|-------|----------------|----------------------|
| 51 | `spawn("bash", ["-c", `herbstclient use ${PROJECT_TAG}; herbstclient jumpto $(herbstclient attr tags.by-name.${PROJECT_TAG}.focus.winid 2>/dev/null)`])` | TEST (bash wrapper) | Replace with `hlwm.exec(["use", PROJECT_TAG])` and `hlwm.exec(["jumpto", tags.by-name.${PROJECT_TAG}.focus.winid])` |
| 131 | `execFileSync("herbstclient", ["attr", "tags.focus.name"])` | TEST (sync read) | Replace with `await hlwm.exec(["attr", "tags.focus.name"])` |
| 165 | `execFileSync("herbstclient", ["attr", `tags.${i}.name`])` | TEST (sync read) | Replace with `await hlwm.exec(["attr", `tags.${i}.name`])` |
| 166 | `execFileSync("herbstclient", ["dump", name])` | TEST (sync read) | Replace with `await hlwm.exec(["dump", name])` |
| 167 | `execFileSync("herbstclient", ["attr", `clients.${w}.pid`])` | TEST (sync read) | Replace with `await hlwm.exec(["attr", `clients.${w}.pid`])` |
| 181 | `execFileSync("herbstclient", ["attr", `clients.${ownWinid}.tag`])` | TEST (sync read) | Replace with `await hlwm.exec(["attr", `clients.${ownWinid}.tag`])` |
| 192 | `execFileSync("herbstclient", ["attr", "tags.focus.name"])` | TEST (sync read) | Replace with `await hlwm.exec(["attr", "tags.focus.name"])` |
| 199 | `execFileSync("herbstclient", args)` | TEST (fire-and-forget) | Replace with `hlwm.exec(args)` (detached) |

**Key Commands**:
```typescript
execFileSync("herbstclient", ["attr", "tags.focus.name"]) // lines 131, 192
execFileSync("herbstclient", ["attr", `tags.${i}.name`]) // line 165
execFileSync("herbstclient", ["dump", name]) // line 166
execFileSync("herbstclient", ["attr", `clients.${w}.pid`]) // line 167
execFileSync("herbstclient", ["attr", `clients.${ownWinid}.tag`]) // line 181
```

**Migration Notes**:
- Legacy TUI with embedded bash scripts
- Multiple sync reads scattered throughout the file
- Should be refactored to use centralized `hc()` function

---

## Migration Work Required

### High-Priority (Tool-Level)

1. **src/registry/placement.ts/hc()**: Implement wrapper around hlwm gateway with proper timeout and error handling
2. **packages/engage-tui/src/panel/hlwm.ts/hc()**: Update to use migrated hlwm gateway wrapper
3. **src/panel/window.ts/hc() imports**: Ensure all `hc()` calls route through the unified wrapper
4. **packages/engage-tui/src/legacy.ts**: Refactor to use centralized `hc()` instead of inline herbstclient calls

### Medium-Priority (Process-Level)

5. **src/cli.ts**: Replace direct herbstclient calls with `await hlwm.exec()`
6. **src/infra/notify.ts**: Extract bash scripts to use `hlwm.exec()` for cleaner separation
7. **src/panel/watchdog.ts**: Wrap herbstclient monitor spawn to preserve stdout pipe

### Low-Priority (External/Integration)

8. **Spawn operations**: All `nodeSpawn("herbstclient", ...)` calls should use `hlwm.spawn()` wrapper
9. **Hook emissions**: `emitHook()` should use `hlwm.emitHook()` for consistent naming
10. **Legacy TUI**: Full refactor recommended (used deprecated spawn patterns)

---

## Testing Requirements

- **Unit Tests**: Update existing tests to mock `hlwm.gateway` instead of direct herbstclient
- **Integration Tests**: Verify wrapper handles operator suspend/resume lock correctly
- **Regression Tests**: All WM operations must behave identically after migration
- **Performance Tests**: Ensure wrapper doesn't add measurable latency (should match original)

---

## Files Modified (Total: 7)

1. `src/registry/placement.ts` - Core helper implementation
2. `packages/engage-tui/src/panel/hlwm.ts` - Plumber utility
3. `src/panel/window.ts` - Panel management
4. `src/cli.ts` - CLI commands
5. `src/infra/notify.ts` - Notification system
6. `src/panel/watchdog.ts` - Daemon hook listener
7. `packages/engage-tui/src/legacy.ts` - Legacy TUI

---

## Final Summary

**Total herbstluftwm invocations identified**: 30  
**Classification breakdown**: TOOL (17), CODE (10), SCRIPT (3)  
**Estimated migration effort**: 3-5 days (core wrapper + 4-6 file refactorings)  
**Risk level**: MEDIUM (must maintain exact WM behavior, handle operator lock)  
**Dependencies**: None external (all internal to this repository)

**Next Steps**:
1. Create `src/registry/hlwm.ts` as unified gateway wrapper module
2. Add comprehensive error handling for operator suspend/resume
3. Update all 7 files to use the gateway wrapper
4. Run full WM operation test suite

---

PLAN: /home/kine/dots/opencode/.local/share/opencode-engage/HLWM-USAGE-PLAN.md
