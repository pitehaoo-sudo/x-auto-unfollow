"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = __dirname;
const sources = [
  "lib/core-logic.js",
  "lib/job-races.js",
  "background.js",
].map((file) => fs.readFileSync(path.join(root, file), "utf8"));

function makeHarness({ sessionSeed = {}, activeGetDelay = 0 } = {}) {
  const session = structuredClone(sessionSeed);
  const local = {};
  let statusResponder = () => ({ jobId: null, running: false });
  let pingResponder = () => ({ ok: true });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function storageArea(store, isSession = false) {
    return {
      async get(arg) {
        const snapshot = structuredClone(store);
        if (
          isSession &&
          activeGetDelay &&
          arg &&
          Object.prototype.hasOwnProperty.call(arg, "activeJobs")
        ) {
          await sleep(activeGetDelay);
        }
        if (arg == null) return snapshot;
        if (typeof arg === "string") return { [arg]: snapshot[arg] };
        if (Array.isArray(arg)) {
          return Object.fromEntries(arg.map((key) => [key, snapshot[key]]));
        }
        const out = {};
        for (const [key, fallback] of Object.entries(arg)) {
          out[key] = snapshot[key] === undefined ? fallback : snapshot[key];
        }
        return out;
      },
      async set(value) {
        Object.assign(store, structuredClone(value));
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) delete store[key];
      },
    };
  }

  const chrome = {
    storage: {
      session: storageArea(session, true),
      local: storageArea(local),
    },
    runtime: {
      onMessage: { addListener() {} },
      onInstalled: { addListener() {} },
      onConnect: { addListener() {} },
      sendMessage: async () => ({ ok: true }),
      getURL: (value) => value,
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    tabs: {
      get: async (id) => ({ id, status: "complete", autoDiscardable: true }),
      update: async (id, props) => ({ id, ...props }),
      async sendMessage(tabId, msg) {
        if (msg.type === "PING") return pingResponder(tabId, msg);
        if (msg.type === "GET_STATUS") return statusResponder(tabId, msg);
        if (msg.type === "JOB_TICK") return { ok: true };
        if (msg.type === "RUN_SCAN" || msg.type === "RUN_UNFOLLOW") {
          const mode = msg.type === "RUN_SCAN" ? "scanning" : "unfollowing";
          return {
            ok: true,
            status: {
              jobId: msg.jobId,
              accountId: msg.accountId,
              mode,
              state: mode,
              running: true,
            },
          };
        }
        if (msg.type === "STOP_JOB") return { ok: true };
        return { ok: true };
      },
      create: async () => ({ id: 99 }),
      onRemoved: { addListener() {} },
      onReplaced: { addListener() {} },
    },
    scripting: { executeScript: async () => {} },
  };

  const timers = new Set();
  function trackInterval(fn, ms) {
    const id = setInterval(fn, ms);
    timers.add(id);
    if (typeof id.unref === "function") id.unref();
    return id;
  }
  function trackTimeout(fn, ms) {
    const id = setTimeout(fn, ms);
    timers.add(id);
    if (typeof id.unref === "function") id.unref();
    return id;
  }
  function clearTrackedInterval(id) {
    timers.delete(id);
    return clearInterval(id);
  }
  function clearTrackedTimeout(id) {
    timers.delete(id);
    return clearTimeout(id);
  }

  const context = vm.createContext({
    chrome,
    console: { log() {}, warn() {}, error() {} },
    importScripts() {},
    setTimeout: trackTimeout,
    clearTimeout: clearTrackedTimeout,
    setInterval: trackInterval,
    clearInterval: clearTrackedInterval,
    Date,
    Math,
    Promise,
    structuredClone,
  });
  for (const source of sources) vm.runInContext(source, context);

  return {
    context,
    session,
    sleep,
    dispose() {
      for (const id of timers) {
        try {
          clearInterval(id);
        } catch {
          /* ignore */
        }
        try {
          clearTimeout(id);
        } catch {
          /* ignore */
        }
      }
      timers.clear();
      try {
        vm.runInContext(
          "if (typeof heartbeatTimer !== 'undefined' && heartbeatTimer != null) { clearInterval(heartbeatTimer); heartbeatTimer = null; }",
          context
        );
      } catch {
        /* ignore */
      }
    },
    send: (msg, sender = {}) => context.handleMessage(msg, sender),
    setStatusResponder: (fn) => {
      statusResponder = fn;
    },
    setPingResponder: (fn) => {
      pingResponder = fn;
    },
    jobs: () =>
      vm.runInContext(
        "Array.from(jobs.values()).map(j => ({ ...j }))",
        context
      ),
  };
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test("cold restore blocks a second task", async () => {
  const oldJob = {
    jobId: "old-live",
    type: "SCAN",
    accountId: "alice",
    tabId: 1,
    state: "scanning",
    running: true,
  };
  const h = makeHarness({
    sessionSeed: { activeJobs: [oldJob], activeJobsAt: Date.now() },
    activeGetDelay: 50,
  });
  h.setStatusResponder((tabId) =>
    tabId === 1 ? { jobId: oldJob.jobId, running: true } : { jobId: null, running: false }
  );
  const second = await h.send({ type: "START_SCAN", tabId: 2, accountId: "bob" });
  assert.strictEqual(second.ok, false);
  assert.deepStrictEqual(
    Array.from(h.jobs().filter((job) => job.running), (job) => job.jobId),
    [oldJob.jobId]
  );
});

test("starting is protected and START is serialized", async () => {
  const h = makeHarness();
  await h.sleep(0);
  let releasePing;
  let pingSeen;
  const seen = new Promise((resolve) => {
    pingSeen = resolve;
  });
  const release = new Promise((resolve) => {
    releasePing = resolve;
  });
  h.setPingResponder((tabId) =>
    tabId === 1 ? (pingSeen(), release.then(() => ({ ok: true }))) : { ok: true }
  );
  h.setStatusResponder((tabId) => {
    const job = h.jobs().find((row) => row.tabId === tabId);
    return job && job.state !== "starting"
      ? { jobId: job.jobId, running: job.running }
      : { jobId: null, running: false };
  });

  const firstPromise = h.send({ type: "START_SCAN", tabId: 1, accountId: "alice" });
  await seen;
  const during = await h.send({ type: "GET_JOB" });
  assert.strictEqual(during.status.state, "starting");
  assert.strictEqual(during.status.running, true);

  const secondPromise = h.send({ type: "START_SCAN", tabId: 2, accountId: "bob" });
  releasePing();
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.strictEqual(first.ok, true);
  assert.strictEqual(second.ok, false);
  assert.strictEqual(h.jobs().filter((job) => job.running).length, 1);
});

test("resuming stays protected until first matching status", async () => {
  const h = makeHarness();
  await h.sleep(0);
  const started = await h.send({ type: "START_SCAN", tabId: 1, accountId: "alice" });
  const jobId = started.status.jobId;
  await h.send(
    { type: "SAVE_PENDING_JOB", job: { jobId, type: "SCAN", accountId: "alice" } },
    { tab: { id: 1 } }
  );
  const wrong = await h.send(
    { type: "CLAIM_PENDING_JOB", accountId: "alice" },
    { tab: { id: 2 } }
  );
  const right = await h.send(
    { type: "CLAIM_PENDING_JOB", accountId: "alice" },
    { tab: { id: 1 } }
  );
  assert.strictEqual(wrong.ok, false);
  assert.strictEqual(right.ok, true);

  h.setStatusResponder(() => ({ jobId: null, running: false }));
  const during = await h.send({ type: "GET_JOB", jobId });
  const second = await h.send({ type: "START_SCAN", tabId: 2, accountId: "bob" });
  assert.strictEqual(during.status.state, "resuming");
  assert.strictEqual(during.status.running, true);
  assert.strictEqual(second.ok, false);

  const confirmed = await h.send(
    {
      type: "CONTENT_STATUS",
      jobId,
      accountId: "alice",
      mode: "scanning",
      state: "scanning",
      running: true,
    },
    { tab: { id: 1 } }
  );
  assert.strictEqual(confirmed.ok, true);
  assert.strictEqual(h.jobs().find((job) => job.jobId === jobId).state, "scanning");
});

test("CLEAR keeps a healthy running task locked", async () => {
  const h = makeHarness();
  await h.sleep(0);
  const started = await h.send({ type: "START_SCAN", tabId: 1, accountId: "alice" });
  const jobId = started.status.jobId;
  h.setStatusResponder((tabId) => {
    const job = h.jobs().find((row) => row.tabId === tabId);
    return job
      ? { jobId: job.jobId, running: job.running }
      : { jobId: null, running: false };
  });
  const cleared = await h.send({ type: "CLEAR_ORPHAN_JOBS" });
  const second = await h.send({ type: "START_SCAN", tabId: 2, accountId: "bob" });
  assert.strictEqual(cleared.cleared, 0);
  assert.strictEqual(h.jobs().find((job) => job.jobId === jobId).running, true);
  assert.strictEqual(second.ok, false);
});

test("STOP cancels pending and rejects late resume", async () => {
  const h = makeHarness();
  await h.sleep(0);
  const started = await h.send({
    type: "START_UNFOLLOW",
    tabId: 1,
    accountId: "alice",
    targets: ["target"],
  });
  const jobId = started.status.jobId;
  await h.send(
    {
      type: "SAVE_PENDING_JOB",
      job: { jobId, type: "UNFOLLOW", accountId: "alice", targets: ["target"] },
    },
    { tab: { id: 1 } }
  );

  const stopped = await h.send({ type: "STOP_JOB", jobId });
  assert.strictEqual(stopped.ok, true);
  assert.strictEqual(stopped.pendingCancelled, true);
  assert.strictEqual(h.session.pendingJobs[jobId], undefined);

  const claim = await h.send(
    { type: "CLAIM_PENDING_JOB", accountId: "alice" },
    { tab: { id: 1 } }
  );
  const lateSave = await h.send(
    { type: "SAVE_PENDING_JOB", job: { jobId, type: "UNFOLLOW", accountId: "alice" } },
    { tab: { id: 1 } }
  );
  const staleRunning = await h.send(
    {
      type: "CONTENT_STATUS",
      jobId,
      accountId: "alice",
      mode: "unfollowing",
      state: "unfollowing",
      running: true,
    },
    { tab: { id: 1 } }
  );
  const blocked = await h.send({ type: "START_SCAN", tabId: 2, accountId: "bob" });
  assert.strictEqual(claim.ok, false);
  assert.strictEqual(lateSave.ok, false);
  assert.strictEqual(staleRunning.ok, false);
  assert.strictEqual(blocked.ok, false);

  const finished = await h.send(
    { type: "CONTENT_STATUS", jobId, accountId: "alice", state: "idle", running: false },
    { tab: { id: 1 } }
  );
  const next = await h.send({ type: "START_SCAN", tabId: 2, accountId: "bob" });
  assert.strictEqual(finished.ok, true);
  assert.strictEqual(h.jobs().find((job) => job.jobId === jobId).state, "cancelled");
  assert.strictEqual(next.ok, true);
});

test("closing the bound tab releases the job lock", async () => {
  const h = makeHarness();
  await h.sleep(0);
  const started = await h.send({ type: "START_SCAN", tabId: 1, accountId: "alice" });
  assert.strictEqual(started.ok, true);
  assert.strictEqual(typeof h.context.handleTabClosed, "function");
  const closed = await h.context.handleTabClosed(1, "标签页已关闭");
  assert.strictEqual(closed.ok, true);
  assert.strictEqual(closed.interrupted, 1);
  const job = h.jobs().find((row) => row.jobId === started.status.jobId);
  assert.strictEqual(job.running, false);
  assert.strictEqual(job.state, "interrupted");
  const next = await h.send({ type: "START_SCAN", tabId: 2, accountId: "bob" });
  assert.strictEqual(next.ok, true);
  h.dispose();
});

test("tab replace remaps tabId and keeps the lock", async () => {
  const h = makeHarness();
  await h.sleep(0);
  const started = await h.send({ type: "START_SCAN", tabId: 1, accountId: "alice" });
  const jobId = started.status.jobId;
  await h.context.handleTabReplaced(77, 1);
  const job = h.jobs().find((row) => row.jobId === jobId);
  assert.strictEqual(job.tabId, 77);
  assert.strictEqual(job.running, true);
  const second = await h.send({ type: "START_SCAN", tabId: 2, accountId: "bob" });
  assert.strictEqual(second.ok, false);
  h.dispose();
});

(async () => {
  let passed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      passed += 1;
      console.log(`[PASS] ${name}`);
    } catch (error) {
      console.error(`[FAIL] ${name}`);
      console.error(error);
      process.exitCode = 1;
    }
  }
  console.log(`\nBackground integration: ${passed}/${tests.length} passed`);
  if (passed !== tests.length) process.exitCode = 1;
})();
