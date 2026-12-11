# Meeting Room for Antigravity

Bring multiple existing Antigravity Desktop conversations into one clean roundtable. Opens by default in **Quick Mode** (`v0.6.1`): add conversations, send your prompt once, and participants reply automatically one after another (default **5 turns**, adjustable `1–5`). Click **Advanced** anytime for Directed/Blind/Exchange controls, dual-model Goldfish red-team reviews, Round 2 cross-critique, four-column Markdown minutes with human-approved writeback, and room lifecycle controls.

- **Bilingual UI & Prompts (`EN` / `繁中`)**: Auto-detects UI language on startup (`?lang=`, saved preference, or browser locale) and lets you switch instantly between **English** and **Traditional Chinese** from the top bar. Both the UI and backend meeting/Goldfish/minutes prompts follow the active language.
- **Zero External Dependencies**: Runs on Antigravity Desktop (`hub-2.38+`) using Node.js 22+ built-ins (`node:sqlite`, `fetch`) with no `npm install` step.

---

## Screenshots

### Quick Mode Workbench by Default (`EN` UI — Add Chats, Auto-Relay One by One, Adjustable `1–5` Turns)

![Meeting Room for Antigravity — Quick Mode Workbench (English UI)](docs/images/ui-workbench-en.png)

### Expanded Advanced Workbench & Four-Column Minutes (`繁體中文` UI — Export & Approved Writeback)

![Meeting Room for Antigravity — Expanded Advanced Workbench and Four-Column Minutes (Traditional Chinese UI)](docs/images/ui-minutes-zh.png)

---

## Features

### Everyday Quick Mode (Default View)
- **Zero-Clutter Opening Experience**: Opens directly in Quick Mode with only the essentials — search & `+` conversations on the left, draggable participant chips on top, auto-scrolling chat timeline in the middle, and your prompt box + **1–5 turn selector** (default **`5 turns`**) + **Send** button at the bottom.
- **Automatic Sequential Relay**: When you send a message, added conversations automatically reply one after another (`Round-Robin`), each receiving the incremental delta from prior speakers under strict read-only guardrails (`1`-seat rooms safely dispatch once without self-looping).
- **Dual Entrypoints**:
  - **Right Aux Pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`)** at `/` — open **Plugins → Meeting Room** beside your active chat.
  - **Left Sidebar (`SIDECAR_UI_ENTRYPOINT_SIDEBAR`)** at `/?view=full` — open the full-pane Meeting Room workbench from the left sidebar.

### Collapsible Advanced Workbench (Hidden Behind `Advanced` / `進階`)
- **Advanced Pool & Seat Controls**: Project filter dropdown (`#pool-project-filter`), Idle/Busy filter, token health badges, per-seat `Auto-Wake`, `@mention` seat selection, local alias renaming, and 1-click `Open Chat` (`window.sidecar.ui.toggleConversation`).
- **Turn Modes, Exchange Replies & Dual Views**: Switch between **Directed** (`@alias` / `@all`), **Blind Round 1** (isolated drafts), **Round-Robin** (`1–5 turns`), and 1-click **Exchange Replies** (`1–5` back-and-forth rounds), toggle **Timeline** vs. side-by-side **Compare**, and manage rooms via **+ New Room** / **End Room** (`Archive` or `Delete` with Goldfish cleanup).
- **Busy Queue & Force-Send Override**: Busy target conversations (`RUN_STATE_RUNNING`) default to `queued_busy` and auto-send when idle, with a manual **Send Now** override button.
- **Goldfish Red-Team**: Spawn blank, zero-history temporary conversations (single seat or one-click 2-model team such as Claude Sonnet + Gemini Pro) to challenge blind spots without conversation bias.
- **Round 2 Cross-Review**: Compiles Round 1 stances and directs all seats (including Goldfish) to surface verifiable flaws and open questions rather than agreeing blindly.
- **Four-Column Minutes & `.md` Export**: Instant deterministic local drafting or transient Flash AI JSON refinement (`Consensus` / `Attributed Disagreements` / `Open Questions` / `Blind Spots & Risks`), saved atomically to `<primaryWorkspace>/meetings/YYYY-MM-DD-HHMM-<title>.md`.
- **Approve-to-Writeback Gate & Whitelist Cleanup**: Preview exact instructions before dispatching back to an existing conversation (Goldfish blocked), and delete temporary Goldfish seats strictly from the SQLite `goldfish_registry` whitelist.

---

## Security & Anti-Runaway Guardrails

- **Instant Stop-All**: Clears pending queues, aborts reply watchers, bumps the round abort epoch, and surfaces 1-click jump buttons for any mid-turn conversations so nothing auto-resumes.
- **Relay & Capture Protection**: Enforces `MAX_AUTO_HOPS = 5` (configurable 1–5 continuous turns in UI), per-seat **2-second auto-wakeup cooldown** (`AUTO_COOLDOWN_MS`), per-hour wakeup cap (`AUTO_MAX_PER_HOUR = 30`), fair per-speaker delta budgeting (`MAX_CONTEXT_DELTA_CHARS = 12000`), `SYSTEM_MESSAGE` turn-boundary guards in `findTurnReply`, and explicit `[MR-TURN:<id>]` read-only discussion prefixes on meeting rounds.
- **Loopback & Request Security**: Sidecar binds strictly to `127.0.0.1` via `SidecarApp`. Every mutating POST route validates a per-process session token (`mr-session-token` / `X-MR-Token`), custom header (`X-MR-Client`), JSON `Content-Type`, and loopback `Origin`/`Host`. `ANTIGRAVITY_CSRF_TOKEN` stays in server memory only.
- **Orphan & Lifecycle Safety**: Sidecar startup reconciles any interrupted `waiting_reply` / `queued_*` dispatches (`sidecar_restarted`), closed rooms block edits/dispatches, and Room Deletion preserves the `goldfish_registry` whitelist if any Goldfish cleanup fails.
- **Atomic File Safety**: Minutes export resolves symlinks with `realpathSync`, validates paths against user home (`homedir()`), rejects cross-room overwrites, and writes via temp file + `renameSync`.

---

## Installation & Validation

```bash
# Install directly from GitHub
agy plugin install https://github.com/stereosurfer/meeting-room-for-antigravity
```

Or install and verify from a local clone:

```bash
# 1. Run unit tests (Node.js 22+ required for node:sqlite)
node --test tests/meeting_core.test.mjs

# 2. Validate plugin manifest and sidecar config
agy plugin validate --strict .

# 3. Install into Antigravity Desktop
agy plugin install .
```

After installing, open **Plugins → Meeting Room** in any conversation's side panel or **Meeting Room** in the left sidebar. No manual edits to `~/.gemini/config/config.json` are needed.

Persistent SQLite WAL state is stored in Antigravity's `ANTIGRAVITY_EXECUTABLE_DATA_DIR` (`~/.gemini/antigravity/sidecar_data/meeting-room/meeting_room/data/`). The UI sidecar follows Antigravity Desktop's built-in `sidecar_sdk` + `ui_config` pattern (matching the bundled `swarm` plugin) alongside local `ConversationService` RPCs and `agentapi`.

---

## Architecture

### System Overview & Safety Guardrails

![Meeting Room for Antigravity — System Architecture & Safety Guardrails](docs/images/architecture.png)

### Deliberation Lifecycle

```mermaid
flowchart LR
  A["Conversation Pool & Locked Seats"] --> B["Round 1 (Directed / Blind / Round-Robin)"]
  B --> C["Optional Goldfish Red-Team (Zero-History)"]
  C --> D["Round 2 Cross-Review"]
  D --> E["Four-Column Minutes (.md Export)"]
  E --> F["Human-Approved Writeback (Existing Seats Only)"]
```

### Repository Layout

```text
meeting-room-for-antigravity/
├── plugin.json                        # Antigravity plugin manifest (Meeting Room for Antigravity)
├── LICENSE                            # MIT License
├── assets/logo.svg                    # Plugin icon (128x128 SVG with ~10% transparent padding)
├── docs/images/                       # README screenshots & architecture diagram
├── sidecars/meeting_room/
│   ├── package.json                   # ES module package metadata for sidecar runtime
│   ├── sidecar.json                   # AUX_PANE (/) + SIDEBAR full-pane (/?view=full)
│   ├── main.mjs                       # SidecarApp HTTP API & static asset host
│   ├── lib/
│   │   ├── config.mjs                 # Guardrail constants, lang normalizer & sanitized env loader
│   │   ├── security.mjs               # Per-process CSRF session token & Origin/Host/header verification
│   │   ├── agy_client.mjs             # ConversationService, project name resolver, agentapi, transcripts
│   │   ├── store.mjs                  # SQLite WAL schema (meetings, seats, messages, dispatches, goldfish, minutes, writebacks)
│   │   ├── guardrails.mjs             # @mentions, bilingual read-only/blind/cross-review framing, hop & cooldown checks
│   │   ├── meeting_bus.mjs            # Directed / Blind / Round-Robin / Cross-Review / Writeback orchestration
│   │   ├── goldfish.mjs               # Zero-history Goldfish spawn & whitelist cleanup
│   │   └── minutes.mjs                # Four-column drafting, Flash JSON synthesis, atomic .md export
│   └── web/
│       ├── index.html                 # Host-themed single-file UI shell
│       ├── styles.css                 # Host-aligned tokens (--mr-* wrapper, never overrides host vars)
│       ├── i18n.js                    # Zero-dependency EN / zh-Hant UI dictionary & language switcher
│       └── app.js                     # Polling, drag/drop seats, dual views, advanced modals
└── tests/
    └── meeting_core.test.mjs          # Unit tests covering store, guardrails, bus, goldfish, minutes, client & i18n
```

---

## Roadmap & Design Notes for Contributors (`Phase 3`)

The core plugin intentionally ends at `Phase 2` so everyday usage stays lightweight and users who already index their `<project>/meetings/*.md` files with external memory/knowledge tools do not carry duplicate indexing overhead. If you want to implement **`Phase 3` (Historical Persistence & Power UX)** in a fork or PR, here are the recommended extension points:

1. **Cross-Meeting Full-Text Search (SQLite FTS5)**
   - **Where to hook**: `sidecars/meeting_room/lib/store.mjs` (`_initSchema` migration) + a new `GET /api/search?q=...` route in `main.mjs`.
   - **Design**: Create an external-content FTS5 virtual table (`messages_fts` / `minutes_fts`) indexing `messages(content, sender_label)` and `minutes(title, markdown)` with `INSERT` triggers, kept in sync inside existing `appendMessage` and `saveMinutes` transactions.
   - **UI**: Add a search modal or header input in `web/index.html` + `web/app.js` that switches `uiState.meetingId` and scrolls to the matched message `seq`.

2. **Single-File Offline Static HTML Replay Export**
   - **Where to hook**: `lib/minutes.mjs` (or a new `lib/replay_exporter.mjs`) + `POST /api/meetings/export-html` in `main.mjs`.
   - **Design**: Read `getMeeting`, `listSeats`, `listMessages`, and latest `listMinutes` from `MeetingStore`, inline a self-contained HTML template (with zero external CDN scripts/CSS so it works offline via `file://`), escape all user/model text safely via JSON `<script type="application/json">` hydration, and write atomically alongside `<project>/meetings/*.md`.

3. **Keyboard Shortcuts (`⌘K` / `j` / `k` / `Esc`)**
   - **Where to hook**: `bindEvents()` in `web/app.js`.
   - **Design**: Guard shortcuts when `document.activeElement` is an `INPUT`/`TEXTAREA`/`SELECT` (`⌘/Ctrl + K` focuses `#pool-search` or a quick seat/meeting switcher, `j`/`k` steps through timeline turns, `Esc` closes any open `<dialog>` or collapses `#advanced-bar`).

4. **Optional MCP App `global` Entrypoint**
   - **Note**: `SIDECAR_UI_ENTRYPOINT_SIDEBAR` pointing to `/?view=full` already provides a native wide workbench in Antigravity Desktop. An MCP App wrapper is only needed if you want to expose Meeting Room actions as MCP tools for agents themselves to drive.
