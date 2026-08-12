/**
 * MAIN world 网络钩子（PR4 收束）
 * - 仅处理 GraphQL / api.x.com
 * - Content-Type 与长度限制
 * - WeakSet 防循环
 */
(function () {
  if (window.__X_UNFOLLOW_NET_HOOK_V2__) return;
  window.__X_UNFOLLOW_NET_HOOK_V2__ = true;

  const SOURCE = "x-auto-unfollow-net";
  const MAX_BODY = 2_500_000;
  const MAX_USERS_PER_EMIT = 80;

  function emit(users) {
    if (!users?.length) return;
    try {
      window.postMessage(
        { source: SOURCE, type: "USER_STATS", users: users.slice(0, MAX_USERS_PER_EMIT) },
        "*"
      );
    } catch {
      /* ignore */
    }
  }

  function asInt(v) {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n < 1e12 ? n : null;
  }

  function pickScreen(obj) {
    if (!obj || typeof obj !== "object") return "";
    return (
      obj.screen_name ||
      obj.screenName ||
      obj.core?.screen_name ||
      obj.legacy?.screen_name ||
      ""
    );
  }

  function pickCounts(obj) {
    if (!obj || typeof obj !== "object") return { followers: null, following: null };
    const legacy = obj.legacy && typeof obj.legacy === "object" ? obj.legacy : null;
    const followers = asInt(
      obj.followers_count ?? legacy?.followers_count ?? obj.public_metrics?.followers_count
    );
    const following = asInt(
      obj.friends_count ??
        legacy?.friends_count ??
        obj.following_count ??
        legacy?.following_count ??
        obj.public_metrics?.following_count
    );
    return { followers, following };
  }

  function walk(node, out, seen, depth) {
    if (!node || depth > 24) return;
    if (typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walk(item, out, seen, depth + 1);
      return;
    }

    const screen = String(pickScreen(node) || "")
      .replace(/^@/, "")
      .trim();
    if (screen && /^[A-Za-z0-9_]{1,15}$/.test(screen)) {
      const { followers, following } = pickCounts(node);
      if (followers != null || following != null) {
        const key = screen.toLowerCase();
        const prev = out.get(key) || {};
        out.set(key, {
          screenName: screen,
          followersCount: followers != null ? followers : prev.followersCount ?? null,
          followingCount: following != null ? following : prev.followingCount ?? null,
        });
      }
    }

    // 只深入常见字段，避免 Object.values 全量双扫
    const keys = [
      "data",
      "user",
      "users",
      "legacy",
      "core",
      "result",
      "results",
      "user_results",
      "user_result",
      "userResult",
      "timeline",
      "timeline_v2",
      "timeline_response",
      "instructions",
      "entries",
      "content",
      "itemContent",
      "user_info",
      "globalObjects",
      "modules",
      "addEntries",
      "addEntriesToModule",
      "moduleItems",
      "items",
      "item",
    ];
    for (const k of keys) {
      if (node[k] != null) walk(node[k], out, seen, depth + 1);
    }
    if (node.entryId && node.content) walk(node.content, out, seen, depth + 1);
    // 有限兜底：仅对纯对象再扫一层未知键（避免深度爆炸）
    if (depth < 6) {
      for (const [k, v] of Object.entries(node)) {
        if (keys.includes(k)) continue;
        if (v && typeof v === "object") walk(v, out, seen, depth + 1);
      }
    }
  }

  function harvest(json) {
    try {
      const map = new Map();
      walk(json, map, new WeakSet(), 0);
      if (map.size) emit(Array.from(map.values()));
    } catch {
      /* ignore */
    }
  }

  function interestingUrl(url) {
    const u = String(url || "");
    return /api\.x\.com|api\.twitter\.com|\/graphql/i.test(u);
  }

  function maybeParse(text, url, contentType) {
    if (!interestingUrl(url)) return;
    if (!text || text.length < 20 || text.length > MAX_BODY) return;
    if (contentType && !/json|javascript|text\/plain/i.test(contentType) && !/^\s*[{[]/.test(text)) {
      return;
    }
    if (!/^\s*[{[]/.test(text)) return;
    try {
      harvest(JSON.parse(text));
    } catch {
      /* ignore */
    }
  }

  function tooLargeByHeader(res) {
    try {
      const cl = res.headers?.get?.("content-length");
      if (cl && Number(cl) > MAX_BODY) return true;
    } catch {
      /* ignore */
    }
    return false;
  }

  const ofetch = window.fetch;
  if (typeof ofetch === "function") {
    window.fetch = async function (...args) {
      const res = await ofetch.apply(this, args);
      try {
        const url = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
        if (interestingUrl(url) && !tooLargeByHeader(res)) {
          const ct = res.headers?.get?.("content-type") || "";
          res
            .clone()
            .text()
            .then((t) => maybeParse(t, url, ct))
            .catch(() => {});
        }
      } catch {
        /* ignore */
      }
      return res;
    };
  }

  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__x_unf_url = url;
    return open.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", function () {
      try {
        const url = this.__x_unf_url || "";
        if (!interestingUrl(url)) return;
        const ct = this.getResponseHeader?.("content-type") || "";
        maybeParse(this.responseText, url, ct);
      } catch {
        /* ignore */
      }
    });
    return send.apply(this, args);
  };
})();
