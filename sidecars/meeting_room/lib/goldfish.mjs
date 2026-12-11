/**
 * Goldfish Red-Team Manager:
 * - Spawns blank, zero-history temporary conversations via ConversationService/CreateConversation
 * - Supports single-seat and 2-model cross-critique team spawning
 * - Enforces guard_delete: refuses DeleteConversation for any non-whitelisted or Elephant conversation
 */

import {
  DEFAULT_GOLDFISH_ROLE_PROMPT,
  DEFAULT_GOLDFISH_ROLE_PROMPT_EN,
  GOLDFISH_MODEL_PRESETS,
  normalizeLang,
} from './config.mjs';

function shortModelTag(modelId) {
  const preset = GOLDFISH_MODEL_PRESETS.find((p) => p.id === modelId);
  if (preset) {
    if (preset.label.includes('Sonnet')) return 'Sonnet';
    if (preset.label.includes('Opus')) return 'Opus';
    if (preset.label.includes('Pro')) return 'Pro';
    if (preset.label.includes('Flash')) return 'Flash';
  }
  return String(modelId || 'Pro').slice(0, 14);
}

export class GoldfishManager {
  constructor({ store, agyClient, bus }) {
    this.store = store;
    this.agyClient = agyClient;
    this.bus = bus;
  }

  resolveProjectId(meetingId) {
    const seats = this.store.listSeats(meetingId);
    const elephantWithProj = seats.find((s) => !s.is_temp_goldfish && s.project_id);
    if (elephantWithProj) return elephantWithProj.project_id;
    const anyWithProj = seats.find((s) => s.project_id);
    if (anyWithProj) return anyWithProj.project_id;
    return this.agyClient.config?.projectId || '';
  }

  async spawnGoldfish({
    meetingId,
    alias = '',
    model = 'claude-sonnet-5-5-high',
    rolePrompt = '',
    lang = 'zh-Hant',
  } = {}) {
    const isEn = normalizeLang(lang) === 'en';
    const meeting = this.store.getMeeting(meetingId);
    if (!meeting) {
      return {
        ok: false,
        errorCode: 'meeting_not_found',
        error: isEn ? 'Meeting room not found' : '找不到指定的會議室場次',
      };
    }
    if (meeting.status === 'closed') {
      return {
        ok: false,
        errorCode: 'meeting_closed',
        error: isEn ? 'This meeting room is already closed' : '此會議室已結束，無法加入金魚席位',
      };
    }

    const activeList = this.store.listActiveGoldfish(meetingId);
    const cleanModel = String(model || 'claude-sonnet-5-5-high').trim() || 'claude-sonnet-5-5-high';
    const cleanAlias =
      String(alias || '').trim() ||
      (isEn
        ? `Goldfish #${activeList.length + 1} (${shortModelTag(cleanModel)})`
        : `金魚紅隊 #${activeList.length + 1} (${shortModelTag(cleanModel)})`);
    const cleanRolePrompt =
      String(rolePrompt || '').trim() ||
      (isEn ? DEFAULT_GOLDFISH_ROLE_PROMPT_EN : DEFAULT_GOLDFISH_ROLE_PROMPT);
    const projectId = this.resolveProjectId(meetingId);
    const convTitle = `${isEn ? '[Goldfish Red-Team]' : '[金魚紅隊]'} ${cleanAlias}`;

    const createRes = await this.agyClient.createConversation({
      projectId,
      title: convTitle,
      model: cleanModel,
      tags: ['meeting-room-goldfish'],
      prompt: null,
    });

    if (!createRes.ok || !createRes.convId) {
      const reason = createRes.error || `HTTP ${createRes.httpStatus}`;
      return {
        ok: false,
        errorCode: 'goldfish_spawn_failed',
        params: { model: cleanModel, reason },
        error: isEn
          ? `Failed to create Goldfish chat (model=${cleanModel}): ${reason}`
          : `建立金魚對話失敗（model=${cleanModel}）：${reason}`,
      };
    }

    const latestMeeting = this.store.getMeeting(meetingId);
    if (!latestMeeting || latestMeeting.status === 'closed') {
      await this.agyClient.deleteConversation(createRes.convId);
      return {
        ok: false,
        errorCode: latestMeeting ? 'meeting_closed' : 'meeting_not_found',
        error: latestMeeting
          ? isEn
            ? 'This meeting room is already closed'
            : '此會議室已結束，無法加入金魚席位'
          : isEn
            ? 'Meeting room not found'
            : '找不到指定的會議室場次',
      };
    }

    this.store.registerGoldfish({
      convId: createRes.convId,
      meetingId,
      alias: cleanAlias,
      model: cleanModel,
      title: convTitle,
    });

    const seatRes = this.store.addSeat(meetingId, {
      convId: createRes.convId,
      alias: cleanAlias,
      origTitle: convTitle,
      projectId,
      isTempGoldfish: true,
      preferredModel: cleanModel,
      rolePrompt: cleanRolePrompt,
    });

    return {
      ok: true,
      seat: seatRes.seat,
      goldfish: this.store.listActiveGoldfish(meetingId),
      seats: this.store.listSeats(meetingId),
    };
  }

  async spawnDualModelTeam({
    meetingId,
    models = ['claude-sonnet-5-5-high', 'pro'],
    rolePrompt = '',
    lang = 'zh-Hant',
  } = {}) {
    const isEn = normalizeLang(lang) === 'en';
    const meeting = this.store.getMeeting(meetingId);
    if (!meeting) {
      return {
        ok: false,
        errorCode: 'meeting_not_found',
        error: isEn ? 'Meeting room not found' : '找不到指定的會議室場次',
        seats: [],
        errors: [],
      };
    }
    if (meeting.status === 'closed') {
      return {
        ok: false,
        errorCode: 'meeting_closed',
        error: isEn ? 'This meeting room is already closed' : '此會議室已結束，無法加入金魚席位',
        seats: [],
        errors: [],
      };
    }

    const modelPair = Array.isArray(models) && models.length > 0 ? models.slice(0, 2) : ['claude-sonnet-5-5-high', 'pro'];
    const seats = [];
    const errors = [];

    for (const modelId of modelPair) {
      const alias = `${isEn ? 'Goldfish' : '金魚紅隊'}·${shortModelTag(modelId)}`;
      const res = await this.spawnGoldfish({
        meetingId,
        alias,
        model: modelId,
        rolePrompt,
        lang,
      });
      if (res.ok && res.seat) {
        seats.push(res.seat);
      } else {
        errors.push({ model: modelId, error: res.error || (isEn ? 'Create failed' : '建立失敗') });
      }
    }

    return {
      ok: seats.length > 0,
      ...(seats.length === 0 && errors[0]?.error ? { error: errors[0].error, errorCode: 'goldfish_spawn_failed' } : {}),
      seats,
      errors,
      goldfish: this.store.listActiveGoldfish(meetingId),
      allSeats: this.store.listSeats(meetingId),
    };
  }

  async cleanupGoldfish({ meetingId, convIds = [], confirmed = false, lang = 'zh-Hant' } = {}) {
    const isEn = normalizeLang(lang) === 'en';
    if (!confirmed) {
      return {
        ok: false,
        errorCode: 'goldfish_cleanup_needs_confirm',
        error: isEn
          ? 'Confirmation is required before deleting temporary seats'
          : '必須經過彈窗勾選確認才能刪除臨時席位',
      };
    }
    if (!Array.isArray(convIds) || convIds.length === 0) {
      return {
        ok: false,
        errorCode: 'goldfish_cleanup_needs_selection',
        error: isEn
          ? 'Select at least one Goldfish conversation to clean up'
          : '請至少勾選一個待清理的金魚臨時席',
      };
    }

    const uniqueIds = [...new Set(convIds.map((id) => String(id || '').trim()).filter(Boolean))];
    const deleted = [];
    const blocked = [];
    const failed = [];

    for (const convId of uniqueIds) {
      if (!this.store.isWhitelistedGoldfish(meetingId, convId)) {
        blocked.push({
          convId,
          reason: isEn
            ? 'Blocked by delete guardrail: not in this room Goldfish whitelist'
            : '非本場金魚白名單臨時對話，已依刪除保護硬牆攔截',
        });
        continue;
      }

      if (this.bus && typeof this.bus.cancelDispatchesForConv === 'function') {
        this.bus.cancelDispatchesForConv(meetingId, convId);
      }

      const delRes = await this.agyClient.deleteConversation(convId);
      if (!delRes.ok) {
        failed.push({
          convId,
          error: delRes.error || `HTTP ${delRes.httpStatus}`,
        });
        continue;
      }

      const verify = await this.agyClient.getConversationState(convId);
      const verified404 = !verify.ok || verify.httpStatus === 404;
      this.store.markGoldfishDeleted(convId);
      deleted.push({ convId, verified404 });
    }

    return {
      ok: blocked.length === 0 && failed.length === 0,
      deleted,
      blocked,
      failed,
      remainingGoldfish: this.store.listActiveGoldfish(meetingId),
      seats: this.store.listSeats(meetingId),
    };
  }
}
