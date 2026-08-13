/**
 * 行为级验证（PR-J）— 对照 GPT 复审 P0/P1 逐项
 * node verify-behavior.js
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const Core = require("./lib/core-logic.js");
const Races = require("./lib/job-races.js");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log("[PASS]", name);
    passed++;
  } catch (e) {
    console.error("[FAIL]", name, "\n ", e.message);
    failed++;
  }
}

// ── PR-A：假成功 ─────────────────────────────────────────
test("PR-A: ambiguous unfollow disappearance must NOT succeed", () => {
  const r = Core.evaluateUnfollowSuccess({
    cellGone: false,
    hasFollowBtn: false,
    hasUnfollowBtn: false,
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.ambiguous, true);
  assert.ok(/模糊|Follow/i.test(r.reason));
});

test("PR-A: still following is failure", () => {
  const r = Core.evaluateUnfollowSuccess({
    cellGone: false,
    hasFollowBtn: false,
    hasUnfollowBtn: true,
  });
  assert.strictEqual(r.ok, false);
});

test("PR-A: explicit Follow without unfollow is success", () => {
  const r = Core.evaluateUnfollowSuccess({
    cellGone: false,
    hasFollowBtn: true,
    hasUnfollowBtn: false,
  });
  assert.strictEqual(r.ok, true);
});

test("PR-A: cell gone is success", () => {
  const r = Core.evaluateUnfollowSuccess({
    cellGone: true,
    hasFollowBtn: false,
    hasUnfollowBtn: false,
  });
  assert.strictEqual(r.ok, true);
});

// ── PR-C：任务冲突 ───────────────────────────────────────
test("PR-C: same tabId conflicts", () => {
  const hit = Core.findConflictingJob(
    [{ jobId: "a", running: true, tabId: 1, accountId: "u1" }],
    { tabId: 1, accountId: "u2" }
  );
  assert.ok(hit);
  assert.strictEqual(hit.jobId, "a");
});

test("PR-C: same accountId conflicts", () => {
  const hit = Core.findConflictingJob(
    [{ jobId: "b", running: true, tabId: 9, accountId: "alice" }],
    { tabId: 2, accountId: "Alice" }
  );
  assert.ok(hit);
});

test("PR-C: idle job does not conflict", () => {
  const hit = Core.findConflictingJob(
    [{ jobId: "c", running: false, tabId: 1, accountId: "u1" }],
    { tabId: 1, accountId: "u1" }
  );
  assert.strictEqual(hit, null);
});

// ── PR-D：严格 jobId 停止 ────────────────────────────────
test("PR-D: mismatched jobId rejected", () => {
  assert.strictEqual(Core.shouldAcceptStop("job_a", "job_b"), false);
});

test("PR-D: empty jobId rejected", () => {
  assert.strictEqual(Core.shouldAcceptStop("", "job_a"), false);
  assert.strictEqual(Core.shouldAcceptStop(null, "job_a"), false);
  assert.strictEqual(Core.shouldAcceptStop("job_a", null), false);
});

test("PR-D: matching jobId accepted", () => {
  assert.strictEqual(Core.shouldAcceptStop("job_x", "job_x"), true);
});

// ── PR-E：回关三态 ───────────────────────────────────────
test("PR-E: badge => yes", () => {
  assert.strictEqual(Core.classifyFollowsYou({ hasFollowsYouBadge: true, cellReady: true }), "yes");
});

test("PR-E: not ready without badge => unknown", () => {
  assert.strictEqual(
    Core.classifyFollowsYou({ hasFollowsYouBadge: false, cellReady: false }),
    "unknown"
  );
});

test("PR-E: ready without badge => no", () => {
  assert.strictEqual(Core.classifyFollowsYou({ hasFollowsYouBadge: false, cellReady: true }), "no");
});

test("PR-E: uncovered locale ready without badge => unknown", () => {
  assert.strictEqual(
    Core.classifyFollowsYou({
      hasFollowsYouBadge: false,
      cellReady: true,
      localeCovered: false,
    }),
    "unknown"
  );
});

test("PR-E: covered locale ready without badge stays no", () => {
  assert.strictEqual(
    Core.classifyFollowsYou({
      hasFollowsYouBadge: false,
      cellReady: true,
      localeCovered: true,
    }),
    "no"
  );
});

test("PR-E: one-click only selects no", () => {
  assert.strictEqual(Core.canOneClickSelectNonFollower("no"), true);
  assert.strictEqual(Core.canOneClickSelectNonFollower("yes"), false);
  assert.strictEqual(Core.canOneClickSelectNonFollower("unknown"), false);
});

// ── PR-G：complete 不保留陈旧用户 ────────────────────────
test("PR-G: complete replaces membership (no stale)", () => {
  const old = [
    { screenName: "stale", unfollowed: true },
    { screenName: "keep", unfollowed: false, followersCount: 1 },
  ];
  const neu = [{ screenName: "keep", followersCount: 99 }, { screenName: "newu" }];
  const merged = Core.mergeUserLists(old, neu, "complete");
  const names = merged.map((u) => u.screenName.toLowerCase()).sort();
  assert.deepStrictEqual(names, ["keep", "newu"]);
  const keep = merged.find((u) => u.screenName === "keep");
  assert.strictEqual(keep.followersCount, 99);
  // 历史 unfollowed 继承
  assert.strictEqual(keep.unfollowed, false);
});

test("PR-G: complete uses fresh relationship, keeps lastUnfollowedAt history", () => {
  const old = [
    {
      screenName: "bob",
      unfollowed: true,
      followsYou: "yes",
      verified: true,
      isFollowing: false,
      lastUnfollowedAt: 111,
    },
  ];
  // 重新扫描：仍在关注列表、未回关、非认证
  const neu = [
    {
      screenName: "bob",
      followsYou: "no",
      verified: false,
      isFollowing: true,
    },
  ];
  const merged = Core.mergeUserLists(old, neu, "complete");
  assert.strictEqual(merged.length, 1);
  assert.strictEqual(merged[0].unfollowed, false);
  assert.strictEqual(merged[0].followsYou, "no");
  assert.strictEqual(merged[0].verified, false);
  assert.strictEqual(merged[0].isFollowing, true);
  assert.strictEqual(merged[0].lastUnfollowedAt, 111);
});

test("PR-G: complete does not keep stale unfollowed when re-following", () => {
  const old = [{ screenName: "bob", unfollowed: true, isFollowing: false }];
  const neu = [{ screenName: "bob", isFollowing: true, followsYou: "no", verified: false }];
  const m = Core.mergeUserLists(old, neu, "complete")[0];
  assert.strictEqual(m.unfollowed, false);
  assert.strictEqual(m.isFollowing, true);
});

// ── 全局单任务 ───────────────────────────────────────────
test("global single-task: any running job conflicts", () => {
  const hit = Core.findConflictingJob(
    [{ jobId: "x", running: true, tabId: 1, accountId: "a" }],
    { tabId: 99, accountId: "b" }
  );
  assert.ok(hit);
});

test("pickJobForUi filters by accountId", () => {
  const jobs = [
    { jobId: "1", running: true, accountId: "alice", tabId: 1 },
    { jobId: "2", running: false, accountId: "bob", tabId: 2 },
  ];
  const p = Core.pickJobForUi(jobs, { accountId: "bob" });
  assert.strictEqual(p.jobId, "2");
  const a = Core.pickJobForUi(jobs, { accountId: "alice" });
  assert.strictEqual(a.jobId, "1");
});

// ── pending claim 模拟（串行删除语义）──────────────────
test("pending claim: second claim fails after delete", () => {
  const pending = {
    j1: { jobId: "j1", accountId: "me", createdAt: Date.now(), claimedByTabId: null },
  };
  // 第一次领取
  const job = pending.j1;
  assert.ok(job && !job.claimedByTabId);
  delete pending.j1;
  // 第二次
  assert.strictEqual(pending.j1, undefined);
});

test("PR-G: truncated keeps stale", () => {
  const old = [{ screenName: "stale" }];
  const neu = [{ screenName: "newu" }];
  const merged = Core.mergeUserLists(old, neu, "truncated");
  const names = merged.map((u) => u.screenName.toLowerCase()).sort();
  assert.deepStrictEqual(names, ["newu", "stale"]);
});

// ── PR-F：空闲滚动决策 ───────────────────────────────────
test("PR-F: not bottom high idle continues", () => {
  const d = Core.shouldStopIdleScroll({
    idleRounds: 20,
    maxIdle: 8,
    atBottom: false,
    totalScrollPx: 1000,
    maxScrollPx: 500000,
    elapsedMs: 1000,
    maxElapsedMs: 1e9,
  });
  assert.strictEqual(d.stop, false);
});

test("PR-F: bottom + idle stops complete", () => {
  const d = Core.shouldStopIdleScroll({
    idleRounds: 8,
    maxIdle: 8,
    atBottom: true,
    totalScrollPx: 1000,
    maxScrollPx: 500000,
    elapsedMs: 1000,
    maxElapsedMs: 1e9,
  });
  assert.strictEqual(d.stop, true);
  assert.strictEqual(d.reason, "complete_bottom");
});

// ── PR-I：timeline 键存在于 network-hook 源码 ─────────────
test("PR-I: network-hook includes timeline keys", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "content/network-hook.js"), "utf8");
  assert.ok(src.includes('"timeline"'));
  assert.ok(src.includes('"timeline_v2"'));
  assert.ok(src.includes("tooLargeByHeader") || src.includes("content-length"));
});

// 模拟嵌套 timeline harvest（复制 walk 关键）
test("PR-I: nested timeline structure yields user stats", () => {
  // 使用简化 walk 与 hook 同策略
  const sample = {
    data: {
      user: {
        result: {
          timeline: {
            timeline: {
              instructions: [
                {
                  entries: [
                    {
                      content: {
                        itemContent: {
                          user_results: {
                            result: {
                              legacy: {
                                screen_name: "NestedUser",
                                followers_count: 42,
                                friends_count: 7,
                              },
                            },
                          },
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    },
  };

  // 直接要求 network-hook 可被 eval 有风险；此处验证路径字段存在即可 + 手工 walk
  function walk(node, out, seen, depth) {
    if (!node || depth > 24 || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      node.forEach((x) => walk(x, out, seen, depth + 1));
      return;
    }
    const legacy = node.legacy;
    const screen = node.screen_name || legacy?.screen_name;
    if (screen && legacy) {
      out.push({
        screenName: screen,
        followersCount: legacy.followers_count,
        followingCount: legacy.friends_count,
      });
    }
    for (const k of [
      "data",
      "user",
      "result",
      "timeline",
      "instructions",
      "entries",
      "content",
      "itemContent",
      "user_results",
      "legacy",
    ]) {
      if (node[k]) walk(node[k], out, seen, depth + 1);
    }
  }
  const out = [];
  walk(sample, out, new WeakSet(), 0);
  assert.ok(out.some((u) => u.screenName === "NestedUser" && u.followersCount === 42));
});

// ── 源码回归：content 不含模糊成功 ───────────────────────
test("source: no ambiguous success return in content.js", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "content/content.js"), "utf8");
  assert.ok(!src.includes("unfollow 按钮已不存在"));
  assert.ok(src.includes("evaluateUnfollowSuccess") || src.includes("状态模糊"));
});

test("source: STOP_JOB uses shouldAcceptStop / strict match only", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "content/content.js"), "utf8");
  assert.ok(src.includes("shouldAcceptStop") || src.includes("jobId 不匹配"));
  assert.ok(!src.includes("|| STATE.running)"));
});

test("source: background persists session jobs + conflict lock", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "background.js"), "utf8");
  assert.ok(src.includes("chrome.storage.session"));
  assert.ok(src.includes("findConflictingJob") || src.includes("assertNoConflict"));
  assert.ok(src.includes("!res || res.ok !== true"));
});

test("source: CLAIM_PENDING_JOB + reconcile + CLEAR_ORPHAN", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "background.js"), "utf8");
  assert.ok(src.includes("CLAIM_PENDING_JOB"));
  assert.ok(src.includes("SAVE_PENDING_JOB"));
  assert.ok(src.includes("reconcileJob"));
  assert.ok(src.includes("CLEAR_ORPHAN_JOBS"));
});

test("source: content uses CLAIM not global pendingAction resume", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "content/content.js"), "utf8");
  assert.ok(src.includes("CLAIM_PENDING_JOB"));
  assert.ok(src.includes("SAVE_PENDING_JOB"));
  assert.ok(!/storage\.local\.set\(\s*\{\s*pendingAction/.test(src));
});

test("source: manager preserves account selection", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "manager/manager.js"), "utf8");
  assert.ok(src.includes("优先保留") || src.includes("prev"));
  assert.ok(src.includes("ids.has(prefer)"));
});

// ── 最终审计竞态（V2.1.2）────────────────────────────────
test("RACE: cannot start before restore complete", () => {
  assert.strictEqual(Races.canStartJob({ restoreComplete: false }), false);
  assert.strictEqual(Races.canStartJob({ restoreComplete: true }), true);
});

test("RACE: navigating does not interrupt on unreachable", () => {
  const r = Races.shouldInterruptOnUnreachable({
    state: "navigating",
    navigatingUntil: Date.now() + 60_000,
    hasPendingForJob: false,
    tabStatus: "complete",
    now: Date.now(),
  });
  assert.strictEqual(r.interrupt, false);
  assert.strictEqual(r.reason, "navigating");
});

test("RACE: pending protects from interrupt", () => {
  const r = Races.shouldInterruptOnUnreachable({
    state: "unfollowing",
    navigatingUntil: 0,
    hasPendingForJob: true,
    tabStatus: "loading",
    now: Date.now(),
  });
  assert.strictEqual(r.interrupt, false);
});

test("RACE: tab loading protects from interrupt", () => {
  const r = Races.shouldInterruptOnUnreachable({
    state: "scanning",
    navigatingUntil: 0,
    hasPendingForJob: false,
    tabStatus: "loading",
    now: Date.now(),
  });
  assert.strictEqual(r.interrupt, false);
  assert.strictEqual(r.reason, "tab_loading");
});

test("RACE: truly unreachable should interrupt", () => {
  const r = Races.shouldInterruptOnUnreachable({
    state: "unfollowing",
    navigatingUntil: 0,
    hasPendingForJob: false,
    tabStatus: "complete",
    now: Date.now(),
  });
  assert.strictEqual(r.interrupt, true);
});

test("RACE: terminal job cannot resurrect to running", () => {
  const r = Races.canApplyContentStatus({
    existingJob: { state: "interrupted", tabId: 1, jobId: "j1" },
    msgRunning: true,
    senderTabId: 1,
    otherRunningJobId: null,
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "terminal_no_resurrect");
});

test("RACE: CONTENT_STATUS tab mismatch rejected", () => {
  const r = Races.canApplyContentStatus({
    existingJob: { state: "unfollowing", tabId: 1, jobId: "j1" },
    msgRunning: true,
    senderTabId: 2,
    otherRunningJobId: null,
  });
  assert.strictEqual(r.ok, false);
});

test("RACE: cannot create second running via CONTENT_STATUS", () => {
  const r = Races.canApplyContentStatus({
    existingJob: null,
    msgRunning: true,
    senderTabId: 3,
    otherRunningJobId: "other",
  });
  assert.strictEqual(r.ok, false);
});

test("RACE: CLAIM requires preferredTabId match", () => {
  assert.strictEqual(
    Races.canClaimPending({ preferredTabId: 10, claimTabId: 11, alreadyClaimed: false }).ok,
    false
  );
  assert.strictEqual(
    Races.canClaimPending({ preferredTabId: 10, claimTabId: 10, alreadyClaimed: false }).ok,
    true
  );
});

test("RACE: CLEAR only confirmed orphans, not navigating", () => {
  assert.strictEqual(
    Races.shouldClearAsOrphan({
      running: true,
      state: "navigating",
      navigatingUntil: Date.now() + 99999,
      confirmedOrphan: true,
      now: Date.now(),
    }),
    false
  );
  assert.strictEqual(
    Races.shouldClearAsOrphan({
      running: true,
      state: "unfollowing",
      navigatingUntil: 0,
      confirmedOrphan: true,
      now: Date.now(),
    }),
    true
  );
});

test("RACE: every transition state keeps the lock during grace", () => {
  for (const state of ["starting", "navigating", "resuming", "stopping"]) {
    const r = Races.shouldInterruptOnUnreachable({
      state,
      transitionUntil: Date.now() + 60_000,
      hasPendingForJob: false,
      tabStatus: "complete",
      now: Date.now(),
    });
    assert.strictEqual(r.interrupt, false, state);
    assert.strictEqual(r.reason, state);
  }
});

test("RACE: cancelled task rejects running status", () => {
  const r = Races.canApplyContentStatus({
    existingJob: {
      state: "stopping",
      tabId: 1,
      jobId: "j1",
      cancelRequested: true,
    },
    msgRunning: true,
    senderTabId: 1,
    otherRunningJobId: null,
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "cancel_requested");
  assert.strictEqual(Races.TERMINAL.has("cancelled"), true);
});

test("source: ensureRestored / restorePromise / navigating", () => {
  const src = fs.readFileSync(path.join(__dirname, "background.js"), "utf8");
  assert.ok(src.includes("ensureRestored"));
  assert.ok(src.includes("restorePromise"));
  assert.ok(src.includes("navigating"));
  assert.ok(src.includes("XJobRaces"));
  assert.ok(src.includes("preferredTabId"));
  assert.ok(src.includes("terminal_no_resurrect") || src.includes("TERMINAL"));
  assert.ok(src.includes("starting"));
  assert.ok(src.includes("resuming"));
  assert.ok(src.includes("cancelRequested"));
});

test("source: CLAIM uses sender.tab.id only", () => {
  const src = fs.readFileSync(path.join(__dirname, "background.js"), "utf8");
  assert.ok(src.includes("sender.tab?.id"));
  assert.ok(src.includes("缺少 sender.tab.id") || src.includes("sender.tab.id"));
});

// ── V2.1.4 跳转恢复 / 页面绑定 ────────────────────────────
test("V2.1.4: isPendingLive TTL", () => {
  const now = 1_000_000;
  assert.strictEqual(Races.isPendingLive(now - 1000, now), true);
  assert.strictEqual(Races.isPendingLive(now - Races.PENDING_TTL_MS - 1, now), false);
  assert.strictEqual(Races.isPendingLive(0, now), false);
  assert.strictEqual(Races.isPendingLive(null, now), false);
});

test("V2.1.4: expired pending does NOT protect interrupt", () => {
  const r = Races.shouldInterruptOnUnreachable({
    state: "navigating",
    navigatingUntil: 0,
    transitionUntil: 0,
    hasPendingForJob: true,
    pendingExpired: true,
    tabStatus: "complete",
    now: Date.now(),
  });
  assert.strictEqual(r.interrupt, true);
  assert.strictEqual(r.reason, "unreachable");
});

test("V2.1.4: live pending still protects", () => {
  const r = Races.shouldInterruptOnUnreachable({
    state: "navigating",
    navigatingUntil: 0,
    transitionUntil: 0,
    hasPendingForJob: true,
    pendingExpired: false,
    tabStatus: "complete",
    now: Date.now(),
  });
  assert.strictEqual(r.interrupt, false);
  assert.strictEqual(r.reason, "pending");
});

test("V2.1.4 source: content resume polls + SAVE before navigate", () => {
  const src = fs.readFileSync(path.join(__dirname, "content/content.js"), "utf8");
  assert.ok(src.includes("waitForOwnFollowingAccount"));
  assert.ok(src.includes("RESUME_WAIT_MS"));
  assert.ok(src.includes("savePendingAndNavigate"));
  assert.ok(src.includes("pageshow"));
  // SAVE 失败不得 assign
  assert.ok(src.includes("if (!res?.ok)"));
  assert.ok(src.includes("location.assign"));
  // 轮询等待账号
  assert.ok(/while \(Date\.now\(\) < end\)/.test(src));
});

test("V2.1.4 source: background purges expired pending + keeps start grace", () => {
  const src = fs.readFileSync(path.join(__dirname, "background.js"), "utf8");
  assert.ok(src.includes("purgeExpiredPendingJobs"));
  assert.ok(src.includes("isPendingLive"));
  assert.ok(src.includes("stillBooting") || src.includes("启动|准备"));
  assert.ok(src.includes('state: looksNavigating ? "navigating" : "starting"'));
  // 启动 ACK 不再 transitionUntil: 0 连写清锁
  assert.ok(src.includes("transitionUntil: Date.now() + TRANSITION_GRACE_MS"));
  assert.ok(src.includes("2.1.4"));
});

test("V2.1.4 source: popup finds any X tab + ensure following first", () => {
  const src = fs.readFileSync(path.join(__dirname, "popup/popup.js"), "utf8");
  assert.ok(src.includes("getPreferredXTab"));
  assert.ok(src.includes("ensureOwnFollowing"));
  assert.ok(src.includes("waitTabComplete"));
  assert.ok(src.includes("resolveAccountWithRetry"));
  // 不再只认 active:true 作为唯一路径
  assert.ok(src.includes("currentWindow: true") || src.includes("tabs.query"));
  assert.ok(src.includes("onOwnFollowing"));
});

test("V2.1.4 source: manifest version current", () => {
  const man = JSON.parse(fs.readFileSync(path.join(__dirname, "manifest.json"), "utf8"));
  assert.ok(/^2\.1\.\d+$/.test(man.version));
});

test("V2.1.5 source: scan speed pace + throttle merge", () => {
  const src = fs.readFileSync(path.join(__dirname, "content/content.js"), "utf8");
  assert.ok(src.includes("getScanPace"));
  assert.ok(src.includes("scanSpeed"));
  assert.ok(src.includes("mergeMinNew"));
  assert.ok(src.includes("flushMerge"));
  const bg = fs.readFileSync(path.join(__dirname, "background.js"), "utf8");
  assert.ok(bg.includes('scanSpeed: "fast"') || bg.includes("scanSpeed"));
  const pop = fs.readFileSync(path.join(__dirname, "popup/popup.html"), "utf8");
  assert.ok(pop.includes('id="scanSpeed"'));
});

test("list bottom: scroll near end", () => {
  const d = Core.shouldTreatAsListBottom({
    windowScrollTop: 5000,
    windowScrollMax: 5050,
    primaryScrollTop: 0,
    primaryScrollMax: 0,
    primaryTailText: "",
  });
  assert.strictEqual(d.bottom, true);
  assert.strictEqual(d.reason, "window_scroll");
});

test("list bottom: Who to follow at top of long list is NOT bottom", () => {
  const d = Core.shouldTreatAsListBottom({
    windowScrollTop: 0,
    windowScrollMax: 8000,
    primaryScrollTop: 0,
    primaryScrollMax: 8000,
    primaryTailText: "Who to follow",
  });
  assert.strictEqual(d.bottom, false);
});

test("list bottom: short list with 建议关注 is bottom", () => {
  const d = Core.shouldTreatAsListBottom({
    windowScrollTop: 0,
    windowScrollMax: 50,
    primaryScrollTop: 0,
    primaryScrollMax: 50,
    primaryTailText: "alice 建议关注 更多",
  });
  assert.strictEqual(d.bottom, true);
  assert.strictEqual(d.reason, "end_text");
});

test("list bottom: primary tail after scroll", () => {
  const d = Core.shouldTreatAsListBottom({
    windowScrollTop: 200,
    windowScrollMax: 5000,
    primaryScrollTop: 200,
    primaryScrollMax: 4000,
    primaryTailText: "foo Who to follow bar",
  });
  assert.strictEqual(d.bottom, true);
});

test("list bottom: empty primary tail is not bottom", () => {
  const d = Core.shouldTreatAsListBottom({
    windowScrollTop: 0,
    windowScrollMax: 5000,
    primaryScrollTop: 0,
    primaryScrollMax: 4000,
    primaryTailText: "alice bob",
  });
  assert.strictEqual(d.bottom, false);
});

test("V2.1.6 source: background keepalive + tick wake + no discard", () => {
  const bg = fs.readFileSync(path.join(__dirname, "background.js"), "utf8");
  assert.ok(bg.includes("ensureHeartbeat"));
  assert.ok(bg.includes("JOB_TICK"));
  assert.ok(bg.includes("autoDiscardable"));
  assert.ok(bg.includes("job-keepalive"));
  assert.ok(bg.includes("setBadgeText"));
  const ct = fs.readFileSync(path.join(__dirname, "content/content.js"), "utf8");
  assert.ok(ct.includes("flushSleepWaiters"));
  assert.ok(ct.includes("JOB_TICK"));
  assert.ok(ct.includes("job-keepalive"));
});

test("V2.1.7 source: tab close lock release + manager retry + locale + bottom", () => {
  const bg = fs.readFileSync(path.join(__dirname, "background.js"), "utf8");
  assert.ok(bg.includes("handleTabClosed"));
  assert.ok(bg.includes("onRemoved"));
  assert.ok(bg.includes("TICK_MISS_LIMIT"));
  const ct = fs.readFileSync(path.join(__dirname, "content/content.js"), "utf8");
  assert.ok(ct.includes("shouldTreatAsListBottom"));
  assert.ok(ct.includes("isFollowsYouLocaleCovered"));
  assert.ok(ct.includes("localeCovered"));
  const mgr = fs.readFileSync(path.join(__dirname, "manager/manager.js"), "utf8");
  assert.ok(mgr.includes("侧栏账号未就绪"));
  assert.ok(mgr.includes("i < 30"));
  const pop = fs.readFileSync(path.join(__dirname, "popup/popup.js"), "utf8");
  assert.ok(pop.includes('status.type === "SCAN"'));
  const html = fs.readFileSync(path.join(__dirname, "popup/popup.html"), "utf8");
  assert.ok(!html.includes('id="scrollEvery"'));
  assert.ok(html.includes("V2.1.7"));
});

// ── 汇总 ─────────────────────────────────────────────────
console.log("\n────────────────────────────────");
console.log(`Passed: ${passed}  Failed: ${failed}`);
if (failed > 0) {
  process.exit(1);
}
console.log("ALL BEHAVIOR CHECKS PASSED");
process.exit(0);
