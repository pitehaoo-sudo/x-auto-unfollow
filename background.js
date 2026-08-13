/**
 * 后台任务控制器 V2.1.7
 * PR-B session 持久化 · PR-C 任务锁 · PR-G 合并策略
 * V2.1.4：过期 pending 清锁、启动保留过渡保护
 * V2.1.5：scanSpeed 设置
 * V2.1.6：任务心跳 + 禁丢弃标签 + 图标角标（弹窗关闭/切后台仍继续）
 * V2.1.7：关标签清锁、TICK 连续失败对账
 */
/* global XUnfollowCore, XJobRaces */
importScripts("lib/core-logic.js");
importScripts("lib/job-races.js");

const DEFAULT_SETTINGS = {
  delayMin: 4,
  delayMax: 9,
  scrollEvery: 3,
  whitelist: "",
  confirmBeforeStart: true,
  scanMaxUsers: 3000,
  scanMaxIdleRounds: 12,
  /** 扫描速度：fast | normal | careful（不影响取关间隔） */
  scanSpeed: "fast",
};

/** @type {Map<string, object>} */
const jobs = new Map();
let writeQueue = Promise.resolve();
let taskQueue = Promise.resolve();
/** 共享恢复 Promise：完成前禁止启动新任务 */
let restorePromise = null;
const TRANSITION_GRACE_MS = 90_000;
const STOP_GRACE_MS = 15_000;
const PENDING_TTL_MS = XJobRaces.PENDING_TTL_MS || 3 * 60 * 1000;
const HEARTBEAT_MS = 250;
/** 连续 JOB_TICK 失败这么多次后再对账（约 2s，跳转宽限仍由 reconcile 保护） */
const TICK_MISS_LIMIT = 8;

/** @type {ReturnType<typeof setInterval> | null} */
let heartbeatTimer = null;
/** tabId → 禁止丢弃前的 autoDiscardable 状态 */
const tabDiscardPrev = new Map();
/** jobId → 连续 JOB_TICK 失败次数 */
const tickMisses = new Map();

function clearTickMiss(jobId) {
  if (jobId) tickMisses.delete(jobId);
}

function enqueueWrite(fn) {
  writeQueue = writeQueue.then(fn).catch((e) => console.warn("[storage]", e));
  return writeQueue;
}

/** 串行化会改变任务所有权/生命周期的消息。 */
function enqueueTask(fn) {
  const run = taskQueue.then(fn);
  taskQueue = run.catch((e) => console.warn("[task]", e));
  return run;
}

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeAccountId(id) {
  return String(id || "")
    .replace(/^@/, "")
    .trim()
    .toLowerCase();
}

function publicJob(job) {
  if (!job) return null;
  return {
    jobId: job.jobId,
    accountId: job.accountId,
    tabId: job.tabId,
    type: job.type,
    state: job.state,
    stateLabel: job.stateLabel,
    log: job.log,
    running: !!job.running,
    scanned: job.scanned || 0,
    unfollowed: job.unfollowed || 0,
    failed: job.failed || 0,
    skipped: job.skipped || 0,
    results: job.results || [],
    createdAt: job.createdAt,
    cancelRequested: !!job.cancelRequested,
  };
}

async function persistJobs() {
  try {
    const arr = Array.from(jobs.values()).map((j) => ({ ...j }));
    await chrome.storage.session.set({ activeJobs: arr, activeJobsAt: Date.now() });
  } catch (e) {
    console.warn("[session persist]", e);
  }
}

/**
 * 必须 await ensureRestored() 后再 start / 对账锁
 */
function ensureRestored() {
  if (!restorePromise) {
    restorePromise = doRestoreJobs().catch((e) => {
      console.warn("[session restore]", e);
    });
  }
  return restorePromise;
}

async function doRestoreJobs() {
  try {
    const { activeJobs, activeJobsAt } = await chrome.storage.session.get({
      activeJobs: [],
      activeJobsAt: 0,
    });
    if (Date.now() - (activeJobsAt || 0) > 2 * 60 * 60 * 1000) {
      await chrome.storage.session.remove(["activeJobs", "activeJobsAt"]);
      return;
    }
    for (const j of activeJobs || []) {
      if (!j?.jobId) continue;
      jobs.set(j.jobId, { ...j });
    }
    // 恢复后串行对账（await），完成前 start 会等待 ensureRestored
    for (const job of Array.from(jobs.values())) {
      if (job.running) await reconcileJob(job);
    }
  } catch (e) {
    console.warn("[session restore]", e);
  }
}

/** @deprecated 使用 ensureRestored */
async function restoreJobs() {
  return ensureRestored();
}

function broadcastJob(job) {
  const status = publicJob(job);
  chrome.runtime.sendMessage({ type: "JOB_STATUS", status }).catch(() => {});
  updateActionBadge(job);
  if (job?.running) ensureHeartbeat();
  else stopHeartbeatIfIdle();
  persistJobs();
}

/** 图标角标：弹窗关掉也能看到进度 */
function updateActionBadge(job) {
  try {
    const run = job?.running
      ? job
      : Array.from(jobs.values()).find((j) => j.running) || null;
    if (!run) {
      chrome.action.setBadgeText({ text: "" }).catch(() => {});
      chrome.action.setTitle({ title: "X 自动取关助手" }).catch(() => {});
      return;
    }
    let text = "";
    if (run.type === "SCAN") {
      const n = Number(run.scanned) || 0;
      text = n >= 1000 ? `${Math.floor(n / 1000)}k` : String(n || "…");
    } else {
      const n = Number(run.unfollowed) || 0;
      text = n >= 1000 ? `${Math.floor(n / 1000)}k` : String(n || "…");
    }
    if (text.length > 4) text = text.slice(0, 4);
    chrome.action.setBadgeBackgroundColor({ color: "#1d9bf0" }).catch(() => {});
    chrome.action.setBadgeText({ text }).catch(() => {});
    const label = run.stateLabel || run.state || "运行中";
    const log = run.log || "";
    chrome.action
      .setTitle({
        title: `X 自动取关 · ${label}${log ? ` · ${log}` : ""}（关闭弹窗任务仍继续）`,
      })
      .catch(() => {});
  } catch {
    /* ignore */
  }
}

async function protectTabFromDiscard(tabId) {
  if (tabId == null) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tabDiscardPrev.has(tabId)) {
      tabDiscardPrev.set(tabId, tab.autoDiscardable !== false);
    }
    await chrome.tabs.update(tabId, { autoDiscardable: false });
  } catch {
    /* ignore */
  }
}

async function restoreTabDiscardable(tabId) {
  if (tabId == null) return;
  // 若其它 running 任务仍占用该 tab，不恢复
  const still = Array.from(jobs.values()).some(
    (j) => j.running && j.tabId === tabId
  );
  if (still) return;
  const prev = tabDiscardPrev.has(tabId) ? tabDiscardPrev.get(tabId) : true;
  tabDiscardPrev.delete(tabId);
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: prev !== false });
  } catch {
    /* ignore */
  }
}

function ensureHeartbeat() {
  if (heartbeatTimer != null) return;
  heartbeatTimer = setInterval(() => {
    tickRunningJobs().catch(() => {});
  }, HEARTBEAT_MS);
}

function stopHeartbeatIfIdle() {
  const any = Array.from(jobs.values()).some((j) => j.running);
  if (any) {
    ensureHeartbeat();
    return;
  }
  if (heartbeatTimer != null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  updateActionBadge(null);
}

async function tickRunningJobs() {
  const running = Array.from(jobs.values()).filter((j) => j.running && j.tabId);
  if (!running.length) {
    stopHeartbeatIfIdle();
    return;
  }
  for (const job of running) {
    try {
      await chrome.tabs.sendMessage(job.tabId, {
        type: "JOB_TICK",
        jobId: job.jobId,
      });
      clearTickMiss(job.jobId);
    } catch {
      const n = (tickMisses.get(job.jobId) || 0) + 1;
      tickMisses.set(job.jobId, n);
      if (n >= TICK_MISS_LIMIT) {
        tickMisses.set(job.jobId, 0);
        // 跳转/loading/pending 仍由 reconcile 保护，不会误杀
        await reconcileJob(job);
      }
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "job-keepalive") return;
  // 长连接存在时 SW 不易被立刻挂起，配合心跳唤醒内容脚本
  ensureHeartbeat();
  port.onMessage.addListener((msg) => {
    if (msg?.type === "JOB_HELLO" || msg?.type === "JOB_PING") {
      ensureHeartbeat();
      try {
        port.postMessage({ type: "JOB_TICK", t: Date.now() });
      } catch {
        /* ignore */
      }
    }
  });
  port.onDisconnect.addListener(() => {
    stopHeartbeatIfIdle();
  });
});

if (chrome.tabs.onRemoved?.addListener) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    handleTabClosed(tabId, "标签页已关闭").catch((e) => console.warn("[tab closed]", e));
  });
}
if (chrome.tabs.onReplaced?.addListener) {
  chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    handleTabReplaced(addedTabId, removedTabId).catch((e) =>
      console.warn("[tab replaced]", e)
    );
  });
}

async function migrateLegacy() {
  const data = await chrome.storage.local.get(null);
  if (data.storageVersion >= 2) return;

  const accounts = data.accounts && typeof data.accounts === "object" ? { ...data.accounts } : {};
  if (Array.isArray(data.scannedUsers) && data.scannedUsers.length) {
    const acc =
      normalizeAccountId(data.lastAccountId) ||
      normalizeAccountId(data.scannedUsers[0]?.ownerAccount) ||
      "legacy";
    if (!accounts[acc]) {
      accounts[acc] = {
        users: data.scannedUsers,
        scannedAt: data.scannedAt || Date.now(),
        scanReason: data.scanReason || "migrated",
      };
    }
  }

  await chrome.storage.local.set({
    accounts,
    storageVersion: 2,
    settings: {
      ...DEFAULT_SETTINGS,
      delayMin: data.delayMin ?? data.settings?.delayMin ?? DEFAULT_SETTINGS.delayMin,
      delayMax: data.delayMax ?? data.settings?.delayMax ?? DEFAULT_SETTINGS.delayMax,
      scrollEvery: data.scrollEvery ?? data.settings?.scrollEvery ?? DEFAULT_SETTINGS.scrollEvery,
      whitelist: data.whitelist ?? data.settings?.whitelist ?? "",
      confirmBeforeStart:
        data.confirmBeforeStart ?? data.settings?.confirmBeforeStart ?? true,
      scanMaxUsers: data.scanMaxUsers ?? data.settings?.scanMaxUsers ?? 3000,
      scanMaxIdleRounds: data.scanMaxIdleRounds ?? data.settings?.scanMaxIdleRounds ?? 12,
    },
  });
}

chrome.runtime.onInstalled.addListener(() => {
  migrateLegacy().catch(console.warn);
  restoreJobs().catch(console.warn);
});

async function getSettings() {
  await migrateLegacy();
  const { settings } = await chrome.storage.local.get({ settings: DEFAULT_SETTINGS });
  return { ...DEFAULT_SETTINGS, ...settings };
}

async function setSettings(patch) {
  const cur = await getSettings();
  const next = { ...cur, ...patch };
  next.delayMin = Math.min(120, Math.max(2, Number(next.delayMin) || 4));
  next.delayMax = Math.min(180, Math.max(next.delayMin, Number(next.delayMax) || 9));
  next.scrollEvery = Math.min(50, Math.max(1, Number(next.scrollEvery) || 3));
  next.scanMaxUsers = Math.min(5000, Math.max(50, Number(next.scanMaxUsers) || 3000));
  next.scanMaxIdleRounds = Math.min(40, Math.max(4, Number(next.scanMaxIdleRounds) || 12));
  const sp = String(next.scanSpeed || "fast").toLowerCase();
  next.scanSpeed = ["fast", "normal", "careful"].includes(sp) ? sp : "fast";
  await chrome.storage.local.set({ settings: next });
  return next;
}

async function getAccounts() {
  await migrateLegacy();
  const { accounts } = await chrome.storage.local.get({ accounts: {} });
  return accounts && typeof accounts === "object" ? accounts : {};
}

async function getAccountUsers(accountId) {
  const id = normalizeAccountId(accountId);
  if (!id) return { users: [], scannedAt: 0, scanReason: "" };
  const accounts = await getAccounts();
  const row = accounts[id] || {};
  return {
    users: Array.isArray(row.users) ? row.users : [],
    scannedAt: row.scannedAt || 0,
    scanReason: row.scanReason || "",
  };
}

async function saveAccountUsers(accountId, users, meta = {}) {
  const id = normalizeAccountId(accountId);
  if (!id) throw new Error("accountId 无效");
  return enqueueWrite(async () => {
    const accounts = await getAccounts();
    const prev = accounts[id] || { users: [] };
    accounts[id] = {
      users: Array.isArray(users) ? users : [],
      scannedAt: meta.scannedAt ?? prev.scannedAt ?? Date.now(),
      scanReason: meta.scanReason ?? prev.scanReason ?? "",
    };
    await chrome.storage.local.set({
      accounts,
      lastAccountId: id,
      scannedCount: accounts[id].users.length,
    });
    return accounts[id];
  });
}

async function mergeAccountUsers(accountId, incoming, meta = {}) {
  const id = normalizeAccountId(accountId);
  const reason = meta.scanReason || "scanning";
  return enqueueWrite(async () => {
    const { users: old } = await getAccountUsers(id);
    const merged = XUnfollowCore.mergeUserLists(old, incoming || [], reason);
    const accounts = await getAccounts();
    accounts[id] = {
      users: merged,
      scannedAt: meta.scannedAt ?? Date.now(),
      scanReason: reason,
    };
    await chrome.storage.local.set({
      accounts,
      lastAccountId: id,
      scannedCount: merged.length,
    });
    return accounts[id];
  });
}

async function mergeStats(accountId, statsList) {
  const id = normalizeAccountId(accountId);
  if (!id || !statsList?.length) return;
  return enqueueWrite(async () => {
    const { users, scannedAt, scanReason } = await getAccountUsers(id);
    if (!users.length) return;
    const sm = new Map();
    for (const s of statsList) {
      const k = XUnfollowCore.norm(s.screenName);
      if (k) sm.set(k, s);
    }
    let dirty = false;
    const next = users.map((u) => {
      const st = sm.get(XUnfollowCore.norm(u.screenName));
      if (!st) return u;
      const followersCount =
        st.followersCount != null ? st.followersCount : u.followersCount;
      const followingCount =
        st.followingCount != null ? st.followingCount : u.followingCount;
      if (followersCount === u.followersCount && followingCount === u.followingCount) return u;
      dirty = true;
      return { ...u, followersCount, followingCount };
    });
    if (!dirty) return;
    const accounts = await getAccounts();
    accounts[id] = { users: next, scannedAt, scanReason };
    await chrome.storage.local.set({ accounts });
  });
}

async function markUnfollowed(accountId, screenName, ok) {
  const id = normalizeAccountId(accountId);
  const name = XUnfollowCore.norm(screenName);
  if (!id || !name || !ok) return;
  return enqueueWrite(async () => {
    const { users, scannedAt, scanReason } = await getAccountUsers(id);
    const next = users.map((u) => {
      if (XUnfollowCore.norm(u.screenName) !== name) return u;
      return {
        ...u,
        unfollowed: true,
        isFollowing: false,
        lastUnfollowedAt: Date.now(),
      };
    });
    const accounts = await getAccounts();
    accounts[id] = { users: next, scannedAt, scanReason };
    await chrome.storage.local.set({ accounts });
  });
}

/** pending 任务：按 jobId 存；并标记对应 job 为 navigating，防止跳转中被清锁 */
async function savePendingJob(job) {
  const pendingJobs = await getPendingJobs();
  const preferredTabId = job.preferredTabId != null ? job.preferredTabId : null;
  pendingJobs[job.jobId] = {
    ...job,
    preferredTabId,
    createdAt: job.createdAt || Date.now(),
    claimedByTabId: null,
  };
  await chrome.storage.session.set({ pendingJobs });
  await chrome.storage.local.remove("pendingAction").catch(() => {});

  const existing = jobs.get(job.jobId);
  if (existing) {
    existing.state = "navigating";
    existing.stateLabel = "跳转中";
    existing.running = true;
    existing.transitionUntil = Date.now() + TRANSITION_GRACE_MS;
    existing.navigatingUntil = existing.transitionUntil;
    if (preferredTabId != null) existing.tabId = preferredTabId;
    broadcastJob(existing);
  }
}

async function getPendingJobs() {
  try {
    const { pendingJobs } = await chrome.storage.session.get({ pendingJobs: {} });
    return pendingJobs && typeof pendingJobs === "object" ? pendingJobs : {};
  } catch {
    return {};
  }
}

/**
 * 原子领取：仅 sender.tab.id；必须匹配 preferredTabId
 */
async function claimPendingJob({ jobId, tabId, accountId }) {
  return enqueueWrite(async () => {
    if (tabId == null) return { ok: false, error: "缺少 tabId（须 sender.tab.id）" };

    const pendingJobs = await getPendingJobs();
    let job = jobId ? pendingJobs[jobId] : null;

    if (!job && accountId) {
      const acc = normalizeAccountId(accountId);
      const candidates = Object.values(pendingJobs)
        .filter(
          (j) =>
            j &&
            !j.claimedByTabId &&
            normalizeAccountId(j.accountId) === acc &&
            XJobRaces.isPendingLive(j.createdAt, Date.now(), PENDING_TTL_MS) &&
            // 只给 preferredTabId 匹配的 tab 候选
            (j.preferredTabId == null || j.preferredTabId === tabId)
        )
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      job = candidates[0] || null;
    }

    if (!job) return { ok: false, error: "no pending" };
    if (!XJobRaces.isPendingLive(job.createdAt, Date.now(), PENDING_TTL_MS)) {
      delete pendingJobs[job.jobId];
      await chrome.storage.session.set({ pendingJobs });
      return { ok: false, error: "pending expired" };
    }

    const gate = XJobRaces.canClaimPending({
      preferredTabId: job.preferredTabId,
      claimTabId: tabId,
      alreadyClaimed: job.claimedByTabId != null,
    });
    if (!gate.ok) return { ok: false, error: gate.reason };

    const existing = jobs.get(job.jobId);
    if (
      existing &&
      (existing.cancelRequested || XJobRaces.TERMINAL.has(existing.state))
    ) {
      delete pendingJobs[job.jobId];
      await chrome.storage.session.set({ pendingJobs });
      return { ok: false, error: "job_cancelled" };
    }

    if (
      job.accountId &&
      accountId &&
      normalizeAccountId(job.accountId) !== normalizeAccountId(accountId)
    ) {
      return { ok: false, error: "account mismatch" };
    }

    const claimed = {
      ...job,
      claimedByTabId: tabId,
      claimedAt: Date.now(),
    };
    delete pendingJobs[job.jobId];
    await chrome.storage.session.set({ pendingJobs });

    // 领取成功后仍处于恢复窗口；首次同 tab 运行确认后才解除保护。
    if (existing) {
      existing.state = "resuming";
      existing.stateLabel = "恢复中";
      existing.running = true;
      existing.transitionUntil = Date.now() + TRANSITION_GRACE_MS;
      existing.navigatingUntil = existing.transitionUntil;
      existing.tabId = tabId;
      broadcastJob(existing);
    }

    return { ok: true, job: claimed };
  });
}

async function markJobInterrupted(job, reason) {
  if (!job) return;
  const tabId = job.tabId;
  clearTickMiss(job.jobId);
  job.running = false;
  job.state = job.cancelRequested ? "cancelled" : "interrupted";
  job.stateLabel = job.cancelRequested ? "已取消" : "已中断";
  job.log = reason || "任务失联已清理";
  job.transitionUntil = 0;
  job.navigatingUntil = 0;
  broadcastJob(job);
  await restoreTabDiscardable(tabId);
  await persistJobs();
}

/**
 * 绑定标签被关掉：立刻清锁 + 丢掉该 tab 的 pending。
 * 与 START/STOP 同队列，避免和启动 ACK 交叉。
 */
async function handleTabClosed(tabId, reason) {
  if (tabId == null) return { ok: false, interrupted: 0 };
  await ensureRestored();
  return enqueueTask(async () => {
    const pendingJobs = await getPendingJobs();
    let pendingDirty = false;
    for (const [id, p] of Object.entries(pendingJobs)) {
      if (p && p.preferredTabId === tabId) {
        delete pendingJobs[id];
        pendingDirty = true;
      }
    }
    if (pendingDirty) await chrome.storage.session.set({ pendingJobs });

    let n = 0;
    for (const job of Array.from(jobs.values())) {
      if (job.tabId !== tabId) continue;
      clearTickMiss(job.jobId);
      if (job.running) {
        await markJobInterrupted(job, reason || "标签页已关闭");
        n += 1;
      }
    }
    tabDiscardPrev.delete(tabId);
    return { ok: true, interrupted: n };
  });
}

/** 丢弃恢复 / 预渲染替换：只改绑 tabId，不对账杀掉 */
async function handleTabReplaced(addedTabId, removedTabId) {
  if (addedTabId == null || removedTabId == null) return { ok: false };
  await ensureRestored();
  return enqueueTask(async () => {
    const pendingJobs = await getPendingJobs();
    let pendingDirty = false;
    for (const p of Object.values(pendingJobs)) {
      if (p && p.preferredTabId === removedTabId) {
        p.preferredTabId = addedTabId;
        pendingDirty = true;
      }
    }
    if (pendingDirty) await chrome.storage.session.set({ pendingJobs });

    if (tabDiscardPrev.has(removedTabId)) {
      tabDiscardPrev.set(addedTabId, tabDiscardPrev.get(removedTabId));
      tabDiscardPrev.delete(removedTabId);
    }

    for (const job of jobs.values()) {
      if (job.tabId !== removedTabId) continue;
      job.tabId = addedTabId;
      clearTickMiss(job.jobId);
      if (job.running) await protectTabFromDiscard(addedTabId);
    }
    await persistJobs();
    return { ok: true };
  });
}

/**
 * 是否存在「未过期」pending。过期则删除并返回 false，避免永久卡在跳转中。
 */
async function hasPendingForJob(jobId) {
  if (!jobId) return false;
  const pendingJobs = await getPendingJobs();
  const p = pendingJobs[jobId];
  if (!p) return false;
  if (!XJobRaces.isPendingLive(p.createdAt, Date.now(), PENDING_TTL_MS)) {
    delete pendingJobs[jobId];
    await chrome.storage.session.set({ pendingJobs });
    return false;
  }
  return true;
}

/** 清理全部过期 pending；返回清理数量 */
async function purgeExpiredPendingJobs() {
  const pendingJobs = await getPendingJobs();
  let n = 0;
  const now = Date.now();
  for (const [id, p] of Object.entries(pendingJobs)) {
    if (!p || !XJobRaces.isPendingLive(p.createdAt, now, PENDING_TTL_MS)) {
      delete pendingJobs[id];
      n++;
    }
  }
  if (n) await chrome.storage.session.set({ pendingJobs });
  return n;
}

async function removePendingJob(jobId) {
  if (!jobId) return false;
  const pendingJobs = await getPendingJobs();
  if (!pendingJobs[jobId]) return false;
  delete pendingJobs[jobId];
  await chrome.storage.session.set({ pendingJobs });
  return true;
}

/**
 * 与内容脚本对账；跳转中/pending/loading 不清锁
 * @returns {{ orphan: boolean }}
 */
async function reconcileJob(job) {
  if (!job?.jobId || !job.running) return { orphan: false };
  if (!job.tabId) {
    await markJobInterrupted(job, "无 tabId，清理失联任务");
    return { orphan: true };
  }

  let tabStatus = "";
  try {
    const tab = await chrome.tabs.get(job.tabId);
    if (!tab) {
      await markJobInterrupted(job, "标签页不存在，清理失联任务");
      return { orphan: true };
    }
    tabStatus = tab.status || "";
  } catch {
    await markJobInterrupted(job, "标签页不存在，清理失联任务");
    return { orphan: true };
  }

  await purgeExpiredPendingJobs();
  const pending = await hasPendingForJob(job.jobId);

  try {
    const res = await chrome.tabs.sendMessage(job.tabId, { type: "GET_STATUS" });
    if (res && res.jobId === job.jobId && res.running === true) {
      // 健康
      if (job.cancelRequested) {
        chrome.tabs
          .sendMessage(job.tabId, { type: "STOP_JOB", jobId: job.jobId })
          .catch(() => {});
        return { orphan: false };
      }
      if (job.state === "starting" || job.state === "resuming") {
        job.state = job.type === "SCAN" ? "scanning" : "unfollowing";
        job.transitionUntil = 0;
        job.navigatingUntil = 0;
      } else if (job.state === "navigating" && !pending) {
        job.state = job.type === "SCAN" ? "scanning" : "unfollowing";
        job.transitionUntil = 0;
        job.navigatingUntil = 0;
      }
      return { orphan: false };
    }
    // 页面无此任务
    const gate = XJobRaces.shouldInterruptOnUnreachable({
      state: job.state,
      transitionUntil: job.transitionUntil,
      navigatingUntil: job.navigatingUntil,
      hasPendingForJob: pending,
      pendingExpired: false,
      tabStatus,
      now: Date.now(),
    });
    if (!gate.interrupt) return { orphan: false };
    await markJobInterrupted(
      job,
      `页面任务已丢失（page job=${res?.jobId || "无"} running=${res?.running}）`
    );
    return { orphan: true };
  } catch {
    const gate = XJobRaces.shouldInterruptOnUnreachable({
      state: job.state,
      transitionUntil: job.transitionUntil,
      navigatingUntil: job.navigatingUntil,
      hasPendingForJob: pending,
      pendingExpired: false,
      tabStatus,
      now: Date.now(),
    });
    if (!gate.interrupt) return { orphan: false };
    await markJobInterrupted(job, "无法连接内容脚本，清理失联任务");
    return { orphan: true };
  }
}

async function reconcileAllRunning() {
  await ensureRestored();
  for (const job of Array.from(jobs.values())) {
    if (job.running) await reconcileJob(job);
  }
}

async function ensureScripts(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "PING" });
    return true;
  } catch {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content/network-hook.js"],
        world: "MAIN",
      });
    } catch {
      /* ignore */
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["lib/core-logic.js", "content/content.js"],
      });
      return true;
    } catch {
      return false;
    }
  }
}

function listRunningJobs() {
  return Array.from(jobs.values());
}

function assertNoConflict({ tabId, accountId }) {
  const hit = XUnfollowCore.findConflictingJob(listRunningJobs(), { tabId, accountId });
  if (hit) {
    return {
      ok: false,
      error: `已有任务运行中（job=${hit.jobId}, type=${hit.type}）`,
      conflict: publicJob(hit),
    };
  }
  return { ok: true };
}

function startJobOnTab(args) {
  return enqueueTask(() => startJobOnTabLocked(args));
}

async function startJobOnTabLocked({ type, tabId, accountId, settings, targets }) {
  // 等待恢复+对账完成，防止冷启动双任务
  await ensureRestored();
  if (!XJobRaces.canStartJob({ restoreComplete: true })) {
    return { ok: false, error: "任务系统未就绪" };
  }

  // 再对账一次运行中任务
  for (const j of Array.from(jobs.values())) {
    if (j.running) await reconcileJob(j);
  }

  const lock = assertNoConflict({ tabId, accountId });
  if (!lock.ok) return lock;

  const jobId = uid(type === "SCAN" ? "scan" : "unf");
  const job = {
    jobId,
    type,
    accountId,
    tabId,
    targets: targets || [],
    running: true,
    state: "starting",
    stateLabel: type === "SCAN" ? "启动扫描" : "启动取关",
    log: "任务已创建…",
    scanned: 0,
    unfollowed: 0,
    failed: 0,
    skipped: 0,
    results: [],
    createdAt: Date.now(),
    desiredState: type === "SCAN" ? "scanning" : "unfollowing",
    transitionUntil: Date.now() + TRANSITION_GRACE_MS,
    cancelRequested: false,
  };
  jobs.set(jobId, job);
  await protectTabFromDiscard(tabId);
  ensureHeartbeat();
  broadcastJob(job);

  const okInject = await ensureScripts(tabId);
  if (!okInject) {
    job.running = false;
    job.stateLabel = "错误";
    job.log = "无法注入脚本";
    jobs.delete(jobId);
    broadcastJob(job);
    await restoreTabDiscardable(tabId);
    await persistJobs();
    return { ok: false, error: job.log, status: publicJob(job) };
  }

  try {
    const msgType = type === "SCAN" ? "RUN_SCAN" : "RUN_UNFOLLOW";
    const res = await chrome.tabs.sendMessage(tabId, {
      type: msgType,
      jobId,
      accountId,
      targets: targets || [],
      settings,
    });

    // PR-C：内容脚本拒绝时回滚任务
    if (!res || res.ok !== true) {
      jobs.delete(jobId);
      await restoreTabDiscardable(tabId);
      await persistJobs();
      return {
        ok: false,
        error: res?.error || res?.status?.log || "内容脚本拒绝启动",
        status: res?.status || null,
      };
    }

    const otherRun = Array.from(jobs.values()).find(
      (j) => j.running && j.jobId !== jobId
    );
    if (
      job.cancelRequested ||
      XJobRaces.TERMINAL.has(job.state) ||
      otherRun
    ) {
      chrome.tabs
        .sendMessage(tabId, { type: "STOP_JOB", jobId })
        .catch(() => {});
      job.running = false;
      job.state = job.cancelRequested ? "cancelled" : "interrupted";
      job.stateLabel = job.cancelRequested ? "已取消" : "启动冲突";
      job.transitionUntil = 0;
      job.navigatingUntil = 0;
      broadcastJob(job);
      await restoreTabDiscardable(tabId);
      await persistJobs();
      return {
        ok: false,
        error: job.cancelRequested ? "任务已取消" : "启动期间出现其他运行任务",
        status: publicJob(job),
      };
    }

    // 启动 ACK 不立刻清过渡保护：content 可能紧接着 SAVE_PENDING + 跳转
    if (res.status) {
      const label = String(res.status.stateLabel || "");
      const log = String(res.status.log || "");
      const looksNavigating =
        label.includes("跳转") ||
        /打开自己的|跳转中|正在打开/.test(log) ||
        res.status.state === "navigating";
      Object.assign(job, {
        stateLabel: res.status.stateLabel ?? job.stateLabel,
        log: res.status.log ?? job.log,
        scanned: res.status.scanned ?? job.scanned,
        unfollowed: res.status.unfollowed ?? job.unfollowed,
        failed: res.status.failed ?? job.failed,
        skipped: res.status.skipped ?? job.skipped,
        jobId,
        accountId,
        tabId,
        // 保持 starting/navigating 直至 CONTENT_STATUS 确认真正执行
        state: looksNavigating ? "navigating" : "starting",
        running: res.status.running !== false,
        transitionUntil: Date.now() + TRANSITION_GRACE_MS,
        navigatingUntil: looksNavigating
          ? Date.now() + TRANSITION_GRACE_MS
          : job.navigatingUntil || 0,
      });
    }
    broadcastJob(job);
    return { ok: true, status: publicJob(job) };
  } catch (e) {
    jobs.delete(jobId);
    await restoreTabDiscardable(tabId);
    await persistJobs();
    return { ok: false, error: e?.message || String(e) };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
  return true;
});

async function handleMessage(msg, sender) {
  // 启动类消息必须等 restore 完成；轻量读可并行但 GET_JOB 仍 ensure
  if (
    msg?.type === "START_SCAN" ||
    msg?.type === "START_UNFOLLOW" ||
    msg?.type === "GET_JOB" ||
    msg?.type === "CLEAR_ORPHAN_JOBS" ||
    msg?.type === "STOP_JOB" ||
    msg?.type === "CLAIM_PENDING_JOB" ||
    msg?.type === "SAVE_PENDING_JOB"
  ) {
    await ensureRestored();
  }
  if (!msg?.type) return { ok: false };

  switch (msg.type) {
    case "PING_BG":
      return { ok: true, version: "2.1.7" };

    case "GET_SETTINGS":
      return { ok: true, settings: await getSettings() };

    case "SET_SETTINGS":
      return { ok: true, settings: await setSettings(msg.patch || {}) };

    case "GET_ACCOUNT_USERS": {
      const row = await getAccountUsers(msg.accountId);
      return { ok: true, ...row, accountId: normalizeAccountId(msg.accountId) };
    }

    case "LIST_ACCOUNTS": {
      const accounts = await getAccounts();
      const list = Object.keys(accounts).map((id) => ({
        accountId: id,
        count: accounts[id]?.users?.length || 0,
        scannedAt: accounts[id]?.scannedAt || 0,
      }));
      const { lastAccountId } = await chrome.storage.local.get({ lastAccountId: "" });
      return { ok: true, list, lastAccountId };
    }

    case "MERGE_ACCOUNT_USERS": {
      const row = await mergeAccountUsers(msg.accountId, msg.users || [], {
        scannedAt: msg.scannedAt,
        scanReason: msg.scanReason,
      });
      return { ok: true, count: row.users.length, scannedAt: row.scannedAt, scanReason: row.scanReason };
    }

    case "REPLACE_ACCOUNT_USERS": {
      const row = await saveAccountUsers(msg.accountId, msg.users || [], {
        scannedAt: msg.scannedAt,
        scanReason: msg.scanReason || "complete",
      });
      return { ok: true, count: row.users.length };
    }

    case "MERGE_STATS": {
      await mergeStats(msg.accountId, msg.stats || []);
      return { ok: true };
    }

    case "MARK_UNFOLLOWED": {
      await markUnfollowed(msg.accountId, msg.screenName, msg.success === true);
      return { ok: true };
    }

    case "GET_JOB": {
      await reconcileAllRunning();
      const all = Array.from(jobs.values());
      if (msg.jobId && jobs.has(msg.jobId)) {
        return { ok: true, status: publicJob(jobs.get(msg.jobId)) };
      }
      const picked = XUnfollowCore.pickJobForUi(all, {
        accountId: msg.accountId,
        tabId: msg.tabId,
        jobId: msg.jobId,
      });
      // 无筛选时仅返回全局唯一 running（单任务模型）
      if (!picked && !msg.accountId && !msg.tabId) {
        const run = all.find((j) => j.running);
        return { ok: true, status: publicJob(run || null) };
      }
      return { ok: true, status: publicJob(picked) };
    }

    case "CLEAR_ORPHAN_JOBS": {
      return enqueueTask(async () => {
        // 只清理「确认失联」：过渡态 / 健康 running 保持锁定
        let n = 0;
        for (const job of Array.from(jobs.values())) {
          if (!job.running) continue;
          const candidate = XJobRaces.shouldClearAsOrphan({
            running: true,
            state: job.state,
            transitionUntil: job.transitionUntil,
            navigatingUntil: job.navigatingUntil,
            confirmedOrphan: true, // 仅作候选；最终仍靠 reconcile
            now: Date.now(),
          });
          if (!candidate) continue;
          const { orphan } = await reconcileJob(job);
          if (orphan || job.state === "interrupted") n++;
        }
        const pendingCleared = await purgeExpiredPendingJobs();
        await chrome.storage.local.remove("pendingAction").catch(() => {});
        return { ok: true, cleared: n, pendingCleared };
      });
    }

    case "SAVE_PENDING_JOB": {
      return enqueueTask(async () => {
        const job = msg.job;
        if (!job?.jobId || !job?.type) return { ok: false, error: "invalid pending job" };
        const tabId = sender.tab?.id;
        if (!tabId) return { ok: false, error: "缺少 sender.tab.id" };
        const existing = jobs.get(job.jobId);
        if (!existing || !existing.running) {
          return { ok: false, error: "job_not_running" };
        }
        if (
          existing.cancelRequested ||
          XJobRaces.TERMINAL.has(existing.state)
        ) {
          return { ok: false, error: "job_cancelled" };
        }
        if (existing.tabId != null && existing.tabId !== tabId) {
          return { ok: false, error: "tab_mismatch" };
        }
        await savePendingJob({
          jobId: job.jobId,
          type: job.type,
          accountId: normalizeAccountId(job.accountId),
          settings: job.settings || {},
          targets: job.targets || [],
          preferredTabId: tabId,
          createdAt: Date.now(),
        });
        return { ok: true };
      });
    }

    case "CLAIM_PENDING_JOB": {
      // 强制使用 sender.tab.id，禁止伪造 tabId
      const tabId = sender.tab?.id;
      if (!tabId) return { ok: false, error: "缺少 sender.tab.id" };
      return enqueueTask(() =>
        claimPendingJob({
          jobId: msg.jobId,
          tabId,
          accountId: msg.accountId || "",
        })
      );
    }

    case "CONTENT_STATUS": {
      const senderTabId = sender.tab?.id;
      let job = msg.jobId ? jobs.get(msg.jobId) : null;
      const otherRun = Array.from(jobs.values()).find(
        (j) => j.running && j.jobId !== msg.jobId
      );

      const gate = XJobRaces.canApplyContentStatus({
        existingJob: job
          ? {
              state: job.state,
              tabId: job.tabId,
              jobId: job.jobId,
              cancelRequested: !!job.cancelRequested,
            }
          : null,
        msgRunning: msg.running,
        senderTabId,
        otherRunningJobId: otherRun?.jobId || null,
      });

      if (!gate.ok) {
        return { ok: false, error: gate.reason };
      }

      if (!job && gate.create) {
        job = {
          jobId: msg.jobId,
          accountId: msg.accountId,
          tabId: senderTabId,
          type: msg.mode === "scanning" ? "SCAN" : "UNFOLLOW",
          running: true,
          state: msg.state || msg.mode || "running",
          stateLabel: msg.stateLabel,
          log: msg.log,
          scanned: msg.scanned || 0,
          unfollowed: msg.unfollowed || 0,
          failed: msg.failed || 0,
          skipped: msg.skipped || 0,
          results: msg.results || [],
          createdAt: Date.now(),
        };
        jobs.set(msg.jobId, job);
      }
      if (!job) return { ok: false, error: "unknown job" };

      // 禁止 terminal 被无条件拉回 running（gate 已拦；双保险）
      if (XJobRaces.TERMINAL.has(job.state) && msg.running === true) {
        return { ok: false, error: "terminal_no_resurrect" };
      }

      const label = String(msg.stateLabel || "");
      const log = String(msg.log || "");
      const contentNavigating =
        label.includes("跳转") || /打开自己的|跳转中|正在打开/.test(log);
      // 「启动扫描/准备…」不算真正开跑，避免跳转前被清保护
      const stillBooting = /启动|准备…|准备\.\.\./.test(label + log);
      // 内容已报告 scanning/unfollowing 且非启动/跳转文案 → 视为真正开跑
      const looksWorking =
        !stillBooting &&
        !contentNavigating &&
        (msg.mode === "scanning" ||
          msg.mode === "unfollowing" ||
          msg.state === "scanning" ||
          msg.state === "unfollowing");

      const confirmedWork =
        msg.running === true &&
        looksWorking &&
        (job.state === "starting" ||
          job.state === "resuming" ||
          job.state === "navigating" ||
          job.state === "scanning" ||
          job.state === "unfollowing");

      const nextState =
        msg.running === false
          ? job.cancelRequested
            ? "cancelled"
            : msg.state || "idle"
          : contentNavigating
            ? "navigating"
            : job.state === "stopping"
              ? job.state
              : confirmedWork
                ? msg.mode || msg.state || job.desiredState || "running"
                : job.state === "navigating" ||
                    job.state === "starting" ||
                    job.state === "resuming"
                  ? job.state
                  : msg.state ?? job.state;

      Object.assign(job, {
        state: nextState,
        stateLabel: msg.stateLabel ?? job.stateLabel,
        log: msg.log ?? job.log,
        running: msg.running === false ? false : msg.running ?? job.running,
        scanned: msg.scanned ?? job.scanned,
        unfollowed: msg.unfollowed ?? job.unfollowed,
        failed: msg.failed ?? job.failed,
        skipped: msg.skipped ?? job.skipped,
        results: msg.results ?? job.results,
        accountId: msg.accountId || job.accountId,
        tabId: senderTabId || job.tabId,
      });
      if (msg.running === false) {
        job.running = false;
        job.transitionUntil = 0;
        job.navigatingUntil = 0;
        await restoreTabDiscardable(job.tabId);
      } else if (contentNavigating) {
        job.transitionUntil = Date.now() + TRANSITION_GRACE_MS;
        job.navigatingUntil = job.transitionUntil;
      } else if (confirmedWork && (nextState === "scanning" || nextState === "unfollowing")) {
        job.transitionUntil = 0;
        job.navigatingUntil = 0;
      }
      broadcastJob(job);
      return { ok: true };
    }

    case "START_SCAN": {
      const tabId = msg.tabId || sender.tab?.id;
      const accountId = normalizeAccountId(msg.accountId);
      if (!tabId) return { ok: false, error: "缺少 tabId" };
      if (!accountId) return { ok: false, error: "缺少 accountId" };
      const settings = await getSettings();
      return startJobOnTab({
        type: "SCAN",
        tabId,
        accountId,
        settings: { ...settings, ...(msg.settings || {}) },
      });
    }

    case "START_UNFOLLOW": {
      const tabId = msg.tabId || sender.tab?.id;
      const accountId = normalizeAccountId(msg.accountId);
      const targets = (msg.targets || [])
        .map((s) => String(s).replace(/^@/, "").trim())
        .filter(Boolean);
      if (!tabId) return { ok: false, error: "缺少 tabId" };
      if (!accountId) return { ok: false, error: "缺少 accountId" };
      if (!targets.length) return { ok: false, error: "未选择目标" };

      const settings = await getSettings();
      const wl = new Set(
        String(settings.whitelist || "")
          .split(/[\s,，;；\n\r]+/)
          .map((s) => s.replace(/^@/, "").trim().toLowerCase())
          .filter(Boolean)
      );
      const filtered = targets.filter((t) => !wl.has(t.toLowerCase()));
      if (!filtered.length) return { ok: false, error: "目标均在白名单中" };

      return startJobOnTab({
        type: "UNFOLLOW",
        tabId,
        accountId,
        targets: filtered,
        settings: { ...settings, ...(msg.settings || {}) },
      });
    }

    case "STOP_JOB": {
      return enqueueTask(async () => {
        const jobId = msg.jobId;
        const job = jobId ? jobs.get(jobId) : null;
        if (!job && jobId) {
          return { ok: false, error: "未知 jobId，拒绝停止" };
        }
        if (!job) {
          return { ok: false, error: "必须提供 jobId" };
        }
        if (!job.running && XJobRaces.TERMINAL.has(job.state)) {
          job.cancelRequested = true;
          const pendingCancelled = await removePendingJob(job.jobId);
          return { ok: true, pendingCancelled, status: publicJob(job) };
        }

        job.cancelRequested = true;
        job.state = "stopping";
        job.stateLabel = "正在停止…";
        job.log = "收到停止指令，已取消待恢复任务";
        job.transitionUntil = Date.now() + STOP_GRACE_MS;
        job.navigatingUntil = job.transitionUntil;
        const pendingCancelled = await removePendingJob(job.jobId);
        broadcastJob(job);
        await persistJobs();

        try {
          const res = await chrome.tabs.sendMessage(job.tabId, {
            type: "STOP_JOB",
            jobId: job.jobId,
          });
          if (res && res.ok === false) {
            await markJobInterrupted(job, res.log || "页面拒绝停止，任务已取消");
            return {
              ok: true,
              cleaned: true,
              pendingCancelled,
              error: res.log,
              status: publicJob(job),
            };
          }
        } catch {
          // 保持 stopping 锁；宽限期后由 reconcile 确认页面确实失联再解锁。
          job.log = "停止指令暂未送达，等待页面恢复或失联确认";
          broadcastJob(job);
        }
        return { ok: true, pendingCancelled, status: publicJob(job) };
      });
    }

    case "RESOLVE_TAB_ACCOUNT": {
      const tabId = msg.tabId;
      if (!tabId) return { ok: false, error: "缺少 tabId" };
      const okInject = await ensureScripts(tabId);
      if (!okInject) return { ok: false, error: "无法注入" };
      try {
        const res = await chrome.tabs.sendMessage(tabId, { type: "GET_PAGE_CONTEXT" });
        return { ok: true, ...res };
      } catch (e) {
        return { ok: false, error: e?.message || String(e) };
      }
    }

    case "OPEN_MANAGER":
      await chrome.tabs.create({ url: chrome.runtime.getURL("manager/manager.html") });
      return { ok: true };

    case "STATUS_PUSH":
      return { ok: true };

    default:
      return { ok: false, error: `unknown ${msg.type}` };
  }
}

migrateLegacy().catch(console.warn);
ensureRestored().catch(console.warn);
