const DEFAULTS = {
  delayMin: 4,
  delayMax: 9,
  scrollEvery: 3,
  whitelist: "",
  confirmBeforeStart: true,
  scanMaxUsers: 3000,
  scanMaxIdleRounds: 12,
  scanSpeed: "fast",
};

/** 当前任务 jobId（停止必须严格匹配） */
let lastJobId = null;

const $ = (id) => document.getElementById(id);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isXUrl(url) {
  return /^https:\/\/(x|twitter)\.com\//i.test(url || "");
}

function showTab(name) {
  document.querySelectorAll(".tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.tab === name);
  });
  document.querySelectorAll(".panel").forEach((p) => {
    p.classList.toggle("active", p.id === `panel-${name}`);
  });
}

async function bg(type, payload = {}) {
  return chrome.runtime.sendMessage({ type, ...payload });
}

async function loadSettings() {
  const res = await bg("GET_SETTINGS");
  const data = { ...DEFAULTS, ...(res?.settings || {}) };
  $("delayMin").value = data.delayMin;
  $("delayMax").value = data.delayMax;
  $("scrollEvery").value = data.scrollEvery;
  $("scanMaxUsers").value = data.scanMaxUsers;
  if ($("scanSpeed")) {
    $("scanSpeed").value = ["fast", "normal", "careful"].includes(data.scanSpeed)
      ? data.scanSpeed
      : "fast";
  }
  $("whitelist").value = data.whitelist || "";
  $("confirmBeforeStart").checked = data.confirmBeforeStart !== false;
  await refreshAccountCount();
}

async function refreshAccountCount() {
  const list = await bg("LIST_ACCOUNTS");
  const last = list?.lastAccountId;
  const row = list?.list?.find((a) => a.accountId === last) || list?.list?.[0];
  $("scanCountText").textContent = String(row?.count || 0);
  if (last) {
    $("accountHint").textContent = `当前名单账号 @${last}`;
  } else {
    $("accountHint").textContent = "尚未扫描账号";
  }
}

async function saveSettings() {
  let delayMin = Number($("delayMin").value);
  let delayMax = Number($("delayMax").value);
  let scrollEvery = Number($("scrollEvery").value);
  let scanMaxUsers = Number($("scanMaxUsers").value);

  const errors = [];
  if (!(delayMin >= 2 && delayMin <= 120)) errors.push("最小间隔须 2–120 秒");
  if (!(delayMax >= 3 && delayMax <= 180)) errors.push("最大间隔须 3–180 秒");
  if (delayMax < delayMin) errors.push("最大间隔不能小于最小间隔");
  if (!(scrollEvery >= 1 && scrollEvery <= 50)) errors.push("滚屏间隔 1–50");
  if (!(scanMaxUsers >= 50 && scanMaxUsers <= 5000)) errors.push("扫描上限 50–5000");

  if (errors.length) {
    $("saveHint").textContent = errors[0];
    $("saveHint").style.color = "#dc2626";
    return;
  }

  $("delayMin").value = delayMin;
  $("delayMax").value = delayMax;

  const scanSpeed = $("scanSpeed")?.value || "fast";

  await bg("SET_SETTINGS", {
    patch: {
      delayMin,
      delayMax,
      scrollEvery,
      scanMaxUsers,
      scanSpeed,
      whitelist: $("whitelist").value.trim(),
      confirmBeforeStart: $("confirmBeforeStart").checked,
    },
  });
  $("saveHint").style.color = "";
  $("saveHint").textContent = "已保存";
  setTimeout(() => {
    $("saveHint").textContent = "";
  }, 1500);
}

function setRunningUi(running) {
  $("btnStop").hidden = !running;
  $("btnScan").disabled = running;
}

function applyStatus(status) {
  if (!status) return;
  if (status.jobId) lastJobId = status.jobId;
  $("statusText").textContent = status.stateLabel || status.state || "空闲";
  $("countText").textContent = String(status.unfollowed ?? 0);
  if (status.scanned != null) $("scanCountText").textContent = String(status.scanned);
  $("logText").textContent = status.log || "—";
  if (status.failed != null) {
    $("failText").textContent = String(status.failed);
  }
  setRunningUi(!!status.running);
}

/**
 * 优先：当前活动 X 标签 → 任务绑定 tab → 窗口内任意 X（following 优先）
 * 不再要求用户「必须正看着」那个标签
 */
async function getPreferredXTab() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active?.id && isXUrl(active.url)) return active;

  try {
    const job = await bg("GET_JOB", {});
    const tid = job?.status?.tabId;
    if (tid != null) {
      const bound = await chrome.tabs.get(tid);
      if (bound?.id && isXUrl(bound.url)) return bound;
    }
  } catch {
    /* ignore */
  }

  const tabs = await chrome.tabs.query({ currentWindow: true });
  const xTabs = tabs.filter((t) => t?.id && isXUrl(t.url));
  if (!xTabs.length) {
    const all = await chrome.tabs.query({});
    const anyX = all.filter((t) => t?.id && isXUrl(t.url));
    const following = anyX.find((t) => {
      try {
        return /\/[A-Za-z0-9_]{1,15}\/following\/?$/i.test(new URL(t.url).pathname);
      } catch {
        return false;
      }
    });
    return following || anyX[0] || null;
  }

  const following = xTabs.find((t) => {
    try {
      return /\/[A-Za-z0-9_]{1,15}\/following\/?$/i.test(new URL(t.url).pathname);
    } catch {
      return false;
    }
  });
  return following || xTabs[0] || null;
}

/** @deprecated 兼容旧名 */
async function getActiveXTab() {
  return getPreferredXTab();
}

function waitTabComplete(tabId, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        chrome.tabs.onUpdated.removeListener(onUp);
        reject(new Error("页面加载超时"));
      }
    }, timeoutMs);
    function done() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUp);
      resolve();
    }
    function onUp(id, info) {
      if (id === tabId && info.status === "complete") setTimeout(done, 900);
    }
    chrome.tabs.onUpdated.addListener(onUp);
    chrome.tabs.get(tabId).then((t) => {
      if (t.status === "complete") setTimeout(done, 600);
    }).catch(() => {});
  });
}

/**
 * 先导航并确认已在自己的正在关注页，再 START（对齐 manager，避免 content 跳转卡住）
 */
async function ensureOwnFollowing(tab, accountId, followingUrl) {
  let ctx = await bg("RESOLVE_TAB_ACCOUNT", { tabId: tab.id });
  const acc = String(accountId || "").toLowerCase();
  if (
    ctx?.onOwnFollowing &&
    String(ctx.accountId || "").toLowerCase() === acc
  ) {
    return { tab, ctx };
  }

  const url = followingUrl || ctx?.followingUrl || `https://x.com/${accountId}/following`;
  $("logText").textContent = "正在打开自己的「正在关注」…";
  await chrome.tabs.update(tab.id, { url, active: true });
  await waitTabComplete(tab.id);

  for (let i = 0; i < 30; i++) {
    await sleep(500);
    ctx = await bg("RESOLVE_TAB_ACCOUNT", { tabId: tab.id });
    if (
      ctx?.onOwnFollowing &&
      ctx.accountId &&
      String(ctx.accountId).toLowerCase() === acc
    ) {
      return { tab, ctx };
    }
    // 账号晚渲染：只要已在 following 路径且稍后识别到账号也算
    if (ctx?.onOwnFollowing && ctx.accountId) {
      if (String(ctx.accountId).toLowerCase() !== acc) {
        throw new Error(`跳转后账号不一致：任务 @${acc}，页面 @${ctx.accountId}`);
      }
      return { tab, ctx };
    }
  }
  throw new Error("未能进入自己的正在关注页（侧栏账号未就绪），请手动打开后重试");
}

async function resolveAccountWithRetry(tabId, attempts = 12) {
  let ctx = await bg("RESOLVE_TAB_ACCOUNT", { tabId });
  for (let i = 0; i < attempts && !ctx?.accountId; i++) {
    await sleep(400);
    ctx = await bg("RESOLVE_TAB_ACCOUNT", { tabId });
  }
  return ctx;
}

async function startScan() {
  await saveSettings();
  let tab = await getPreferredXTab();
  if (!tab) {
    alert("请先打开并登录 x.com（任意标签页即可，不必当前正看着），再点扫描。");
    return;
  }

  $("logText").textContent = "识别账号…";
  let ctx = await resolveAccountWithRetry(tab.id);
  if (!ctx?.accountId) {
    alert(
      ctx?.error ||
        "无法识别登录账号。请确认已登录 x.com，且侧栏可见个人入口后刷新页面再试。"
    );
    return;
  }

  applyStatus({
    stateLabel: "启动中",
    log: `账号 @${ctx.accountId}，准备扫描…`,
    running: true,
    unfollowed: 0,
    scanned: 0,
  });

  try {
    // 先确保 following，再 START — 主路径不依赖 content 跳转恢复
    if (!ctx.onOwnFollowing) {
      const ensured = await ensureOwnFollowing(
        tab,
        ctx.accountId,
        ctx.followingUrl
      );
      tab = ensured.tab;
      ctx = ensured.ctx;
    }
  } catch (e) {
    alert(e?.message || String(e));
    setRunningUi(false);
    $("statusText").textContent = "错误";
    $("logText").textContent = e?.message || String(e);
    return;
  }

  const res = await bg("START_SCAN", {
    tabId: tab.id,
    accountId: ctx.accountId,
  });
  if (!res?.ok) {
    alert(res?.error || "扫描启动失败");
    setRunningUi(false);
    return;
  }
  applyStatus(res.status);
}

async function stopTask() {
  if (!lastJobId) {
    const job = await bg("GET_JOB");
    lastJobId = job?.status?.jobId || null;
  }
  if (!lastJobId) {
    $("logText").textContent = "无 jobId，无法停止";
    return;
  }
  const res = await bg("STOP_JOB", { jobId: lastJobId });
  if (!res?.ok) {
    $("logText").textContent = res?.error || "停止失败";
  }
  if (res?.status) applyStatus(res.status);
  else setRunningUi(false);
}

async function openFollowingPage() {
  const tab = await getPreferredXTab();
  if (!tab) {
    chrome.tabs.create({ url: "https://x.com/home" });
    return;
  }
  const ctx = await resolveAccountWithRetry(tab.id, 8);
  if (ctx?.followingUrl) {
    await chrome.tabs.update(tab.id, { url: ctx.followingUrl, active: true });
  } else {
    alert(ctx?.error || "无法识别账号");
  }
}

function openManager() {
  chrome.tabs.create({ url: chrome.runtime.getURL("manager/manager.html") });
}

document.querySelectorAll(".tab").forEach((tabBtn) => {
  tabBtn.addEventListener("click", () => showTab(tabBtn.dataset.tab));
});

$("btnSave").addEventListener("click", saveSettings);
$("btnScan").addEventListener("click", startScan);
$("btnStop").addEventListener("click", stopTask);
$("btnOpenFollowing").addEventListener("click", openFollowingPage);
$("btnOpenManager").addEventListener("click", openManager);

/** 仅接受与当前 lastJobId 相同，或尚无 job 时的全局唯一任务 */
function shouldApplyJobStatus(status) {
  if (!status) return false;
  if (lastJobId && status.jobId && status.jobId !== lastJobId) return false;
  return true;
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "JOB_STATUS" && shouldApplyJobStatus(msg.status)) {
    applyStatus(msg.status);
  }
});

chrome.storage.onChanged.addListener(() => refreshAccountCount());

async function clearOrphans() {
  const res = await bg("CLEAR_ORPHAN_JOBS");
  lastJobId = null;
  setRunningUi(false);
  $("logText").textContent = `已清理失联任务 ${res?.cleared ?? 0} 个`;
  $("statusText").textContent = "空闲";
}

if ($("btnClearOrphans")) {
  $("btnClearOrphans").addEventListener("click", clearOrphans);
}

loadSettings().then(async () => {
  const job = await bg("GET_JOB", {});
  if (job?.status) applyStatus(job.status);
});
setInterval(async () => {
  const job = await bg("GET_JOB", lastJobId ? { jobId: lastJobId } : {});
  if (job?.status?.running && shouldApplyJobStatus(job.status)) applyStatus(job.status);
  else if (!job?.status?.running) refreshAccountCount();
}, 1500);
