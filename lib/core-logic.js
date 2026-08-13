/**
 * 纯逻辑（PR-A/E/G/D 可单测）
 * 浏览器：全局 XUnfollowCore
 * Node：module.exports
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  root.XUnfollowCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /**
   * PR-A：取关成功仅接受强信号
   * @param {{ cellGone:boolean, hasFollowBtn:boolean, hasUnfollowBtn:boolean }} s
   * @returns {{ ok:boolean, reason:string, ambiguous?:boolean }}
   */
  function evaluateUnfollowSuccess(s) {
    const cellGone = !!s.cellGone;
    const hasFollow = !!s.hasFollowBtn;
    const hasUnfollow = !!s.hasUnfollowBtn;

    if (cellGone) {
      return { ok: true, reason: "卡片已消失" };
    }
    if (hasFollow && !hasUnfollow) {
      return { ok: true, reason: "已变为关注按钮" };
    }
    if (hasUnfollow) {
      return { ok: false, reason: "点击后仍为正在关注" };
    }
    // 无 unfollow 也无 follow：模糊 → 失败（禁止记成功）
    return {
      ok: false,
      reason: "状态模糊（无 Follow 按钮）",
      ambiguous: true,
    };
  }

  /**
   * PR-E：回关三态
   * localeCovered === false：当前 UI 语言不在徽章词表内，禁止把「无徽章」当成未回关
   * @param {{ hasFollowsYouBadge:boolean, cellReady:boolean, localeCovered?:boolean }} s
   */
  function classifyFollowsYou(s) {
    if (s.hasFollowsYouBadge) return "yes";
    if (!s.cellReady) return "unknown";
    if (s.localeCovered === false) return "unknown";
    // 已覆盖语言 + 卡片就绪且无徽章 → 列表语义为未回关
    return "no";
  }

  /** 主栏末尾是否像关注列表底部（不含右侧栏） */
  function isEndOfListText(text) {
    const t = String(text || "").replace(/\s+/g, " ");
    if (!t.trim()) return false;
    return /建议关注|Who to follow|没有更多|Nothing to see|没有更多内容/i.test(t);
  }

  /**
   * 是否视为关注列表触底。
   * 文案只认主栏尾巴，且要求已滚过一段或列表本身很短，避免首页/侧栏文案误触。
   */
  function shouldTreatAsListBottom({
    windowScrollTop,
    windowScrollMax,
    primaryScrollTop,
    primaryScrollMax,
    primaryTailText,
  }) {
    const near = (top, max) => Number(max) > 200 && Number(top) >= Number(max) - 80;
    if (near(windowScrollTop, windowScrollMax)) {
      return { bottom: true, reason: "window_scroll" };
    }
    if (near(primaryScrollTop, primaryScrollMax)) {
      return { bottom: true, reason: "primary_scroll" };
    }
    if (isEndOfListText(primaryTailText)) {
      const scrolled =
        Number(primaryScrollTop || 0) > 160 ||
        Number(windowScrollTop || 0) > 160 ||
        Number(primaryScrollMax || 0) <= 200 ||
        Number(windowScrollMax || 0) <= 200;
      if (scrolled) return { bottom: true, reason: "end_text" };
    }
    return { bottom: false, reason: "continue" };
  }

  /**
   * 卡片是否“可判定就绪”：有 handle + 有关注相关按钮
   */
  function isUserCellReady(s) {
    return !!(s.hasScreenName && (s.hasFollowBtn || s.hasUnfollowBtn));
  }

  /**
   * PR-G：合并名单
   * complete：以新扫描成员为准，仅继承历史字段
   * truncated/stopped/scanning：增量合并
   */
  function mergeUserLists(oldList, newList, scanReason) {
    const reason = scanReason || "scanning";
    const oldMap = new Map();
    for (const u of oldList || []) {
      const k = norm(u.screenName);
      if (k) oldMap.set(k, { ...u });
    }

    if (reason === "complete") {
      const out = [];
      for (const u of newList || []) {
        const k = norm(u.screenName);
        if (!k) continue;
        const prev = oldMap.get(k) || {};
        // complete：关系状态以新扫描为准；历史操作单独 lastUnfollowedAt
        out.push(mergeOne(prev, u, { mode: "complete" }));
      }
      return sortUsers(out);
    }

    // 增量：旧 + 新
    const map = new Map(oldMap);
    for (const u of newList || []) {
      const k = norm(u.screenName);
      if (!k) continue;
      map.set(k, mergeOne(map.get(k) || {}, u, { mode: "incremental" }));
    }
    return sortUsers(Array.from(map.values()));
  }

  /**
   * @param {object} prev
   * @param {object} u
   * @param {{ mode: 'complete'|'incremental' }} opts
   */
  function mergeOne(prev, u, opts) {
    const mode = opts?.mode || "incremental";
    const base = {
      screenName: u.screenName || prev.screenName,
      displayName: u.displayName || prev.displayName || "",
      avatar: u.avatar || prev.avatar || "",
      followersCount:
        u.followersCount != null ? u.followersCount : prev.followersCount ?? null,
      followingCount:
        u.followingCount != null ? u.followingCount : prev.followingCount ?? null,
    };

    // 历史：仅保留时间戳，不当作当前关系
    const lastUnfollowedAt =
      u.lastUnfollowedAt ||
      prev.lastUnfollowedAt ||
      (prev.unfollowed === true && !prev.lastUnfollowedAt ? Date.now() : null) ||
      null;

    if (mode === "complete") {
      // 当前关系完全以新扫描为准
      const isFollowing =
        u.isFollowing != null ? !!u.isFollowing : u.unfollowed === true ? false : true;
      return {
        ...base,
        followsYou: normalizeFollowsYou(
          u.followsYou != null ? u.followsYou : "unknown"
        ),
        verified: !!u.verified,
        isFollowing,
        // 扫描看到仍在关注列表 → 当前未取关
        unfollowed: isFollowing ? false : u.unfollowed === true,
        lastUnfollowedAt: lastUnfollowedAt || undefined,
      };
    }

    // incremental：新字段优先；unfollowed 仅当新扫描明确仍 following 时清掉
    let unfollowed = prev.unfollowed === true;
    if (u.unfollowed === true) unfollowed = true;
    if (u.isFollowing === true) unfollowed = false;
    if (u.unfollowed === false) unfollowed = false;

    return {
      ...prev,
      ...base,
      ...u,
      screenName: base.screenName,
      followsYou:
        u.followsYou != null
          ? normalizeFollowsYou(u.followsYou)
          : normalizeFollowsYou(prev.followsYou),
      verified: u.verified != null ? !!u.verified : !!prev.verified,
      isFollowing: u.isFollowing != null ? !!u.isFollowing : prev.isFollowing,
      unfollowed,
      lastUnfollowedAt: lastUnfollowedAt || undefined,
    };
  }

  function mergeFollowsYou(prev, next) {
    const n = normalizeFollowsYou(next);
    if (n !== "unknown") return n;
    return normalizeFollowsYou(prev);
  }

  function normalizeFollowsYou(v) {
    if (v === true || v === "yes") return "yes";
    if (v === false || v === "no") return "no";
    if (v === "unknown") return "unknown";
    return "unknown";
  }

  /** PR-D：仅 jobId 严格相等可停止 */
  function shouldAcceptStop(msgJobId, stateJobId) {
    if (!msgJobId || !stateJobId) return false;
    return String(msgJobId) === String(stateJobId);
  }

  /**
   * 冲突检测：全局仅允许一个 running 任务（防弹窗/管理页串状态）
   */
  function findConflictingJob(jobsArr, { tabId, accountId }) {
    for (const j of jobsArr || []) {
      if (!j || !j.running) continue;
      return j; // 任意运行中任务即冲突
    }
    return null;
  }

  /** 按账号/tab 过滤应展示的 job */
  function pickJobForUi(jobsArr, { accountId, tabId, jobId } = {}) {
    const list = (jobsArr || []).filter(Boolean);
    if (jobId) {
      const hit = list.find((j) => j.jobId === jobId);
      if (hit) return hit;
    }
    const acc = String(accountId || "").toLowerCase();
    if (acc) {
      const byAcc = list.filter(
        (j) => String(j.accountId || "").toLowerCase() === acc
      );
      const run = byAcc.find((j) => j.running);
      if (run) return run;
      if (byAcc.length) return byAcc[byAcc.length - 1];
    }
    if (tabId != null) {
      const byTab = list.filter((j) => j.tabId === tabId);
      const run = byTab.find((j) => j.running);
      if (run) return run;
    }
    return null;
  }

  /** 一键勾未回关：仅 no */
  function canOneClickSelectNonFollower(followsYou) {
    return normalizeFollowsYou(followsYou) === "no";
  }

  /**
   * PR-F：是否应结束「空闲滚动」
   */
  function shouldStopIdleScroll({ idleRounds, maxIdle, atBottom, totalScrollPx, maxScrollPx, elapsedMs, maxElapsedMs }) {
    if (idleRounds >= maxIdle && atBottom) {
      return { stop: true, reason: "complete_bottom" };
    }
    if (totalScrollPx >= maxScrollPx) {
      return { stop: true, reason: "scroll_budget" };
    }
    if (elapsedMs >= maxElapsedMs) {
      return { stop: true, reason: "time_budget" };
    }
    if (idleRounds >= maxIdle && !atBottom) {
      // 未触底但连续无命中：继续直到预算，不在此处因 15 次直接杀
      return { stop: false, reason: "continue" };
    }
    return { stop: false, reason: "continue" };
  }

  function norm(name) {
    return String(name || "")
      .replace(/^@/, "")
      .trim()
      .toLowerCase();
  }

  function sortUsers(list) {
    return list.sort((a, b) =>
      String(a.screenName).localeCompare(String(b.screenName), "en", { sensitivity: "base" })
    );
  }

  return {
    evaluateUnfollowSuccess,
    classifyFollowsYou,
    isEndOfListText,
    shouldTreatAsListBottom,
    isUserCellReady,
    mergeUserLists,
    mergeOne,
    normalizeFollowsYou,
    shouldAcceptStop,
    findConflictingJob,
    pickJobForUi,
    canOneClickSelectNonFollower,
    shouldStopIdleScroll,
    norm,
  };
});
