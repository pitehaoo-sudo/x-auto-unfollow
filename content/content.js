/**
 * 内容脚本 V2.1.7
 * PR-A 强成功 · PR-D 严格停止 · PR-E 回关三态 · PR-F 完整滚动
 * V2.1.4：跳转恢复轮询、SAVE 成功才跳转
 * V2.1.6：后台心跳唤醒 sleep（切走标签页也不停）
 * V2.1.7：回关多语言 + 未覆盖语言 unknown；主栏触底文案
 */
(() => {
  if (window.__X_AUTO_UNFOLLOW_V21__) return;
  window.__X_AUTO_UNFOLLOW_V21__ = true;

  const Core = globalThis.XUnfollowCore;
  if (!Core) {
    console.error("[x-auto-unfollow] XUnfollowCore missing — load lib/core-logic.js first");
  }

  const STATE = {
    jobId: null,
    accountId: null,
    mode: "idle",
    running: false,
    stopFlag: false,
    unfollowed: 0,
    failed: 0,
    skipped: 0,
    scanned: 0,
    log: "就绪",
    stateLabel: "空闲",
    results: [],
  };

  /** 跳转后等待侧栏账号 + following 就绪 */
  const RESUME_WAIT_MS = 30_000;
  const RESUME_STEP_MS = 400;

  const STATS_CACHE = new Map();
  let resumeInFlight = false;

  /** 与 classifyFollowsYou 覆盖语言对齐；只匹配徽章，不拿来当按钮文案 */
  const FOLLOWS_YOU_RE =
    /关注了你|跟著你|Follows you|Folgt dir|Vous suit|Te sigue|Ti segue|フォローされています|나를 팔로우합니다|Segue você|Segue-te|Читает вас|يتابعك|Volgt jou|Obserwuje cię|Seni takip ediyor|Mengikutimu|ติดตามคุณ|Đã theo dõi bạn|Följer dig|Følger dig|Seuraa sinua|Følger deg|Sleduje vás|Σας ακολουθεί|עוקב אחריך|आपको फ़ॉलो|Követ téged|Te urmărește|Читає вас/i;

  const FOLLOWS_YOU_LOCALES = new Set([
    "zh", "en", "de", "fr", "es", "it", "ja", "ko", "pt", "ru", "ar", "nl",
    "pl", "tr", "id", "th", "vi", "sv", "da", "fi", "nb", "no", "cs", "el",
    "he", "hi", "hu", "ro", "uk",
  ]);

  function isFollowsYouLocaleCovered() {
    const raw = String(
      document.documentElement?.lang || navigator.language || ""
    ).toLowerCase();
    const lang = raw.split(/[-_]/)[0];
    if (!lang) return true;
    return FOLLOWS_YOU_LOCALES.has(lang);
  }
  /** @type {chrome.runtime.Port | null} */
  let jobPort = null;
  /** @type {Set<{ end: number, resolve: () => void, timer: any }>} */
  const sleepWaiters = new Set();

  /**
   * 后台 JOB_TICK / Port 消息可唤醒：后台标签 setTimeout 会被节流甚至冻结
   */
  function flushSleepWaiters() {
    const now = Date.now();
    for (const w of [...sleepWaiters]) {
      if (now >= w.end) {
        sleepWaiters.delete(w);
        try {
          clearTimeout(w.timer);
        } catch {
          /* ignore */
        }
        w.resolve();
      }
    }
  }

  function sleep(ms) {
    const wait = Math.max(0, Number(ms) || 0);
    const end = Date.now() + wait;
    return new Promise((resolve) => {
      const w = {
        end,
        resolve: () => resolve(),
        timer: setTimeout(() => {
          sleepWaiters.delete(w);
          resolve();
        }, wait),
      };
      sleepWaiters.add(w);
    });
  }

  /** 可中断等待（PR2）；配合 JOB_TICK 在后台标签仍能推进 */
  async function interruptibleSleep(ms) {
    const end = Date.now() + Math.max(0, ms);
    while (Date.now() < end) {
      if (STATE.stopFlag) return false;
      await sleep(Math.min(200, end - Date.now()));
      flushSleepWaiters();
    }
    return !STATE.stopFlag;
  }

  function ensureJobPort() {
    if (jobPort) return;
    try {
      jobPort = chrome.runtime.connect({ name: "job-keepalive" });
      jobPort.onMessage.addListener((msg) => {
        if (msg?.type === "JOB_TICK") flushSleepWaiters();
      });
      jobPort.onDisconnect.addListener(() => {
        jobPort = null;
        // 任务仍在跑则重连，维持 SW 与心跳
        if (STATE.running) {
          setTimeout(() => {
            try {
              ensureJobPort();
            } catch {
              /* ignore */
            }
          }, 300);
        }
      });
      try {
        jobPort.postMessage({
          type: "JOB_HELLO",
          jobId: STATE.jobId,
          running: STATE.running,
        });
      } catch {
        /* ignore */
      }
    } catch {
      jobPort = null;
    }
  }

  function releaseJobPort() {
    const p = jobPort;
    jobPort = null;
    try {
      p?.disconnect();
    } catch {
      /* ignore */
    }
  }

  function formatCount(n) {
    if (n == null || n === "" || Number.isNaN(Number(n))) return null;
    const v = Number(n);
    return Number.isFinite(v) ? v : null;
  }

  function pushStatus(extra = {}) {
    Object.assign(STATE, extra);
    if (STATE.running) ensureJobPort();
    else releaseJobPort();
    const status = {
      jobId: STATE.jobId,
      accountId: STATE.accountId,
      running: STATE.running,
      mode: STATE.mode,
      state: STATE.running ? STATE.mode : "idle",
      stateLabel: STATE.stateLabel,
      log: STATE.log,
      scanned: STATE.scanned,
      unfollowed: STATE.unfollowed,
      failed: STATE.failed,
      skipped: STATE.skipped,
      results: STATE.results.slice(-50),
    };
    try {
      chrome.runtime
        .sendMessage({
          type: "CONTENT_STATUS",
          jobId: STATE.jobId,
          ...status,
        })
        .catch(() => {});
    } catch {
      /* ignore */
    }
    return status;
  }

  function isOnX() {
    return /(^|\.)(x|twitter)\.com$/i.test(location.hostname);
  }

  function getScreenNameFromProfileLink(href) {
    if (!href) return "";
    try {
      const u = new URL(href, location.origin);
      const parts = u.pathname.split("/").filter(Boolean);
      if (!parts.length) return "";
      const name = parts[0];
      const blocked = new Set([
        "home", "explore", "search", "settings", "i", "messages", "notifications",
        "compose", "login", "signup", "following", "followers", "jobs", "premium",
        "lists", "bookmarks", "communities", "tos", "privacy",
      ]);
      if (blocked.has(name.toLowerCase())) return "";
      if (!/^[A-Za-z0-9_]{1,15}$/.test(name)) return "";
      return name;
    } catch {
      return "";
    }
  }

  /**
   * PR1：登录账号只从「自己的」导航信号识别，不用 URL 任意用户兜底
   */
  function detectLoggedInAccountId() {
    const profile = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    if (profile) {
      const n = getScreenNameFromProfileLink(profile.getAttribute("href"));
      if (n) return n.toLowerCase();
    }
    return "";
  }

  function getFollowingOwnerFromUrl() {
    const m = location.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/following\/?$/i);
    return m ? m[1].toLowerCase() : "";
  }

  function isOnOwnFollowingPage(accountId) {
    const owner = getFollowingOwnerFromUrl();
    const me = (accountId || detectLoggedInAccountId() || "").toLowerCase();
    return !!(owner && me && owner === me);
  }

  function getPageContext() {
    const accountId = detectLoggedInAccountId();
    const followingOwner = getFollowingOwnerFromUrl();
    return {
      accountId,
      followingOwner,
      onOwnFollowing: !!(accountId && followingOwner && accountId === followingOwner),
      onFollowingPath: !!followingOwner,
      href: location.href,
      origin: location.origin,
      followingUrl: accountId ? `${location.origin}/${accountId}/following` : "",
    };
  }

  function assertAccountMatch(expectedAccountId) {
    const ctx = getPageContext();
    const exp = String(expectedAccountId || "").toLowerCase();
    if (!exp) return { ok: false, reason: "任务缺少 accountId" };
    if (!ctx.accountId) return { ok: false, reason: "无法识别当前登录账号（侧栏个人入口）" };
    if (ctx.accountId !== exp) {
      return {
        ok: false,
        reason: `账号不一致：任务 @${exp}，当前登录 @${ctx.accountId}`,
      };
    }
    if (!ctx.onOwnFollowing) {
      return {
        ok: false,
        reason: ctx.onFollowingPath
          ? `当前是 @${ctx.followingOwner} 的关注列表，不是自己的`
          : "请打开自己的「正在关注」列表",
      };
    }
    return { ok: true, ctx };
  }

  function getUserCells() {
    const cells = Array.from(document.querySelectorAll('[data-testid="UserCell"]'));
    if (cells.length) return cells;
    return Array.from(document.querySelectorAll('[data-testid="cellInnerDiv"]')).filter((el) =>
      el.querySelector('button[data-testid$="-unfollow"], button[data-testid$="-follow"]')
    );
  }

  function cellScreenName(cell) {
    const links = Array.from(cell.querySelectorAll('a[href^="/"]'));
    for (const a of links) {
      const href = a.getAttribute("href") || "";
      if (href.includes("/status/")) continue;
      const name = getScreenNameFromProfileLink(href);
      if (name) return name;
    }
    return "";
  }

  function cellDisplayName(cell) {
    const spans = Array.from(cell.querySelectorAll("span"));
    for (const s of spans) {
      const t = (s.textContent || "").trim();
      if (!t || t.startsWith("@")) continue;
      if (/关注了你|Follows you|正在关注|Following|Follow|关注|Verified/i.test(t)) continue;
      if (t.length > 0 && t.length < 80) return t;
    }
    return "";
  }

  function hasFollowsYouBadge(cell) {
    const t = (cell.innerText || cell.textContent || "").replace(/\s+/g, " ");
    if (FOLLOWS_YOU_RE.test(t)) return true;
    for (const b of cell.querySelectorAll("span")) {
      const s = (b.textContent || "").trim();
      if (s && FOLLOWS_YOU_RE.test(s) && s.length < 40) return true;
    }
    return false;
  }

  /** PR-E：yes / no / unknown */
  function detectFollowsYou(cell) {
    const screenName = cellScreenName(cell);
    const ready = Core
      ? Core.isUserCellReady({
          hasScreenName: !!screenName,
          hasFollowBtn: !!findFollowButton(cell),
          hasUnfollowBtn: !!findUnfollowButton(cell),
        })
      : !!(screenName && (findFollowButton(cell) || findUnfollowButton(cell)));
    const localeCovered = isFollowsYouLocaleCovered();
    return Core
      ? Core.classifyFollowsYou({
          hasFollowsYouBadge: hasFollowsYouBadge(cell),
          cellReady: ready,
          localeCovered,
        })
      : hasFollowsYouBadge(cell)
        ? "yes"
        : ready && localeCovered
          ? "no"
          : "unknown";
  }

  function isVerified(cell) {
    return !!(
      cell.querySelector('svg[data-testid="icon-verified"], [data-testid="icon-verified"]') ||
      cell.querySelector('[aria-label*="Verified"], [aria-label*="认证"], [aria-label*="已认证"]')
    );
  }

  function cellAvatar(cell) {
    const img = cell.querySelector('img[src*="profile_images"], img[src*="pbs.twimg.com"]');
    return img?.src || "";
  }

  function findUnfollowButton(cell) {
    const byTestId = cell.querySelector('button[data-testid$="-unfollow"]');
    if (byTestId) return byTestId;
    for (const btn of cell.querySelectorAll("button")) {
      const label = (btn.getAttribute("aria-label") || btn.textContent || "").toLowerCase();
      if (
        label.includes("following") ||
        label.includes("正在关注") ||
        label.includes("正在追隨") ||
        label.includes("已关注") ||
        label.includes("unfollow") ||
        label.includes("取消关注")
      ) {
        const tid = btn.getAttribute("data-testid") || "";
        if (tid.endsWith("-follow") && !tid.endsWith("-unfollow")) continue;
        if (/^follow$|^关注$|^跟隨$/i.test((btn.textContent || "").trim())) continue;
        return btn;
      }
    }
    return null;
  }

  function findFollowButton(cell) {
    const byTestId = cell.querySelector('button[data-testid$="-follow"]');
    if (byTestId && !byTestId.getAttribute("data-testid")?.endsWith("-unfollow")) return byTestId;
    for (const btn of cell.querySelectorAll("button")) {
      const tid = btn.getAttribute("data-testid") || "";
      if (tid.endsWith("-follow") && !tid.endsWith("-unfollow")) return btn;
      const t = (btn.textContent || "").trim();
      if (/^(Follow|关注|跟隨|フォロー)$/i.test(t)) return btn;
    }
    return null;
  }

  function applyStats(u) {
    const st = STATS_CACHE.get(String(u.screenName || "").toLowerCase());
    if (!st) return u;
    return {
      ...u,
      followersCount: st.followersCount != null ? st.followersCount : u.followersCount,
      followingCount: st.followingCount != null ? st.followingCount : u.followingCount,
    };
  }

  function extractUserFromCell(cell) {
    const screenName = cellScreenName(cell);
    if (!screenName) return null;
    const followsYou = detectFollowsYou(cell);
    return applyStats({
      screenName,
      displayName: cellDisplayName(cell) || screenName,
      followsYou,
      verified: isVerified(cell),
      avatar: cellAvatar(cell),
      isFollowing: !!findUnfollowButton(cell),
      followersCount: null,
      followingCount: null,
    });
  }

  /**
   * 扫描速度档位（只影响扫描，不影响取关间隔）
   * fast ≈ 旧版 2.5–4×；normal 约 1.5×；careful 接近旧版
   */
  function getScanPace(settings) {
    const speed = String(settings?.scanSpeed || "fast").toLowerCase();
    if (speed === "careful") {
      return {
        speed: "careful",
        scrollMin: 520,
        scrollRange: 480,
        waitMin: 620,
        waitRange: 380,
        topWait: 700,
        mergeMinMs: 900,
        mergeMinNew: 25,
      };
    }
    if (speed === "normal") {
      return {
        speed: "normal",
        scrollMin: 900,
        scrollRange: 600,
        waitMin: 320,
        waitRange: 220,
        topWait: 450,
        mergeMinMs: 800,
        mergeMinNew: 35,
      };
    }
    // fast（默认）
    return {
      speed: "fast",
      scrollMin: 1200,
      scrollRange: 900,
      waitMin: 160,
      waitRange: 140,
      topWait: 350,
      mergeMinMs: 700,
      mergeMinNew: 50,
    };
  }

  async function scrollList(opts = {}) {
    const scrollMin = opts.scrollMin != null ? opts.scrollMin : 520;
    const scrollRange = opts.scrollRange != null ? opts.scrollRange : 480;
    const waitMin = opts.waitMin != null ? opts.waitMin : 650;
    const waitRange = opts.waitRange != null ? opts.waitRange : 400;
    const delta = Math.floor(scrollMin + Math.random() * scrollRange);
    const primary =
      document.querySelector('[data-testid="primaryColumn"]') ||
      document.scrollingElement ||
      document.documentElement;
    if (primary === document.scrollingElement || primary === document.documentElement) {
      window.scrollBy(0, delta);
    } else {
      primary.scrollTop += delta;
    }
    // 也轻微带动 window，兼容部分布局
    window.scrollBy(0, Math.floor(delta * 0.15));
    await interruptibleSleep(waitMin + Math.random() * waitRange);
  }

  async function scrollToTop(waitMs) {
    window.scrollTo(0, 0);
    const primary = document.querySelector('[data-testid="primaryColumn"]');
    if (primary) primary.scrollTop = 0;
    await interruptibleSleep(waitMs != null ? waitMs : 800);
  }

  function atPageBottom() {
    const el = document.scrollingElement || document.documentElement;
    const primary = document.querySelector('[data-testid="primaryColumn"]');
    const windowScrollMax = (el?.scrollHeight || 0) - (el?.clientHeight || 0);
    const windowScrollTop = el?.scrollTop || 0;
    const primaryScrollMax = primary
      ? (primary.scrollHeight || 0) - (primary.clientHeight || 0)
      : 0;
    const primaryScrollTop = primary?.scrollTop || 0;
    const primaryTailText = (primary?.innerText || "").slice(-800);

    if (Core?.shouldTreatAsListBottom) {
      return Core.shouldTreatAsListBottom({
        windowScrollTop,
        windowScrollMax,
        primaryScrollTop,
        primaryScrollMax,
        primaryTailText,
      }).bottom;
    }

    const targets = [el, primary].filter(Boolean);
    for (const t of targets) {
      const max = (t.scrollHeight || 0) - (t.clientHeight || 0);
      if (max > 200 && t.scrollTop >= max - 80) return true;
    }
    return false;
  }

  async function confirmUnfollowDialog() {
    for (let i = 0; i < 25; i++) {
      if (STATE.stopFlag) return false;
      const dialog =
        document.querySelector('[data-testid="confirmationSheetDialog"]') ||
        document.querySelector('[role="dialog"]');
      if (dialog) {
        const buttons = Array.from(dialog.querySelectorAll("button, [role='button']"));
        const confirm = buttons.find((b) => {
          const t = (b.textContent || b.getAttribute("aria-label") || "").trim();
          return /^(Unfollow|取消关注|取消追隨|取消追蹤)$/i.test(t) ||
            /data-testid="confirmationSheetConfirm"/.test(b.outerHTML);
        }) || dialog.querySelector('[data-testid="confirmationSheetConfirm"]');

        if (confirm) {
          const t = (confirm.textContent || "").toLowerCase();
          if (/cancel|取消|nevermind|關閉|关闭/.test(t) && !/unfollow|取消关注|取关/.test(t)) {
            await interruptibleSleep(120);
            continue;
          }
          confirm.click();
          await interruptibleSleep(350);
          return true;
        }
      }
      await interruptibleSleep(120);
    }
    return false;
  }

  /**
   * PR-A：仅强信号计成功（卡片消失 / 明确 Follow 且无 unfollow）
   */
  async function unfollowOneInCell(cell, screenName) {
    const btn = findUnfollowButton(cell);
    if (!btn) return { ok: false, reason: "无取关按钮" };

    btn.scrollIntoView({ block: "center", behavior: "instant" });
    await interruptibleSleep(180);
    if (STATE.stopFlag) return { ok: false, reason: "已停止" };

    btn.click();
    await interruptibleSleep(280);

    const dialog =
      document.querySelector('[data-testid="confirmationSheetDialog"]') ||
      document.querySelector('[role="dialog"]');
    if (dialog) {
      const confirmed = await confirmUnfollowDialog();
      if (!confirmed) return { ok: false, reason: "确认框未确认成功" };
    }

    let last = { ok: false, reason: "无法确认取关结果" };
    for (let i = 0; i < 24; i++) {
      if (STATE.stopFlag) return { ok: false, reason: "已停止" };
      const still = findCellByScreenName(screenName);
      const snap = {
        cellGone: !still,
        hasFollowBtn: still ? !!findFollowButton(still) : false,
        hasUnfollowBtn: still ? !!findUnfollowButton(still) : false,
      };
      last = Core
        ? Core.evaluateUnfollowSuccess(snap)
        : snap.cellGone
          ? { ok: true, reason: "卡片已消失" }
          : snap.hasFollowBtn && !snap.hasUnfollowBtn
            ? { ok: true, reason: "已变为关注按钮" }
            : { ok: false, reason: "状态模糊（无 Follow 按钮）", ambiguous: true };

      if (last.ok) return last;
      if (snap.hasUnfollowBtn) {
        // 仍在关注：继续等一会儿（确认动画）
      } else if (last.ambiguous) {
        // 模糊：再等几轮，最后仍失败
      }
      await interruptibleSleep(150);
    }
    return last.ok ? last : { ok: false, reason: last.reason || "无法确认取关结果" };
  }

  function findCellByScreenName(screenName) {
    const target = String(screenName || "").toLowerCase();
    for (const cell of getUserCells()) {
      if (cellScreenName(cell).toLowerCase() === target) return cell;
    }
    return null;
  }

  // 网络统计 → 后台合并
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "x-auto-unfollow-net" || data.type !== "USER_STATS") return;
    const list = data.users || [];
    for (const row of list) {
      const key = String(row.screenName || "")
        .replace(/^@/, "")
        .toLowerCase();
      if (!key) continue;
      const prev = STATS_CACHE.get(key) || {};
      STATS_CACHE.set(key, {
        followersCount:
          row.followersCount != null ? formatCount(row.followersCount) : prev.followersCount,
        followingCount:
          row.followingCount != null ? formatCount(row.followingCount) : prev.followingCount,
      });
    }
    if (STATE.accountId && list.length) {
      chrome.runtime
        .sendMessage({
          type: "MERGE_STATS",
          accountId: STATE.accountId,
          stats: list,
        })
        .catch(() => {});
    }
  });

  async function runScan(jobId, accountId, settings) {
    STATE.jobId = jobId;
    STATE.accountId = accountId;
    STATE.running = true;
    STATE.stopFlag = false;
    STATE.mode = "scanning";
    STATE.scanned = 0;
    STATE.unfollowed = 0;
    STATE.failed = 0;
    STATE.skipped = 0;
    STATE.results = [];

    const check = assertAccountMatch(accountId);
    if (!check.ok) {
      // 仅 SAVE 成功后才跳转；失败则报错不离开当前页
      const nav = await savePendingAndNavigate({
        jobId,
        type: "SCAN",
        accountId,
        settings,
      });
      if (nav.navigated) return pushStatus({});
      STATE.running = false;
      return pushStatus({
        stateLabel: "错误",
        log: nav.error || check.reason,
        running: false,
      });
    }

    const maxUsers = Math.min(5000, Math.max(50, Number(settings.scanMaxUsers) || 3000));
    const maxIdle = Math.min(40, Math.max(4, Number(settings.scanMaxIdleRounds) || 12));
    const pace = getScanPace(settings);
    const map = new Map();
    let lastMergeAt = 0;
    let lastMergedSize = 0;
    let sinceMergeNew = 0;

    async function flushMerge(reason) {
      lastMergeAt = Date.now();
      lastMergedSize = map.size;
      sinceMergeNew = 0;
      await chrome.runtime
        .sendMessage({
          type: "MERGE_ACCOUNT_USERS",
          accountId,
          users: Array.from(map.values()),
          scannedAt: Date.now(),
          scanReason: reason || "scanning",
        })
        .catch(() => {});
    }

    pushStatus({
      stateLabel: "扫描中",
      log: `滚回顶部…（速度 ${pace.speed}）`,
    });
    await scrollToTop(pace.topWait);
    if (STATE.stopFlag) {
      STATE.running = false;
      return pushStatus({ stateLabel: "已停止", log: "扫描已停止", running: false });
    }

    // 等首个卡片
    for (let i = 0; i < 25 && !STATE.stopFlag; i++) {
      if (getUserCells().length) break;
      await interruptibleSleep(120);
    }

    let idleRounds = 0;
    let scanReason = "complete";

    while (!STATE.stopFlag && map.size < maxUsers) {
      const before = map.size;
      for (const cell of getUserCells()) {
        const u = extractUserFromCell(cell);
        if (!u?.screenName) continue;
        const key = u.screenName.toLowerCase();
        const prev = map.get(key);
        if (prev) {
          map.set(key, applyStats({
            ...prev,
            ...u,
            followsYou: u.followsYou === "yes" || prev.followsYou === "yes" ? "yes" : u.followsYou,
            verified: prev.verified || u.verified,
            avatar: u.avatar || prev.avatar,
            followersCount: u.followersCount ?? prev.followersCount,
            followingCount: u.followingCount ?? prev.followingCount,
          }));
        } else {
          map.set(key, u);
        }
      }

      const gained = map.size - before;
      STATE.scanned = map.size;
      if (gained > 0) {
        idleRounds = 0;
        sinceMergeNew += gained;
        // 节流合并：避免每人/每轮全量写 storage 拖慢
        const due =
          sinceMergeNew >= pace.mergeMinNew ||
          Date.now() - lastMergeAt >= pace.mergeMinMs ||
          lastMergedSize === 0;
        if (due) await flushMerge("scanning");
        pushStatus({
          stateLabel: "扫描中",
          log: `已发现 ${map.size} 人…（${pace.speed}）`,
          scanned: map.size,
        });
      } else {
        idleRounds += 1;
        pushStatus({
          log: `加载中（无新增 ${idleRounds}/${maxIdle}）· ${map.size} 人`,
          scanned: map.size,
        });
      }

      if (map.size >= maxUsers) {
        scanReason = "truncated";
        break;
      }
      if (idleRounds >= maxIdle) {
        scanReason = atPageBottom() ? "complete" : "truncated";
        break;
      }

      // 有新增时滚得更快；连续空闲略放慢，给列表加载时间
      const idleBoost = idleRounds > 2 ? Math.min(280, idleRounds * 40) : 0;
      const cont = await scrollList({
        scrollMin: pace.scrollMin,
        scrollRange: pace.scrollRange,
        waitMin: pace.waitMin + idleBoost,
        waitRange: pace.waitRange,
      });
      if (cont === false && STATE.stopFlag) {
        scanReason = "stopped";
        break;
      }
    }

    if (STATE.stopFlag) scanReason = "stopped";

    const users = Array.from(map.values()).map(applyStats);
    // PR-G：complete 走 REPLACE 语义（core merge 以 complete 替换成员）
    await chrome.runtime
      .sendMessage({
        type: "MERGE_ACCOUNT_USERS",
        accountId,
        users,
        scannedAt: Date.now(),
        scanReason,
      })
      .catch(() => {});

    STATE.scanned = users.length;
    STATE.running = false;
    STATE.mode = "idle";

    const reasonText = {
      complete: "扫描完成",
      truncated: "扫描结束（可能未到列表底部或达上限）",
      stopped: "扫描已停止",
    }[scanReason] || "扫描结束";

    return pushStatus({
      running: false,
      stateLabel: reasonText,
      log: `${reasonText}：${users.length} 人（${scanReason}）`,
      scanned: users.length,
    });
  }

  /**
   * PR2：单程顺序滚动处理目标集，不做每用户 80 次盲滚
   */
  async function runUnfollow(jobId, accountId, targets, settings) {
    STATE.jobId = jobId;
    STATE.accountId = accountId;
    STATE.running = true;
    STATE.stopFlag = false;
    STATE.mode = "unfollowing";
    STATE.unfollowed = 0;
    STATE.failed = 0;
    STATE.skipped = 0;
    STATE.results = [];

    const check = assertAccountMatch(accountId);
    if (!check.ok) {
      const nav = await savePendingAndNavigate({
        jobId,
        type: "UNFOLLOW",
        accountId,
        targets,
        settings,
      });
      if (nav.navigated) return pushStatus({});
      STATE.running = false;
      return pushStatus({
        running: false,
        stateLabel: "错误",
        log: nav.error || check.reason,
      });
    }

    const wl = new Set(
      String(settings.whitelist || "")
        .split(/[\s,，;；\n\r]+/)
        .map((s) => s.replace(/^@/, "").trim().toLowerCase())
        .filter(Boolean)
    );

    const pending = new Set(
      targets
        .map((t) => String(t).replace(/^@/, "").trim().toLowerCase())
        .filter((t) => t && !wl.has(t))
    );
    const total = pending.size;
    if (!total) {
      STATE.running = false;
      return pushStatus({ running: false, stateLabel: "空闲", log: "无有效目标（白名单已过滤）" });
    }

    const delayMin = Math.min(120, Math.max(2, Number(settings.delayMin) || 4));
    const delayMax = Math.min(180, Math.max(delayMin, Number(settings.delayMax) || 9));

    pushStatus({
      stateLabel: "取关中",
      log: `单程扫描列表，待处理 ${total} 人…`,
    });
    await scrollToTop();

    // PR-F：滚到可靠底部 / 滚动与时间预算，不再固定 15 次空杀
    let idleRounds = 0;
    const maxIdleAtBottom = 8;
    let totalScrollPx = 0;
    const maxScrollPx = 500000;
    const startedAt = Date.now();
    const maxElapsedMs = 45 * 60 * 1000;
    let endReason = "";

    while (!STATE.stopFlag && pending.size > 0) {
      let acted = false;
      const cells = getUserCells();

      for (const cell of cells) {
        if (STATE.stopFlag || pending.size === 0) break;
        const name = cellScreenName(cell).toLowerCase();
        if (!name || !pending.has(name)) continue;

        if (wl.has(name)) {
          pending.delete(name);
          STATE.skipped += 1;
          STATE.results.push({ screenName: name, status: "skipped", reason: "白名单" });
          continue;
        }

        pushStatus({
          stateLabel: "取关中",
          log: `处理 @${name}（剩余 ${pending.size}）…`,
        });

        const result = await unfollowOneInCell(cell, name);
        pending.delete(name);
        acted = true;
        idleRounds = 0;

        if (result.ok) {
          STATE.unfollowed += 1;
          STATE.results.push({ screenName: name, status: "success", reason: result.reason });
          chrome.runtime
            .sendMessage({
              type: "MARK_UNFOLLOWED",
              accountId,
              screenName: name,
              success: true,
            })
            .catch(() => {});
          pushStatus({
            log: `成功 @${name}（${STATE.unfollowed} 成功 / ${STATE.failed} 失败）`,
          });
        } else {
          STATE.failed += 1;
          STATE.results.push({ screenName: name, status: "failed", reason: result.reason });
          pushStatus({
            log: `失败 @${name}：${result.reason}`,
          });
          const recentFail = STATE.results.slice(-5).filter((r) => r.status === "failed").length;
          if (recentFail >= 5) {
            STATE.stopFlag = true;
            endReason = "consecutive_fail";
            pushStatus({
              stateLabel: "已暂停",
              log: "连续失败过多，自动暂停（可能风控或页面结构变化）",
            });
            break;
          }
        }

        if (pending.size > 0 && !STATE.stopFlag) {
          const wait = Math.floor((delayMin + Math.random() * (delayMax - delayMin)) * 1000);
          pushStatus({ log: `等待 ${(wait / 1000).toFixed(1)}s…` });
          const ok = await interruptibleSleep(wait);
          if (!ok) break;
        }
      }

      if (STATE.stopFlag || pending.size === 0) break;

      if (!acted) {
        idleRounds += 1;
        const bottom = atPageBottom();
        const decision = Core
          ? Core.shouldStopIdleScroll({
              idleRounds,
              maxIdle: maxIdleAtBottom,
              atBottom: bottom,
              totalScrollPx,
              maxScrollPx,
              elapsedMs: Date.now() - startedAt,
              maxElapsedMs,
            })
          : { stop: idleRounds >= 80 || bottom && idleRounds >= maxIdleAtBottom, reason: "fallback" };

        pushStatus({
          log: `滚动查找剩余 ${pending.size} 人（空闲${idleRounds}${bottom ? "·触底" : ""}）…`,
        });

        if (decision.stop) {
          endReason = decision.reason || "end";
          const why =
            endReason === "complete_bottom"
              ? "列表中未找到（已到列表底部）"
              : endReason === "scroll_budget" || endReason === "time_budget"
                ? "列表中未找到（达到滚动/时间预算）"
                : "列表中未找到";
          for (const name of pending) {
            STATE.failed += 1;
            STATE.results.push({ screenName: name, status: "failed", reason: why });
          }
          pending.clear();
          break;
        }

        // 未触底时即使 idle 较高也继续滚
        const beforeTop =
          (document.scrollingElement || document.documentElement).scrollTop || 0;
        await scrollList();
        const afterTop =
          (document.scrollingElement || document.documentElement).scrollTop || 0;
        totalScrollPx += Math.max(0, afterTop - beforeTop) || 600;
      }
    }

    STATE.running = false;
    STATE.mode = "idle";
    if (STATE.stopFlag) {
      return pushStatus({
        running: false,
        stateLabel: "已停止",
        log: `已停止。成功 ${STATE.unfollowed}，失败 ${STATE.failed}，跳过 ${STATE.skipped}`,
      });
    }
    return pushStatus({
      running: false,
      stateLabel: "取关完成",
      log: `完成。成功 ${STATE.unfollowed}，失败 ${STATE.failed}，跳过 ${STATE.skipped}`,
    });
  }

  /**
   * SAVE 成功后才跳转；失败绝不 location.assign（避免「到了页却无 pending」）
   */
  async function savePendingAndNavigate({ jobId, type, accountId, settings, targets }) {
    const me = detectLoggedInAccountId();
    const exp = String(accountId || "").toLowerCase();
    if (!me || me !== exp) {
      return { navigated: false, error: "无法识别登录账号或与任务账号不一致" };
    }
    if (isOnOwnFollowingPage(me)) {
      return { navigated: false, error: "已在自己的正在关注页" };
    }

    let res;
    try {
      res = await chrome.runtime.sendMessage({
        type: "SAVE_PENDING_JOB",
        job: {
          jobId,
          type,
          accountId,
          settings: settings || {},
          targets: targets || [],
        },
      });
    } catch (e) {
      return { navigated: false, error: e?.message || "SAVE_PENDING_JOB 失败" };
    }
    if (!res?.ok) {
      return {
        navigated: false,
        error: res?.error || "无法保存待恢复任务，取消跳转",
      };
    }

    pushStatus({
      stateLabel: "跳转中",
      log: "正在打开自己的「正在关注」…",
      running: true,
    });
    location.assign(`${location.origin}/${me}/following`);
    return { navigated: true };
  }

  /**
   * 等待侧栏账号就绪且 URL 为自己的 following（X React 晚渲染）
   */
  async function waitForOwnFollowingAccount(maxMs, stepMs) {
    const limit = maxMs != null ? maxMs : RESUME_WAIT_MS;
    const step = stepMs != null ? stepMs : RESUME_STEP_MS;
    const end = Date.now() + limit;
    while (Date.now() < end) {
      if (STATE.running) return "";
      const me = detectLoggedInAccountId();
      if (me && isOnOwnFollowingPage(me)) return me;
      await sleep(step);
    }
    const me = detectLoggedInAccountId();
    return me && isOnOwnFollowingPage(me) ? me : "";
  }

  /**
   * 跳转后恢复：轮询等待 DOM 就绪 → 原子 CLAIM → 仅一个标签页能领到任务
   */
  async function resumePending() {
    if (STATE.running || resumeInFlight) return;
    resumeInFlight = true;
    try {
      // 清理旧版全局 pendingAction（若存在且未被迁移）
      try {
        await chrome.storage.local.remove("pendingAction");
      } catch {
        /* ignore */
      }

      const me = await waitForOwnFollowingAccount(RESUME_WAIT_MS, RESUME_STEP_MS);
      if (STATE.running) return;
      if (!me) return;

      let claim = null;
      // CLAIM 也可能因 SW 冷启动短暂失败：短重试
      for (let attempt = 0; attempt < 8; attempt++) {
        if (STATE.running) return;
        try {
          claim = await chrome.runtime.sendMessage({
            type: "CLAIM_PENDING_JOB",
            accountId: me,
          });
        } catch {
          claim = null;
        }
        if (claim?.ok && claim.job) break;
        // no pending / cancelled → 无需继续
        if (
          claim &&
          (claim.error === "no pending" ||
            claim.error === "pending expired" ||
            claim.error === "job_cancelled" ||
            claim.error === "preferred_tab_mismatch" ||
            claim.error === "account mismatch")
        ) {
          return;
        }
        await sleep(RESUME_STEP_MS);
      }
      if (!claim?.ok || !claim.job) return;

      const p = claim.job;
      if (p.accountId && p.accountId.toLowerCase() !== me) return;

      for (let i = 0; i < 40; i++) {
        if (getUserCells().length) break;
        await sleep(250);
      }
      await sleep(400);
      if (STATE.running) return;

      if (p.type === "SCAN") {
        await runScan(p.jobId || "resume_scan", p.accountId || me, p.settings || {});
      } else if (p.type === "UNFOLLOW") {
        await runUnfollow(
          p.jobId || "resume_unf",
          p.accountId || me,
          p.targets || [],
          p.settings || {}
        );
      }
    } finally {
      resumeInFlight = false;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg?.type) return;

    // 后台心跳：唤醒被节流的 setTimeout，任务在后台标签页继续跑
    if (msg.type === "JOB_TICK") {
      flushSleepWaiters();
      sendResponse({ ok: true, running: STATE.running, jobId: STATE.jobId });
      return true;
    }

    if (msg.type === "PING") {
      sendResponse({ ok: true, v: 2 });
      return true;
    }

    if (msg.type === "GET_PAGE_CONTEXT") {
      sendResponse(getPageContext());
      return true;
    }

    if (msg.type === "GET_STATUS") {
      sendResponse(pushStatus({}));
      return true;
    }

    if (msg.type === "STOP_JOB") {
      // PR-D：仅严格 jobId 匹配
      const accept = Core
        ? Core.shouldAcceptStop(msg.jobId, STATE.jobId)
        : msg.jobId && STATE.jobId && msg.jobId === STATE.jobId;
      if (accept) {
        STATE.stopFlag = true;
        sendResponse({
          ok: true,
          ...pushStatus({ stateLabel: "正在停止…", log: "收到停止" }),
        });
      } else {
        sendResponse({ ok: false, log: "jobId 不匹配，拒绝停止" });
      }
      return true;
    }

    if (msg.type === "RUN_SCAN") {
      if (STATE.running) {
        sendResponse({
          ok: false,
          error: "已有任务在运行",
          status: pushStatus({ log: "已有任务在运行" }),
        });
        return true;
      }
      sendResponse({
        ok: true,
        status: pushStatus({
          running: true,
          mode: "scanning",
          stateLabel: "启动扫描",
          log: "准备…",
          jobId: msg.jobId,
          accountId: msg.accountId,
        }),
      });
      runScan(msg.jobId, msg.accountId, msg.settings || {}).catch((e) => {
        STATE.running = false;
        pushStatus({ running: false, stateLabel: "出错", log: e?.message || String(e) });
      });
      return true;
    }

    if (msg.type === "RUN_UNFOLLOW") {
      if (STATE.running) {
        sendResponse({
          ok: false,
          error: "已有任务在运行",
          status: pushStatus({ log: "已有任务在运行" }),
        });
        return true;
      }
      sendResponse({
        ok: true,
        status: pushStatus({
          running: true,
          mode: "unfollowing",
          stateLabel: "启动取关",
          log: "准备…",
          jobId: msg.jobId,
          accountId: msg.accountId,
          unfollowed: 0,
        }),
      });
      runUnfollow(msg.jobId, msg.accountId, msg.targets || [], msg.settings || {}).catch((e) => {
        STATE.running = false;
        pushStatus({ running: false, stateLabel: "出错", log: e?.message || String(e) });
      });
      return true;
    }

    return false;
  });

  pushStatus({ stateLabel: "空闲", log: "内容脚本 v2.1.7 已加载" });
  // 启动即尝试恢复；pageshow（含 bfcache）再试一次
  resumePending().catch(() => {});
  window.addEventListener("pageshow", () => {
    resumePending().catch(() => {});
  });
  // 切回前台时立刻冲刷等待，避免积压
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) flushSleepWaiters();
  });
})();
