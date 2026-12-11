# Meeting Room for Antigravity

[繁體中文](./README.md) ｜ **English**

> **Put multiple Antigravity Desktop conversations around one roundtable: ask once, and they automatically take turns replying one after another.**

`v0.6.1` · `Bilingual EN / 繁體中文` · `Zero External Dependencies` · `100% Local`

[Screenshots](#screenshots) · [Quick Start](#quick-start-in-3-steps) · [Quick vs. Advanced](#everyday-quick-mode-vs-advanced-tools) · [Safety](#safety-guardrails) · [FAQ](#faq) · [For Developers](#for-developers-architecture-local-validation-and-phase-3-notes)

---

## What Is This?

When you have several Antigravity Desktop conversations open at the same time (for example: one on backend auth, one on frontend UX, and one on database performance), getting them to discuss an idea normally means **copy-pasting replies back and forth by hand**.

**Meeting Room for Antigravity** brings your existing conversations into one shared room. Ask your question once, and each participant reads the latest points from earlier speakers and replies automatically in sequence — starting in a clean, clutter-free **Quick Mode**.

- **Minimal Quick Mode by Default**: Opens straight to adding chats and sending a prompt, with no overwhelming controls on screen.
- **Instant Bilingual Switch (`EN` / `繁中`)**: Flip between English and Traditional Chinese in the top bar; backend meeting prompts, Goldfish reviews, and minutes follow your selected language.
- **Zero External Dependencies**: Runs directly on Antigravity Desktop's built-in Node.js 22+ runtime — **no** `npm install` or external database setup needed.
- **100% Local**: Everything runs on your machine (`127.0.0.1`) with local SQLite state and never uploads conversations to third-party servers.

---

## Screenshots

### Everyday Quick Mode (Default View)

![Meeting Room for Antigravity — Quick Mode Workbench (English UI)](docs/images/ui-workbench-en.png)

<sub>▲ <b>Default Quick Mode</b>: Search and click <code>+</code> on the left to add chats, drag seat chips on top to set speaking order, follow the auto-scrolling timeline in the center, and pick 1–5 turns before sending at the bottom.</sub>

### Expanded Advanced Workbench & Four-Column Minutes

![Meeting Room for Antigravity — Expanded Advanced Workbench and Four-Column Minutes (Traditional Chinese UI)](docs/images/ui-minutes-zh.png)

<sub>▲ <b>Advanced Workbench</b> (shown here in Traditional Chinese — switch anytime between <code>EN</code> and <code>繁中</code>): click <b>Advanced</b> to reveal Goldfish red-team seats, Round 2 cross-critique, side-by-side Compare, and four-column Markdown minutes with human-approved writeback.</sub>

---

## Quick Start in 3 Steps

> [!NOTE]
> Built for **Antigravity Desktop (`hub-2.38+`)** with zero external dependencies. No `npm install` and no manual edits to `~/.gemini/config/config.json` are required.

### Step 1: Install the Plugin

Run this single command in your terminal:

```bash
agy plugin install https://github.com/stereosurfer/meeting-room-for-antigravity
```

### Step 2: Open Meeting Room

Once installed, open Meeting Room from either entrypoint (both stay synced to the same rooms):

- **Right Aux Pane (Beside Any Chat)**: Open **Plugins → Meeting Room** right next to your active conversation for quick back-and-forth check-ins.
- **Left Sidebar Full Workbench (Wide View)**: Click **Meeting Room** in the left sidebar for a wide layout with side-by-side Compare and minutes editing.

### Step 3: Seat Your Chats & Start Discussing

1. **Add conversations**: Search your conversation list on the left and click **`+`** to bring existing chats into the room.
2. **Reorder speakers (optional)**: Drag seat chips along the top bar to decide who speaks first, second, and next.
3. **Pick turn count**: Choose how many automatic sequential replies you want from the selector beside the composer (default **`5 turns`**, adjustable `1–5`).
4. **Send your prompt**: Type your question and press **Send** — participants automatically reply one after another.

> [!TIP]
> Want to pause immediately mid-discussion? Click **Stop-All** anytime to clear queued messages and halt further wakeups. Use the **`EN` / `繁中`** button in the top-right corner to switch UI and prompt languages anytime.

---

## Everyday Quick Mode vs. Advanced Tools

Meeting Room starts clean in **Quick Mode** so daily discussions take seconds. Expand **Advanced** only when you want deeper review workflows.

| What You Want | Quick Mode (Default View) | Advanced Tools (Behind `Advanced`) |
| :--- | :--- | :--- |
| **Best for** | Asking one question and getting sequential peer feedback | Multi-round reviews, red-teaming blind spots, structured decisions |
| **Interface** | Minimal: chat picker, seats, timeline, turn count & composer | Full controls: filters, mode switcher, Goldfish team & minutes |
| **Turn flow** | Automatic sequential relay (`1–5` turns, default `5`) | **Directed** (`@alias`/`@all`), **Blind Round 1**, **Exchange**, **Cross-Review** |
| **View** | Auto-scrolling Timeline | Timeline, side-by-side **Compare**, and **Four-Column Minutes** |
| **Outputs & lifecycle** | Fast back-and-forth chat | Spawn zero-history Goldfish seats, export `.md`, approved writeback, close/delete rooms |

### Everyday Quick Mode (Default Opening Experience)

- **Zero-Clutter Design**: Only the four essentials appear on startup — left search + `+` picker, draggable top seat chips, live timeline, and bottom composer with the `1–5` turn selector.
- **Automatic Sequential Relay**: Each speaker receives a compact incremental delta of what previous seats just said so everyone responds to each other rather than repeating the same points.
- **Single-Seat Safe**: Even in a `1`-seat room, Meeting Room safely dispatches once and stops cleanly without looping on itself.

### Advanced Tools (Expand `Advanced` When Needed)

- **Pool Filters & Seat Controls**: Filter by project or Idle/Busy state, view token context health badges, toggle per-seat `Auto-Wake`, `@mention` specific seats, rename local aliases, and jump back to any source chat in one click (`Open Chat`).
- **Four Modes & Dual Views**: Switch between **Directed** (`@alias` / `@all`), **Blind Round 1** (collect independent answers before peers see each other), **Round-Robin** (`1–5` turns), and one-click **Exchange Replies** (`1–5` rounds); switch between **Timeline** and side-by-side **Compare**; create, archive, or delete rooms.
- **Busy Queue & Manual Override**: If a conversation is already busy (`RUN_STATE_RUNNING`), dispatches queue safely as `queued_busy` and auto-send once idle, with a manual **Send Now** button if needed.
- **Goldfish Red-Team**: Spawn blank, zero-history temporary conversations (a single seat or a one-click 2-model pair such as Claude Sonnet + Gemini Pro) to challenge assumptions free of conversation bias.
- **Round 2 Cross-Review**: Compiles Round 1 stances and asks all seats (including Goldfish) to pinpoint verifiable flaws and open risks instead of agreeing prematurely.
- **Four-Column Minutes & Approved Writeback**: Drafts `Consensus`, `Attributed Disagreements`, `Open Questions`, and `Blind Spots & Risks` locally or via transient Flash AI, saves atomically to `<primaryWorkspace>/meetings/YYYY-MM-DD-HHMM-<title>.md`, and lets you preview exact follow-up instructions before approving writeback to an existing source chat (Goldfish seats are always blocked from writeback).

---

## Safety Guardrails

Orchestrating multiple AI chats needs strict boundaries so nothing runs wild or edits files behind your back:

- **Read-Only Discussion Framing by Default**: Meeting rounds explicitly instruct conversations to brainstorm in read-only discussion mode without modifying your project files.
- **Instant Stop-All**: Clears all pending queues, cancels reply watchers, advances the abort epoch, and shows one-click jump buttons to halt any conversation still mid-turn.
- **Anti-Loop & Anti-Flood Caps**: Enforces a hard `5`-turn continuous relay cap, a 2-second per-seat wakeup cooldown, an hourly wakeup ceiling (`30/hr`), and bounded peer deltas.
- **Never Deletes Your Real Chats**: The room cleanup dialog reads solely from the SQLite whitelist of temporary Goldfish seats (`goldfish_registry`); your existing Antigravity conversations can never be deleted by Meeting Room.
- **100% Local Execution & Token Isolation**: Binds strictly to `127.0.0.1`, checks per-process CSRF session tokens and loopback headers on mutations, and keeps host credentials strictly in server memory.

---

## FAQ

### Will Meeting Room edit my code or mess up my existing conversations?

No. Meeting turns wrap prompts in read-only discussion framing so conversations strictly exchange analysis. Instructions are only sent back to an existing source conversation as a normal work step if you explicitly preview and click **Approve Writeback**.

### Do I need to run `npm install` or set up a database?

No. The plugin uses Antigravity Desktop's built-in Node.js 22+ modules (`node:sqlite`, `fetch`) with zero external npm dependencies. Installing the plugin is enough.

### What language does it start in, and can I switch anytime?

On startup it checks `?lang=`, your saved preference, or browser locale, and you can switch anytime via **`EN` / `繁中`** in the top bar. Both the UI and backend meeting/Goldfish/minutes prompts switch together.

### What happens if one of the conversations I add is currently busy?

It will not fail. Messages targeting a `RUN_STATE_RUNNING` conversation wait cleanly in the `queued_busy` queue and auto-dispatch as soon as that conversation becomes idle (or you can trigger **Send Now** manually).

### Does it work with just 1 conversation in a room?

Yes. In a 1-seat room it safely delivers a single turn without self-looping, though the roundtable shines brightest with 2 or more conversations comparing perspectives or models.

---

## For Developers: Architecture, Local Validation, and Phase 3 Notes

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

<details>
<summary>Expand: Local Source Installation, Unit Tests &amp; Plugin Validation</summary>

```bash
# 1. Run unit tests (Node.js 22+ required for node:sqlite)
node --test tests/meeting_core.test.mjs

# 2. Validate plugin manifest and sidecar config
agy plugin validate --strict .

# 3. Install into Antigravity Desktop from local clone
agy plugin install .
```

- **State storage**: Persistent SQLite WAL data lives under `ANTIGRAVITY_EXECUTABLE_DATA_DIR` (`~/.gemini/antigravity/sidecar_data/meeting-room/meeting_room/data/`).
- **Desktop integration**: Built with Antigravity Desktop's native `sidecar_sdk` + `ui_config` pattern (`SIDECAR_UI_ENTRYPOINT_AUX_PANE` at `/` and `SIDECAR_UI_ENTRYPOINT_SIDEBAR` at `/?view=full`), paired with local `ConversationService` RPCs and `agentapi`.

</details>

<details>
<summary>Expand: Security Parameters &amp; Implementation Guardrails</summary>

- **Relay & Capture Protection**: Enforces `MAX_AUTO_HOPS = 5` (configurable 1–5 continuous turns in UI), per-seat **2-second auto-wakeup cooldown** (`AUTO_COOLDOWN_MS`), per-hour wakeup cap (`AUTO_MAX_PER_HOUR = 30`), fair per-speaker delta budgeting (`MAX_CONTEXT_DELTA_CHARS = 12000`), `SYSTEM_MESSAGE` turn-boundary guards in `findTurnReply`, and explicit `[MR-TURN:<id>]` read-only discussion prefixes on meeting rounds.
- **Loopback & Request Security**: Sidecar binds strictly to `127.0.0.1` via `SidecarApp`. Every mutating `POST` route validates a per-process session token (`mr-session-token` / `X-MR-Token`), custom header (`X-MR-Client`), JSON `Content-Type`, and loopback `Origin`/`Host`. `ANTIGRAVITY_CSRF_TOKEN` stays in server memory only.
- **Orphan & Lifecycle Safety**: Sidecar startup reconciles any interrupted `waiting_reply` / `queued_*` dispatches (`sidecar_restarted`), closed rooms block edits/dispatches, and room deletion preserves the `goldfish_registry` whitelist if any Goldfish cleanup fails.
- **Atomic File Safety**: Minutes export resolves symlinks with `realpathSync`, validates paths against user home (`homedir()`), rejects cross-room overwrites, and writes via temp file + `renameSync`.

</details>

<details>
<summary>Expand: Repository Layout</summary>

```text
meeting-room-for-antigravity/
├── plugin.json                        # Antigravity plugin manifest (Meeting Room for Antigravity)
├── LICENSE                            # MIT License
├── README.md                          # Project documentation (Default: Traditional Chinese)
├── README.en.md                       # Project documentation (English)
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

</details>

### Roadmap & Design Notes for Contributors (`Phase 3`)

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

---

## License

Released under the [MIT License](./LICENSE).
