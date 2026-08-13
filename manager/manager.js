/**
 * 名单管理页 V2 — 账号隔离 / job 绑定 / 分页
 */
const selected = new Set();
let allUsers = [];
let whitelist = new Set();
let currentAccountId = "";
/** 取关绑定的 X 标签 */
let boundTabId = null;
let boundJobId = null;
let pageIndex = 0;

const $ = (id) => document.getElementById(id);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseWhitelist(text) {
  return new Set(
    String(text || "")
      .split(/[\s,，;；\n\r]+/)
      .map((s) => s.replace(/^@/, "").trim().toLowerCase())
      .filter(Boolean)
  );
}

function normalizeFollowsYou(v) {
  if (v === true || v === "yes") return "yes";
  if (v === false || v === "no") return "no";
  if (v === "unknown") return "unknown";
  return "unknown";
}

function formatTime(ts) {
  if (!ts) return "未知";
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return "未知";
  }
}


function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/'/g, "&#39;");
}

async function bg(type, payload = {}) {
  return chrome.runtime.sendMessage({ type, ...payload });
}

async function loadAccountsDropdown() {
  const res = await bg("LIST_ACCOUNTS");
  const sel = $("accountSelect");
  const prev = currentAccountId || sel.value || "";
  sel.innerHTML = "";
  const list = res?.list || [];
  if (!list.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "（暂无扫描账号）";
    sel.appendChild(opt);
    currentAccountId = "";
    return;
  }
  for (const a of list) {
    const opt = document.createElement("option");
    opt.value = a.accountId;
    opt.textContent = `@${a.accountId}（${a.count} 人）`;
    sel.appendChild(opt);
  }
  // PR-H：优先保留用户当前选择；仅当不存在时才回退 lastAccountId
  const ids = new Set(list.map((a) => a.accountId));
  let prefer = prev;
  if (!prefer || !ids.has(prefer)) {
    prefer = ids.has(res.lastAccountId) ? res.lastAccountId : list[0].accountId;
  }
  const accountChanged = prefer !== prev && prev;
  sel.value = prefer;
  currentAccountId = prefer;
  if (accountChanged) {
    selected.clear();
    boundTabId = null;
    boundJobId = null;
  }
}

async function loadData() {
  if (!currentAccountId) {
    allUsers = [];
    render();
    $("meta").textContent = "尚未扫描。请用扩展弹窗扫描自己的关注列表。";
    return;
  }

  const [row, settings] = await Promise.all([
    bg("GET_ACCOUNT_USERS", { accountId: currentAccountId }),
    bg("GET_SETTINGS"),
  ]);
  allUsers = (row?.users || []).map((u) => ({
    ...u,
    followsYou: normalizeFollowsYou(u.followsYou),
  }));
  whitelist = parseWhitelist(settings?.settings?.whitelist || "");

  // 清理失效勾选（PR4）
  const valid = new Set(
    allUsers
      .filter((u) => {
        const key = String(u.screenName || "").toLowerCase();
        if (whitelist.has(key)) return false;
        // 仅当前明确已取关且不在关注中的禁用
        if (u.unfollowed && u.isFollowing === false) return false;
        return true;
      })
      .map((u) => String(u.screenName || "").toLowerCase())
  );
  for (const k of [...selected]) {
    if (!valid.has(k)) selected.delete(k);
  }

  $("meta").textContent = allUsers.length
    ? `@${currentAccountId} · 共 ${allUsers.length} 人 · 扫描于 ${formatTime(row.scannedAt)} · ${row.scanReason || ""} · 白名单 ${whitelist.size}`
    : `@${currentAccountId} 暂无名单，请先扫描。`;
  $("totalCount").textContent = String(allUsers.length);
  updateCtxInfo();
  render();
}

function getFiltered() {
  const q = ($("search").value || "").trim().toLowerCase();
  const filter = $("filter").value;
  return allUsers.filter((u) => {
    const name = (u.screenName || "").toLowerCase();
    const display = (u.displayName || "").toLowerCase();
    if (q && !name.includes(q) && !display.includes(q)) return false;
    const fy = normalizeFollowsYou(u.followsYou);
    if (filter === "non_followers" && fy !== "no") return false;
    if (filter === "followers" && fy !== "yes") return false;
    if (filter === "unknown_follow" && fy !== "unknown") return false;
    if (filter === "verified" && !u.verified) return false;
    if (filter === "not_unfollowed" && u.unfollowed) return false;
    return true;
  });
}

function pageSize() {
  return Math.max(20, Number($("pageSize").value) || 100);
}

function render() {
  const list = getFiltered();
  const ps = pageSize();
  const pages = Math.max(1, Math.ceil(list.length / ps));
  if (pageIndex >= pages) pageIndex = pages - 1;
  if (pageIndex < 0) pageIndex = 0;
  const slice = list.slice(pageIndex * ps, pageIndex * ps + ps);

  $("shownCount").textContent = String(list.length);
  $("selectedCount").textContent = String(selected.size);
  $("pageInfo").textContent = `${pageIndex + 1}/${pages}`;

  const tbody = $("tbody");
  tbody.innerHTML = "";

  if (!slice.length) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="5"><div class="empty">没有可显示的用户。</div></td>`;
    tbody.appendChild(tr);
    $("checkPage").checked = false;
    return;
  }

  const frag = document.createDocumentFragment();
  let pageAllSelected = true;

  for (const u of slice) {
    const key = (u.screenName || "").toLowerCase();
    const isSelected = selected.has(key);
    if (!isSelected) pageAllSelected = false;

    const tr = document.createElement("tr");
    if (isSelected) tr.classList.add("selected");
    if (u.unfollowed) tr.classList.add("done");

    const avatar = u.avatar
      ? `<img class="avatar" src="${escapeAttr(u.avatar)}" alt="" />`
      : `<div class="avatar"></div>`;

    const fy = normalizeFollowsYou(u.followsYou);
    const follows =
      fy === "yes"
        ? `<span class="badge yes">已回关</span>`
        : fy === "no"
          ? `<span class="badge no">未回关</span>`
          : `<span class="badge muted">未知</span>`;

    const verified = u.verified
      ? `<span class="badge warn">认证</span>`
      : `<span class="badge muted">—</span>`;

    let status = `<span class="badge muted">关注中</span>`;
    // 当前关系：isFollowing / unfollowed；历史用 lastUnfollowedAt 仅提示
    if (u.unfollowed && u.isFollowing === false) {
      status = `<span class="badge muted">已取关</span>`;
    } else if (u.lastUnfollowedAt && u.isFollowing !== false) {
      status = `<span class="badge warn">曾取关</span>`;
    }
    if (whitelist.has(key)) status = `<span class="badge warn">白名单</span>`;

    tr.innerHTML = `
      <td class="col-check">
        <input type="checkbox" data-name="${escapeAttr(key)}" ${isSelected ? "checked" : ""} ${
          (u.unfollowed && u.isFollowing === false) || whitelist.has(key) ? "disabled" : ""
        } />
      </td>
      <td>
        <div class="user">
          ${avatar}
          <div class="user-text">
            <div class="name">${escapeHtml(u.displayName || u.screenName)}</div>
            <div class="handle">@${escapeHtml(u.screenName)}</div>
          </div>
        </div>
      </td>
      <td>${follows}</td>
      <td>${verified}</td>
      <td>${status}</td>
    `;
    frag.appendChild(tr);
  }

  tbody.appendChild(frag);
  $("checkPage").checked = pageAllSelected && slice.length > 0;
}

function updateCtxInfo() {
  $("ctxInfo").textContent = boundTabId
    ? `绑定标签 tabId=${boundTabId}${boundJobId ? ` · job=${boundJobId}` : ""}`
    : "绑定标签：将在取关时锁定你的「正在关注」页";
}

function selectNonFollowers() {
  $("filter").value = "non_followers";
  const core = globalThis.XUnfollowCore;
  for (const u of getFiltered()) {
    const key = (u.screenName || "").toLowerCase();
    if (!key || u.unfollowed || whitelist.has(key)) continue;
    // PR-E：仅 followsYou === no；unknown 禁止
    const allow = core
      ? core.canOneClickSelectNonFollower(u.followsYou)
      : normalizeFollowsYou(u.followsYou) === "no";
    if (!allow) continue;
    selected.add(key);
  }
  pageIndex = 0;
  render();
}

async function findOwnFollowingTab(accountId) {
  const tabs = await chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] });
  const want = `/ ${accountId}/following`.replace(" ", "");
  const path = `/${accountId}/following`;
  let hit = tabs.find((t) => {
    try {
      return new URL(t.url).pathname.replace(/\/$/, "") === path;
    } catch {
      return false;
    }
  });
  if (hit) return hit;

  // 任意 x 标签解析登录账号
  for (const t of tabs) {
    try {
      const res = await bg("RESOLVE_TAB_ACCOUNT", { tabId: t.id });
      if (res?.accountId?.toLowerCase() === accountId.toLowerCase()) {
        return t;
      }
    } catch {
      /* continue */
    }
  }
  return tabs[0] || null;
}

async function ensureBoundFollowingTab(accountId) {
  let tab = null;
  if (boundTabId) {
    try {
      tab = await chrome.tabs.get(boundTabId);
    } catch {
      boundTabId = null;
      tab = null;
    }
  }
  if (!tab) {
    tab = await findOwnFollowingTab(accountId);
  }
  if (!tab?.id) {
    tab = await chrome.tabs.create({ url: "https://x.com/home", active: true });
    await sleep(2000);
  }

  let ctx = await bg("RESOLVE_TAB_ACCOUNT", { tabId: tab.id });
  if (!ctx?.accountId) {
    await sleep(600);
    ctx = await bg("RESOLVE_TAB_ACCOUNT", { tabId: tab.id });
  }

  const acc = (ctx?.accountId || "").toLowerCase();
  if (acc && acc !== accountId.toLowerCase()) {
    throw new Error(`标签页登录的是 @${acc}，与名单账号 @${accountId} 不一致`);
  }
  if (!acc) {
    throw new Error("无法识别标签页登录账号，请打开已登录的 x.com 后重试");
  }

  const followingUrl = ctx.followingUrl || `https://x.com/${accountId}/following`;
  if (!ctx.onOwnFollowing) {
    $("runLog").textContent = "正在打开自己的「正在关注」…";
    await chrome.tabs.update(tab.id, { url: followingUrl, active: true });
    await waitComplete(tab.id);
    const acc = accountId.toLowerCase();
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      ctx = await bg("RESOLVE_TAB_ACCOUNT", { tabId: tab.id });
      if (
        ctx?.onOwnFollowing &&
        ctx.accountId &&
        String(ctx.accountId).toLowerCase() === acc
      ) {
        boundTabId = tab.id;
        updateCtxInfo();
        return tab;
      }
      if (ctx?.onOwnFollowing && ctx.accountId) {
        if (String(ctx.accountId).toLowerCase() !== acc) {
          throw new Error(`跳转后账号不一致：任务 @${acc}，页面 @${ctx.accountId}`);
        }
        boundTabId = tab.id;
        updateCtxInfo();
        return tab;
      }
    }
    throw new Error("未能进入自己的正在关注页（侧栏账号未就绪），请手动打开后重试");
  } else {
    await chrome.tabs.update(tab.id, { active: true });
  }

  boundTabId = tab.id;
  updateCtxInfo();
  return tab;
}

function waitComplete(tabId, timeoutMs = 45000) {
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
      if (id === tabId && info.status === "complete") setTimeout(done, 1000);
    }
    chrome.tabs.onUpdated.addListener(onUp);
    chrome.tabs.get(tabId).then((t) => {
      if (t.status === "complete") setTimeout(done, 800);
    });
  });
}

async function startUnfollow() {
  const targets = Array.from(selected);
  if (!targets.length) {
    alert("请先勾选要取关的人。");
    return;
  }
  if (!currentAccountId) {
    alert("请先选择账号并扫描名单。");
    return;
  }

  const settingsRes = await bg("GET_SETTINGS");
  const settings = settingsRes?.settings || {};
  if (settings.confirmBeforeStart !== false) {
    const ok = confirm(
      `账号 @${currentAccountId}\n将尝试取关 ${targets.length} 人\n间隔 ${settings.delayMin}-${settings.delayMax} 秒\n\n仅在该账号自己的「正在关注」页执行，失败不会记成功。继续？`
    );
    if (!ok) return;
  }

  $("btnUnfollow").disabled = true;
  $("btnStop").hidden = false;
  $("runLog").textContent = "校验账号与标签页…";

  try {
    const tab = await ensureBoundFollowingTab(currentAccountId);
    const res = await bg("START_UNFOLLOW", {
      tabId: tab.id,
      accountId: currentAccountId,
      targets,
    });
    if (!res?.ok) throw new Error(res?.error || "启动失败");
    boundJobId = res.status?.jobId || null;
    applyRunStatus(res.status);
    updateCtxInfo();
  } catch (e) {
    alert("启动失败：" + (e?.message || String(e)));
    $("btnUnfollow").disabled = false;
    $("btnStop").hidden = true;
    $("runLog").textContent = e?.message || "失败";
  }
}

async function stopUnfollow() {
  if (!boundJobId) {
    $("runLog").textContent = "无 jobId，无法停止";
    return;
  }
  const res = await bg("STOP_JOB", { jobId: boundJobId });
  if (!res?.ok) {
    $("runLog").textContent = res?.error || "停止失败";
  }
  if (res?.status) applyRunStatus(res.status);
}

function applyRunStatus(status) {
  if (!status) return;
  if (status.jobId) boundJobId = status.jobId;
  $("runLog").textContent =
    status.log ||
    `${status.stateLabel || ""} · 成功${status.unfollowed || 0} 失败${status.failed || 0}`;
  const running = !!status.running;
  $("btnUnfollow").disabled = running;
  $("btnStop").hidden = !running;
  if (!running) {
    loadData();
    // 从勾选中移除已成功的
    for (const r of status.results || []) {
      if (r.status === "success") selected.delete(String(r.screenName).toLowerCase());
    }
    render();
  }
  updateCtxInfo();
}

// events
$("tbody").addEventListener("change", (e) => {
  const t = e.target;
  if (t?.matches?.('input[type="checkbox"][data-name]')) {
    const name = t.getAttribute("data-name");
    if (t.checked) selected.add(name);
    else selected.delete(name);
    $("selectedCount").textContent = String(selected.size);
    t.closest("tr")?.classList.toggle("selected", t.checked);
  }
});

$("checkPage").addEventListener("change", () => {
  const list = getFiltered();
  const ps = pageSize();
  const slice = list.slice(pageIndex * ps, pageIndex * ps + ps);
  if ($("checkPage").checked) {
    for (const u of slice) {
      const key = (u.screenName || "").toLowerCase();
      if (!u.unfollowed && !whitelist.has(key)) selected.add(key);
    }
  } else {
    for (const u of slice) selected.delete((u.screenName || "").toLowerCase());
  }
  render();
});

$("search").addEventListener("input", () => {
  pageIndex = 0;
  render();
});
$("filter").addEventListener("change", () => {
  pageIndex = 0;
  render();
});
$("pageSize").addEventListener("change", () => {
  pageIndex = 0;
  render();
});
$("btnPrev").addEventListener("click", () => {
  pageIndex = Math.max(0, pageIndex - 1);
  render();
});
$("btnNext").addEventListener("click", () => {
  pageIndex += 1;
  render();
});
$("btnSelectFiltered").addEventListener("click", () => {
  const list = getFiltered();
  const ps = pageSize();
  const slice = list.slice(pageIndex * ps, pageIndex * ps + ps);
  for (const u of slice) {
    const key = (u.screenName || "").toLowerCase();
    if (!u.unfollowed && !whitelist.has(key)) selected.add(key);
  }
  render();
});
$("btnSelectNonFollowers").addEventListener("click", selectNonFollowers);
$("btnClear").addEventListener("click", () => {
  selected.clear();
  render();
});
$("btnRefresh").addEventListener("click", async () => {
  await loadAccountsDropdown();
  await loadData();
});
$("btnUnfollow").addEventListener("click", startUnfollow);
$("btnStop").addEventListener("click", stopUnfollow);
$("accountSelect").addEventListener("change", async () => {
  currentAccountId = $("accountSelect").value;
  selected.clear();
  pageIndex = 0;
  boundTabId = null;
  await loadData();
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "JOB_STATUS") {
    const st = msg.status;
    if (!st) return;
    // 只接受当前账号 + 当前 job（若已绑定）
    if (st.accountId && currentAccountId && st.accountId !== currentAccountId) return;
    if (boundJobId && st.jobId && st.jobId !== boundJobId) return;
    applyRunStatus(st);
  }
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.accounts || changes.lastAccountId) {
    loadAccountsDropdown().then(loadData);
  }
});

async function clearOrphans() {
  const res = await bg("CLEAR_ORPHAN_JOBS");
  boundJobId = null;
  $("btnUnfollow").disabled = false;
  $("btnStop").hidden = true;
  $("runLog").textContent = `已清理失联任务 ${res?.cleared ?? 0} 个`;
}

if ($("btnClearOrphans")) {
  $("btnClearOrphans").addEventListener("click", clearOrphans);
}

(async function init() {
  await loadAccountsDropdown();
  await loadData();
  // 仅查询当前账号任务，避免串状态
  const job = await bg("GET_JOB", { accountId: currentAccountId });
  if (job?.status?.running) applyRunStatus(job.status);
})();
