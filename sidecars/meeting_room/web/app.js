/**
 * Antigravity Meeting Room Frontend (Phase 1 MVP)
 * - Syncs :root[data-theme] from computed --background luminance
 * - Drag & drop from Conversation Pool to Seat Strip + horizontal reorder
 * - Directed / Blind / Round-Robin controls + Timeline / Compare dual views
 * - Default busy queue + manual "馬上送出" override + instant Stop-All
 */

const params = new URLSearchParams(location.search);
const isSidebarView = params.get('view') === 'sidebar';
const I18N = window.MR_I18N;
let sessionToken = document.querySelector('meta[name="mr-session-token"]')?.getAttribute('content') || '';

const uiState = {
  lang: I18N ? I18N.detectInitialLang() : 'zh-Hant',
  meetingId: '',
  etag: '',
  fetchSeq: 0,
  sending: false,
  meetings: [],
  activeMeeting: null,
  seats: [],
  messages: [],
  dispatches: [],
  conversations: [],
  goldfish: [],
  minutes: [],
  writebacks: [],
  goldfishPresets: [],
  selectedGoldfishModel: 'claude-sonnet-5-5-high',
  advancedOpen: false,
  minutesDraft: null,
  minutesDirty: false,
  forceMinutesRender: false,
  defaultMinutesDir: '',
  selectedWritebackSeatId: '',
  writebackInstruction: '',
  poolFilter: 'all',
  poolProjectFilter: 'all',
  poolSearch: '',
  selectedSeatIds: new Set(),
  editingSeatId: '',
  stopNotice: null,
  poolCollapsed: typeof window !== 'undefined' && window.innerWidth <= 560,
  relayTurns: 5,
  lastPoolRenderKey: '',
  lastSeatRenderKey: '',
  lastDispatchRenderKey: '',
  lastMeetingsSelectKey: '',
  lastProjectFilterKey: '',
  lastStageRenderKey: '',
  lastStageMeetingId: '',
  lastStageViewMode: '',
  lastStageMsgSeq: 0,
  hasUnreadBelow: false,
  forceScrollBottom: false,
  pollTimer: null,
};

/* ── Host Theme Sync ─────────────────────────────────────────────── */
function syncHostThemeScheme() {
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
  const rgb = bg.match(/\d+/g);
  if (!rgb || rgb.length < 3) return;
  const [r, g, b] = rgb.slice(0, 3).map(Number);
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  document.documentElement.setAttribute('data-theme', lum < 0.5 ? 'dark' : 'light');
}

syncHostThemeScheme();
const themeObserver = new MutationObserver(syncHostThemeScheme);
themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });

function tr(key, vars = {}) {
  return I18N ? I18N.t(uiState.lang, key, vars) : key;
}

function applyStaticI18n() {
  document.documentElement.lang = uiState.lang === 'en' ? 'en' : 'zh-Hant';
  document.title = tr('docTitle');

  const langBtn = document.getElementById('lang-toggle-btn');
  if (langBtn) {
    langBtn.textContent = tr('langToggleBtn');
    langBtn.title = tr('langToggleTitle');
  }

  for (const el of document.querySelectorAll('[data-i18n]')) {
    el.textContent = tr(el.dataset.i18n);
  }
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
    el.setAttribute('placeholder', tr(el.dataset.i18nPlaceholder));
  }
  for (const el of document.querySelectorAll('[data-i18n-title]')) {
    el.setAttribute('title', tr(el.dataset.i18nTitle));
  }
  for (const el of document.querySelectorAll('[data-i18n-aria-label]')) {
    el.setAttribute('aria-label', tr(el.dataset.i18nAriaLabel));
  }

  const turnsSelect = document.getElementById('relay-turns-select');
  if (turnsSelect) {
    for (const opt of turnsSelect.options) {
      const n = Number(opt.value);
      opt.textContent = n === 1 ? tr('relayTurnSingle') : tr('relayTurnPlural', { n });
    }
    turnsSelect.value = String(uiState.relayTurns || 5);
  }
}

/* ── Helpers ─────────────────────────────────────────────────────── */
function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 2600);
}

function getEffectiveViewMode() {
  return uiState.advancedOpen ? uiState.activeMeeting?.view_mode || 'timeline' : 'timeline';
}

function resetRoomScopedState() {
  uiState.etag = '';
  uiState.stopNotice = null;
  uiState.minutesDraft = null;
  uiState.minutesDirty = false;
  uiState.forceMinutesRender = true;
  uiState.defaultMinutesDir = '';
  uiState.selectedWritebackSeatId = '';
  uiState.writebackInstruction = '';
  uiState.selectedSeatIds.clear();
  uiState.editingSeatId = '';
  uiState.lastPoolRenderKey = '';
  uiState.lastSeatRenderKey = '';
  uiState.lastDispatchRenderKey = '';
  uiState.lastStageRenderKey = '';
  uiState.lastStageMsgSeq = 0;
  uiState.hasUnreadBelow = false;
  uiState.forceScrollBottom = true;
}

function formatApiError(res, fallbackKey = 'toastStartFailed') {
  if (res?.errorCode) {
    const key = `err_${res.errorCode}`;
    const translated = tr(key, res.params || {});
    if (translated !== key) return translated;
  }
  return res?.error || tr(fallbackKey);
}

function formatDispatchReason(d) {
  if (d?.reason_code) {
    let parsedParams = {};
    if (typeof d.reason_params_json === 'string' && d.reason_params_json) {
      try {
        parsedParams = JSON.parse(d.reason_params_json);
      } catch {
        parsedParams = {};
      }
    }
    const key = `reason_${d.reason_code}`;
    const translated = tr(key, parsedParams);
    if (translated !== key) return translated;
  }
  if (uiState.lang === 'en' && !['stopped', 'error'].includes(d?.status)) {
    return dispatchLabel(d?.status);
  }
  return d?.reason || dispatchLabel(d?.status);
}

async function parseJsonSafe(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: text || `HTTP ${res.status}` };
  }
}

async function refreshSessionToken() {
  try {
    const res = await fetch('/', { cache: 'no-store' });
    const html = await res.text();
    const match = html.match(/name="mr-session-token"\s+content="([^"]+)"/i);
    if (match && match[1]) {
      sessionToken = match[1];
      return true;
    }
  } catch {
    // ignore refresh error
  }
  return false;
}

async function apiGet(path) {
  try {
    const res = await fetch(path, { cache: 'no-store' });
    return await parseJsonSafe(res);
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

async function apiPost(path, body = {}, _retried = false) {
  try {
    const payload = { ...body, lang: body?.lang || uiState.lang };
    if (sessionToken) payload._mrToken = sessionToken;
    const headers = {
      'Content-Type': 'application/json',
      'X-MR-Client': '1',
    };
    if (sessionToken) headers['X-MR-Token'] = sessionToken;

    const res = await fetch(path, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const data = await parseJsonSafe(res);
    if (res.status === 403 && data?.errorCode === 'csrf_rejected' && !_retried) {
      const refreshed = await refreshSessionToken();
      if (refreshed) {
        return await apiPost(path, body, true);
      }
    }
    return data;
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

function jumpToConversation(convId) {
  if (typeof window.sidecar?.ui?.toggleConversation === 'function') {
    window.sidecar.ui.toggleConversation(convId);
  } else {
    showToast(tr('toastNoBridge'));
  }
}

function formatTokens(n) {
  if (!n) return '';
  if (n >= 1000) return `${Math.round(n / 1000)}k tok`;
  return `${n} tok`;
}

function statusLabel(status) {
  if (status === 'running') return tr('statusRunning');
  if (status === 'stopped') return tr('statusStopped');
  if (status === 'closed') return tr('statusClosed');
  return tr('statusIdle');
}

function dispatchLabel(status) {
  const map = {
    queued_busy: 'dispatchQueuedBusy',
    queued_waiting: 'dispatchQueuedWaiting',
    sending: 'dispatchSending',
    waiting_reply: 'dispatchWaitingReply',
    done: 'dispatchDone',
    stopped: 'dispatchStopped',
    error: 'dispatchError',
  };
  return map[status] ? tr(map[status]) : status;
}

/* ── Polling & State Sync ────────────────────────────────────────── */
async function fetchState({ includeConversations = false, force = false } = {}) {
  const seq = ++uiState.fetchSeq;
  try {
    const qs = new URLSearchParams();
    if (uiState.meetingId) qs.set('meetingId', uiState.meetingId);
    if (uiState.etag && !force && !includeConversations) qs.set('etag', uiState.etag);
    if (includeConversations) qs.set('includeConversations', '1');
    qs.set('lang', uiState.lang);

    const data = await apiGet(`/api/state?${qs.toString()}`);
    if (seq !== uiState.fetchSeq || !data?.ok) return;

    if (data.unchanged && !includeConversations) {
      return;
    }

    const prevMeetingId = uiState.meetingId;
    if (data.activeMeeting && prevMeetingId && data.activeMeeting.id !== prevMeetingId) {
      resetRoomScopedState();
    }

    uiState.etag = data.etag || '';
    uiState.meetings = data.meetings || [];
    uiState.activeMeeting = data.activeMeeting || null;
    if (uiState.activeMeeting) uiState.meetingId = uiState.activeMeeting.id;
    uiState.seats = data.seats || [];
    uiState.messages = data.messages || [];
    uiState.dispatches = data.dispatches || [];
    uiState.goldfish = data.goldfish || [];
    uiState.minutes = data.minutes || [];
    uiState.writebacks = data.writebacks || [];
    if (Array.isArray(data.goldfishPresets)) {
      uiState.goldfishPresets = data.goldfishPresets;
    }
    if (Array.isArray(data.conversations)) {
      uiState.conversations = data.conversations;
    }
    if (!uiState.minutesDirty && uiState.minutes.length > 0) {
      uiState.minutesDraft = uiState.minutes[0];
    }

    // Prune selectedSeatIds that are no longer seated
    const seatIdSet = new Set(uiState.seats.map((s) => s.id));
    for (const id of [...uiState.selectedSeatIds]) {
      if (!seatIdSet.has(id)) uiState.selectedSeatIds.delete(id);
    }

    const elephantSeats = uiState.seats.filter((s) => !s.is_temp_goldfish);
    if (!elephantSeats.some((s) => s.id === uiState.selectedWritebackSeatId)) {
      uiState.selectedWritebackSeatId = elephantSeats[0]?.id || '';
    }

    renderAll();
  } catch {
    // quiet retry on next poll
  } finally {
    if (seq === uiState.fetchSeq) {
      scheduleNextPoll();
    }
  }
}

function hasActiveDispatches() {
  return uiState.dispatches.some((d) =>
    ['queued_busy', 'queued_waiting', 'sending', 'waiting_reply'].includes(d.status),
  );
}

function scheduleNextPoll() {
  clearTimeout(uiState.pollTimer);
  const delay = hasActiveDispatches() ? 1200 : 4000;
  uiState.pollTimer = setTimeout(() => fetchState({ includeConversations: hasActiveDispatches() }), delay);
}

/* ── Renderers ───────────────────────────────────────────────────── */
function renderAll() {
  if (isSidebarView) {
    renderSidebar();
    return;
  }
  renderHeader();
  renderAdvancedBar();
  renderPool();
  renderSeatStrip();
  renderDispatchStrip();
  renderStageBar();
  renderStageBody();
  renderStopBanner();
}

function renderSidebar() {
  const m = uiState.activeMeeting;
  document.getElementById('sb-meeting-title').textContent = m?.title || tr('docTitle');
  const pill = document.getElementById('sb-status-pill');
  pill.textContent = statusLabel(m?.status);
  pill.className = `mr-status-pill ${m?.status === 'running' ? 'is-running' : m?.status === 'stopped' ? 'is-stopped' : ''}`;
  const sbHint = document.getElementById('sb-hint');
  if (sbHint) sbHint.textContent = tr('sbHint');

  const stopBtn = document.getElementById('sb-stop-btn');
  stopBtn.textContent = tr('stopRoundBtn');
  const active = hasActiveDispatches();
  stopBtn.classList.toggle('hidden', !active && m?.status !== 'running');

  const container = document.getElementById('sb-seats');
  container.innerHTML = '';
  if (uiState.seats.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'mr-note';
    empty.textContent = tr('sbEmpty');
    container.appendChild(empty);
    return;
  }

  for (const seat of uiState.seats) {
    const activeD = uiState.dispatches.find(
      (d) => d.seat_id === seat.id && ['queued_busy', 'sending', 'waiting_reply'].includes(d.status),
    );
    const row = document.createElement('div');
    row.className = 'sb-seat-row';

    const info = document.createElement('div');
    info.style.minWidth = '0';
    const title = document.createElement('div');
    title.className = 'seat-alias';
    title.textContent = `${seat.position + 1}. ${seat.alias}${seat.is_temp_goldfish ? ` (${tr('goldfishBadge')})` : ''}`;
    const sub = document.createElement('div');
    sub.className = 'seat-sub';
    sub.textContent = activeD ? dispatchLabel(activeD.status) : seat.orig_title || seat.conv_id.slice(0, 8);
    info.appendChild(title);
    info.appendChild(sub);

    const btn = document.createElement('button');
    btn.className = 'mr-btn mr-btn-sm';
    btn.type = 'button';
    btn.textContent = tr('sbJumpBtn');
    btn.addEventListener('click', () => jumpToConversation(seat.conv_id));

    row.appendChild(info);
    row.appendChild(btn);
    container.appendChild(row);
  }
}

function renderHeader() {
  const m = uiState.activeMeeting;
  const appRoot = document.getElementById('app-root');
  if (appRoot) {
    appRoot.classList.toggle('is-advanced', uiState.advancedOpen);
  }
  const agendaInput = document.getElementById('agenda-input');
  if (agendaInput) {
    agendaInput.setAttribute(
      'placeholder',
      uiState.advancedOpen ? tr('agendaPlaceholder') : tr('quickAgendaPlaceholder'),
    );
  }

  const selectEl = document.getElementById('meeting-select');
  if (selectEl) {
    const selectKey = JSON.stringify({
      lang: uiState.lang,
      activeId: uiState.meetingId,
      items: uiState.meetings.map((mt) => [mt.id, mt.title]),
    });
    if (selectKey !== uiState.lastMeetingsSelectKey) {
      uiState.lastMeetingsSelectKey = selectKey;
      selectEl.innerHTML = '';
      for (const mt of uiState.meetings) {
        const opt = document.createElement('option');
        opt.value = mt.id;
        opt.textContent = mt.title;
        selectEl.appendChild(opt);
      }
      if (uiState.meetingId) {
        selectEl.value = uiState.meetingId;
      }
    }
  }
  const pill = document.getElementById('meeting-status-pill');
  const running = m?.status === 'running' || hasActiveDispatches();
  pill.textContent = running ? tr('statusRunning') : statusLabel(m?.status);
  pill.className = `mr-status-pill ${running ? 'is-running' : m?.status === 'stopped' ? 'is-stopped' : ''}`;
  document.getElementById('stop-round-btn').disabled = !running;

  const advBtn = document.getElementById('toggle-advanced-btn');
  if (advBtn) {
    advBtn.textContent =
      uiState.goldfish.length > 0 ? tr('advancedBtnCount', { count: uiState.goldfish.length }) : tr('advancedBtn');
    advBtn.setAttribute('aria-expanded', String(uiState.advancedOpen));
    advBtn.classList.toggle('is-active', uiState.advancedOpen);
  }
}

function renderAdvancedBar() {
  const bar = document.getElementById('advanced-bar');
  if (!bar) return;
  bar.classList.toggle('hidden', !uiState.advancedOpen);
  const cleanupBtn = document.getElementById('open-cleanup-btn');
  if (cleanupBtn) {
    cleanupBtn.textContent = tr('cleanupBtn', { count: uiState.goldfish.length });
  }
}

function renderStopBanner() {
  const el = document.getElementById('stop-banner');
  const notice = uiState.stopNotice;
  if (!notice || !notice.midTurnConversations || notice.midTurnConversations.length === 0) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.classList.remove('hidden');
  el.innerHTML = '';

  const row = document.createElement('div');
  row.className = 'dispatch-row';
  const text = document.createElement('span');
  text.textContent = tr('stopBannerText');
  const closeBtn = document.createElement('button');
  closeBtn.className = 'mr-btn mr-btn-sm';
  closeBtn.type = 'button';
  closeBtn.textContent = tr('closeNoticeBtn');
  closeBtn.addEventListener('click', () => {
    uiState.stopNotice = null;
    renderStopBanner();
  });
  row.appendChild(text);
  row.appendChild(closeBtn);
  el.appendChild(row);

  const jumps = document.createElement('div');
  jumps.className = 'dispatch-actions';
  for (const item of notice.midTurnConversations) {
    const btn = document.createElement('button');
    btn.className = 'mr-btn mr-btn-sm';
    btn.type = 'button';
    btn.textContent = tr('jumpStopBtn', { alias: item.alias });
    btn.addEventListener('click', () => jumpToConversation(item.convId));
    jumps.appendChild(btn);
  }
  el.appendChild(jumps);
}

function renderPool() {
  const poolEl = document.getElementById('conv-pool');
  poolEl.classList.toggle('is-collapsed', uiState.poolCollapsed);

  const poolHeading = document.getElementById('pool-heading');
  if (poolHeading) {
    poolHeading.textContent = uiState.advancedOpen ? tr('poolHeading') : tr('quickPoolHeading');
  }

  const projectMap = new Map();
  for (const c of uiState.conversations) {
    const key = c.projectId || '__none__';
    const label =
      c.projectName || (c.projectId ? tr('projectFallback', { id: c.projectId.slice(0, 6) }) : tr('unassignedProject'));
    const prev = projectMap.get(key) || { id: key, name: label, count: 0 };
    prev.count += 1;
    projectMap.set(key, prev);
  }
  const projectOptions = [...projectMap.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name, uiState.lang === 'en' ? 'en' : 'zh-Hant'),
  );
  if (uiState.poolProjectFilter !== 'all' && !projectMap.has(uiState.poolProjectFilter)) {
    uiState.poolProjectFilter = 'all';
  }
  const projSelect = document.getElementById('pool-project-filter');
  if (projSelect) {
    const projKey = JSON.stringify({
      lang: uiState.lang,
      total: uiState.conversations.length,
      items: projectOptions.map((p) => [p.id, p.name, p.count]),
    });
    if (projKey !== uiState.lastProjectFilterKey) {
      uiState.lastProjectFilterKey = projKey;
      projSelect.innerHTML = '';
      const allOpt = document.createElement('option');
      allOpt.value = 'all';
      allOpt.textContent = tr('allProjectsOpt', { count: uiState.conversations.length });
      projSelect.appendChild(allOpt);
      for (const p of projectOptions) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = `${p.name} (${p.count})`;
        projSelect.appendChild(opt);
      }
    }
    projSelect.value = uiState.poolProjectFilter;
  }

  const seatedConvIds = new Set(uiState.seats.map((s) => s.conv_id));
  const query = uiState.poolSearch.trim().toLowerCase();

  const filtered = uiState.conversations.filter((c) => {
    if (uiState.poolProjectFilter !== 'all') {
      const key = c.projectId || '__none__';
      if (key !== uiState.poolProjectFilter) return false;
    }
    if (uiState.poolFilter === 'idle' && c.runState !== 'RUN_STATE_IDLE') return false;
    if (uiState.poolFilter === 'running' && c.runState !== 'RUN_STATE_RUNNING') return false;
    if (query) {
      const hay = `${c.title || ''} ${c.summary || ''} ${c.projectName || ''} ${c.id}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const poolKey = JSON.stringify({
    lang: uiState.lang,
    advancedOpen: uiState.advancedOpen,
    poolCollapsed: uiState.poolCollapsed,
    items: filtered.map((c) => [
      c.id,
      c.title || '',
      c.runState || '',
      seatedConvIds.has(c.id),
      c.contextHealth?.contextTokens || 0,
      c.projectName || '',
    ]),
  });
  if (poolKey === uiState.lastPoolRenderKey) {
    return;
  }
  uiState.lastPoolRenderKey = poolKey;

  const listEl = document.getElementById('pool-list');
  listEl.innerHTML = '';

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'mr-meta';
    empty.style.padding = '12px 6px';
    empty.textContent = tr('poolEmpty');
    listEl.appendChild(empty);
    return;
  }

  for (const conv of filtered) {
    const isSeated = seatedConvIds.has(conv.id);
    const card = document.createElement('div');
    card.className = `pool-card ${isSeated ? 'is-seated' : ''}`;
    card.draggable = !isSeated;

    if (!isSeated) {
      card.addEventListener('dragstart', (ev) => {
        ev.dataTransfer.setData(
          'application/x-mr-pool-conv',
          JSON.stringify({
            convId: conv.id,
            origTitle: conv.title || conv.summary || conv.id.slice(0, 8),
            projectId: conv.projectId || '',
          }),
        );
        ev.dataTransfer.effectAllowed = 'copy';
      });
    }

    const top = document.createElement('div');
    top.className = 'pool-card-top';

    const titleWrap = document.createElement('div');
    titleWrap.style.display = 'flex';
    titleWrap.style.alignItems = 'center';
    titleWrap.style.gap = '6px';
    titleWrap.style.minWidth = '0';

    if (!uiState.advancedOpen) {
      const quickDot = document.createElement('span');
      quickDot.className = `mr-dot ${conv.runState === 'RUN_STATE_RUNNING' ? 'is-running' : 'is-idle'}`;
      titleWrap.appendChild(quickDot);
    }

    const title = document.createElement('div');
    title.className = 'pool-card-title';
    title.textContent = conv.title || conv.summary || conv.id;
    titleWrap.appendChild(title);

    const addBtn = document.createElement('button');
    addBtn.className = 'mr-btn mr-btn-sm';
    addBtn.type = 'button';
    addBtn.textContent = isSeated
      ? tr('seatedBtn')
      : uiState.advancedOpen
        ? tr('seatAddBtn')
        : tr('quickSeatAddBtn');
    addBtn.disabled = isSeated;
    addBtn.addEventListener('click', () => addConversationToSeat(conv));

    top.appendChild(titleWrap);
    top.appendChild(addBtn);

    const meta = document.createElement('div');
    meta.className = 'pool-card-meta mr-advanced-only';

    const dot = document.createElement('span');
    dot.className = `mr-dot ${conv.runState === 'RUN_STATE_RUNNING' ? 'is-running' : 'is-idle'}`;
    meta.appendChild(dot);

    const stateTxt = document.createElement('span');
    stateTxt.textContent = conv.runState === 'RUN_STATE_RUNNING' ? tr('convBusy') : tr('convIdle');
    meta.appendChild(stateTxt);

    const tokText = formatTokens(conv.contextHealth?.contextTokens);
    if (tokText) {
      const h = document.createElement('span');
      const health = conv.contextHealth?.health || 'ok';
      h.className = `mr-badge ${health === 'high' ? 'is-err' : health === 'warn' ? 'is-warn' : 'is-ok'}`;
      h.textContent = tokText;
      meta.appendChild(h);
    }

    const projLabel = conv.projectName || tr('unassignedProject');
    if (projLabel) {
      const projBadge = document.createElement('span');
      projBadge.className = 'mr-badge';
      projBadge.textContent = projLabel;
      meta.appendChild(projBadge);
    }

    card.appendChild(top);
    card.appendChild(meta);
    listEl.appendChild(card);
  }
}

function _bindSeatDropHandlers(el, seat) {
  el.draggable = uiState.editingSeatId !== seat.id;
  el.dataset.seatId = seat.id;

  el.addEventListener('dragstart', (ev) => {
    ev.dataTransfer.setData('application/x-mr-seat-id', seat.id);
    ev.dataTransfer.effectAllowed = 'move';
  });

  el.addEventListener('dragover', (ev) => {
    ev.preventDefault();
  });

  el.addEventListener('drop', async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const draggedSeatId = ev.dataTransfer.getData('application/x-mr-seat-id');
    const poolJson = ev.dataTransfer.getData('application/x-mr-pool-conv');
    const targetIndex = uiState.seats.findIndex((s) => s.id === seat.id);
    if (draggedSeatId && draggedSeatId !== seat.id) {
      const order = uiState.seats.map((s) => s.id).filter((id) => id !== draggedSeatId);
      order.splice(targetIndex, 0, draggedSeatId);
      await reorderSeats(order);
    } else if (poolJson) {
      const payload = JSON.parse(poolJson);
      await addConversationToSeat(
        { id: payload.convId, title: payload.origTitle, projectId: payload.projectId },
        targetIndex,
      );
    }
  });
}

function renderSeatStrip() {
  const strip = document.getElementById('seat-strip');
  document.getElementById('seats-count').textContent = tr('seatsCount', { count: uiState.seats.length });
  const seatsHeading = document.getElementById('seats-heading');
  if (seatsHeading) {
    seatsHeading.textContent = uiState.advancedOpen ? tr('seatsHeading') : tr('quickSeatsHeading');
  }

  // Do not rebuild DOM while user is typing an inline alias edit
  if (uiState.editingSeatId && strip.contains(document.activeElement)) {
    return;
  }

  const convMap = new Map(uiState.conversations.map((c) => [c.id, c]));
  const seatRenderKey = JSON.stringify({
    lang: uiState.lang,
    advancedOpen: uiState.advancedOpen,
    poolCollapsed: uiState.poolCollapsed,
    editingSeatId: uiState.editingSeatId,
    seats: uiState.seats.map((seat) => {
      const conv = convMap.get(seat.conv_id);
      const activeDispatch = uiState.dispatches.find(
        (d) => d.seat_id === seat.id && ['queued_busy', 'sending', 'waiting_reply'].includes(d.status),
      );
      return [
        seat.id,
        seat.position,
        seat.alias,
        seat.auto_wake,
        seat.is_temp_goldfish,
        seat.preferred_model,
        conv?.runState || '',
        activeDispatch?.status || '',
        uiState.selectedSeatIds.has(seat.id),
      ];
    }),
  });

  if (seatRenderKey === uiState.lastSeatRenderKey) {
    return;
  }
  uiState.lastSeatRenderKey = seatRenderKey;

  strip.innerHTML = '';
  if (uiState.seats.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'seat-empty seat-empty-row';
    const msg = document.createElement('span');
    msg.textContent = uiState.poolCollapsed ? tr('quickSeatsEmptyCollapsed') : tr('seatsEmpty');
    empty.appendChild(msg);
    if (uiState.poolCollapsed) {
      const openPoolBtn = document.createElement('button');
      openPoolBtn.type = 'button';
      openPoolBtn.className = 'mr-btn mr-btn-sm mr-btn-primary';
      openPoolBtn.textContent = tr('quickAddChatsBtn');
      openPoolBtn.addEventListener('click', () => {
        uiState.poolCollapsed = false;
        uiState.lastPoolRenderKey = '';
        uiState.lastSeatRenderKey = '';
        renderPool();
        renderSeatStrip();
      });
      empty.appendChild(openPoolBtn);
    }
    strip.appendChild(empty);
    return;
  }

  for (const seat of uiState.seats) {
    const conv = convMap.get(seat.conv_id);
    const activeDispatch = uiState.dispatches.find(
      (d) => d.seat_id === seat.id && ['queued_busy', 'sending', 'waiting_reply'].includes(d.status),
    );
    const isSelected = uiState.selectedSeatIds.has(seat.id);
    const isBusy = conv?.runState === 'RUN_STATE_RUNNING' || Boolean(activeDispatch);

    if (!uiState.advancedOpen) {
      const chip = document.createElement('div');
      chip.className = `seat-chip ${activeDispatch ? 'is-working' : ''}`;
      _bindSeatDropHandlers(chip, seat);

      const dot = document.createElement('span');
      dot.className = `mr-dot ${isBusy ? 'is-running' : 'is-idle'}`;
      chip.appendChild(dot);

      const nameEl = document.createElement('span');
      nameEl.className = 'seat-chip-name';
      nameEl.textContent = `${seat.position + 1}. ${seat.alias}`;
      nameEl.title = seat.orig_title || seat.alias;
      chip.appendChild(nameEl);

      if (seat.is_temp_goldfish) {
        const gfBadge = document.createElement('span');
        gfBadge.className = 'mr-badge is-goldfish';
        gfBadge.textContent = tr('goldfishBadge');
        chip.appendChild(gfBadge);
      }

      const rmBtn = document.createElement('button');
      rmBtn.className = 'seat-chip-rm';
      rmBtn.type = 'button';
      rmBtn.textContent = '×';
      rmBtn.title = tr('removeSeatTitle');
      rmBtn.addEventListener('click', async () => {
        const res = await apiPost('/api/seats/remove', { seatId: seat.id });
        if (!res.ok) showToast(formatApiError(res, 'toastAddSeatFailed'));
        await fetchState({ force: true });
      });
      chip.appendChild(rmBtn);
      strip.appendChild(chip);
      continue;
    }

    const card = document.createElement('div');
    card.className = `seat-card ${isSelected ? 'is-selected' : ''} ${activeDispatch ? 'is-working' : ''}`;
    _bindSeatDropHandlers(card, seat);

    // Top row: position + dot + alias (or inline input) + remove
    const top = document.createElement('div');
    top.className = 'seat-card-top';

    const leftTop = document.createElement('div');
    leftTop.style.display = 'flex';
    leftTop.style.alignItems = 'center';
    leftTop.style.gap = '6px';
    leftTop.style.minWidth = '0';

    const dot = document.createElement('span');
    dot.className = `mr-dot ${isBusy ? 'is-running' : 'is-idle'}`;
    leftTop.appendChild(dot);

    if (uiState.editingSeatId === seat.id) {
      const inp = document.createElement('input');
      inp.className = 'mr-input seat-alias-input';
      inp.value = seat.alias;
      let committed = false;
      const commit = async () => {
        if (committed) return;
        committed = true;
        const nextAlias = inp.value.trim();
        uiState.editingSeatId = '';
        if (nextAlias && nextAlias !== seat.alias) {
          await apiPost('/api/seats/update', { seatId: seat.id, alias: nextAlias });
        }
        await fetchState({ force: true });
      };
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') {
          committed = true;
          uiState.editingSeatId = '';
          renderSeatStrip();
        }
      });
      inp.addEventListener('blur', commit);
      leftTop.appendChild(inp);
      setTimeout(() => inp.focus(), 0);
    } else {
      const aliasEl = document.createElement('span');
      aliasEl.className = 'seat-alias';
      aliasEl.textContent = `${seat.position + 1}. ${seat.alias}`;
      aliasEl.title = tr('seatAliasTitle');
      aliasEl.addEventListener('dblclick', () => {
        uiState.editingSeatId = seat.id;
        renderSeatStrip();
      });
      leftTop.appendChild(aliasEl);
    }

    if (seat.is_temp_goldfish) {
      const gfBadge = document.createElement('span');
      gfBadge.className = 'mr-badge is-goldfish';
      gfBadge.textContent = tr('goldfishBadge');
      if (seat.preferred_model) gfBadge.title = seat.preferred_model;
      leftTop.appendChild(gfBadge);
    }

    const rmBtn = document.createElement('button');
    rmBtn.className = 'mr-btn mr-btn-sm mr-btn-ghost';
    rmBtn.type = 'button';
    rmBtn.textContent = '×';
    rmBtn.title = tr('removeSeatTitle');
    rmBtn.addEventListener('click', async () => {
      const res = await apiPost('/api/seats/remove', { seatId: seat.id });
      if (!res.ok) showToast(formatApiError(res, 'toastAddSeatFailed'));
      await fetchState({ force: true });
    });

    top.appendChild(leftTop);
    top.appendChild(rmBtn);

    const sub = document.createElement('div');
    sub.className = 'seat-sub';
    sub.textContent = activeDispatch
      ? dispatchLabel(activeDispatch.status)
      : seat.orig_title || seat.conv_id.slice(0, 8);

    const actions = document.createElement('div');
    actions.className = 'seat-actions';

    const pickBtn = document.createElement('button');
    pickBtn.className = `mr-btn mr-btn-sm ${isSelected ? 'mr-btn-primary' : ''}`;
    pickBtn.type = 'button';
    pickBtn.textContent = isSelected ? tr('selectedBtn') : tr('selectBtn');
    pickBtn.addEventListener('click', () => {
      if (uiState.selectedSeatIds.has(seat.id)) uiState.selectedSeatIds.delete(seat.id);
      else uiState.selectedSeatIds.add(seat.id);
      renderSeatStrip();
      renderStageBar();
    });

    const wakeBtn = document.createElement('button');
    wakeBtn.className = 'mr-btn mr-btn-sm';
    wakeBtn.type = 'button';
    wakeBtn.textContent = seat.auto_wake ? tr('autoWakeOn') : tr('autoWakeOff');
    wakeBtn.title = tr('autoWakeTitle');
    wakeBtn.addEventListener('click', async () => {
      const res = await apiPost('/api/seats/update', { seatId: seat.id, auto_wake: !seat.auto_wake });
      if (!res.ok) showToast(formatApiError(res, 'toastStartFailed'));
      await fetchState({ force: true });
    });

    const jumpBtn = document.createElement('button');
    jumpBtn.className = 'mr-btn mr-btn-sm';
    jumpBtn.type = 'button';
    jumpBtn.textContent = tr('jumpConvBtn');
    jumpBtn.addEventListener('click', () => jumpToConversation(seat.conv_id));

    actions.appendChild(pickBtn);
    actions.appendChild(wakeBtn);
    actions.appendChild(jumpBtn);

    card.appendChild(top);
    card.appendChild(sub);
    card.appendChild(actions);
    strip.appendChild(card);
  }
}

function renderDispatchStrip() {
  const el = document.getElementById('dispatch-strip');
  const active = uiState.dispatches.filter((d) =>
    ['queued_busy', 'queued_waiting', 'sending', 'waiting_reply'].includes(d.status),
  );
  const latestRoundId = uiState.dispatches.length > 0 ? uiState.dispatches[uiState.dispatches.length - 1].round_id : '';
  const policyStopped =
    uiState.activeMeeting?.status !== 'stopped' && latestRoundId
      ? uiState.dispatches.filter((d) => {
          if (d.round_id !== latestRoundId) return false;
          if (d.status === 'error') return true;
          if (d.status !== 'stopped') return false;
          const isUserStopped =
            d.reason_code === 'user_stop' ||
            d.reason_code === 'user_cancel' ||
            d.reason_code === 'goldfish_cleanup_stop' ||
            String(d.reason || '').includes('停止本輪');
          return !isUserStopped;
        })
      : [];
  const visible = active.length > 0 ? active : policyStopped;

  const dispatchKey = JSON.stringify({
    lang: uiState.lang,
    items: visible.map((d) => [d.id, d.status, d.reason_code, d.reason_params_json, d.reason, d.conv_id]),
  });
  if (dispatchKey === uiState.lastDispatchRenderKey) {
    return;
  }
  uiState.lastDispatchRenderKey = dispatchKey;

  if (visible.length === 0) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }

  el.classList.remove('hidden');
  el.innerHTML = '';

  for (const d of visible) {
    const row = document.createElement('div');
    row.className = 'dispatch-row';

    const label = document.createElement('span');
    const detail = formatDispatchReason(d);
    label.textContent = tr('dispatchLine', { label: d.seat_label, reason: detail });
    row.appendChild(label);

    const actions = document.createElement('div');
    actions.className = 'dispatch-actions';

    const canWakeOrForce =
      d.status === 'queued_busy' ||
      d.status === 'queued_waiting' ||
      (d.status === 'stopped' &&
        !d.send_mode &&
        d.round_mode !== 'writeback' &&
        d.reason_code !== 'sidecar_restarted_after_send' &&
        d.reason_code !== 'goldfish_cleanup_stop');

    if (canWakeOrForce) {
      const forceBtn = document.createElement('button');
      forceBtn.className = 'mr-btn mr-btn-sm mr-btn-primary';
      forceBtn.type = 'button';
      forceBtn.textContent = d.status === 'stopped' ? tr('wakeNowBtn') : tr('forceSendBtn');
      forceBtn.addEventListener('click', async () => {
        forceBtn.disabled = true;
        const res = await apiPost('/api/dispatches/force-send', { dispatchId: d.id });
        if (!res.ok) {
          forceBtn.disabled = false;
          showToast(formatApiError(res, 'toastStartFailed'));
        }
        await fetchState({ force: true });
      });
      actions.appendChild(forceBtn);

      if (d.status !== 'stopped') {
        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'mr-btn mr-btn-sm';
        cancelBtn.type = 'button';
        cancelBtn.textContent = tr('cancelBtn');
        cancelBtn.addEventListener('click', async () => {
          const res = await apiPost('/api/dispatches/cancel', { dispatchId: d.id });
          if (!res.ok) showToast(formatApiError(res, 'toastStartFailed'));
          await fetchState({ force: true });
        });
        actions.appendChild(cancelBtn);
      }
    }

    const jumpBtn = document.createElement('button');
    jumpBtn.className = 'mr-btn mr-btn-sm';
    jumpBtn.type = 'button';
    jumpBtn.textContent = tr('viewConvBtn');
    jumpBtn.addEventListener('click', () => jumpToConversation(d.conv_id));
    actions.appendChild(jumpBtn);

    row.appendChild(actions);
    el.appendChild(row);
  }
}

function renderStageBar() {
  const isQuickMode = !uiState.advancedOpen;
  const rawMode = uiState.activeMeeting?.mode;
  const savedComposerMode = ['directed', 'blind', 'round_robin'].includes(rawMode) ? rawMode : 'round_robin';
  const mode = isQuickMode ? 'round_robin' : savedComposerMode;
  const viewMode = getEffectiveViewMode();

  for (const btn of document.querySelectorAll('[data-mode]')) {
    btn.classList.toggle('is-active', btn.dataset.mode === savedComposerMode);
  }
  for (const btn of document.querySelectorAll('[data-view]')) {
    btn.classList.toggle('is-active', btn.dataset.view === viewMode);
  }

  const exchangeBtn = document.getElementById('exchange-replies-btn');
  if (exchangeBtn) {
    const hasSeatReply = uiState.messages.some((m) => m.sender_kind === 'seat' && String(m.content || '').trim());
    const rounds = uiState.relayTurns || 1;
    exchangeBtn.textContent = rounds > 1 ? tr('exchangeRepliesBtnCount', { n: rounds }) : tr('exchangeRepliesBtn');
    exchangeBtn.disabled = uiState.seats.length < 2 || !hasSeatReply || hasActiveDispatches();
  }

  const hint = document.getElementById('composer-hint');
  if (hint) {
    if (mode === 'directed') {
      hint.textContent =
        uiState.selectedSeatIds.size > 0
          ? tr('hintDirectedSelected', { count: uiState.selectedSeatIds.size })
          : tr('hintDirectedDefault');
    } else if (mode === 'blind') {
      hint.textContent = tr('hintBlind', { count: uiState.seats.length });
    } else if (mode === 'cross_review') {
      hint.textContent = tr('hintCrossReview');
    } else {
      hint.textContent = tr('hintRoundRobin', { count: uiState.seats.length, turns: uiState.relayTurns || 5 });
    }
  }

  const warnEl = document.getElementById('turns-warn-hint');
  if (warnEl) {
    const turns = uiState.relayTurns || 5;
    if (mode === 'round_robin' && uiState.seats.length === 1) {
      warnEl.textContent = tr('turnsSingleSeatHint');
      warnEl.classList.remove('hidden');
    } else if (mode === 'round_robin' && uiState.seats.length > turns) {
      warnEl.textContent = tr('turnsSkipSeatsHint', { turns, count: uiState.seats.length });
      warnEl.classList.remove('hidden');
    } else {
      warnEl.classList.add('hidden');
    }
  }
}

function isStageNearBottom(el, threshold = 80) {
  return el.scrollHeight - el.clientHeight - el.scrollTop <= threshold;
}

function scrollStageToBottom(el, smooth = false) {
  if (smooth && typeof el.scrollTo === 'function') {
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  } else {
    el.scrollTop = el.scrollHeight;
  }
}

function renderJumpLatestButton(container) {
  const existing = container.querySelector('#jump-latest-btn');
  const viewMode = getEffectiveViewMode();
  if (!uiState.hasUnreadBelow || viewMode === 'compare' || viewMode === 'minutes') {
    if (existing) existing.remove();
    return;
  }
  if (existing) {
    existing.textContent = tr('jumpLatestBtn');
    return;
  }
  const btn = document.createElement('button');
  btn.id = 'jump-latest-btn';
  btn.type = 'button';
  btn.className = 'mr-btn mr-btn-sm mr-btn-primary mr-jump-latest-btn';
  btn.textContent = tr('jumpLatestBtn');
  btn.addEventListener('click', () => {
    uiState.hasUnreadBelow = false;
    scrollStageToBottom(container, true);
    btn.remove();
  });
  container.appendChild(btn);
}

function renderStageBody() {
  const body = document.getElementById('stage-body');
  const viewMode = getEffectiveViewMode();

  if (viewMode === 'minutes') {
    uiState.lastStageRenderKey = '';
    uiState.lastStageMeetingId = uiState.meetingId;
    uiState.lastStageViewMode = 'minutes';
    uiState.hasUnreadBelow = false;
    const existingWrap = body.querySelector('.mr-minutes-wrap');
    if (existingWrap && existingWrap.dataset.meetingId === uiState.meetingId && !uiState.forceMinutesRender) {
      return;
    }
    uiState.forceMinutesRender = false;
    renderMinutesView(body);
    return;
  }

  const latestSeq = uiState.messages.length > 0 ? Number(uiState.messages[uiState.messages.length - 1].seq || 0) : 0;
  const stageKey = JSON.stringify({
    lang: uiState.lang,
    advancedOpen: uiState.advancedOpen,
    meetingId: uiState.meetingId,
    viewMode,
    msgCount: uiState.messages.length,
    latestSeq,
    seats: viewMode === 'compare' ? uiState.seats.map((s) => [s.id, s.position, s.alias, s.conv_id]) : [],
  });

  if (stageKey === uiState.lastStageRenderKey) {
    if (viewMode === 'timeline' && uiState.forceScrollBottom) {
      uiState.forceScrollBottom = false;
      uiState.hasUnreadBelow = false;
      scrollStageToBottom(body, true);
      renderJumpLatestButton(body);
    }
    return;
  }

  const prevScrollTop = body.scrollTop;
  const wasNearBottom = isStageNearBottom(body, 80);
  const isNewRoomOrFirstLoad = uiState.meetingId !== uiState.lastStageMeetingId;
  const isNewView = viewMode !== uiState.lastStageViewMode;
  const hasNewMessages = !isNewRoomOrFirstLoad && latestSeq > uiState.lastStageMsgSeq;

  uiState.lastStageRenderKey = stageKey;
  uiState.lastStageMeetingId = uiState.meetingId;
  uiState.lastStageViewMode = viewMode;
  uiState.lastStageMsgSeq = latestSeq;

  body.innerHTML = '';

  if (uiState.messages.length === 0) {
    const empty = document.createElement('div');
    empty.className = uiState.advancedOpen ? 'mr-note' : 'mr-note mr-stage-empty-guide';
    empty.textContent = uiState.advancedOpen ? tr('stageEmpty') : tr('quickStageEmpty');
    body.appendChild(empty);
    uiState.forceScrollBottom = false;
    uiState.hasUnreadBelow = false;
    return;
  }

  if (viewMode === 'compare') {
    renderCompareView(body);
    uiState.forceScrollBottom = false;
    uiState.hasUnreadBelow = false;
    body.scrollTop = isNewRoomOrFirstLoad || isNewView ? 0 : prevScrollTop;
    return;
  }

  renderTimelineView(body);

  if (isNewRoomOrFirstLoad || isNewView) {
    uiState.forceScrollBottom = false;
    uiState.hasUnreadBelow = false;
    scrollStageToBottom(body, false);
  } else if (uiState.forceScrollBottom || (hasNewMessages && wasNearBottom)) {
    uiState.forceScrollBottom = false;
    uiState.hasUnreadBelow = false;
    body.scrollTop = prevScrollTop;
    scrollStageToBottom(body, true);
  } else {
    body.scrollTop = prevScrollTop;
    if (hasNewMessages && !wasNearBottom) {
      uiState.hasUnreadBelow = true;
    }
  }
  renderJumpLatestButton(body);
}

function renderMinutesView(container) {
  container.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'mr-minutes-wrap';
  wrap.dataset.meetingId = uiState.meetingId;

  const toolbar = document.createElement('div');
  toolbar.className = 'mr-minutes-toolbar';

  const leftBtns = document.createElement('div');
  leftBtns.className = 'mr-minutes-toolbar-group';

  const backBtn = document.createElement('button');
  backBtn.className = 'mr-btn mr-btn-sm mr-btn-ghost';
  backBtn.type = 'button';
  backBtn.textContent = tr('backToTimelineBtn');
  backBtn.addEventListener('click', async () => {
    const res = await apiPost('/api/meetings/update', { meetingId: uiState.meetingId, view_mode: 'timeline' });
    if (!res.ok) showToast(formatApiError(res, 'toastStartFailed'));
    await fetchState({ force: true });
  });

  const draftBtn = document.createElement('button');
  draftBtn.className = 'mr-btn mr-btn-sm mr-btn-primary';
  draftBtn.type = 'button';
  draftBtn.textContent = tr('draftMinutesBtn');
  draftBtn.addEventListener('click', () => handleGenerateMinutes(false, draftBtn));

  const aiBtn = document.createElement('button');
  aiBtn.className = 'mr-btn mr-btn-sm';
  aiBtn.type = 'button';
  aiBtn.textContent = tr('aiMinutesBtn');
  aiBtn.addEventListener('click', () => handleGenerateMinutes(true, aiBtn));

  leftBtns.appendChild(backBtn);
  leftBtns.appendChild(draftBtn);
  leftBtns.appendChild(aiBtn);

  const rightDir = document.createElement('div');
  rightDir.className = 'mr-minutes-dir-row';

  const dirInput = document.createElement('input');
  dirInput.id = 'minutes-dir-input';
  dirInput.className = 'mr-input mr-minutes-dir-input';
  dirInput.type = 'text';
  dirInput.placeholder = tr('minutesDirPlaceholder');
  dirInput.value = uiState.defaultMinutesDir || '';
  dirInput.addEventListener('input', (ev) => {
    uiState.defaultMinutesDir = ev.target.value;
  });
  if (!uiState.defaultMinutesDir && uiState.meetingId) {
    const reqMeetingId = uiState.meetingId;
    apiPost('/api/minutes/default-dir', { meetingId: reqMeetingId }).then((res) => {
      if (uiState.meetingId !== reqMeetingId) return;
      if (res?.ok && res.defaultDir && !uiState.defaultMinutesDir) {
        uiState.defaultMinutesDir = res.defaultDir;
        const inp = document.getElementById('minutes-dir-input');
        if (inp) inp.value = res.defaultDir;
      }
    });
  }

  const saveFileBtn = document.createElement('button');
  saveFileBtn.id = 'save-minutes-btn';
  saveFileBtn.className = 'mr-btn mr-btn-sm';
  saveFileBtn.type = 'button';
  saveFileBtn.textContent = tr('saveMdBtn');
  saveFileBtn.addEventListener('click', () => handleSaveMinutesToFile(saveFileBtn));

  rightDir.appendChild(dirInput);
  rightDir.appendChild(saveFileBtn);
  toolbar.appendChild(leftBtns);
  toolbar.appendChild(rightDir);
  wrap.appendChild(toolbar);

  const draft = uiState.minutesDraft;
  if (!draft) {
    const note = document.createElement('div');
    note.className = 'mr-note';
    note.textContent = tr('minutesEmptyNote');
    wrap.appendChild(note);
  } else {
    if (draft.file_path) {
      const pathNote = document.createElement('div');
      pathNote.className = 'mr-meta';
      pathNote.textContent = tr('minutesSavedPath', {
        path: draft.file_path,
        source: draft.generated_by || 'local',
      });
      wrap.appendChild(pathNote);
    }

    const cols = [
      { key: 'consensus', label: tr('colConsensus') },
      { key: 'disagreements', label: tr('colDisagreements') },
      { key: 'open_questions', label: tr('colOpenQuestions') },
      { key: 'blind_spots', label: tr('colBlindSpots') },
    ];
    const grid = document.createElement('div');
    grid.className = 'mr-minutes-grid';

    for (const c of cols) {
      const card = document.createElement('div');
      card.className = 'mr-minutes-card';

      const lbl = document.createElement('label');
      lbl.className = 'mr-section-label';
      lbl.textContent = c.label;

      const ta = document.createElement('textarea');
      ta.className = 'mr-textarea';
      ta.dataset.minutesCol = c.key;
      const items = Array.isArray(draft[c.key]) ? draft[c.key] : [];
      ta.value = items.join('\n');
      ta.addEventListener('input', (ev) => {
        uiState.minutesDirty = true;
        uiState.minutesDraft = {
          ...uiState.minutesDraft,
          [c.key]: String(ev.target.value || '')
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
        };
      });

      card.appendChild(lbl);
      card.appendChild(ta);
      grid.appendChild(card);
    }
    wrap.appendChild(grid);
  }

  // Approved writeback section (Elephant seats ONLY)
  const wbBox = document.createElement('div');
  wbBox.className = 'mr-writeback-box';

  const wbHead = document.createElement('div');
  wbHead.className = 'mr-section-label';
  wbHead.textContent = tr('writebackHeading');
  wbBox.appendChild(wbHead);

  const elephantSeats = uiState.seats.filter((s) => !s.is_temp_goldfish);
  if (elephantSeats.length === 0) {
    const emptyWb = document.createElement('div');
    emptyWb.className = 'mr-meta';
    emptyWb.textContent = tr('writebackNoElephants');
    wbBox.appendChild(emptyWb);
  } else {
    if (!elephantSeats.some((s) => s.id === uiState.selectedWritebackSeatId)) {
      uiState.selectedWritebackSeatId = elephantSeats[0].id;
    }
    const pills = document.createElement('div');
    pills.className = 'mr-seat-pills';
    for (const s of elephantSeats) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `mr-btn mr-btn-sm ${s.id === uiState.selectedWritebackSeatId ? 'mr-btn-primary' : ''}`;
      btn.textContent = s.alias;
      btn.addEventListener('click', () => {
        uiState.selectedWritebackSeatId = s.id;
        uiState.forceMinutesRender = true;
        renderMinutesView(container);
      });
      pills.appendChild(btn);
    }
    wbBox.appendChild(pills);

    if (!uiState.writebackInstruction) {
      const consensusPreview = (uiState.minutesDraft?.consensus || []).slice(0, 3).join('\n- ');
      uiState.writebackInstruction = consensusPreview
        ? tr('writebackDefaultInstructionWithConsensus', { items: consensusPreview })
        : tr('writebackDefaultInstructionFallback');
    }

    const wbTa = document.createElement('textarea');
    wbTa.id = 'wb-instruction-input';
    wbTa.className = 'mr-textarea';
    wbTa.rows = 3;
    wbTa.value = uiState.writebackInstruction;
    wbTa.placeholder = tr('writebackInputPlaceholder');
    wbTa.addEventListener('input', (ev) => {
      uiState.writebackInstruction = ev.target.value;
    });
    wbBox.appendChild(wbTa);

    const wbRow = document.createElement('div');
    wbRow.className = 'dispatch-row';
    const wbHint = document.createElement('span');
    wbHint.className = 'mr-meta';
    const targetSeat = elephantSeats.find((s) => s.id === uiState.selectedWritebackSeatId);
    wbHint.textContent = tr('writebackTargetHint', { alias: targetSeat?.alias || '-' });

    const wbBtn = document.createElement('button');
    wbBtn.id = 'open-writeback-btn';
    wbBtn.className = 'mr-btn mr-btn-sm mr-btn-primary';
    wbBtn.type = 'button';
    wbBtn.textContent = tr('writebackPreviewBtn');
    wbBtn.addEventListener('click', openWritebackDialog);

    wbRow.appendChild(wbHint);
    wbRow.appendChild(wbBtn);
    wbBox.appendChild(wbRow);
  }

  if (uiState.writebacks.length > 0) {
    const histLabel = document.createElement('div');
    histLabel.className = 'mr-meta';
    const locale = uiState.lang === 'en' ? 'en-US' : 'zh-TW';
    const itemsText = uiState.writebacks
      .slice(0, 3)
      .map((w) => `${w.seat_label} (${new Date(w.approved_at).toLocaleTimeString(locale, { hour12: false })})`)
      .join(uiState.lang === 'en' ? ', ' : '、');
    histLabel.textContent = tr('writebackRecentHistory', { items: itemsText });
    wbBox.appendChild(histLabel);
  }

  wrap.appendChild(wbBox);
  container.appendChild(wrap);
}

function renderTimelineView(container) {
  for (const m of uiState.messages) {
    const card = document.createElement('div');
    card.className = `msg-card ${m.sender_kind === 'user' ? 'is-user' : ''}`;

    const head = document.createElement('div');
    head.className = 'msg-head';

    const sender = document.createElement('span');
    sender.className = 'msg-sender';
    sender.textContent = m.sender_label || (m.sender_kind === 'user' ? tr('hostLabel') : tr('participantLabel'));

    const meta = document.createElement('span');
    meta.className = 'mr-meta';
    const locale = uiState.lang === 'en' ? 'en-US' : 'zh-TW';
    const timeStr = new Date(m.created_at).toLocaleTimeString(locale, { hour12: false });
    const extra = [timeStr, m.model, m.send_mode].filter(Boolean).join(' · ');
    meta.textContent = extra;

    head.appendChild(sender);
    head.appendChild(meta);

    const content = document.createElement('div');
    content.className = 'msg-body';
    content.textContent = m.content;

    card.appendChild(head);
    card.appendChild(content);
    container.appendChild(card);
  }
}

function renderCompareView(container) {
  const userMsgs = uiState.messages.filter((m) => m.sender_kind === 'user');
  const latestAgenda = userMsgs[userMsgs.length - 1];
  if (latestAgenda) {
    const promptBanner = document.createElement('div');
    promptBanner.className = 'msg-card is-user';
    const head = document.createElement('div');
    head.className = 'msg-head';
    const senderSpan = document.createElement('span');
    senderSpan.className = 'msg-sender';
    senderSpan.textContent = tr('compareHostHeader');
    head.appendChild(senderSpan);
    const content = document.createElement('div');
    content.className = 'msg-body';
    content.textContent = latestAgenda.content;
    promptBanner.appendChild(head);
    promptBanner.appendChild(content);
    container.appendChild(promptBanner);
  }

  const grid = document.createElement('div');
  grid.className = 'compare-grid';

  for (const seat of uiState.seats) {
    const col = document.createElement('div');
    col.className = 'compare-col';

    const head = document.createElement('div');
    head.className = 'compare-col-head';
    const title = document.createElement('span');
    title.textContent = `${seat.position + 1}. ${seat.alias}`;
    const btn = document.createElement('button');
    btn.className = 'mr-btn mr-btn-sm';
    btn.type = 'button';
    btn.textContent = tr('jumpConvBtn');
    btn.addEventListener('click', () => jumpToConversation(seat.conv_id));
    head.appendChild(title);
    head.appendChild(btn);
    col.appendChild(head);

    const seatMsgs = uiState.messages.filter((m) => m.sender_conv_id === seat.conv_id);
    if (seatMsgs.length === 0) {
      const none = document.createElement('div');
      none.className = 'mr-meta';
      none.textContent = tr('seatNoMessagesYet');
      col.appendChild(none);
    } else {
      for (const m of seatMsgs.slice(-3)) {
        const msgBox = document.createElement('div');
        msgBox.className = 'msg-body';
        msgBox.style.paddingTop = '6px';
        msgBox.style.borderTop = '1px solid var(--mr-border)';
        msgBox.textContent = m.content;
        col.appendChild(msgBox);
      }
    }

    grid.appendChild(col);
  }

  container.appendChild(grid);
}

/* ── Actions ─────────────────────────────────────────────────────── */
async function addConversationToSeat(conv, insertAtIndex = null) {
  const res = await apiPost('/api/seats/add', {
    meetingId: uiState.meetingId,
    convId: conv.id,
    alias: (conv.title || conv.summary || '').slice(0, 20),
    origTitle: conv.title || conv.summary || '',
    projectId: conv.projectId || '',
    insertAtIndex,
  });
  if (!res.ok) {
    showToast(formatApiError(res, 'toastAddSeatFailed'));
    return;
  }
  if (res.alreadySeated) {
    showToast(tr('toastAlreadySeated'));
  }
  await fetchState({ force: true });
}

async function reorderSeats(orderedSeatIds) {
  await apiPost('/api/seats/reorder', {
    meetingId: uiState.meetingId,
    orderedSeatIds,
  });
  await fetchState({ force: true });
}

async function handleStartRound() {
  if (uiState.sending) return;
  if (hasActiveDispatches()) {
    showToast(tr('err_round_already_running'));
    return;
  }
  const input = document.getElementById('agenda-input');
  const prompt = input.value.trim();
  if (!prompt) {
    showToast(tr('toastEnterAgenda'));
    return;
  }
  const sendBtn = document.getElementById('send-round-btn');
  const reqMeetingId = uiState.meetingId;
  const isQuickMode = !uiState.advancedOpen;
  const readOnly = isQuickMode ? true : document.getElementById('readonly-guard-check').checked;
  const savedComposerMode = ['directed', 'blind', 'round_robin'].includes(uiState.activeMeeting?.mode)
    ? uiState.activeMeeting.mode
    : 'round_robin';
  const mode = isQuickMode ? 'round_robin' : savedComposerMode;
  uiState.sending = true;
  sendBtn.disabled = true;
  try {
    const res = await apiPost('/api/rounds/start', {
      meetingId: reqMeetingId,
      mode,
      prompt,
      targetSeatIds: [...uiState.selectedSeatIds],
      readOnly,
      lang: uiState.lang,
      turns: mode === 'round_robin' ? uiState.relayTurns || 5 : undefined,
      persistMode: !isQuickMode,
    });
    if (uiState.meetingId !== reqMeetingId) return;
    if (!res.ok) {
      showToast(formatApiError(res, 'toastStartFailed'));
      return;
    }
    input.value = '';
    uiState.stopNotice = null;
    uiState.forceScrollBottom = true;
    await fetchState({ includeConversations: true, force: true });
  } finally {
    uiState.sending = false;
    sendBtn.disabled = false;
  }
}

async function handleExchangeReplies() {
  if (uiState.sending || hasActiveDispatches()) {
    showToast(tr('err_round_already_running'));
    return;
  }
  const btn = document.getElementById('exchange-replies-btn');
  const agendaInput = document.getElementById('agenda-input');
  const reqMeetingId = uiState.meetingId;
  const prompt = (agendaInput?.value || '').trim();
  const readOnly = document.getElementById('readonly-guard-check').checked;
  uiState.sending = true;
  if (btn) btn.disabled = true;
  try {
    const res = await apiPost('/api/rounds/exchange', {
      meetingId: reqMeetingId,
      prompt,
      targetSeatIds: uiState.selectedSeatIds.size > 0 ? [...uiState.selectedSeatIds] : [],
      readOnly,
      lang: uiState.lang,
      rounds: uiState.relayTurns || 1,
    });
    if (uiState.meetingId !== reqMeetingId) return;
    if (!res.ok) {
      showToast(formatApiError(res, 'toastExchangeFailed'));
      return;
    }
    if (prompt && agendaInput) agendaInput.value = '';
    uiState.stopNotice = null;
    uiState.forceScrollBottom = true;
    await fetchState({ includeConversations: true, force: true });
    showToast(tr('toastExchangeSent'));
  } finally {
    uiState.sending = false;
    renderStageBar();
  }
}

function openEndMeetingDialog() {
  const summaryEl = document.getElementById('end-mtg-summary');
  const gfWrap = document.getElementById('end-mtg-goldfish-wrap');
  const gfChk = document.getElementById('end-mtg-cleanup-gf-check');
  const gfLbl = document.getElementById('end-mtg-goldfish-label');

  if (summaryEl) {
    summaryEl.textContent = tr('endMeetingSummary', {
      title: uiState.activeMeeting?.title || tr('docTitle'),
      seats: uiState.seats.length,
      messages: uiState.messages.length,
    });
  }
  if (gfWrap && gfChk && gfLbl) {
    if (uiState.goldfish.length > 0) {
      gfWrap.classList.remove('hidden');
      gfChk.checked = true;
      gfLbl.textContent = tr('endMeetingCleanupGoldfish', { count: uiState.goldfish.length });
    } else {
      gfWrap.classList.add('hidden');
      gfChk.checked = false;
    }
  }
  document.getElementById('end-meeting-dialog').showModal();
}

async function handleCloseMeeting(action = 'archive') {
  const archiveBtn = document.getElementById('end-mtg-archive-btn');
  const deleteBtn = document.getElementById('end-mtg-delete-btn');
  const cleanupGoldfish =
    uiState.goldfish.length > 0 && Boolean(document.getElementById('end-mtg-cleanup-gf-check')?.checked);
  if (archiveBtn) archiveBtn.disabled = true;
  if (deleteBtn) deleteBtn.disabled = true;
  try {
    const res = await apiPost('/api/meetings/close', {
      meetingId: uiState.meetingId,
      action,
      cleanupGoldfish,
      goldfishConvIds: uiState.goldfish.map((g) => g.conv_id),
      lang: uiState.lang,
    });
    if (!res.ok) {
      showToast(formatApiError(res, 'toastMeetingCloseFailed'));
      await fetchState({ includeConversations: true, force: true });
      return;
    }
    document.getElementById('end-meeting-dialog').close();
    uiState.meetingId = res.nextMeetingId || '';
    resetRoomScopedState();
    const delCnt = res.cleanupResult?.deleted?.length || 0;
    const failCnt = res.cleanupResult?.failed?.length || 0;
    const blkCnt = res.cleanupResult?.blocked?.length || 0;
    if (action === 'archive' && (failCnt > 0 || blkCnt > 0)) {
      showToast(tr('toastMeetingArchivedPartial', { deleted: delCnt, failed: failCnt, blocked: blkCnt }));
    } else {
      showToast(action === 'delete' ? tr('toastMeetingDeleted') : tr('toastMeetingArchived'));
    }
    await fetchState({ includeConversations: true, force: true });
  } finally {
    if (archiveBtn) archiveBtn.disabled = false;
    if (deleteBtn) deleteBtn.disabled = false;
  }
}

async function handleStopAll() {
  const res = await apiPost('/api/meetings/stop', { meetingId: uiState.meetingId });
  if (res.ok) {
    uiState.stopNotice = res;
    showToast(tr('toastStopped', { count: res.stoppedCount }));
    await fetchState({ force: true });
  }
}

function openGoldfishDialog() {
  const dlg = document.getElementById('goldfish-dialog');
  const presetWrap = document.getElementById('gf-model-presets');
  const presets =
    uiState.goldfishPresets.length > 0
      ? uiState.goldfishPresets
      : [
          { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5' },
          { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5' },
          { id: 'pro', label: 'Gemini Pro' },
          { id: 'flash', label: 'Gemini Flash' },
        ];

  presetWrap.innerHTML = '';
  for (const p of presets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `mr-btn mr-btn-sm mr-preset-btn ${p.id === uiState.selectedGoldfishModel ? 'is-active' : ''}`;
    btn.textContent = p.label;
    btn.title = (uiState.lang === 'en' ? p.descEn || p.desc : p.desc) || p.id;
    btn.addEventListener('click', () => {
      uiState.selectedGoldfishModel = p.id;
      for (const b of presetWrap.querySelectorAll('.mr-preset-btn')) {
        b.classList.toggle('is-active', b === btn);
      }
    });
    presetWrap.appendChild(btn);
  }
  dlg.showModal();
}

async function handleSpawnGoldfish(mode = 'single') {
  const dlg = document.getElementById('goldfish-dialog');
  const reqMeetingId = uiState.meetingId;
  const alias = document.getElementById('gf-alias-input').value.trim();
  const rolePrompt = document.getElementById('gf-role-input').value.trim();
  const oneBtn = document.getElementById('gf-spawn-one-btn');
  const dualBtn = document.getElementById('gf-spawn-dual-btn');
  oneBtn.disabled = true;
  dualBtn.disabled = true;
  try {
    const payload =
      mode === 'dual'
        ? {
            meetingId: reqMeetingId,
            mode: 'dual',
            models: ['claude-sonnet-5-5-high', 'pro'],
            rolePrompt,
            lang: uiState.lang,
          }
        : {
            meetingId: reqMeetingId,
            mode: 'single',
            alias,
            model: uiState.selectedGoldfishModel,
            rolePrompt,
            lang: uiState.lang,
          };
    const res = await apiPost('/api/goldfish/spawn', payload);
    if (uiState.meetingId !== reqMeetingId) return;
    if (!res.ok) {
      showToast(formatApiError(res, 'toastGoldfishFailed'));
      return;
    }
    document.getElementById('gf-alias-input').value = '';
    dlg.close();
    showToast(
      mode === 'dual'
        ? tr('toastGoldfishDualDone', { count: res.seats?.length || 0 })
        : tr('toastGoldfishOneDone', { alias: res.seat?.alias || '' }),
    );
    await fetchState({ includeConversations: true, force: true });
  } finally {
    oneBtn.disabled = false;
    dualBtn.disabled = false;
  }
}

async function handleCrossReview() {
  const btn = document.getElementById('cross-review-btn');
  const reqMeetingId = uiState.meetingId;
  const focusPrompt = document.getElementById('agenda-input').value.trim();
  const readOnly = document.getElementById('readonly-guard-check').checked;
  btn.disabled = true;
  try {
    const res = await apiPost('/api/rounds/cross-review', {
      meetingId: reqMeetingId,
      focusPrompt,
      targetSeatIds: uiState.selectedSeatIds.size > 0 ? [...uiState.selectedSeatIds] : [],
      readOnly,
      lang: uiState.lang,
    });
    if (uiState.meetingId !== reqMeetingId) return;
    if (!res.ok) {
      showToast(formatApiError(res, 'toastCrossReviewFailed'));
      return;
    }
    if (focusPrompt) document.getElementById('agenda-input').value = '';
    uiState.stopNotice = null;
    uiState.forceScrollBottom = true;
    await fetchState({ includeConversations: true, force: true });
    showToast(tr('toastCrossReviewSent'));
  } finally {
    btn.disabled = false;
  }
}

async function handleGenerateMinutes(useAi, triggerBtn) {
  const reqMeetingId = uiState.meetingId;
  if (triggerBtn) triggerBtn.disabled = true;
  try {
    if (useAi) showToast(tr('toastMinutesAiRunning'));
    const res = await apiPost('/api/minutes/generate', {
      meetingId: reqMeetingId,
      useAi,
      lang: uiState.lang,
    });
    if (uiState.meetingId !== reqMeetingId) return;
    if (!res.ok) {
      showToast(formatApiError(res, 'toastMinutesFailed'));
      return;
    }
    uiState.minutesDraft = res.minutes;
    uiState.minutesDirty = false;
    uiState.forceMinutesRender = true;
    if (res.defaultDir && !uiState.defaultMinutesDir) {
      uiState.defaultMinutesDir = res.defaultDir;
    }
    showToast(
      res.fallbackReason ? tr('toastMinutesFallback', { reason: res.fallbackReason }) : tr('toastMinutesUpdated'),
    );
    await fetchState({ force: true });
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

async function handleSaveMinutesToFile(triggerBtn) {
  if (!uiState.minutesDraft) {
    showToast(tr('toastSaveNeedDraft'));
    return;
  }
  const reqMeetingId = uiState.meetingId;
  if (triggerBtn) triggerBtn.disabled = true;
  try {
    const targetDir = document.getElementById('minutes-dir-input')?.value.trim() || uiState.defaultMinutesDir;
    const res = await apiPost('/api/minutes/save', {
      meetingId: reqMeetingId,
      minutesId: uiState.minutesDraft.id,
      title: uiState.minutesDraft.title,
      consensus: uiState.minutesDraft.consensus,
      disagreements: uiState.minutesDraft.disagreements,
      open_questions: uiState.minutesDraft.open_questions,
      blind_spots: uiState.minutesDraft.blind_spots,
      action_items: uiState.minutesDraft.action_items,
      targetDir,
      lang: uiState.lang,
    });
    if (uiState.meetingId !== reqMeetingId) return;
    if (!res.ok) {
      showToast(formatApiError(res, 'toastSaveFailed'));
      return;
    }
    uiState.minutesDraft = res.minutes;
    uiState.minutesDirty = false;
    uiState.forceMinutesRender = true;
    showToast(tr('toastSavedFile', { path: res.filePath }));
    await fetchState({ force: true });
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

function openWritebackDialog() {
  const elephantSeats = uiState.seats.filter((s) => !s.is_temp_goldfish);
  const target = elephantSeats.find((s) => s.id === uiState.selectedWritebackSeatId);
  const instruction = (document.getElementById('wb-instruction-input')?.value || uiState.writebackInstruction || '').trim();
  if (!target) {
    showToast(tr('toastWbNeedSeat'));
    return;
  }
  if (!instruction) {
    showToast(tr('toastWbNeedText'));
    return;
  }
  uiState.writebackInstruction = instruction;

  document.getElementById('wb-target-meta').textContent = tr('wbTargetMeta', {
    alias: target.alias,
    id: target.conv_id.slice(0, 8),
  });
  document.getElementById('wb-file-meta').textContent = uiState.minutesDraft?.file_path
    ? tr('wbFileMetaSaved', { path: uiState.minutesDraft.file_path })
    : tr('wbFileMetaUnsaved');
  document.getElementById('wb-preview-text').textContent = instruction;

  const chk = document.getElementById('wb-approve-check');
  const confirmBtn = document.getElementById('wb-confirm-btn');
  chk.checked = false;
  confirmBtn.disabled = true;

  document.getElementById('writeback-dialog').showModal();
}

async function handleConfirmWriteback() {
  const chk = document.getElementById('wb-approve-check');
  if (!chk.checked) return;
  const reqMeetingId = uiState.meetingId;
  const confirmBtn = document.getElementById('wb-confirm-btn');
  confirmBtn.disabled = true;
  try {
    const res = await apiPost('/api/minutes/approve-dispatch', {
      meetingId: reqMeetingId,
      minutesId: uiState.minutesDraft?.id || '',
      seatId: uiState.selectedWritebackSeatId,
      instruction: uiState.writebackInstruction,
      minutesFilePath: uiState.minutesDraft?.file_path || '',
      approved: true,
      lang: uiState.lang,
    });
    if (uiState.meetingId !== reqMeetingId) {
      document.getElementById('writeback-dialog').close();
      return;
    }
    if (!res.ok) {
      showToast(formatApiError(res, 'toastWbFailed'));
      return;
    }
    document.getElementById('writeback-dialog').close();
    showToast(tr('toastWbDone'));
    await fetchState({ includeConversations: true, force: true });
  } finally {
    confirmBtn.disabled = !chk.checked;
  }
}

function openCleanupDialog() {
  const listEl = document.getElementById('cleanup-list');
  const confirmBtn = document.getElementById('cleanup-confirm-btn');
  listEl.innerHTML = '';

  if (uiState.goldfish.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'mr-note';
    empty.textContent = tr('cleanupEmpty');
    listEl.appendChild(empty);
    confirmBtn.disabled = true;
  } else {
    confirmBtn.disabled = false;
    for (const g of uiState.goldfish) {
      const row = document.createElement('div');
      row.className = 'cleanup-row';

      const left = document.createElement('label');
      left.className = 'mr-check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.dataset.cleanupConvId = g.conv_id;
      cb.addEventListener('change', () => {
        const anyChecked = [...listEl.querySelectorAll('input[data-cleanup-conv-id]')].some((c) => c.checked);
        confirmBtn.disabled = !anyChecked;
      });
      const txt = document.createElement('span');
      txt.textContent = tr('cleanupRowLabel', {
        alias: g.alias,
        model: g.model || 'pro',
        id: g.conv_id.slice(0, 8),
      });
      left.appendChild(cb);
      left.appendChild(txt);

      const jumpBtn = document.createElement('button');
      jumpBtn.className = 'mr-btn mr-btn-sm';
      jumpBtn.type = 'button';
      jumpBtn.textContent = tr('cleanupJumpBtn');
      jumpBtn.addEventListener('click', () => jumpToConversation(g.conv_id));

      row.appendChild(left);
      row.appendChild(jumpBtn);
      listEl.appendChild(row);
    }
  }
  document.getElementById('cleanup-dialog').showModal();
}

async function handleConfirmCleanup() {
  const listEl = document.getElementById('cleanup-list');
  const convIds = [...listEl.querySelectorAll('input[data-cleanup-conv-id]')]
    .filter((c) => c.checked)
    .map((c) => c.dataset.cleanupConvId);
  if (convIds.length === 0) {
    showToast(tr('toastCleanupNeedSelection'));
    return;
  }
  const confirmBtn = document.getElementById('cleanup-confirm-btn');
  confirmBtn.disabled = true;
  try {
    const res = await apiPost('/api/goldfish/cleanup', {
      meetingId: uiState.meetingId,
      convIds,
      confirmed: true,
    });
    document.getElementById('cleanup-dialog').close();
    const delCount = res.deleted?.length || 0;
    const failCount = res.failed?.length || 0;
    const blkCount = res.blocked?.length || 0;
    showToast(
      failCount > 0
        ? tr('toastCleanupPartial', { deleted: delCount, failed: failCount, blocked: blkCount })
        : blkCount > 0
          ? tr('toastCleanupBlocked', { deleted: delCount, blocked: blkCount })
          : tr('toastCleanupDone', { deleted: delCount }),
    );
    await fetchState({ includeConversations: true, force: true });
  } finally {
    confirmBtn.disabled = false;
  }
}

/* ── Event Binding ───────────────────────────────────────────────── */
function bindEvents() {
  if (isSidebarView) {
    document.getElementById('sb-stop-btn').addEventListener('click', handleStopAll);
    return;
  }

  document.getElementById('lang-toggle-btn').addEventListener('click', () => {
    const next = uiState.lang === 'en' ? 'zh-Hant' : 'en';
    uiState.lang = I18N ? I18N.saveLang(next) : next;
    uiState.lastPoolRenderKey = '';
    uiState.lastSeatRenderKey = '';
    uiState.lastDispatchRenderKey = '';
    uiState.lastMeetingsSelectKey = '';
    uiState.lastProjectFilterKey = '';
    uiState.lastStageRenderKey = '';
    uiState.forceMinutesRender = true;
    applyStaticI18n();
    renderAll();
  });

  document.getElementById('toggle-pool-btn').addEventListener('click', () => {
    uiState.poolCollapsed = !uiState.poolCollapsed;
    uiState.lastPoolRenderKey = '';
    uiState.lastSeatRenderKey = '';
    renderPool();
    renderSeatStrip();
  });

  document.getElementById('refresh-convs-btn').addEventListener('click', async () => {
    await fetchState({ includeConversations: true, force: true });
    showToast(tr('toastRefreshed'));
  });

  document.getElementById('new-meeting-btn').addEventListener('click', async () => {
    const usedTitles = new Set(uiState.meetings.map((mt) => mt.title));
    let num = uiState.meetings.length + 1;
    while (usedTitles.has(`${tr('newMeetingTitlePrefix')}${num}`)) {
      num += 1;
    }
    const res = await apiPost('/api/meetings/create', {
      title: `${tr('newMeetingTitlePrefix')}${num}`,
      lang: uiState.lang,
    });
    if (res.ok && res.meeting) {
      uiState.meetingId = res.meeting.id;
      resetRoomScopedState();
      await fetchState({ includeConversations: true, force: true });
    }
  });

  document.getElementById('end-meeting-btn').addEventListener('click', openEndMeetingDialog);
  document.getElementById('exchange-replies-btn').addEventListener('click', handleExchangeReplies);

  document.getElementById('meeting-select').addEventListener('change', async (ev) => {
    const nextId = ev.target.value;
    if (!nextId || nextId === uiState.meetingId) return;
    uiState.meetingId = nextId;
    resetRoomScopedState();
    await fetchState({ includeConversations: true, force: true });
  });

  const setAdvancedOpen = (nextOpen) => {
    const stageBody = document.getElementById('stage-body');
    const keepBottom = stageBody && isStageNearBottom(stageBody, 80);
    uiState.advancedOpen = Boolean(nextOpen);
    uiState.lastPoolRenderKey = '';
    uiState.lastSeatRenderKey = '';
    uiState.lastStageRenderKey = '';
    uiState.forceMinutesRender = true;
    if (keepBottom) uiState.forceScrollBottom = true;
    renderAll();
  };

  document.getElementById('toggle-advanced-btn').addEventListener('click', () => {
    setAdvancedOpen(!uiState.advancedOpen);
  });

  document.getElementById('close-advanced-btn').addEventListener('click', () => {
    setAdvancedOpen(false);
  });

  document.getElementById('open-goldfish-btn').addEventListener('click', openGoldfishDialog);
  document.getElementById('cross-review-btn').addEventListener('click', handleCrossReview);
  document.getElementById('open-minutes-btn').addEventListener('click', async () => {
    uiState.forceMinutesRender = true;
    const res = await apiPost('/api/meetings/update', {
      meetingId: uiState.meetingId,
      view_mode: 'minutes',
    });
    if (!res.ok) showToast(formatApiError(res, 'toastStartFailed'));
    await fetchState({ force: true });
  });
  document.getElementById('open-cleanup-btn').addEventListener('click', openCleanupDialog);

  // Dialog backdrop & button wiring
  for (const id of ['goldfish-dialog', 'writeback-dialog', 'cleanup-dialog', 'end-meeting-dialog']) {
    const dlg = document.getElementById(id);
    dlg.addEventListener('click', (ev) => {
      if (ev.target === dlg) dlg.close();
    });
  }

  document.getElementById('gf-close-btn').addEventListener('click', () => document.getElementById('goldfish-dialog').close());
  document.getElementById('gf-cancel-btn').addEventListener('click', () => document.getElementById('goldfish-dialog').close());
  document.getElementById('gf-spawn-one-btn').addEventListener('click', () => handleSpawnGoldfish('single'));
  document.getElementById('gf-spawn-dual-btn').addEventListener('click', () => handleSpawnGoldfish('dual'));

  document.getElementById('wb-close-btn').addEventListener('click', () => document.getElementById('writeback-dialog').close());
  document.getElementById('wb-cancel-btn').addEventListener('click', () => document.getElementById('writeback-dialog').close());
  document.getElementById('wb-approve-check').addEventListener('change', (ev) => {
    document.getElementById('wb-confirm-btn').disabled = !ev.target.checked;
  });
  document.getElementById('wb-confirm-btn').addEventListener('click', handleConfirmWriteback);

  document.getElementById('cleanup-close-btn').addEventListener('click', () => document.getElementById('cleanup-dialog').close());
  document.getElementById('cleanup-cancel-btn').addEventListener('click', () => document.getElementById('cleanup-dialog').close());
  document.getElementById('cleanup-confirm-btn').addEventListener('click', handleConfirmCleanup);

  document.getElementById('end-mtg-close-btn').addEventListener('click', () => document.getElementById('end-meeting-dialog').close());
  document.getElementById('end-mtg-cancel-btn').addEventListener('click', () => document.getElementById('end-meeting-dialog').close());
  document.getElementById('end-mtg-archive-btn').addEventListener('click', () => handleCloseMeeting('archive'));
  document.getElementById('end-mtg-delete-btn').addEventListener('click', () => handleCloseMeeting('delete'));

  document.getElementById('stop-round-btn').addEventListener('click', handleStopAll);

  const turnsSelect = document.getElementById('relay-turns-select');
  if (turnsSelect) {
    turnsSelect.addEventListener('change', (ev) => {
      const n = Number(ev.target.value);
      uiState.relayTurns = n >= 1 && n <= 5 ? n : 1;
      renderStageBar();
    });
  }

  document.getElementById('pool-search').addEventListener('input', (ev) => {
    uiState.poolSearch = ev.target.value || '';
    renderPool();
  });

  document.getElementById('pool-project-filter').addEventListener('change', (ev) => {
    uiState.poolProjectFilter = ev.target.value || 'all';
    renderPool();
  });

  for (const btn of document.querySelectorAll('[data-pool-filter]')) {
    btn.addEventListener('click', () => {
      uiState.poolFilter = btn.dataset.poolFilter;
      for (const b of document.querySelectorAll('[data-pool-filter]')) {
        b.classList.toggle('is-active', b === btn);
      }
      renderPool();
    });
  }

  for (const btn of document.querySelectorAll('[data-mode]')) {
    btn.addEventListener('click', async () => {
      const res = await apiPost('/api/meetings/update', {
        meetingId: uiState.meetingId,
        mode: btn.dataset.mode,
      });
      if (!res.ok) showToast(formatApiError(res, 'toastStartFailed'));
      await fetchState({ force: true });
    });
  }

  for (const btn of document.querySelectorAll('[data-view]')) {
    btn.addEventListener('click', async () => {
      const res = await apiPost('/api/meetings/update', {
        meetingId: uiState.meetingId,
        view_mode: btn.dataset.view,
      });
      if (!res.ok) showToast(formatApiError(res, 'toastStartFailed'));
      await fetchState({ force: true });
    });
  }

  const strip = document.getElementById('seat-strip');
  strip.addEventListener('dragover', (ev) => {
    ev.preventDefault();
    strip.classList.add('is-drop-over');
  });
  strip.addEventListener('dragleave', () => {
    strip.classList.remove('is-drop-over');
  });
  strip.addEventListener('drop', async (ev) => {
    ev.preventDefault();
    strip.classList.remove('is-drop-over');
    const poolJson = ev.dataTransfer.getData('application/x-mr-pool-conv');
    if (poolJson) {
      const payload = JSON.parse(poolJson);
      await addConversationToSeat({
        id: payload.convId,
        title: payload.origTitle,
        projectId: payload.projectId,
      });
    }
  });

  document.getElementById('send-round-btn').addEventListener('click', handleStartRound);
  document.getElementById('agenda-input').addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      handleStartRound();
    }
  });

  const stageBody = document.getElementById('stage-body');
  if (stageBody) {
    stageBody.addEventListener(
      'scroll',
      () => {
        if (uiState.hasUnreadBelow && isStageNearBottom(stageBody, 80)) {
          uiState.hasUnreadBelow = false;
          stageBody.querySelector('#jump-latest-btn')?.remove();
        }
      },
      { passive: true },
    );
  }

  const roomEl = document.querySelector('.mr-room');
  if (roomEl) {
    roomEl.addEventListener('click', (ev) => {
      if (window.innerWidth <= 560 && !uiState.poolCollapsed && !ev.target.closest('button')) {
        uiState.poolCollapsed = true;
        uiState.lastPoolRenderKey = '';
        uiState.lastSeatRenderKey = '';
        renderPool();
        renderSeatStrip();
      }
    });
  }
}

/* ── Boot ────────────────────────────────────────────────────────── */
if (isSidebarView) {
  document.body.classList.add('is-sidebar');
  document.getElementById('sidebar-root').classList.remove('hidden');
} else {
  document.getElementById('app-root').classList.remove('hidden');
}

applyStaticI18n();
bindEvents();
fetchState({ includeConversations: true, force: true });
