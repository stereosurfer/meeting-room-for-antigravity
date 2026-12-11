# Meeting Room for Antigravity

**繁體中文（預設）** ｜ [English](./README.en.md)

> **把多個 Antigravity Desktop 對話放進同一間「會議室」：問一次，AI 們就自動依序接力討論。**

`v0.6.1` · `繁體中文 / English 即時切換` · `零外部套件（Zero Dependencies）` · `100% 本機執行`

[畫面預覽](#畫面預覽) · [3 步驟開始](#3-步驟快速開始) · [快速 vs. 進階](#日常快速模式-vs-進階功能) · [安全保護](#安全保護機制放心讓-ai-開會) · [常見問題](#常見問題faq) · [開發者與架構](#給開發者系統架構本機測試與擴充設計)

---

## 這是什麼？一句話看懂

當你在 Antigravity Desktop 開了好幾個對話視窗（例如一個負責後端、一個負責前端、一個專門抓 Bug），以前只能自己**來回複製貼上**，才能讓它們參考彼此的想法。

**Meeting Room for Antigravity** 把這些既有對話帶進同一張圓桌：你只要在會議室送出一次問題，參與的對話就會**自動一個接一個回覆**，而且預設採用安全、無干擾的極簡介面。

- **預設極簡「快速模式」**：打開就能直接加對話、問問題，沒有滿螢幕複雜按鈕。
- **雙語介面與提示詞（繁中 / EN）**：頂部一鍵切換繁體中文或英文，連同後端發給 AI 的引導語與會議紀要語言也會同步切換。
- **免裝任何額外套件**：直接跑在 Antigravity Desktop 內建的 Node.js 22+ 上，**不需要** `npm install` 或外部資料庫。
- **完全本機執行**：所有對話調度與紀錄都在你自己的電腦上進行，不上傳任何資料到第三方伺服器。

---

## 畫面預覽

### 日常快速模式（預設畫面）

![Meeting Room for Antigravity — 快速模式畫面（繁體中文）](docs/images/ui-quick-zh.png)

<sub>▲ <b>預設快速模式</b>：左側搜尋並點 <code>＋</code> 加入對話，上方拖曳晶片調整發言順序，中間自動捲動顯示討論紀錄，底部設定回合數（預設 5 回合）後直接送出。</sub>

### 進階工作台與四欄會議紀要（需要時再展開）

![Meeting Room for Antigravity — 進階工作台與四欄會議紀要（繁體中文）](docs/images/ui-minutes-zh.png)

<sub>▲ <b>進階工作台</b>：點擊右上角「進階」才會展開，包含金魚紅隊、第二輪交叉審查、並排對照檢視，以及可匯出與寫回原對話的四欄會議紀要。</sub>

---

## 3 步驟快速開始

> [!NOTE]
> 本外掛適用於 **Antigravity Desktop（`hub-2.38+`）**，內建零依賴執行環境，安裝後即可使用，**不需要**手動執行 `npm install` 或修改設定檔。

### 步驟 1：安裝外掛

在終端機執行這一行，直接從 GitHub 安裝：

```bash
agy plugin install https://github.com/stereosurfer/meeting-room-for-antigravity
```

### 步驟 2：開啟會議室

安裝完成後，有兩種方式可以打開畫面（兩種會同步同一份會議紀錄）：

- **右側輔助面板（邊聊邊開會）**：在任何一個對話旁，打開 **Plugins → Meeting Room**，適合隨手把幾個相關對話拉來討論。
- **左側欄完整工作台（寬螢幕專用）**：從左側欄直接點 **Meeting Room**，適合比較長篇討論或編輯會議紀要。

### 步驟 3：加入對話並開始討論

1. **挑選參與者**：在左側「加入對話」清單搜尋標題，點 **`＋`** 把想參與的既有對話放進會議室。
2. **調整發言順序（選用）**：拖曳上方的參與者晶片，就能決定誰先說、誰後接力。
3. **選擇接力回合數**：在底部輸入框右側選擇自動輪流回合數（預設 **`5 回合`**，可調整 `1–5`）。
4. **送出問題**：輸入想討論的題目並按 **送出**，各個對話就會依序讀取前一位的重點並接力回覆。

> [!TIP]
> 討論到一半想隨時叫停？按一下介面中的 **「全部停止（Stop-All）」**，系統會立刻清空排隊並中止後續喚醒；右上角的 **`EN` / `繁中`** 按鈕也能隨時切換介面語言。

---

## 日常快速模式 vs. 進階功能

平常一打開只會看到精簡的 **快速模式**；當你需要更細緻的多方審查流程時，才需要點右上角的 **「進階」** 展開進階工具。

| 比較項目 | 日常快速模式（預設畫面） | 進階功能（點擊「進階」展開） |
| :--- | :--- | :--- |
| **適合情境** | 問一個問題，讓幾個相關對話輪流接力給建議 | 多輪審查、異模型抓盲點、整理正式決議書 |
| **畫面複雜度** | 極簡：只留對話清單、席位、時間軸與輸入框 | 完整控台：篩選器、模式切換、紅隊與紀要工具 |
| **發言方式** | 自動輪流接力（`1–5` 回合，預設 5 回合） | 支援 `@點名`、盲寫第一輪、交換回覆、交叉審查 |
| **檢視方式** | 自動捲動時間軸 | 可切換時間軸、並排對照與四欄會議紀要 |
| **紅隊與輸出** | 專心對話，不佔畫面空間 | 可召喚「金魚紅隊」、匯出 `.md` 紀要並核准回寫 |

### 日常快速模式（平常一打開就是這個畫面）

- **零干擾開箱即用**：只保留「左欄搜尋加人 ＋ 上方拖曳排序 ＋ 中央對話紀錄 ＋ 底部回合數與送出」，不用讀說明書也能直接開始。
- **自動依序接力**：你發話後，系統會依席位順序自動把上一位的新增回覆精簡整理後傳給下一位，讓各對話真正針對彼此的觀點討論。
- **單一席位防呆**：就算會議室裡暫時只有 1 個對話，系統也只會安全執行一次回覆，不會發生自己跟自己聊起來的狀況。

### 進階功能（需要深度審稿時再展開）

- **對話篩選與席位管理**：支援依專案或「空閒／忙碌」狀態篩選對話、顯示上下文 Token 健康徽章、單獨開關某席位的自動喚醒、在會議室內重新命名別名，並可一鍵跳回原對話視窗（`Open Chat`）。
- **四種討論節奏與雙檢視**：可切換 **指定點名（Directed，`@別名` / `@all`）**、**盲寫第一輪（Blind，先各自作答再互相看，避免盲從）**、**輪流發言（Round-Robin）** 與一鍵 **互相交換回覆（Exchange Replies）**；畫面也能切換「時間軸」或「並排對照」，並支援新建、封存或刪除會議室。
- **忙碌自動排隊與覆寫**：如果某個目標對話剛好正在忙（執行其他任務中），派發會安全排入 `queued_busy` 佇列等它空閒時自動補送，也提供手動 **立即送出** 按鈕。
- **金魚紅隊（Goldfish Red-Team）**：一鍵產生**完全沒有歷史包袱**的空白臨時對話（支援單席位，或雙模型紅隊組合如 Claude Sonnet + Gemini Pro），專門從外部視角挑盲點、找反例。
- **第二輪交叉審查（Cross-Review）**：把第一輪各方主張整理起來，要求所有席位（包含金魚紅隊）主動找出可驗證的漏洞與未解問題，而不是一味附和。
- **四欄會議紀要與人工核准回寫**：支援本機即時產生草稿，或透過短暫 Flash AI 整理出「共識／具名分歧／未解問題／盲點與風險」四欄筆記，安全匯出成 `<工作區>/meetings/YYYY-MM-DD-HHMM-<標題>.md`；如果要把結論傳回原本的對話繼續實作，系統會先顯示完整指令讓你確認並按下核准（金魚紅隊禁止回寫）。

---

## 安全保護機制（放心讓 AI 開會）

讓多個 AI 對話互相溝通時，最擔心的就是失控、洗版或誤改原本的工作成果。這套系統預設內建了五道護欄：

- **預設唯讀討論，不亂改檔案**：會議輪次提示詞明確框定為唯讀腦力激盪討論，不會擅自替你的原始工作區下編輯指令。
- **隨時一鍵急停（Stop-All）**：按下停止後立刻清空所有排隊訊息、取消等待中的監聽器、推進中止世代編號，並提供一鍵跳轉按鈕讓你去中斷仍在思考的原對話，確保絕不偷偷續跑。
- **防無限迴圈與防洗版上限**：預設嚴格限制連續接力最多 5 回合、每席位自動喚醒至少冷卻 2 秒、每小時最多 30 次自動喚醒，並對每位發言者傳遞給同伴的增量摘要設上限。
- **絕不誤刪你的既有對話**：會議室的刪除清理對話框只會讀取 SQLite 中標記為臨時金魚紅隊的清單（`goldfish_registry` 白名單），任何你原本的工作對話都無法透過會議室刪除。
- **完全本機運作與憑證隔離**：本機服務只監聽 `127.0.0.1`，並對每個寫入操作驗證一次性工作階段權杖與來源標頭；主程式憑證僅留存於記憶體，不會寫入日誌或暴露給前端。

---

## 常見問題（FAQ）

### 會不會弄亂或改壞我原本的程式碼與對話？

不會。會議室進行討論時會附上唯讀討論邊界提示，目的是讓各個對話交換意見；只有當你主動使用「寫回核准（Approve-to-Writeback）」預覽指令並按下核准時，結論才會作為下一條工作指示送回你指定的既有對話。

### 需要另外執行 `npm install` 或架設資料庫嗎？

不需要。外掛只使用 Antigravity Desktop（`hub-2.38+`）內建的 Node.js 22+ 原生模組（`node:sqlite`、`fetch`），無任何第三方 npm 套件，安裝外掛就能直接打開使用。

### 介面預設是什麼語言？可以隨時切換嗎？

啟動時會自動偵測網址參數 `?lang=`、上次儲存偏好或瀏覽器語系；打開後也能隨時在右上角 **`EN` / `繁中`** 按鈕一鍵切換，UI、會議室系統引導語、金魚紅隊提示詞與會議紀要草稿語言都會同步切換。

### 如果某個對話剛好正在執行任務（忙碌中），加入會議室會報錯嗎？

不會報錯。如果目標對話當下處於忙碌狀態，系統會先把訊息排進忙碌佇列（`queued_busy`），等該對話回復空閒後自動補送；你也可以視情況手動點擊「立即送出」。

### 只有 1 個對話也可以用嗎？

可以。當會議室裡只有 1 個席位時，系統會自動套用防呆保護，只安全觸發一次回覆就停止，不會無限循環；不過這套工具最能發揮價值的情境，仍是放入 2 個以上不同視角或不同模型的對話一起討論。

---

## 給開發者：系統架構、本機測試與擴充設計

### 系統架構與安全護欄總覽

![Meeting Room for Antigravity — 系統架構與安全護欄](docs/images/architecture.png)

### 討論生命週期（Deliberation Lifecycle）

```mermaid
flowchart LR
  A["對話池與固定席位"] --> B["第一輪（指定 / 盲寫 / 輪流）"]
  B --> C["選用：金魚紅隊（零歷史記憶）"]
  C --> D["第二輪交叉審查"]
  D --> E["四欄會議紀要（匯出 .md）"]
  E --> F["人工核准後寫回（僅限既有對話）"]
```

<details>
<summary>展開：從本機原始碼安裝、單元測試與外掛驗證</summary>

```bash
# 1. 執行單元測試（需 Node.js 22+ 以支援 node:sqlite）
node --test tests/meeting_core.test.mjs

# 2. 驗證外掛清單與 sidecar 設定（應回傳零錯誤）
agy plugin validate --strict .

# 3. 從本機資料夾安裝到 Antigravity Desktop
agy plugin install .
```

- **本機資料存放位置**：SQLite WAL 狀態資料庫位於 `ANTIGRAVITY_EXECUTABLE_DATA_DIR`（預設為 `~/.gemini/antigravity/sidecar_data/meeting-room/meeting_room/data/`）。
- **桌面整合規範**：遵循 Antigravity Desktop 原生 `sidecar_sdk` 與 `ui_config` 規格，包含右側輔助面板入口 `SIDECAR_UI_ENTRYPOINT_AUX_PANE`（`/`）與左側欄全頁入口 `SIDECAR_UI_ENTRYPOINT_SIDEBAR`（`/?view=full`），並搭配本機 `ConversationService` RPC 與 `agentapi`。

</details>

<details>
<summary>展開：進階安全參數與工程實作細節</summary>

- **Relay 與防捕捉護欄**：`MAX_AUTO_HOPS = 5`（UI 支援調整 1–5 連續回合）、單席位冷卻時間 2 秒（`AUTO_COOLDOWN_MS`）、每小時喚醒上限（`AUTO_MAX_PER_HOUR = 30`）、每位同伴增量預算上限（`MAX_CONTEXT_DELTA_CHARS = 12000`）、`findTurnReply` 內的 `SYSTEM_MESSAGE` 回合邊界防呆，以及顯式 `[MR-TURN:<id>]` 唯讀討論前綴。
- **Loopback 與請求驗證**：透過 `SidecarApp` 僅綁定 `127.0.0.1`。所有變更狀態的 `POST` 路由均會驗證單次執行期的工作階段權杖（`mr-session-token` / `X-MR-Token`）、自訂標頭 `X-MR-Client`、JSON `Content-Type` 與本機 `Origin` / `Host`。`ANTIGRAVITY_CSRF_TOKEN` 僅存於伺服器端記憶體。
- **孤兒任務與生命週期保護**：Sidecar 啟動時會清理先前中斷的 `waiting_reply` / `queued_*` 派發紀錄（標記為 `sidecar_restarted`）；已關閉的會議室會鎖定禁止編輯與派發；若刪除會議室時有金魚對話清理失敗，系統會保留 `goldfish_registry` 白名單避免失聯。
- **原子檔寫入**：匯出 `.md` 紀要前會以 `realpathSync` 解析符號連結、檢查目標路徑必須位於使用者家目錄（`homedir()`）內、拒絕跨會議室覆寫，並採用暫存檔加 `renameSync` 原子寫入。

</details>

<details>
<summary>展開：專案目錄結構</summary>

```text
meeting-room-for-antigravity/
├── plugin.json                        # Antigravity 外掛清單（Meeting Room for Antigravity）
├── LICENSE                            # MIT 授權條款
├── README.md                          # 專案說明（繁體中文預設）
├── README.en.md                       # 專案說明（English）
├── assets/logo.svg                    # 外掛圖示（128x128 SVG）
├── docs/images/                       # README 畫面截圖與系統架構圖
├── sidecars/meeting_room/
│   ├── package.json                   # Sidecar ES Module 套件設定
│   ├── sidecar.json                   # AUX_PANE (/) 與 SIDEBAR 全頁 (/?view=full) 入口設定
│   ├── main.mjs                       # SidecarApp HTTP API 與靜態資源宿主
│   ├── lib/
│   │   ├── config.mjs                 # 護欄常數、語系正規化與環境變數載入
│   │   ├── security.mjs               # CSRF 工作階段權杖與 Origin/Host/標頭驗證
│   │   ├── agy_client.mjs             # ConversationService、專案名稱解析、agentapi 與紀錄讀取
│   │   ├── store.mjs                  # SQLite WAL 結構（meetings, seats, messages, dispatches, goldfish, minutes, writebacks）
│   │   ├── guardrails.mjs             # @點名解析、雙語唯讀/盲寫/交叉審查框架、回合與冷卻檢查
│   │   ├── meeting_bus.mjs            # Directed / Blind / Round-Robin / Cross-Review / Writeback 核心調度
│   │   ├── goldfish.mjs               # 零歷史金魚紅隊建立與白名單清理
│   │   └── minutes.mjs                # 四欄草稿整理、Flash JSON 精煉與原子 .md 匯出
│   └── web/
│       ├── index.html                 # 沿用宿主主題的單頁 UI 骨架
│       ├── styles.css                 # 宿主色票對齊樣式（--mr-* 包裝，不覆寫宿主變數）
│       ├── i18n.js                    # 零依賴 EN / 繁中語系字典與切換器
│       └── app.js                     # 輪詢更新、席位拖曳排序、雙檢視與進階彈窗
└── tests/
    └── meeting_core.test.mjs          # 涵蓋 store、guardrails、bus、goldfish、minutes、client 與 i18n 之單元測試
```

</details>

### 路線圖與社群擴充設計注記（Phase 3）

核心外掛刻意收斂在 `Phase 2`，讓日常使用維持輕巧，也讓已經使用外部記憶或知識檢索工具（針對 `<project>/meetings/*.md` 建立索引）的使用者不必背負重複索引的負擔。如果你想在 Fork 或 PR 中實作 **`Phase 3`（跨會議全文檢索與進階操作體驗）**，建議可從以下四個切入點擴充：

1. **跨會議全文檢索（SQLite FTS5）**
   - **擴充位置**：`sidecars/meeting_room/lib/store.mjs`（`_initSchema` 遷移）＋ `main.mjs` 新增 `GET /api/search?q=...`。
   - **實作方向**：建立外部內容 FTS5 虛擬資料表（`messages_fts` / `minutes_fts`），索引 `messages(content, sender_label)` 與 `minutes(title, markdown)` 並搭配 `INSERT` 觸發器，於既有的 `appendMessage` 與 `saveMinutes` 交易內同步更新。
   - **UI 整合**：在 `web/index.html` ＋ `web/app.js` 加入搜尋框或彈窗，點擊結果後切換 `uiState.meetingId` 並捲動至對應的訊息 `seq`。

2. **單一檔案離線靜態 HTML 重播匯出**
   - **擴充位置**：`lib/minutes.mjs`（或新增 `lib/replay_exporter.mjs`）＋ `main.mjs` 新增 `POST /api/meetings/export-html`。
   - **實作方向**：從 `MeetingStore` 讀取 `getMeeting`、`listSeats`、`listMessages` 與最新 `listMinutes`，內嵌零外部 CDN 相依的自包含 HTML 範本（透過 `file://` 也能離線開啟），使用 JSON `<script type="application/json">` 安全跳脫並還原使用者／模型內容，原子寫入於 `<project>/meetings/*.md` 旁。

3. **鍵盤快捷鍵（`⌘K` / `j` / `k` / `Esc`）**
   - **擴充位置**：`web/app.js` 的 `bindEvents()`。
   - **實作方向**：在事件監聽前檢查 `document.activeElement` 是否為 `INPUT` / `TEXTAREA` / `SELECT`（`⌘/Ctrl + K` 聚焦 `#pool-search` 或快速切換會議／席位，`j` / `k` 上下瀏覽回合，`Esc` 關閉開啟中的 `<dialog>` 或收合 `#advanced-bar`）。

4. **選用 MCP App `global` 入口**
   - **補充說明**：目前指向 `/?view=full` 的 `SIDECAR_UI_ENTRYPOINT_SIDEBAR` 已提供 Antigravity Desktop 原生寬版工作台；只有當你希望把會議室操作暴露成 MCP 工具讓代理程式主動呼叫時，才需要額外包一層 MCP App。

---

## 授權條款

採用 [MIT License](./LICENSE) 開源釋出。
