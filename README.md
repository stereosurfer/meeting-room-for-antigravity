# Meeting Room for Antigravity

Bring multiple existing Antigravity Desktop conversations into one live roundtable. Drag conversations into locked seats, run Directed, Blind First-Round, 1–5 turn Round-Robin, or 1-click Exchange Replies discussions, keep conversations safe with strict guardrails and instant Stop-All, cleanly close or delete finished rooms with Goldfish cleanup, and optionally run dual-model Goldfish red-team reviews, Round 2 cross-critique, and four-column Markdown minutes with human-approved writeback.

- **Bilingual UI & Prompts (`EN` / `繁中`)**: Auto-detects UI language on startup (`?lang=`, saved preference, or browser locale) and lets you switch instantly between **English** and **Traditional Chinese** from the top bar. Both the UI and backend meeting/Goldfish/minutes prompts follow the active language.
- **Zero External Dependencies**: Runs on Antigravity Desktop (`hub-2.38+`) using Node.js 22+ built-ins (`node:sqlite`, `fetch`) with no `npm install` step.

---

## Screenshots

### Main Workbench (`EN` UI — Pool, Locked Seats, Goldfish Red-Team & Timeline)

![Meeting Room for Antigravity — Main Workbench (English UI)](docs/images/ui-workbench-en.png)

### Advanced Deliberation & Four-Column Minutes (`繁體中文` UI — Export & Approved Writeback)

![Meeting Room for Antigravity — Advanced Deliberation and Four-Column Minutes (Traditional Chinese UI)](docs/images/ui-minutes-zh.png)

---

## Features

### Everyday Core Workbench (`Phase 1`)
- **Dual Entrypoints**:
  - **Right Aux Pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`)** at `/` — open **Plugins → Meeting Room** inside any conversation's side panel without leaving your active chat.
  - **Left Sidebar (`SIDECAR_UI_ENTRYPOINT_SIDEBAR`)** at `/?view=full` — open the wide full-pane Meeting Room workbench directly from the left sidebar for multi-column comparisons.
- **Conversation Pool & Filtering**:
  - Live list from `ConversationService/ListConversations` with keyword search, **project filter dropdown** (`#pool-project-filter`, resolved via `ListProjects` / `agentapi get-conversation-metadata`), status filter (`All` / `Idle` / `Busy`), and tail-read context token health badges.
- **Seat Management**:
  - Drag or `+ Seat` conversations into locked seats, drag horizontally to reorder, double-click aliases to rename locally (never alters original Antigravity conversation titles), toggle per-seat `Auto-Wake`, or jump back to any source conversation via `window.sidecar.ui.toggleConversation`.
- **Turn Modes, 1–5 Turn Auto-Exchange & Room Lifecycle**:
  - **Directed**: `@alias`, `@all`, or selected seat chips — parallel rounds preserve peer cursors so follow-up turns automatically include prior peer replies.
  - **Blind Round 1**: Parallel Round 1 where seats cannot see each other's drafts.
  - **Round-Robin (1–5 Turns)**: Sequential cyclic dispatch in locked seat order for 1 to 5 continuous turns via the `#relay-turns-select` selector.
  - **1-Click Exchange Replies (1–5 Rounds)**: Automatically relays each seat's latest reply to every other seat across 1 to 5 back-and-forth rounds (`#exchange-replies-btn`) without manual copy-paste.
  - **Dual Stage Views & Room Lifecycle**: Switch between **Timeline** and **Compare** views, create/switch rooms (`+ New Room` & `#meeting-select` with cross-view ETag sync), and cleanly close rooms via **End Room** (`Archive` or `Delete` room with optional whitelisted Goldfish cleanup).
- **Busy Queue & Force-Send Override**:
  - Busy target conversations (`RUN_STATE_RUNNING`) default cleanly to `queued_busy` and auto-send when idle, with a manual **Send Now** override button when urgent.

### Collapsible Advanced Deliberation (`Phase 2`, hidden by default behind `Advanced`)
- **Goldfish Red-Team**: Spawn blank, zero-history temporary conversations (single seat or one-click 2-model team such as Claude Sonnet + Gemini Pro) to challenge blind spots without conversation bias.
- **Round 2 Cross-Review**: Compiles Round 1 stances and directs all seats (including Goldfish) to surface verifiable flaws and open questions rather than agreeing blindly.
- **Four-Column Minutes & `.md` Export**: Instant deterministic local drafting or transient Flash AI JSON refinement (`Consensus` / `Attributed Disagreements` / `Open Questions` / `Blind Spots & Risks`), saved atomically to `<primaryWorkspace>/meetings/YYYY-MM-DD-HHMM-<title>.md`.
- **Approve-to-Writeback Gate**: Preview exact instructions before dispatching back to an existing conversation; Goldfish seats are blocked from receiving writebacks, and the read-only guardrail is lifted only after explicit checkbox approval.
- **Whitelist Cleanup**: Prompts with a checklist populated strictly from the SQLite `goldfish_registry` (`is_temp_goldfish`) table and verifies `404` after deletion. Source conversations are never eligible for deletion.

---

## Security & Anti-Runaway Guardrails

- **Instant Stop-All**: Clears pending queues, aborts reply watchers, bumps the round abort epoch, and surfaces 1-click jump buttons for any mid-turn conversations so nothing auto-resumes.
- **Relay & Capture Protection**: Enforces `MAX_AUTO_HOPS = 5` (configurable 1–5 continuous turns in UI), per-seat **2-second auto-wakeup cooldown** (`AUTO_COOLDOWN_MS`), per-hour wakeup cap (`AUTO_MAX_PER_HOUR = 30`), fair per-speaker delta budgeting (`MAX_CONTEXT_DELTA_CHARS = 12000`), `SYSTEM_MESSAGE` turn-boundary guards in `findTurnReply`, and explicit `[MR-TURN:<id>]` read-only discussion prefixes on meeting rounds.
- **Loopback & Credential Isolation**: Sidecar binds strictly to `127.0.0.1` via `SidecarApp`. `ANTIGRAVITY_CSRF_TOKEN` stays in server memory only and is redacted from diagnostic summaries (`<SET len=N>`).
- **Atomic File Safety**: Minutes export validates paths against user home (`homedir()`) and writes via temp file + `renameSync`.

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
