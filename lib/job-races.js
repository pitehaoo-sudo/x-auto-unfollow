/**
 * 任务竞态纯逻辑（可 Node 单测 / SW importScripts）
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.XJobRaces = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const TERMINAL = new Set([
    "interrupted",
    "idle",
    "error",
    "complete",
    "done",
    "failed",
    "cancelled",
    "stopped",
  ]);

  const TRANSITIONAL = new Set(["starting", "navigating", "resuming", "stopping"]);

  /** pending 任务默认 TTL（与 CLAIM 过期一致） */
  const PENDING_TTL_MS = 3 * 60 * 1000;

  /** 是否允许在恢复完成前启动新任务 */
  function canStartJob({ restoreComplete }) {
    return !!restoreComplete;
  }

  /**
   * pending 是否仍有效（未过期）。过期 pending 不得继续保护任务锁。
   */
  function isPendingLive(createdAt, now, ttlMs) {
    const t = now || Date.now();
    const ttl = ttlMs != null ? ttlMs : PENDING_TTL_MS;
    const created = Number(createdAt) || 0;
    if (!created) return false;
    return t - created <= ttl;
  }

  /**
   * 对账时内容脚本不可达：是否应清锁
   * navigating / live pending / 标签 loading → 不清
   * 过期 pending（hasPendingForJob=true 且 pendingExpired=true）不保护
   */
  function shouldInterruptOnUnreachable({
    state,
    transitionUntil,
    navigatingUntil,
    hasPendingForJob,
    pendingExpired,
    tabStatus,
    now,
  }) {
    const t = now || Date.now();
    const protectedUntil = transitionUntil || navigatingUntil || 0;
    if (TRANSITIONAL.has(state) && protectedUntil && t < protectedUntil) {
      return { interrupt: false, reason: state };
    }
    // 仅「未过期」的 pending 保护；调用方也可直接传 hasPendingForJob=false
    if (hasPendingForJob && !pendingExpired) {
      return { interrupt: false, reason: "pending" };
    }
    if (tabStatus === "loading") {
      return { interrupt: false, reason: "tab_loading" };
    }
    return { interrupt: true, reason: "unreachable" };
  }

  /**
   * CONTENT_STATUS 是否允许把任务标为 running
   */
  function canApplyContentStatus({
    existingJob,
    msgRunning,
    senderTabId,
    otherRunningJobId,
  }) {
    if (existingJob) {
      if (existingJob.cancelRequested && msgRunning === true) {
        return { ok: false, reason: "cancel_requested" };
      }
      if (TERMINAL.has(existingJob.state) && msgRunning === true) {
        return { ok: false, reason: "terminal_no_resurrect" };
      }
      if (
        existingJob.tabId != null &&
        senderTabId != null &&
        existingJob.tabId !== senderTabId
      ) {
        return { ok: false, reason: "tab_mismatch" };
      }
      if (
        msgRunning === true &&
        otherRunningJobId &&
        otherRunningJobId !== existingJob.jobId
      ) {
        return { ok: false, reason: "global_conflict" };
      }
      return { ok: true };
    }
    // 无既有 job：仅允许非 running 的幽灵更新被忽略；running 重建需无冲突
    if (msgRunning === true) {
      if (otherRunningJobId) {
        return { ok: false, reason: "global_conflict_no_create" };
      }
      if (senderTabId == null) {
        return { ok: false, reason: "no_sender_tab" };
      }
      return { ok: true, create: true };
    }
    return { ok: false, reason: "unknown_idle" };
  }

  /**
   * CLAIM：必须匹配 preferredTabId（若有）
   */
  function canClaimPending({ preferredTabId, claimTabId, alreadyClaimed }) {
    if (claimTabId == null) return { ok: false, reason: "no_tab" };
    if (alreadyClaimed) return { ok: false, reason: "already_claimed" };
    if (preferredTabId != null && preferredTabId !== claimTabId) {
      return { ok: false, reason: "preferred_tab_mismatch" };
    }
    return { ok: true };
  }

  /**
   * CLEAR_ORPHAN：只清理确认失联的，不碰 navigating/healthy
   */
  function shouldClearAsOrphan({
    running,
    state,
    transitionUntil,
    navigatingUntil,
    confirmedOrphan,
    now,
  }) {
    if (!running) return false;
    const t = now || Date.now();
    const protectedUntil = transitionUntil || navigatingUntil || 0;
    if (TRANSITIONAL.has(state) && protectedUntil && t < protectedUntil) {
      return false;
    }
    return !!confirmedOrphan;
  }

  return {
    TERMINAL,
    TRANSITIONAL,
    PENDING_TTL_MS,
    canStartJob,
    isPendingLive,
    shouldInterruptOnUnreachable,
    canApplyContentStatus,
    canClaimPending,
    shouldClearAsOrphan,
  };
});
