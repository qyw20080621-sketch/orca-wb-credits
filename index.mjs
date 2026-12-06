// WorkBuddy Credits + Session Usage — Orca trusted-worker plugin
// Data sources (all local, no cloud):
//   - Magpie API:  /v1/magpie/quotas (balances) + /v1/magpie/usage/requests?period=today (today totals)
//   - CodeBuddy transcript: ~/.codebuddy/projects/<proj>/<sessionId>.jsonl
//     exact per-turn credits (incl. sub-agents), tokens, TTFT, decode speed, cache hit.
// Status bar: (1) remaining credits, (2) this conversation (exact credits · tokens · speed).
// Panel: this conversation (exact), today (Magpie), recent turns, credit balances.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const STATUS_CREDITS_ID = "wb-credits";
const STATUS_SESSION_ID = "wb-session";
const DEFAULT_ENDPOINT = "http://127.0.0.1:3425";
const DEFAULT_INTERVAL = 30;
const STATUS_CHANGE_DEBOUNCE_MS = 350;
const FETCH_TIMEOUT_MS = 5000;
const MAX_TURNS = 500;
const SHOW_TURNS = 30;
const METRICS = new Set(["remaining", "used", "absolute"]);

let controller = null;
let activeDisposables = [];

const num = (v) => (typeof v === "number" && isFinite(v) ? v : 0);
const round = (n) => Math.round(num(n));
const clampInt = (v, d, lo, hi) =>
  typeof v === "number" && isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d;

function short(n) {
  const v = num(n);
  const r = Math.round(v);
  if (Math.abs(r) >= 1000000) return (r / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
  if (Math.abs(r) >= 10000) return (r / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return String(r);
}

function fmtTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    });
  } catch {
    return String(iso);
  }
}

function pctHit(hit, miss) {
  const t = num(hit) + num(miss);
  return t > 0 ? (num(hit) / t) * 100 : null;
}

function pickWindow(windows) {
  if (!Array.isArray(windows) || windows.length === 0) return null;
  const byName = (re) => windows.find((w) => re.test(w.name || ""));
  return byName(/total/i) || byName(/extra/i) || windows[0];
}

function toneFor(remaining) {
  if (typeof remaining !== "number" || !isFinite(remaining)) return "neutral";
  if (remaining >= 50) return "success";
  if (remaining >= 20) return "warning";
  return "danger";
}

function metricText(win, metric) {
  const rem = num(win.remaining);
  const used = num(win.used);
  const amount = num(win.amount);
  const limit = num(win.limit);
  if (metric === "used") return `WB 已用${round(used)}%`;
  if (metric === "absolute") return `WB ${short(Math.max(0, limit - amount))}/${short(limit)}`;
  return `WB ${round(rem)}%`;
}

async function fetchJson(url, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: ac.signal, headers: { accept: "application/json" } });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

// ---------- local transcript ----------

function findTranscript(sessionId) {
  const root = join(homedir(), ".codebuddy", "projects");
  if (!existsSync(root)) return null;
  let projDirs = [];
  try {
    projDirs = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return null;
  }
  if (sessionId) {
    for (const p of projDirs) {
      const f = join(root, p, sessionId + ".jsonl");
      if (existsSync(f)) return f;
    }
  }
  // fallback: most recently modified transcript
  let best = null;
  let bestM = 0;
  for (const p of projDirs) {
    const dir = join(root, p);
    let files = [];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const fn of files) {
      if (!fn.endsWith(".jsonl")) continue;
      const fp = join(dir, fn);
      try {
        const m = statSync(fp).mtimeMs;
        if (m > bestM) {
          bestM = m;
          best = fp;
        }
      } catch {
        /* ignore */
      }
    }
  }
  return best;
}

function parseTranscript(file) {
  let raw = "";
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const lines = raw.split(/\r?\n/);
  const turns = [];
  const subByReq = new Map(); // conversationRequestId -> {credit,in,out}

  for (const line of lines) {
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type === "credit-usage") {
      const pd = o.providerData || {};
      const bu = pd.billingUsage || {};
      const rid = pd.conversationRequestId || "";
      const rec = subByReq.get(rid) || { credit: 0, in: 0, out: 0 };
      rec.credit += num(pd.credit);
      rec.in += num(bu.prompt_tokens);
      rec.out += num(bu.completion_tokens);
      subByReq.set(rid, rec);
    } else if (
      o.type === "message" &&
      o.role === "assistant" &&
      o.providerData &&
      o.providerData.rawUsage
    ) {
      const pd = o.providerData;
      const ru = pd.rawUsage;
      const mc = (ru.model_calls && ru.model_calls[0]) || {};
      const input = num(ru.prompt_tokens);
      const output = num(ru.completion_tokens);
      const hitTok = num(ru.prompt_cache_hit_tokens);
      const missTok = num(ru.prompt_cache_miss_tokens);
      const cacheRead = num(ru.cache_read_input_tokens) || num(ru.cached_tokens);
      const ttft = num(mc.time_to_first_token_ms);
      const dur = num(mc.duration_ms);
      const dec = Math.max(0, dur - ttft);
      const speed = dec > 0 && output > 0 ? output / (dec / 1000) : null;
      const hit =
        hitTok + missTok > 0
          ? (hitTok / (hitTok + missTok)) * 100
          : cacheRead + input > 0
          ? (cacheRead / (cacheRead + input)) * 100
          : null;
      turns.push({
        ts: num(o.timestamp),
        t: o.timestamp ? new Date(o.timestamp).toISOString() : "",
        model: pd.model || ru.model || "",
        requestId: pd.conversationRequestId || "",
        input,
        output,
        cacheRead,
        hitTok,
        missTok,
        ttft,
        dur,
        speed,
        hit,
        mainCredit: num(ru.credit),
        origCredit: num(ru.original_credit),
        reasoning: num(ru.completion_thinking_tokens)
      });
    }
  }

  const s = {
    credits: 0,
    mainCredit: 0,
    subCredit: 0,
    input: 0,
    output: 0,
    mainInput: 0,
    mainOutput: 0,
    hitTok: 0,
    missTok: 0,
    calls: 0,
    wOut: 0,
    wDec: 0,
    ttftSum: 0,
    ttftN: 0,
    first: 0,
    last: 0
  };

  for (const t of turns) {
    const rec = subByReq.get(t.requestId) || { credit: 0, in: 0, out: 0 };
    t.subCredit = rec.credit;
    t.subIn = rec.in;
    t.subOut = rec.out;
    t.credit = t.mainCredit + t.subCredit;

    s.credits += t.credit;
    s.mainCredit += t.mainCredit;
    s.subCredit += t.subCredit;
    s.mainInput += t.input;
    s.mainOutput += t.output;
    s.input += t.input + rec.in;
    s.output += t.output + rec.out;
    s.hitTok += t.hitTok;
    s.missTok += t.missTok;
    s.calls += 1;
    if (t.speed != null && isFinite(t.speed)) {
      s.wOut += t.output;
      s.wDec += Math.max(0, t.dur - t.ttft);
    }
    if (t.ttft > 0) {
      s.ttftSum += t.ttft;
      s.ttftN += 1;
    }
    if (t.ts) {
      if (!s.first || t.ts < s.first) s.first = t.ts;
      if (!s.last || t.ts > s.last) s.last = t.ts;
    }
  }

  const session = {
    exact: true,
    credits: s.credits,
    mainCredit: s.mainCredit,
    subCredit: s.subCredit,
    input: s.input,
    output: s.output,
    mainInput: s.mainInput,
    mainOutput: s.mainOutput,
    hit: s.hitTok + s.missTok > 0 ? (s.hitTok / (s.hitTok + s.missTok)) * 100 : null,
    speed: s.wDec > 0 ? s.wOut / (s.wDec / 1000) : null,
    ttft: s.ttftN > 0 ? s.ttftSum / s.ttftN : null,
    calls: s.calls,
    first: s.first ? new Date(s.first).toISOString() : null,
    last: s.last ? new Date(s.last).toISOString() : null
  };

  const turnsOut = turns
    .slice()
    .sort((a, b) => b.ts - a.ts)
    .map((t) => ({
      t: t.t,
      model: t.model,
      input: t.input,
      output: t.output,
      subIn: t.subIn,
      subOut: t.subOut,
      hit: t.hit,
      speed: t.speed,
      ttft: t.ttft,
      dur: t.dur,
      credit: t.credit,
      mainCredit: t.mainCredit,
      subCredit: t.subCredit
    }));

  return { session, turns: turnsOut };
}

// ---------- controller ----------

function createController(orca) {
  let config = {
    endpoint: DEFAULT_ENDPOINT,
    account: "",
    metric: "remaining",
    interval: DEFAULT_INTERVAL,
    provider: "workbuddy"
  };
  let snapshot = {
    ok: false,
    at: null,
    provider: "workbuddy",
    credits: { accounts: [], selectedUser: null },
    today: null,
    session: null,
    turns: [],
    source: null,
    error: "init"
  };
  let pollTimer = null;
  let debounceTimer = null;
  let disposed = false;
  let inFlight = null;
  let txCache = { file: null, mtime: 0, parsed: null };

  async function loadConfig() {
    let settings = {};
    try {
      if (orca.host?.has?.("settings.get")) {
        const r = await orca.host.call("settings.get");
        if (r && typeof r.settings === "object" && r.settings !== null) settings = r.settings;
      }
    } catch {
      /* defaults */
    }
    config = {
      endpoint:
        typeof settings.endpoint === "string" && settings.endpoint.trim()
          ? settings.endpoint.trim().replace(/\/+$/, "")
          : DEFAULT_ENDPOINT,
      account: typeof settings.account === "string" ? settings.account.trim() : "",
      metric: METRICS.has(settings.metric) ? settings.metric : "remaining",
      interval: clampInt(settings.interval, DEFAULT_INTERVAL, 5, 600),
      provider:
        typeof settings.provider === "string" && settings.provider.trim()
          ? settings.provider.trim()
          : "workbuddy"
    };
    return config;
  }

  function selectAccount(accounts) {
    if (!accounts.length) return null;
    if (config.account) {
      const a = accounts.find(
        (x) => x.user === config.account || x.name === config.account || x.label === config.account
      );
      if (a) return a;
    }
    const last = accounts.find((x) => x.last === true);
    return last || accounts[0];
  }

  function parseQuotas(raw) {
    const all = Array.isArray(raw && raw.data) ? raw.data : [];
    return all
      .filter((a) => a && a.provider === config.provider)
      .map((a) => ({
        user: a.user || a.name || "",
        plan: a.plan || "",
        readAt: a.readAt || "",
        last: a.last === true,
        windows: (a.windows || []).map((w) => ({
          name: w.name || "",
          used: num(w.used),
          remaining: num(w.remaining),
          amount: num(w.amount),
          limit: num(w.limit),
          unit: w.unit || "",
          display: w.display || "",
          resetsAt: w.resetsAt || ""
        }))
      }));
  }

  function aggregateToday(raw) {
    const input = num(raw.input);
    const output = num(raw.output);
    const cacheRead = num(raw.cache_read);
    const decodeOut = num(raw.decode_out);
    const decodeMs = num(raw.decode_ms);
    const ttftMs = num(raw.ttft_ms);
    const decodeN = num(raw.decode_n);
    return {
      calls: num(raw.calls),
      input,
      output,
      cache_read: cacheRead,
      cost: num(raw.cost),
      credits: num(raw.credits),
      hit: pctHit(cacheRead, input),
      speed: decodeMs > 0 ? decodeOut / (decodeMs / 1000) : null,
      ttft: decodeN > 0 ? ttftMs / decodeN : null
    };
  }

  function buildModels(raw) {
    const arr = Array.isArray(raw && raw.models) ? raw.models : [];
    return arr
      .map((m) => {
        const input = num(m.input);
        const output = num(m.output);
        const cacheRead = num(m.cache_read);
        const decodeOut = num(m.decode_out);
        const decodeMs = num(m.decode_ms);
        const ttftMs = num(m.ttft_ms);
        const decodeN = num(m.decode_n);
        return {
          model: m.model || m.id || "",
          provider: m.provider || "",
          calls: num(m.calls),
          credits: num(m.credits),
          cost: num(m.cost),
          input,
          output,
          cache_read: cacheRead,
          hit: pctHit(cacheRead, input),
          speed: decodeMs > 0 ? decodeOut / (decodeMs / 1000) : null,
          ttft: decodeN > 0 ? ttftMs / decodeN : null
        };
      })
      .sort((a, b) => b.credits - a.credits || b.calls - a.calls);
  }

  function buildWeek(raw) {
    const arr = Array.isArray(raw && raw.series) ? raw.series : [];
    return arr.map((b) => ({
      label: b.label || "",
      time: b.time || "",
      calls: num(b.calls),
      credits: num(b.credits),
      cost: num(b.cost),
      input: num(b.input),
      output: num(b.output),
      cache_read: num(b.cache_read)
    }));
  }

  async function refresh(reason = "poll") {
    if (disposed) return snapshot;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      await loadConfig();
      const [qRes, tRes, wRes] = await Promise.allSettled([
        fetchJson(`${config.endpoint}/v1/magpie/quotas`, FETCH_TIMEOUT_MS),
        fetchJson(`${config.endpoint}/v1/magpie/usage?period=today`, FETCH_TIMEOUT_MS),
        fetchJson(`${config.endpoint}/v1/magpie/usage?period=7d`, FETCH_TIMEOUT_MS)
      ]);

      const next = {
        ok: false,
        at: new Date().toISOString(),
        provider: config.provider,
        credits: { accounts: [], selectedUser: null },
        today: null,
        todayModels: [],
        week: [],
        weekModels: [],
        session: null,
        turns: [],
        source: null,
        error: null,
        reason
      };

      if (qRes.status === "fulfilled") {
        try {
          next.credits.accounts = parseQuotas(qRes.value);
          const sel = selectAccount(next.credits.accounts);
          next.credits.selectedUser = sel ? sel.user : null;
        } catch (e) {
          next.error = "解析 quotas 失败: " + ((e && e.message) || e);
        }
      } else {
        next.error = "读取 quotas 失败: " + ((qRes.reason && qRes.reason.message) || qRes.reason);
      }

      if (tRes.status === "fulfilled") {
        try {
          next.today = aggregateToday(tRes.value);
          next.todayModels = buildModels(tRes.value);
        } catch (e) {
          if (!next.error) next.error = "解析 today 失败: " + ((e && e.message) || e);
        }
      } else if (!next.error) {
        next.error = "读取 today 失败: " + ((tRes.reason && tRes.reason.message) || tRes.reason);
      }

      if (wRes.status === "fulfilled") {
        try {
          next.week = buildWeek(wRes.value);
          next.weekModels = buildModels(wRes.value);
        } catch (e) {
          if (!next.error) next.error = "解析 7d 失败: " + ((e && e.message) || e);
        }
      }

      // Exact session + turns from the newest local CodeBuddy transcript
      try {
        const file = findTranscript(null);
        if (file) {
          const st = statSync(file);
          let parsed;
          if (txCache.file === file && txCache.mtime === st.mtimeMs && txCache.parsed) {
            parsed = txCache.parsed;
          } else {
            parsed = parseTranscript(file);
            if (parsed) txCache = { file, mtime: st.mtimeMs, parsed };
          }
          if (parsed) {
            next.session = parsed.session;
            next.turns = parsed.turns.slice(0, SHOW_TURNS);
            next.source = "transcript";
          }
        }
      } catch (e) {
        next.transcriptError = (e && e.message) || String(e);
      }

      next.ok =
        qRes.status === "fulfilled" ||
        tRes.status === "fulfilled" ||
        next.source === "transcript";
      snapshot = next;
      await applyStatusBar();
      broadcast();
      return snapshot;
    })();
    try {
      return await inFlight;
    } finally {
      inFlight = null;
    }
  }

  async function applyStatusBar() {
    if (orca.host?.has && !orca.host.has("statusBar.update")) return;

    // credits pill
    let cText = "WB --";
    let cTone = "neutral";
    let cTip = "WorkBuddy 剩余积分";
    const sel = selectAccount(snapshot.credits.accounts);
    const win = sel ? pickWindow(sel.windows) : null;
    if (sel && win) {
      cText = metricText(win, config.metric);
      cTone = toneFor(win.remaining);
      const parts = [`${snapshot.provider} ${sel.user}`];
      if (sel.plan) parts.push(sel.plan);
      parts.push(`${win.name} ${short(win.amount)}/${short(win.limit)} ${win.unit}`.trim());
      parts.push(`剩余${round(win.remaining)}%`);
      if (win.resetsAt) parts.push(`重置 ${fmtTime(win.resetsAt)}`);
      cTip = parts.filter(Boolean).join(" · ");
    } else if (snapshot.credits.accounts.length === 0) {
      cText = "WB 无账户";
      cTip = `未在 Magpie 找到 provider=${config.provider} 的账户`;
    }

    // session pill
    let sText = "Sess --";
    let sTone = "accent";
    let sTip = "本对话用量";
    const s = snapshot.session;
    if (s && s.calls > 0) {
      const tok = s.input + s.output;
      const crLabel = s.exact ? `${round(s.credits)}c` : `≈${round(s.credits)}c`;
      const spd = s.speed != null ? `${round(s.speed)}t/s` : "";
      sText = `Sess ${[crLabel, `${short(tok)} tok`, spd].filter(Boolean).join(" · ")}`;
      const tipParts = [
        `本对话 ${s.calls} 轮`,
        s.exact ? `${round(s.credits)} credits(含子代理)` : `≈${round(s.credits)} credits`,
        `in ${short(s.input)} / out ${short(s.output)}`,
        s.hit != null ? `命中 ${round(s.hit)}%` : null,
        s.speed != null ? `${round(s.speed)} t/s` : null,
        s.ttft != null ? `首字 ${round(s.ttft)}ms` : null,
        s.last ? `最近 ${fmtTime(s.last)}` : null
      ];
      sTip = tipParts.filter(Boolean).join(" · ");
    } else if (snapshot.error) {
      sText = "Sess ✕";
      sTone = "danger";
      sTip = snapshot.error;
    }

    if (cText.length > 64) cText = cText.slice(0, 64);
    if (cTip.length > 256) cTip = cTip.slice(0, 256);
    if (sText.length > 64) sText = sText.slice(0, 64);
    if (sTip.length > 256) sTip = sTip.slice(0, 256);

    try {
      await orca.host.call("statusBar.update", {
        id: STATUS_CREDITS_ID,
        text: cText,
        icon: "gauge",
        tone: cTone,
        tooltip: cTip
      });
    } catch (e) {
      orca.log?.("statusBar.update(credits) failed: " + (e && e.message));
    }
    try {
      await orca.host.call("statusBar.update", {
        id: STATUS_SESSION_ID,
        text: sText,
        icon: "activity",
        tone: sTone,
        tooltip: sTip
      });
    } catch (e) {
      orca.log?.("statusBar.update(session) failed: " + (e && e.message));
    }
  }

  function broadcast() {
    try {
      orca.panels?.post?.("wb.updated", snapshot);
    } catch {
      /* none */
    }
  }

  function startPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (disposed) return;
    pollTimer = setInterval(() => {
      void refresh("poll").catch((e) => orca.log?.("poll failed: " + (e && e.message)));
    }, config.interval * 1000);
    if (pollTimer && typeof pollTimer.unref === "function") pollTimer.unref();
  }

  function scheduleRefresh(reason) {
    if (disposed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void refresh(reason).catch((e) => orca.log?.("refresh failed: " + (e && e.message)));
    }, STATUS_CHANGE_DEBOUNCE_MS);
    if (debounceTimer && typeof debounceTimer.unref === "function") debounceTimer.unref();
  }

  function dispose() {
    disposed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  return {
    loadConfig,
    refresh,
    startPolling,
    scheduleRefresh,
    dispose,
    getSnapshot: () => snapshot
  };
}

function notificationSummary(snap) {
  const lines = [];
  const s = snap.session;
  if (s && s.calls > 0) {
    const tok = s.input + s.output;
    lines.push(
      `本对话：${s.calls} 轮 · ${s.exact ? "" : "≈"}${round(s.credits)} credits · ${short(tok)} tok${
        s.hit != null ? " · 命中" + round(s.hit) + "%" : ""
      }${s.speed != null ? " · " + round(s.speed) + " t/s" : ""}${
        s.ttft != null ? " · 首字" + round(s.ttft) + "ms" : ""
      }`
    );
  }
  const t = snap.today;
  if (t) {
    lines.push(
      `今日：${t.calls} 次 · ${round(t.credits)} credits · $${num(t.cost).toFixed(4)} · 命中${
        t.hit != null ? round(t.hit) : "–"
      }%${t.speed != null ? " · " + round(t.speed) + " t/s" : ""}${
        t.ttft != null ? " · 首字" + round(t.ttft) + "ms" : ""
      }`
    );
  }
  const accts = (snap.credits.accounts || []).map((a) => {
    const w = pickWindow(a.windows) || {};
    return `${a.user}: ${round(w.remaining)}% (${short(w.amount)}/${short(w.limit)} ${w.unit || ""})`;
  });
  if (accts.length) lines.push("积分：" + accts.join(" | "));
  return lines.join("\n") || snap.error || "无数据";
}

export default async function activate(orca) {
  controller = createController(orca);
  activeDisposables = [];

  if (orca.settings && typeof orca.settings.onDidChange === "function") {
    activeDisposables.push(
      orca.settings.onDidChange(async () => {
        await controller.loadConfig();
        controller.startPolling();
        await controller.refresh("settings.changed");
      })
    );
  }

  if (orca.events && typeof orca.events.on === "function") {
    try {
      activeDisposables.push(
        orca.events.on("agent.status.changed", (p) => {
          const st = p && p.state;
          const m = p && p.mainAgent && p.mainAgent.state;
          if (st === "done" || m === "done" || st === "waiting" || m === "waiting") {
            controller.scheduleRefresh("agent.status.changed");
          }
        })
      );
    } catch {
      /* optional */
    }
  }

  if (orca.commands && typeof orca.commands.register === "function") {
    activeDisposables.push(
      orca.commands.register("refresh", async () => {
        const snap = await controller.refresh("command");
        try {
          if (orca.host?.has?.("notifications.show")) {
            await orca.host.call("notifications.show", {
              title: "WorkBuddy 用量",
              body: notificationSummary(snap)
            });
          }
        } catch {
          /* optional */
        }
        return "WorkBuddy usage refreshed";
      })
    );
  }

  if (orca.panels && typeof orca.panels.handle === "function") {
    activeDisposables.push(
      orca.panels.handle("wb.get", (input) =>
        input && input.refresh ? controller.refresh("panel.refresh") : controller.getSnapshot()
      )
    );
    activeDisposables.push(
      orca.panels.handle("wb.refresh", () => controller.refresh("panel.refresh"))
    );
  }

  await controller.loadConfig();
  await controller.refresh("startup");
  controller.startPolling();
  orca.log?.("[wb-credits] ready");
}

export function deactivate() {
  for (const d of activeDisposables) {
    try {
      d?.dispose?.();
    } catch {
      /* ignore */
    }
  }
  activeDisposables = [];
  controller?.dispose();
  controller = null;
}
