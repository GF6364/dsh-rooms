/**
 * dsh-rooms — 跨会话协作插件（Host 端）
 *
 * 一个「房间」就是一个独立会话：有职责、有工作目录、有自己的上下文。
 * 房间之间可以派活，也可以回报；面板负责分组、加入状态和回报记录。
 *
 * 设计约束（都是踩过坑才定下来的）：
 * - 消息分两种：room_send 是「发送」，能在同组内发给任何房间；
 *   room_report 是「回报」，只回到给它派活的那个会话，不广播、不兜底。
 * - 谁能派活：和目标同组。工作区里每个会话都是房间，没有「加入」这一步。
 * - 房间名字以工作区里的会话标题为准（每次读面板都重新取），配置里的 title 只是还没标题时的占位。
 * - 状态全部落在 stateDir，配置只描述房间本身。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const name = 'rooms';
export const inject = ['agents', 'tools', 'sessionController'];

const DEFAULT_API_PREFIX = '/dsh-rooms/api';
const REPORT_KEEP = 50;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function normalizeConfig(raw) {
  const config = raw ?? {};
  const rooms = (Array.isArray(config.rooms) ? config.rooms : [])
    .filter((room) => room && typeof room.id === 'string' && room.id.trim() !== '')
    .map((room) => ({
      id: room.id.trim(),
      // 只是占位名：会话有自己的标题，工作区里显示的是那个
      title: (room.title ?? room.id).toString(),
      description: (room.description ?? '').toString(),
      prompt: (room.prompt ?? '').toString(),
      cwd: (room.cwd ?? '').toString(),
      sessionId: (room.sessionId ?? '').toString(),
      idleTimeoutMinutes: Number.isFinite(Number(room.idleTimeoutMinutes)) ? Number(room.idleTimeoutMinutes) : undefined,
    }));
  return {
    rooms,
    defaultCwd: (config.defaultCwd ?? '').toString(),
    stateDir: (config.stateDir ?? '').toString(),
    apiPrefix: (config.apiPrefix ?? DEFAULT_API_PREFIX).toString(),
    // 外部主动唤醒（2026-11-17 主人要求）：脚本往这个目录写 *.json，插件就把里面的文字塞进指定会话
    wakeDir: (config.wakeDir ?? '').toString(),
    wakeToSessionId: (config.wakeToSessionId ?? '').toString(),
    reportHint: (config.reportHint
      ?? '干完用 room_report 工具回报：status 填 done 或 blocked，写清产出路径和自检结果。').toString(),
    // 派出去多少分钟没回报、会话也没在写盘，就提醒派活方；0 = 不提醒
    idleTimeoutMinutes: Number.isFinite(Number(config.idleTimeoutMinutes)) ? Number(config.idleTimeoutMinutes) : 15,
  };
}

/** 参数校验：模型传错字段名时直接说清楚改哪个，而不是悄悄丢掉。 */
const FIELD_HINTS = {
  message: 'task', msg: 'task', content: 'task', prompt: 'task', text: 'task',
  room_id: 'room', roomId: 'room', 房间: 'room', 任务: 'task', 内容: 'task',
};

function validate(tool, raw, spec) {
  const where = `room 工具 ${tool}`;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${where}: 参数必须是对象，收到的是 ${Array.isArray(raw) ? 'array' : typeof raw}`);
  }
  const unknown = Object.keys(raw).filter((key) => !Object.hasOwn(spec, key));
  if (unknown.length > 0) {
    const hints = unknown
      .map((key) => (Object.hasOwn(FIELD_HINTS, key) ? `「${key}」应写成「${FIELD_HINTS[key]}」` : `「${key}」不是有效参数`))
      .join('；');
    throw new Error(`${where}: ${hints}。有效参数只有: ${Object.keys(spec).join(', ')}`);
  }
  const out = {};
  for (const [key, rule] of Object.entries(spec)) {
    let value = raw[key];
    const blank = value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
    if (blank) {
      if (rule.required) throw new Error(`${where}: 缺少必填参数「${key}」`);
      continue;
    }
    if (rule.type === 'string') {
      if (typeof value !== 'string') throw new Error(`${where}: 「${key}」必须是字符串`);
      value = value.trim();
      if (rule.min !== undefined && value.length < rule.min) throw new Error(`${where}: 「${key}」太短（至少 ${rule.min} 字）`);
      if (rule.max !== undefined && value.length > rule.max) throw new Error(`${where}: 「${key}」太长（上限 ${rule.max} 字）`);
    } else if (rule.type === 'enum') {
      if (typeof value !== 'string' || !rule.values.includes(value.trim())) {
        throw new Error(`${where}: 「${key}」只能是 ${rule.values.map((v) => `「${v}」`).join(' / ')}`);
      }
      value = value.trim();
    } else if (rule.type === 'array') {
      if (!Array.isArray(value)) throw new Error(`${where}: 「${key}」必须是数组`);
      value = value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim());
      if (rule.max !== undefined && value.length > rule.max) throw new Error(`${where}: 「${key}」最多 ${rule.max} 项`);
    } else if (rule.type === 'boolean') {
      if (typeof value === 'boolean') {
        /* 直接用 */
      } else if (typeof value === 'string') {
        const text = value.trim().toLowerCase();
        if (['true', '1', '是', 'yes', 'y'].includes(text)) value = true;
        else if (['false', '0', '否', 'no', 'n'].includes(text)) value = false;
        else throw new Error(`${where}: 「${key}」只能是 true 或 false`);
      } else {
        throw new Error(`${where}: 「${key}」必须是布尔值`);
      }
    }
    out[key] = value;
  }
  return out;
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  const logger = ctx.logger ?? console;
  // cordis 的 logger.info 是访问器，取出来单独调用会丢 this，必须带着 logger 调
  const emit = (level, msg) => {
    const fn = logger[level] ?? logger.log;
    if (typeof fn === 'function') fn.call(logger, `[rooms] ${msg}`);
  };
  const log = (msg) => emit('info', msg);
  const warn = (msg) => emit('warn', msg);

  const stateDir = config.stateDir || path.join(os.homedir(), '.dsh-rooms');
  const statePath = path.join(stateDir, 'state.json');
  const state = readJson(statePath) ?? {};
  state.sessions ??= {}; // roomId -> { sessionId }
  state.reports ??= {}; // roomId -> 最近回报
  state.groups ??= []; // [{ id, title }]
  state.roomGroup ??= {}; // roomId -> groupId（缺省 = 未分组）
  state.senders ??= {}; // roomId -> 上次派活给它的会话 id
  state.settings ??= {}; // 面板配置页改的值
  state.extraRooms ??= []; // 从工作区会话自动登记的房间（不改配置文件）

  const rooms = new Map(config.rooms.map((room) => [room.id, room]));
  syncExtraRooms();

  // ── 外部主动唤醒（2026-11-17 主人要求）────────────────────────────────
  // 平时流水线全是脚本、不花 token；只有筛出「需要回复」时，脚本往 wake 目录写一个 json，
  // 这里把里面的文字原样塞进指定会话，会话就醒了。这段文字是脚本拼的，不经过模型。
  const wakeDir = config.wakeDir || path.join(stateDir, 'wake');

  async function wakeSession(sessionId, text) {
    if (!sessionId) throw new Error('没有配置 wakeToSessionId，不知道叫醒哪个会话');
    let agent = ctx.agents.get(sessionId);
    if (!agent) {
      const handle = await ctx.agents.resume({ resumeSessionId: sessionId });
      agent = handle.agent;
    }
    agent.followup({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
      time: Date.now(),
    });
  }

  /** 叫醒目标：优先用面板/工具里设的值，其次用配置 */
  const wakeTarget = () => state.settings?.wakeToSessionId || config.wakeToSessionId;

  function scanWakeDir() {
    let files = [];
    try {
      files = fs.readdirSync(wakeDir).filter((name) => name.endsWith('.json'));
    } catch {
      return; // 目录还没建好，下轮再说
    }
    for (const name of files) {
      const full = path.join(wakeDir, name);
      let text;
      try {
        const raw = fs.readFileSync(full, 'utf8');
        // PowerShell 写 UTF8 常带 BOM，直接 JSON.parse 会失败；先剥掉再解析
        const 干净 = raw.replace(/^\uFEFF/, '').trim();
        try {
          const parsed = JSON.parse(干净);
          text = String(parsed?.text ?? parsed?.summary ?? 干净);
        } catch {
          text = 干净;
        }
      } catch (error) {
        warn(`读唤醒文件失败（${name}）：${error?.message ?? error}`);
        continue;
      }
      const 内容 = String(text ?? '').trim();
      if (!内容) {
        try { fs.renameSync(full, `${full}.empty`); } catch { /* 忽略 */ }
        continue;
      }
      wakeSession(wakeTarget(), 内容)
        .then(() => {
          try { fs.renameSync(full, `${full}.sent`); } catch { /* 忽略 */ }
          log(`外部唤醒：${name} 已塞进会话 ${wakeTarget()}`);
        })
        .catch((error) => {
          warn(`外部唤醒失败（${name}）：${error?.message ?? error}`);
        });
    }
  }

  ctx.effect(() => {
    try {
      fs.mkdirSync(wakeDir, { recursive: true });
    } catch (error) {
      warn(`建唤醒目录失败：${error?.message ?? error}`);
    }
    const timer = setInterval(scanWakeDir, 3000);
    return () => clearInterval(timer);
  });
  /** 把自动登记的房间补进房间表；配置里同 id 的优先 */
  function syncExtraRooms() {
    for (const room of state.extraRooms) {
      if (!room?.id || rooms.has(room.id)) continue;
      rooms.set(room.id, {
        id: room.id,
        title: room.title || room.id,
        description: room.description || '',
        prompt: '',
        cwd: room.cwd || '',
        sessionId: room.sessionId || '',
        idleTimeoutMinutes: undefined,
        extra: true,
      });
    }
  }
  const pending = new Map(); // roomId -> 派活时间
  const busyRooms = new Set(); // 正在跑 turn 的房间（不管是派的还是人点的）
  const defaultCwd = config.defaultCwd || process.cwd();
  const persist = () => writeJson(statePath, state);

  const roomSessionId = (roomId) => state.sessions[roomId]?.sessionId ?? rooms.get(roomId)?.sessionId ?? '';
  const roomOfSession = (sessionId) => {
    for (const [id] of rooms) if (roomSessionId(id) === sessionId) return rooms.get(id);
    return undefined;
  };
  /** 工作区里每个会话都是房间：没有的就地登记一间，返回房间 id */
  function ensureRoomForSession(sessionId, title, cwd) {
    const existing = roomOfSession(sessionId);
    if (existing) return existing.id;
    const room = {
      id: `self-${String(sessionId).replace(/^session-/, '').slice(0, 8)}`,
      title: title || sessionId,
      description: '',
      cwd: cwd || '',
      sessionId,
    };
    state.extraRooms.push(room);
    rooms.set(room.id, {
      id: room.id, title: room.title, description: '', prompt: '',
      cwd: room.cwd, sessionId, idleTimeoutMinutes: undefined, extra: true,
    });
    return room.id;
  }
  const groupOf = (roomId) => (state.roomGroup[roomId] && state.groups.some((g) => g.id === state.roomGroup[roomId])
    ? state.roomGroup[roomId]
    : null);
  const groupName = (groupId) => state.groups.find((group) => group.id === groupId)?.title ?? '未分组';
  /** 会话最后一条事件是不是还没收尾的 turn（插件重载后也能认出来） */
  function sessionRunning(roomId) {
    const session = ctx.get?.('sessions')?.get?.(roomSessionId(roomId));
    if (!session) return false;
    try {
      const last = session.snapshotEvents(Number(session.seq) - 1, Number(session.seq))[0];
      return last?.type === 'turn/start' || last?.type === 'step/start';
    } catch {
      return false;
    }
  }

  // 「在干活」包括两种：我们派出去的活还没回报，或者这个会话当前有一轮 turn 在跑。
  // 后者覆盖人在会话里直接开聊的情况，这时候也不许改加入状态、不许换组。
  const isWorking = (roomId) => pending.has(roomId) || busyRooms.has(roomId) || sessionRunning(roomId);
  const idleMinutes = () => (Number.isFinite(Number(state.settings.idleTimeoutMinutes))
    ? Number(state.settings.idleTimeoutMinutes)
    : config.idleTimeoutMinutes);

  // 最近一次读到的会话标题：报错文案也用它，免得面板显示工作区名字、提示却写占位名
  let titleCache = new Map();
  let titleCacheAt = 0;
  const roomLabel = (room) => titleCache.get(roomSessionId(room.id)) || room.title || room.id;

  function effective(room) {
    return {
      ...room,
      groupId: groupOf(room.id),
      idleTimeoutMinutes: room.idleTimeoutMinutes ?? idleMinutes(),
    };
  }

  // ── 会话标题：工作区里显示的名字就是它，面板和提示文案都用这个 ─────────
  async function readTitles(extraIds = []) {
    const query = ctx.get?.('sessionQuery');
    if (!query?.readTitleSnapshots) return new Map();
    const ids = [...new Set([...[...rooms.keys()].map(roomSessionId), ...extraIds].filter(Boolean))];
    if (ids.length === 0) return new Map();
    // 标题不会一秒一变，60 秒内复用缓存：面板 6 秒轮询一次，没必要每次读几十个会话日志
    if (Date.now() - titleCacheAt > 60_000) {
      titleCache = new Map();
      titleCacheAt = Date.now();
    }
    const missing = ids.filter((id) => !titleCache.has(id));
    if (missing.length > 0) {
      try {
        const results = await query.readTitleSnapshots(missing);
        for (const item of results ?? []) {
          if (item?.status !== 'fulfilled') continue;
          const title = item.value?.title?.title;
          if (typeof title === 'string' && title.trim() !== '') titleCache.set(item.sessionId, title.trim());
        }
      } catch (error) {
        warn(`取会话标题失败，先用配置里的占位名: ${error?.message ?? error}`);
      }
    }
    return new Map(ids.map((id) => [id, titleCache.get(id)]).filter(([, title]) => title));
  }

  const nameOf = (room, titles) => titles.get(roomSessionId(room.id)) || roomLabel(room);

  // ── 分组 ──────────────────────────────────────────────────────────────
  function createGroup(title) {
    const trimmed = String(title ?? '').trim();
    if (!trimmed) throw new Error('分组名字不能为空');
    if (state.groups.some((group) => group.title === trimmed)) throw new Error(`已经有叫「${trimmed}」的分组`);
    const group = { id: `g-${randomUUID().slice(0, 8)}`, title: trimmed };
    state.groups.push(group);
    persist();
    return group;
  }

  function renameGroup(groupId, title) {
    const group = state.groups.find((item) => item.id === groupId);
    if (!group) throw new Error('没有这个分组');
    const trimmed = String(title ?? '').trim();
    if (!trimmed) throw new Error('分组名字不能为空');
    group.title = trimmed;
    persist();
    return group;
  }

  function deleteGroup(groupId) {
    const index = state.groups.findIndex((item) => item.id === groupId);
    if (index < 0) throw new Error('没有这个分组');
    for (const [roomId, current] of Object.entries(state.roomGroup)) {
      if (current === groupId) delete state.roomGroup[roomId];
    }
    state.groups.splice(index, 1);
    persist();
  }

  function moveRoom(roomId, groupId) {
    if (!rooms.has(roomId)) throw new Error(`没有这个房间: ${roomId}`);
    if (isWorking(roomId)) throw new Error(`「${roomLabel(rooms.get(roomId))}」正在干活，不能换组`);
    if (groupId && !state.groups.some((group) => group.id === groupId)) throw new Error('没有这个分组');
    if (groupId) state.roomGroup[roomId] = groupId;
    else delete state.roomGroup[roomId];
    persist();
    return effective(rooms.get(roomId));
  }

  function rememberReport(roomId, report) {
    const list = state.reports[roomId] ?? [];
    // 每条回报都带 id（2026-11-17 主人要求）：事后能按 id 取回，也防止两边内容对不上
    list.push({ ...report, id: report.id ?? randomUUID(), ts: Date.now(), read: false });
    state.reports[roomId] = list.slice(-REPORT_KEEP);
    persist();
  }

  /**
   * 把某个会话排队里还没送进来的「房间回报」清掉（2026-11-17）：
   * 主人忙的时候回报堆在排队里，光看面板没用——这里按 id 摘下来，顺便把正文交回。
   */
  async function 清会话排队({ 会话, 只匹配id = '' } = {}) {
    const ctrl = ctx.get?.('sessionController');
    if (!ctrl) return { 可用: false, 清掉: [], 说明: '清排队失败：拿不到 sessionController 服务（检查 DSH 版本和 profile 的插件环境，确认没有重复安装旧版 dsh-rooms）' };
    if (typeof ctrl.state !== 'function') return { 可用: false, 清掉: [], 说明: '清排队失败：sessionController 存在但没有 state 方法（DSH 版本可能不兼容）' };
    if (!会话) return { 可用: false, 清掉: [], 说明: '清排队失败：拿不到当前会话 id（exec.agent.id 是空的）' };
    let 状态;
    try {
      状态 = await ctrl.state({ sessionId: 会话 }, new AbortController().signal);
    } catch (error) {
      return { 可用: false, 清掉: [], 说明: `读会话排队失败：${error?.message ?? error}` };
    }
    const 队列 = Array.isArray(状态?.queue) ? 状态.queue : [];
    const 命中 = [];
    for (const 项 of 队列) {
      const 文 = JSON.stringify(项?.content ?? '');
      if (!文.includes('房间回报')) continue;
      const m = 文.match(/\[id:([0-9a-fA-F-]{8,})\]/);
      const id = m?.[1] ?? '';
        if (只匹配id && id !== 只匹配id) continue;
        if (!id) continue;
        命中.push({ itemId: 项.id, reportId: id, 文 });
    }
    const 清掉 = [];
    for (const h of 命中) {
      try {
        await ctrl.updateQueue({ sessionId: 会话, itemId: h.itemId, action: { kind: 'remove' } });
        清掉.push(h);
      } catch (error) {
        warn(`清会话排队失败: ${error?.message ?? error}`);
      }
    }
    return { 可用: true, 清掉, 说明: `从会话排队里摘掉 ${清掉.length} 条` };
  }

  /** 按 id 在所有房间里找一条回报 */
  function 找回报(id) {
    for (const [roomId, list] of Object.entries(state.reports ?? {})) {
      const 命中 = (list ?? []).find((r) => r.id === id);
      if (命中) return { roomId, report: 命中 };
    }
    return undefined;
  }

  // ── 会话：建、恢复、挂预设 ────────────────────────────────────────────
  const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.();
  const agentOptions = selection
    ? {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      }
    : undefined;

  async function presetSetup() {
    const presets = ctx.get?.('agentPresets');
    if (!presets?.resolve || !presets?.mount) return {};
    try {
      const resolved = await presets.resolve(undefined);
      const presetId = resolved?.id;
      if (!presetId) return {};
      return { setup: async (agentCtx) => { await presets.mount(agentCtx, presetId); } };
    } catch (error) {
      warn(`取预设失败: ${error?.message ?? error}`);
      return {};
    }
  }

  async function ensureRoomAgent(room) {
    const knownId = roomSessionId(room.id);
    const live = knownId ? ctx.agents.get(knownId) : undefined;
    if (live) return live;

    if (knownId) {
      try {
        const handle = await ctx.agents.resume({
          resumeSessionId: knownId,
          ...(agentOptions ? { agentOptions } : {}),
          ...(await presetSetup()),
        });
        state.sessions[room.id] = { sessionId: knownId };
        persist();
        log(`房间 ${room.id} 接手会话 ${knownId}`);
        return handle.agent;
      } catch (error) {
        warn(`房间 ${room.id} 恢复 ${knownId} 失败: ${error?.message ?? error}`);
      }
    }

    const sessionId = knownId || randomUUID();
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: room.cwd || defaultCwd },
      ...(agentOptions ? { agentOptions } : {}),
      ...(await presetSetup()),
    });
    state.sessions[room.id] = { sessionId };
    persist();
    log(`房间 ${room.id} 新建会话 ${sessionId}`);
    if (room.prompt) {
      handle.agent.followup({
        id: randomUUID(), role: 'user',
        content: [{ type: 'text', text: room.prompt }],
        source: { kind: 'user' }, time: Date.now(),
      });
    }
    return handle.agent;
  }

  // ── 派活与回报 ────────────────────────────────────────────────────────
  /**
   * 谁能往哪派活：同组。未分组不是一组，两边都得先归组才能互派。
   * 没有豁免身份——想从某个会话派活，就把它和自己放进同一组。
   */
  function assertCanSend(target, senderId) {
    const targetLabel = roomLabel(target);
    const targetSession = roomSessionId(target.id);
    if (targetSession && archivedIds().has(targetSession)) {
      throw new Error(`「${targetLabel}」已经归档了，先去工作区取消归档再派活`);
    }
    if (!senderId) throw new Error('不知道你是谁：派活必须由会话发起');
    // 每个会话都是房间，没登记的就地补一间，省得让你先调 room_here
    const senderRoom = roomOfSession(senderId)
      ?? rooms.get(ensureRoomForSession(senderId, undefined, defaultCwd));
    const from = groupOf(senderRoom.id);
    const to = groupOf(target.id);
    if (!from) {
      throw new Error(`「${roomLabel(senderRoom)}」还没分组，先把你自己拖进一个房间组`);
    }
    if (!to) {
      throw new Error(`「${targetLabel}」还没分组，先把它拖进「${groupName(from)}」这一组`);
    }
    if (from !== to) {
      throw new Error(`跨组不能派活：「${roomLabel(senderRoom)}」在「${groupName(from)}」，「${targetLabel}」在「${groupName(to)}」`);
    }
    return senderRoom;
  }

  // 2026-11-24 主人定：目标房间正在干活时，排队一律拦下，先发验证码；
  // 带上正确验证码再发一次才真正进队列；验证码一次性，申请插队时清掉。
  const 排队码 = new Map();
  function 发排队码(key){const c=String(Math.floor(10000000+Math.random()*89999999));排队码.set(key,c);return c;}
  function 清理排队码(roomId){for(const k of [...排队码.keys()])if(k.endsWith('|'+roomId))排队码.delete(k);}

  async function sendToRoom(room, task, senderId, options = {}) {
    assertCanSend(room, senderId);
    if (options.插队) 清理排队码(room.id);
    else if (isWorking(room.id)) {
      const key = String(senderId || '') + '|' + room.id;
      const 给的 = String(options.验证码 || '').trim();
      if (!给的) {
        const c = 发排队码(key);
            return { 拦住: true, 提示: '⛔ 「' + roomLabel(room) + '」正在干活，这条排队被拦下了。' + (state.settings.busyHint ? '\n\n' + state.settings.busyHint : '') + '\n\n确需排队就带验证码再发一次。' };
      }
      const 存的 = 排队码.get(key);
      if (!存的 || 存的 !== 给的) {
        return { 拦住: true, 提示: '验证码无效或已用过，请重新领取。' + (state.settings.badCodeHint ? '\n\n' + state.settings.badCodeHint : '') };
      }
      排队码.delete(key);
    }
    state.senders[room.id] = senderId;
    persist();
    const agent = await ensureRoomAgent(room);
    const 消息id = randomUUID();
    const body = (config.reportHint ? `${task}\n\n${config.reportHint}` : task) + `\n\n[room-msg:${消息id}]`;
    const 会话 = roomSessionId(room.id);

    // 插队：把它作为 steering 消息塞进正在跑的那一轮，不排在队尾
    if (options.插队) {
      const ctrl = ctx.get?.('sessionController');
      if (ctrl?.prompt && 会话) {
        try {
          await ctrl.prompt({
            sessionId: 会话,
            requestId: randomUUID(),
            mode: 'steer',
            content: [{ type: 'text', text: body }],
            clientTimeZone: 'Asia/Shanghai',
          }, new AbortController().signal);
          pending.set(room.id, Date.now());
          log(`插队给 ${room.id}（${body.length} 字，steering）`);
          return { 插队: true, 消息id };
        } catch (error) {
          warn(`插队失败，退回排队: ${error?.message ?? error}`);
        }
      }
    }

    agent.followup({
      id: randomUUID(), role: 'user',
      content: [{ type: 'text', text: body }],
      source: { kind: 'user' }, time: Date.now(),
    });
    pending.set(room.id, Date.now());
    log(`派活给 ${room.id}（${body.length} 字）`);
    return { 插队: false, 消息id };
  }

  /** 回报只回给派活方；派活方已经没了就只留在面板，不兜底、不硬塞 */
  async function deliverReport(roomId, text) {
    const senderId = state.senders[roomId];
    if (!senderId) {
      log(`房间 ${roomId} 的回报没有派活方记录，只留面板`);
      return;
    }
    if (senderId === roomSessionId(roomId)) return;
    let agent = ctx.agents.get(senderId);
    if (!agent) {
      try {
        const handle = await ctx.agents.resume({ resumeSessionId: senderId });
        agent = handle.agent;
      } catch (error) {
        warn(`派活方 ${senderId} 已经不在了，回报只留面板: ${error?.message ?? error}`);
        return;
      }
    }
    try {
      agent.followup({
        id: randomUUID(), role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' }, time: Date.now(),
      });
      log(`回报已回给派活方 ${senderId}`);
    } catch (error) {
      warn(`回报投递失败，只留面板: ${error?.message ?? error}`);
    }
  }

  async function cancelRoom(room, options = {}) {
    const 会话 = roomSessionId(room.id);
    const agent = ctx.agents.get(会话);
    let 排队清掉 = 0;
    let 在跑 = false;

    // 先看它到底在不在跑，别把「没在跑」也说成叫停成功
    const ctrl = ctx.get?.('sessionController');
    if (ctrl?.state && 会话) {
      try {
        const 状态 = await ctrl.state({ sessionId: 会话 }, new AbortController().signal);
        在跑 = Boolean(状态?.running || 状态?.active);
      } catch { 在跑 = Boolean(agent); }
    } else {
      在跑 = Boolean(agent);
    }

    // 真中断：优先走 sessionController.cancel，它会掐掉正在跑的那一轮
    if (ctrl?.cancel && 会话) {
      try {
        ctrl.cancel({ sessionId: 会话 });
      } catch (error) {
        warn(`sessionController 取消失败: ${error?.message ?? error}`);
      }
    }
    if (agent?.cancel) {
      try { await agent.cancel({ kind: 'user' }); } catch { /* 已经不在跑就算了 */ }
    }

    // 清排队：把还没投递的消息摘掉，否则“停”本身也会排到队尾
    if (options.清排队 && ctrl?.state && 会话) {
      try {
        const 状态 = await ctrl.state({ sessionId: 会话 }, new AbortController().signal);
        for (const 项 of 状态?.queue ?? []) {
          try {
            await ctrl.updateQueue({ sessionId: 会话, itemId: 项.id, action: { kind: 'remove' } });
            排队清掉 += 1;
          } catch { /* 单条删不掉不影响其它 */ }
        }
      } catch (error) {
        warn(`读排队失败: ${error?.message ?? error}`);
      }
    }

    pending.delete(room.id);
    return { 停了: 在跑, 排队清掉 };
  }

  async function resetRoom(room) {
    const agent = ctx.agents.get(roomSessionId(room.id));
    if (agent) {
      try { await agent.cancel({ kind: 'user' }); } catch { /* 忽略 */ }
    }
    pending.delete(room.id);
    const sessionId = randomUUID();
    state.sessions[room.id] = { sessionId };
    delete state.senders[room.id];
    persist();
    return sessionId;
  }

  // ── 无活动提醒 ────────────────────────────────────────────────────────
  /** 会话落盘文件还在被改，说明它没死，只是慢 */
  function sessionTouchedRecently(sessionId) {
    if (!sessionId) return false;
    const root = path.join(os.homedir(), '.dsh', 'sessions');
    try {
      for (const group of fs.readdirSync(root)) {
        const file = path.join(root, group, sessionId, 'session.v4.jsonl.zstd');
        if (fs.existsSync(file)) return Date.now() - fs.statSync(file).mtimeMs < 3 * 60_000;
      }
    } catch { /* 忽略 */ }
    return false;
  }

  // 2026-11-18 主人定：超时提醒要每 15 分钟重复一次，只报一次会把「干得慢」和「真卡死」混在一起
  const 超时次数 = new Map();
  ctx.effect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      for (const [roomId, startedAt] of [...pending]) {
        const room = rooms.get(roomId);
        const minutes = room ? effective(room).idleTimeoutMinutes : idleMinutes();
        if (!minutes) continue;
        if (now - startedAt <= minutes * 60_000) continue;
        // 还在写盘就顺延，说明只是慢
        if (sessionTouchedRecently(roomSessionId(roomId))) {
          pending.set(roomId, now);
          continue;
        }
        // 没动静：继续留着 pending，每轮都会再提醒一次，直到它回报
        const 第几次 = (超时次数.get(roomId) ?? 0) + 1;
        超时次数.set(roomId, 第几次);
        pending.set(roomId, now);
        const text =
          `[房间回报 · ${room ? roomLabel(room) : roomId}]\n状态: 超时（第 ${第几次} 次）\n` +
          `${minutes} 分钟没回音，会话也没在写盘。还活着就回一句进度；真卡住就说卡在哪。`;
        rememberReport(roomId, { status: 'timeout', summary: text });
        void deliverReport(roomId, text);
        log(`房间 ${roomId} 第 ${第几次} 次超时提醒（${minutes} 分钟没动静）`);
      }
    }, 5000);
    return () => clearInterval(timer);
  });

  ctx.on('session/event', (session, raw) => {
    try {
      const sid = session?.header?.id ?? session?.id;
      const room = sid ? roomOfSession(sid) : undefined;
      if (!room) return;
      if (raw?.type === 'turn/start') {
        busyRooms.add(room.id);
        return;
      }
      if (raw?.type !== 'turn/end') return;
      busyRooms.delete(room.id);
      const reason = raw?.data?.reason ?? {};
      if (reason?.kind === 'completed') {
        if (!pending.has(room.id)) return;
        pending.delete(room.id);
        const text =
            `[房间回报 · ${roomLabel(room)}]\n状态: 没回报${state.settings.noReportHint ? '\n' + state.settings.noReportHint : ''}`;
        rememberReport(room.id, { status: 'silent', summary: text });
        void deliverReport(room.id, text);
        return;
      }
      if (reason?.kind === 'aborted') {
        pending.delete(room.id);
        return;
      }
      pending.delete(room.id);
      const detail = reason?.error?.message ?? JSON.stringify(reason);
      const text = `[房间回报 · ${roomLabel(room)}]\n状态: 失败\n原因: ${String(detail).slice(0, 400)}`;
      rememberReport(room.id, { status: 'failed', summary: text });
      void deliverReport(room.id, text);
    } catch (error) {
      warn(`监听房间事件出错: ${error?.message ?? error}`);
    }
  });

  // ── 面板数据 ──────────────────────────────────────────────────────────
  /** 工作区里的所有会话，新的在前 */
  async function listSessions() {
    const query = ctx.get?.('sessionQuery');
    if (!query?.listSessions) return [];
    try {
      const records = await query.listSessions();
      return [...records].sort((a, b) => b.header.createdAt - a.header.createdAt);
    } catch (error) {
      warn(`列会话失败: ${error?.message ?? error}`);
      return [];
    }
  }

  /** 工作区里已经归档的会话：界面不摆它们，面板也不摆 */
  function archivedIds() {
    const ids = ctx.get?.('workspaceRegistry')?.archivedSessionIds;
    return new Set(Array.isArray(ids) ? ids : []);
  }

  async function snapshot() {
    const now = Date.now();
    const archived = archivedIds();
    // 工作区里露脸的会话都算房间：子会话和已归档的不算
    const records = (await listSessions()).filter((record) => (
      record.header.origin !== 'subagent' && !archived.has(record.header.id)
    ));
    const titles = await readTitles(records.map((record) => record.header.id));
    let added = 0;
    for (const record of records) {
      const before = rooms.size;
      ensureRoomForSession(record.header.id, titles.get(record.header.id), record.header.cwd);
      if (rooms.size !== before) added += 1;
    }
    if (added > 0) persist();
    // 卡片只需要三样：谁、在不在干活、属于哪个分组
    const roomEntries = [...rooms.values()]
      .filter((room) => {
        const sessionId = roomSessionId(room.id);
        return !sessionId || !archived.has(sessionId);
      })
      .map((room) => ({
        id: room.id,
        name: nameOf(room, titles),
        groupId: groupOf(room.id),
        running: pending.has(room.id) || busyRooms.has(room.id) || sessionRunning(room.id),
      }));
    return {
      defaultCwd,
      idleTimeoutMinutes: idleMinutes(),
          busyHint: state.settings.busyHint ?? '',
          badCodeHint: state.settings.badCodeHint ?? '',
          noReportHint: state.settings.noReportHint ?? '',
      groups: state.groups.map((group) => ({ ...group })),
      rooms: roomEntries,
    };
  }

  // ── 面板 API ──────────────────────────────────────────────────────────
  // webServer 不保证 apply 时就绪，直接 ctx.get('webServer') 可能拿到 undefined，
  // 路由就会静默不注册（面板全 405）。所以用 ctx.inject 等它起来。
  const routes = {
    list: () => snapshot(),
    createGroup: (payload) => ({ ok: true, group: createGroup(payload.title) }),
    renameGroup: (payload) => ({ ok: true, group: renameGroup(String(payload.group ?? ''), payload.title) }),
    deleteGroup: (payload) => {
      deleteGroup(String(payload.group ?? ''));
      return { ok: true };
    },
    moveRoom: (payload) => ({
      ok: true,
      room: moveRoom(String(payload.room ?? ''), payload.group ? String(payload.group) : null),
    }),
    setConfig: (payload) => {
          if (payload.idleTimeoutMinutes !== undefined) {
            const minutes = Number(payload.idleTimeoutMinutes);
            if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) throw new Error('提醒分钟数要写 0–1440 之间的数字');
            state.settings.idleTimeoutMinutes = minutes;
          }
          // 三项提示文案：不传就不动；传空字符串表示清掉（用默认/不显示）
          for (const k of ['busyHint', 'badCodeHint', 'noReportHint']) {
            if (payload[k] === undefined) continue;
            const v = String(payload[k] ?? '').trim();
            if (v) state.settings[k] = v;
            else delete state.settings[k];
          }
      persist();
          return { ok: true, idleTimeoutMinutes: idleMinutes(), busyHint: state.settings.busyHint ?? '', badCodeHint: state.settings.badCodeHint ?? '', noReportHint: state.settings.noReportHint ?? '' };
    },
  };

  const handler = async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (request.method !== 'POST') return send(405, { ok: false, error: '仅支持 POST' });
    const url = request.url ?? '';
    const method = url.slice(config.apiPrefix.length).replace(/^\/+/, '').split('?')[0];
    const action = routes[method];
    if (!action) return send(404, { ok: false, error: `未知方法: ${method}` });
    let payload = {};
    try {
      const chunks = [];
      for await (const chunk of request) {
        chunks.push(chunk);
        if (chunks.reduce((n, c) => n + c.length, 0) > 1024 * 1024) throw new Error('请求体过大');
      }
      const text = Buffer.concat(chunks).toString('utf8');
      payload = text ? JSON.parse(text) : {};
    } catch (error) {
      return send(400, { ok: false, error: `请求体不合法: ${error?.message ?? error}` });
    }
    try {
      return send(200, { ok: true, data: await action(payload) });
    } catch (error) {
      return send(200, { ok: false, error: error?.message ?? String(error) });
    }
  };

  const install = (scope) => {
    const server = scope.get?.('webServer') ?? scope.webServer;
    if (!server?.register) return false;
    scope.effect(() => server.register({ kind: 'prefix', path: config.apiPrefix, handler }), 'dsh-rooms: api');
    log(`面板接口就绪 ${config.apiPrefix}`);
    return true;
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scoped) => { install(scoped); });
  } else if (!install(ctx)) {
    warn('webServer 还没就绪，面板接口没挂上');
  }

  // ── 工具 ──────────────────────────────────────────────────────────────
  const roomSpec = { room: { type: 'string', required: true, max: 64 } };
  const roomParams = {
    type: 'object',
    properties: { room: { type: 'string', description: '房间 id，见 room_list' } },
    required: ['room'],
    additionalProperties: false,
  };

  ctx.tools.register({
    name: 'room_wake',
    description:
      '外部主动唤醒：设置「叫醒哪个会话」，或立刻试叫一次。平时流水线全是脚本不花 token，只有筛出需要回复时，脚本往 wake 目录写 json，插件按这里设的目标把文字塞进会话。',
    parameters: {
      type: 'object',
      properties: {
        目标会话: { type: 'string', description: '要叫醒的会话 id（形如 session-xxxx），设了就记住' },
        立即叫醒: { type: 'string', description: '给一段文字，立刻塞进目标会话（测试用）' },
        看现状: { type: 'boolean', description: 'true 时只显示当前目标与唤醒目录' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { detail: { type: 'string' } }, required: ['detail'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.detail }],
    },
    async execute(rawArgs) {
      const a = validate('room_wake', rawArgs ?? {}, {
        目标会话: { type: 'string', max: 80 },
        立即叫醒: { type: 'string', max: 20000 },
        看现状: { type: 'boolean' },
      });
      const 行 = [];
      if (a.目标会话) {
        state.settings.wakeToSessionId = a.目标会话.trim();
        persist();
        行.push(`已把叫醒目标设成 ${state.settings.wakeToSessionId}`);
      }
      if (a.立即叫醒) {
        await wakeSession(wakeTarget(), a.立即叫醒);
        行.push(`已叫醒 ${wakeTarget()}（试叫 ${String(a.立即叫醒).length} 字）`);
      }
      行.push(`当前叫醒目标：${wakeTarget() || '（没设）'}`);
      行.push(`唤醒目录：${wakeDir}（脚本往里写 *.json 即可）`);
      return { detail: 行.join('\n') };
    },
  });

  ctx.tools.register({
    name: 'room_inbox',
    description:
      '看有哪些房间回报还没取走。每条有 id；只列标题不吐正文，省 token。带 清排队=true 会把总控会话排队里堆着的回报摘掉，不再重复投递。',
    parameters: {
      type: 'object',
      properties: {
        清排队: { type: 'boolean', description: 'true 时顺便清掉会话排队里的回报并返回其 id' },
        全部: { type: 'boolean', description: 'true 时连已取过的也列出来（排查用）' },
        全部标已读: { type: 'boolean', description: 'true 时把所有历史回报标成已取（只标记，不删除记录）' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { detail: { type: 'string' } }, required: ['detail'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.detail }],
    },
    async execute(rawArgs, exec) {
      const a = validate('room_inbox', rawArgs ?? {}, {
        清排队: { type: 'boolean' },
        全部: { type: 'boolean' },
        全部标已读: { type: 'boolean' },
      });

      // 把历史回报一次性标成已取（只标记，不删记录）
      let 标记说明 = '';
      if (a.全部标已读) {
        let 条数 = 0;
        for (const list of Object.values(state.reports ?? {})) {
          for (const r of list ?? []) {
            if (!r.read) { r.read = true; 条数++; }
          }
        }
        if (state.unread && typeof state.unread === 'object') {
          for (const key of Object.keys(state.unread)) delete state.unread[key];
        }
        if (条数 > 0) persist();
        标记说明 = `已把 ${条数} 条历史回报标成已取（记录还在，面板能看到）`;
      }
      const 全部列表 = [];
      let 补过id = false;
      for (const [roomId, list] of Object.entries(state.reports ?? {})) {
        for (const r of list ?? []) {
          // 老记录没有 id（改版前存的），这里补一个并落盘，之后就能稳定按 id 取
          if (!r.id) { r.id = randomUUID(); 补过id = true; }
          全部列表.push({ roomId, ...r });
        }
      }
      if (补过id) persist();
      全部列表.sort((x, y) => (x.ts ?? 0) - (y.ts ?? 0));
      const 待取 = a.全部 ? 全部列表 : 全部列表.filter((r) => !r.read);

      const titles = await readTitles();
      const 行 = 待取.map((r) => {
        const 房间 = rooms.get(r.roomId);
        const 名 = 房间 ? nameOf(房间, titles) : r.roomId;
        const 时间 = new Date(r.ts ?? Date.now()).toLocaleString('zh-CN', { hour12: false });
        const 首行 = String(r.summary ?? '').split('\n').slice(0, 2).join(' / ').slice(0, 80);
        return `${r.id}｜${名}｜${r.status}｜${r.read ? '已取' : '未取'}｜${时间}｜${首行}`;
      });

      let 排队说明 = '';
      if (a.清排队) {
        const 会话 = exec?.agent?.id ?? exec?.agent?.session?.header?.id;
        const r = await 清会话排队({ 会话 });
        排队说明 = r.说明;
        // 摘下来的那些如果能在台账里对上，一并标成已取，免得下次又列出来
        for (const h of r.清掉) {
          if (!h.reportId) continue;
          const 找 = 找回报(h.reportId);
          if (找) 找.report.read = true;
        }
        if (r.清掉.length) persist();
      }

      return {
        detail: [
          行.length ? `未取回报 ${行.length} 条（id｜房间｜状态｜取没取｜时间｜开头）:` : '没有待取的回报。',
          ...行,
          标记说明,
          排队说明,
        ].filter(Boolean).join('\n'),
      };
    },
  });

  ctx.tools.register({
    name: 'room_take',
    description:
      '按 id 取走一条房间回报的完整正文。取走后标成已取，并把总控会话排队里对应的那条删掉，避免同一份内容重复进上下文。id 传「最新」就取最早一条未取的。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '回报 id，见 room_inbox；也可以传 最新' } },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { detail: { type: 'string' } }, required: ['detail'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.detail }],
    },
    async execute(rawArgs, exec) {
      const a = validate('room_take', rawArgs ?? {}, {
        id: { type: 'string', required: true, max: 64 },
      });
      let 目标;
      if (a.id === '最新') {
        const 全部 = [];
        for (const [roomId, list] of Object.entries(state.reports ?? {})) {
          for (const r of list ?? []) if (!r.read) 全部.push({ roomId, report: r, id: r.id });
        }
        全部.sort((x, y) => (x.report.ts ?? 0) - (y.report.ts ?? 0));
        目标 = 全部[0];
      } else {
        const 找 = 找回报(a.id);
        if (找) 目标 = { ...找, id: a.id };
      }
      if (!目标) return { detail: `找不到这条回报: ${a.id}` };

      目标.report.read = true;
      persist();
      const 会话 = exec?.agent?.id ?? exec?.agent?.session?.header?.id;
      const 清 = await 清会话排队({ 会话, 只匹配id: 目标.id });
      const 房间 = rooms.get(目标.roomId);
      const titles = await readTitles();
      const 名 = 房间 ? nameOf(房间, titles) : 目标.roomId;
      return {
        detail: [
          `[回报 ${目标.id} · ${名} · ${目标.report.status}]`,
          String(目标.report.summary ?? ''),
          清.清掉.length ? `（已从会话排队里移除 ${清.清掉.length} 条重复投递）` : '',
        ].filter(Boolean).join('\n'),
      };
    },
  });

  ctx.tools.register({
    name: 'room_wait',
    description:
      '等新回报：阻塞到有新的未取回报（或超时）再返回，等待期间不消耗模型 token。带上 超时秒 控制最长等多久（默认 900 秒，最大 3600）。',
    parameters: {
      type: 'object',
      properties: {
        超时秒: { type: 'string', description: '最长等多久，秒；默认 900，最大 3600' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { detail: { type: 'string' } }, required: ['detail'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.detail }],
    },
    async execute(rawArgs) {
      const a = validate('room_wait', rawArgs ?? {}, {
        超时秒: { type: 'string', max: 8 },
      });
      const 上限 = Math.max(10, Math.min(3600, Number(a.超时秒) || 900));
      const 起 = Date.now();

      const 快照 = () => {
        const 全部 = [];
        for (const [roomId, list] of Object.entries(state.reports ?? {})) {
          for (const r of list ?? []) if (!r.read) 全部.push({ roomId, id: r.id, status: r.status, ts: r.ts ?? 0 });
        }
        return 全部;
      };

      const 起始 = new Set(快照().map((x) => x.id));
      const ctrl = ctx.get?.('sessionController');
      const 目标会话 = wakeTarget();
      let 已见排队 = new Set();
      while (Date.now() - 起 < 上限 * 1000) {
        await new Promise((r) => setTimeout(r, 2000));
        const 现在 = 快照().filter((x) => !起始.has(x.id));
        if (现在.length > 0) {
          return {
            detail: `等到了 ${现在.length} 条新回报：\n` + 现在.map((x) => `${x.id}｜${x.roomId}｜${x.status}`).join('\n'),
          };
        }
        // 同时看总控会话的排队：回报被投递进 prompt 队列时，这里把它摘下来并交出正文
        if (ctrl?.state && 目标会话) {
          try {
            const 状态 = await ctrl.state({ sessionId: 目标会话 }, new AbortController().signal);
            const 队列 = Array.isArray(状态?.queue) ? 状态.queue : [];
            for (const 项 of 队列) {
              const 文 = JSON.stringify(项?.content ?? '');
              if (已见排队.has(项.id)) continue;
              已见排队.add(项.id);
              const 是回报 = 文.includes('房间回报');
              // 回报直接摘掉；别的消息（比如 QQ 来的）不摘，只把正文交出来
              if (是回报) {
                try {
                  await ctrl.updateQueue({ sessionId: 目标会话, itemId: 项.id, action: { kind: 'remove' } });
                } catch { /* 删不掉也继续，正文照样给 */ }
              }
              const 正文 = String(项?.content?.[0]?.text ?? 文);
              const 首行 = 正文.split('\n').slice(0, 3).join('\n');
          // 台账里能对上的标成已取，避免下次又列出来；只按 [id:] 精确匹配，不靠摘要猜
          const 回报id = 正文.match(/\[id:([0-9a-fA-F-]{8,})\]/)?.[1];
          if (回报id) {
            for (const list of Object.values(state.reports ?? {})) {
              for (const r of list ?? []) {
                if (r.id === 回报id) r.read = true;
              }
            }
          }
              return { detail: '从会话排队里摘到一条回报：\n' + 首行 };
            }
          } catch { /* 读不到排队就算了，下一轮再看 */ }
        }
      }
      const 存 = 快照();
      return {
        detail: `等了 ${上限} 秒没有新回报（未取共 ${存.length} 条）` + (存.length ? '\n' + 存.map((x) => `${x.id}｜${x.roomId}｜${x.status}`).join('\n') : ''),
      };
    },
  });

  ctx.tools.register({
    name: 'room_list',
    description: '看有哪些房间、各自的会话 id、目录、分组和最近一次回报。工作区里每个会话都是一间房。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { detail: { type: 'string' } }, required: ['detail'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.detail }],
    },
    async execute(rawArgs) {
      validate('room_list', rawArgs ?? {}, {});
      const titles = await readTitles();
      const archived = archivedIds();
      const lines = [...rooms.values()]
        .filter((room) => {
          const sid = roomSessionId(room.id);
          return !sid || !archived.has(sid);
        })
        .map((room) => {
          const live = effective(room);
          const sid = roomSessionId(room.id) || '未创建';
          const last = (state.reports[room.id] ?? []).slice(-1)[0];
          const flags = [
            groupName(live.groupId),
            isWorking(room.id) ? '干活中' : '',
            live.idleTimeoutMinutes ? `${live.idleTimeoutMinutes} 分钟没动静就提醒` : '不提醒',
          ].filter(Boolean).join('｜');
          const tail = last ? `｜最近回报 ${last.status}` : '';
          return `${room.id}｜${nameOf(room, titles)}｜会话 ${sid}｜目录 ${room.cwd || defaultCwd}｜${flags}${tail}`;
        });
      return { detail: lines.join('\n') || '还没有房间，先到配置里加' };
    },
  });

  ctx.tools.register({
    name: 'room_send',
    description: '把一件事派给同组的某个房间。房间是独立会话，有自己的职责和目录；派完立刻返回，不等它干完。成功时返回消息 id；只有拿到 id 才算发出去，回复主人时要把 id 一起写出来，拦截提示里没有 id 就是没发。',
    parameters: {
      type: 'object',
      properties: {
        room: { type: 'string', description: '房间 id，见 room_list' },
        task: { type: 'string', description: '要它干的事，写清楚交付要求' },
        插队: { type: 'boolean', description: 'true 时作为插队消息塞进它正在跑的那一轮，不排队；只补充内容、不想打断时用它' },
        验证码: { type: 'string', description: '目标房间正在干活、排队被拦下时，插件会返回验证码；确认要排队就带上它再发一次' },
      },
      required: ['room', 'task'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, detail: { type: 'string' } }, required: ['ok'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.detail ?? '已派活' }],
    },
    async execute(rawArgs, exec) {
      const args = validate('room_send', rawArgs, {
        room: { type: 'string', required: true, max: 64 },
        task: { type: 'string', required: true, min: 8, max: 20000 },
        插队: { type: 'boolean' },
        验证码: { type: 'string', max: 32 },
      });
      const room = rooms.get(args.room);
      if (!room) throw new Error(`没有这个房间: ${args.room}（可用: ${[...rooms.keys()].join(', ') || '无'}）`);
      const senderId = exec?.agent?.id ?? exec?.agent?.session?.header?.id;

      const 结果 = await sendToRoom(room, args.task, senderId, { 插队: args.插队 === true, 验证码: args.验证码 });
      if (结果.拦住) return { ok: true, detail: 结果.提示 };
      return {
        ok: true,
        detail: `✓ 已${结果.插队 ? '插队' : '派'}给「${roomLabel(room)}」｜消息 id：${结果.消息id}\n（回复主人时必须原样带上这个 id，没有 id 就等于没发出去）`,
      };
    },
  });

  ctx.tools.register({
    name: 'room_recall',
    description: '召回一条已经派出去的排队消息：如果它还在对方排队里，就撤掉并回报成功；如果已经被处理，回报失败。需要 room_send 返回的消息 id。',
    parameters: {
      type: 'object',
      properties: {
        room: { type: 'string', description: '房间 id，见 room_list' },
        id: { type: 'string', description: 'room_send 返回的消息 id' },
      },
      required: ['room', 'id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, detail: { type: 'string' } }, required: ['ok'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.detail ?? '' }],
    },
    async execute(rawArgs) {
      const a = validate('room_recall', rawArgs ?? {}, {
        room: { type: 'string', required: true, max: 64 },
        id: { type: 'string', required: true, max: 64 },
      });
      const room = rooms.get(a.room);
      if (!room) throw new Error(`没有这个房间: ${a.room}`);
      const 会话 = roomSessionId(room.id);
      const ctrl = ctx.get?.('sessionController');
      if (!ctrl) {
        return { ok: false, detail: '召回失败：拿不到 sessionController 服务（检查 DSH 版本和 profile 的插件环境，确认没有重复安装旧版 dsh-rooms）' };
      }
      if (typeof ctrl.state !== 'function') {
        return { ok: false, detail: '召回失败：sessionController 存在但没有 state 方法（DSH 版本可能不兼容）' };
      }
      if (!会话) {
        return { ok: false, detail: '召回失败：目标房间没有绑定会话 id（state.sessions 和配置里都没取到）' };
      }
      let 状态;
      try {
        状态 = await ctrl.state({ sessionId: 会话 }, new AbortController().signal);
      } catch (error) {
        return { ok: false, detail: `召回失败：读会话排队出错（${error?.message ?? error}）` };
      }
      const 标记 = `[room-msg:${a.id}]`;
      const 队列 = Array.isArray(状态?.queue) ? 状态.queue : [];
      const 命中 = 队列.filter((项) => JSON.stringify(项?.content ?? '').includes(标记));
      if (命中.length) {
        let 撤 = 0;
        for (const 项 of 命中) {
          try {
            await ctrl.updateQueue({ sessionId: 会话, itemId: 项.id, action: { kind: 'remove' } });
            撤 += 1;
          } catch (error) {
            warn(`召回撤单失败: ${error?.message ?? error}`);
          }
        }
        if (撤 > 0) return { ok: true, detail: `召回成功：已从「${roomLabel(room)}」的排队里撤掉 ${撤} 条` };
        return { ok: false, detail: '召回失败：找到这条消息但撤不掉（可能正在投递）' };
      }
      const 在跑 = Boolean(状态?.running || 状态?.active);
      if (在跑) return { ok: false, detail: '召回失败：这条消息已经开始处理了，撤不回来' };
      return { ok: false, detail: '召回失败：排队里找不到这条消息（可能已处理完，或 id 不对）' };
    },
  });

  ctx.tools.register({
    name: 'room_report',
    description: '房间干完活或者卡住时，把结果回报给派活给你的那个会话。只有房间里的会话需要用它。',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['done', 'blocked', 'progress'], description: 'done 完成 / blocked 卡住需要人 / progress 阶段汇报' },
        summary: { type: 'string', description: '干了什么、结果如何' },
        files: { type: 'array', items: { type: 'string' }, description: '产出文件路径' },
        checks: { type: 'string', description: '自检了哪几项、哪项没过' },
        question: { type: 'string', description: 'status=blocked 时，需要人决定什么' },
      },
      required: ['status', 'summary'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, detail: { type: 'string' } }, required: ['ok'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.detail ?? '已回报' }],
    },
    async execute(rawArgs, exec) {
      const args = validate('room_report', rawArgs, {
        status: { type: 'enum', required: true, values: ['done', 'blocked', 'progress'] },
        summary: { type: 'string', required: true, min: 2, max: 8000 },
        files: { type: 'array', max: 20 },
        checks: { type: 'string', max: 2000 },
        question: { type: 'string', max: 2000 },
      });
      const sid = exec?.agent?.id ?? exec?.agent?.session?.header?.id;
      if (!sid) throw new Error('拿不到会话 id，回不了报');
      const room = roomOfSession(sid) ?? rooms.get(ensureRoomForSession(sid, undefined, defaultCwd));
      const reportId = randomUUID();
      const text = [
        `[房间回报 · ${roomLabel(room)}]`,
        `[id:${reportId}]`,
        `状态: ${args.status}`,
        args.summary,
        args.files?.length ? `产出: ${args.files.join(', ')}` : '',
        args.checks ? `自检: ${args.checks}` : '',
        args.question ? `需要主人定: ${args.question}` : '',
      ].filter(Boolean).join('\n');
      pending.delete(room.id);
      超时次数.delete(room.id);
      rememberReport(room.id, {
        id: reportId,
        status: args.status,
        summary: args.summary,
        files: args.files ?? [],
        checks: args.checks ?? '',
        question: args.question ?? '',
      });
      void deliverReport(room.id, text);
      log(`收到 ${room.id} 回报（${args.status}）`);
      return { ok: true, detail: '已回报给派活的会话' };
    },
  });

  ctx.tools.register({
    name: 'room_cancel',
    description: '叫停某个房间正在跑的这一轮。不删会话。默认只掐当前这一轮；加 清排队=true 时把它排队里还没投递的消息一起摘掉（“停”才不会排到队尾）。',
    parameters: {
      type: 'object',
      properties: {
        room: { type: 'string', description: '房间 id，见 room_list' },
        清排队: { type: 'boolean', description: 'true 时清空它排队里的消息，默认只中断当前轮' },
      },
      required: ['room'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, detail: { type: 'string' } }, required: ['ok'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.detail ?? '已叫停' }],
    },
    async execute(rawArgs) {
      const args = validate('room_cancel', rawArgs ?? {}, {
        room: { type: 'string', required: true, max: 64 },
        清排队: { type: 'boolean' },
      });
      const room = rooms.get(args.room);
      if (!room) throw new Error(`没有这个房间: ${args.room}`);
      const 结果 = await cancelRoom(room, { 清排队: args.清排队 === true });
      const 尾 = 结果.排队清掉 > 0 ? `，顺手清掉 ${结果.排队清掉} 条排队` : '';
      return {
        ok: 结果.停了,
        detail: 结果.停了 ? `已叫停「${roomLabel(room)}」${尾}` : `「${roomLabel(room)}」没在跑${尾}`,
      };
    },
  });

  ctx.tools.register({
    name: 'room_reset',
    description: '把某个房间的会话重开（上下文爆了、跑歪了时用）。旧会话留着，新的从空白开始。',
    parameters: roomParams,
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, detail: { type: 'string' } }, required: ['ok'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.detail ?? '已重开' }],
    },
    async execute(rawArgs) {
      const args = validate('room_reset', rawArgs, roomSpec);
      const room = rooms.get(args.room);
      if (!room) throw new Error(`没有这个房间: ${args.room}`);
      const sessionId = await resetRoom(room);
      return { ok: true, detail: `「${roomLabel(room)}」已重开，新会话 ${sessionId}` };
    },
  });

  ctx.tools.register({
    name: 'room_here',
    description: '确认当前会话自己的房间 id 并顺便归组。工作区里每个会话都是房间，这个工具只用来查 id、补个分组。',
    parameters: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '分组 id，见 room_list；留空就保持原样' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, detail: { type: 'string' } }, required: ['ok'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.detail ?? '好' }],
    },
    async execute(rawArgs, exec) {
      const args = validate('room_here', rawArgs, { group: { type: 'string', max: 64 } });
      const sessionId = exec?.agent?.id ?? exec?.agent?.session?.header?.id;
      if (!sessionId) throw new Error('拿不到当前会话 id');
      const titles = await readTitles([sessionId]).catch(() => new Map());
      const roomId = ensureRoomForSession(
        sessionId,
        titles.get(sessionId) || ctx.get?.('sessions')?.get?.(sessionId)?.header?.title,
        ctx.get?.('sessions')?.get?.(sessionId)?.header?.cwd || defaultCwd,
      );
      persist();
      let detail = `你是「${roomLabel(rooms.get(roomId))}」（id ${roomId}），当前分组：${groupName(groupOf(roomId))}`;
      if (args.group) {
        const group = moveRoom(roomId, args.group);
        detail = `你是「${roomLabel(rooms.get(roomId))}」（id ${roomId}），已归到「${groupName(group.groupId)}」`;
      }
      return { ok: true, detail };
    },
  });

  log(`房间工具已注册（${rooms.size} 个房间，状态目录 ${stateDir}）`);
}






// HMR touch 2026-11-19 10:49
