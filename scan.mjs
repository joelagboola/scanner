import fs from "node:fs";

// =====================================================================
//  SETTINGS (you can change the numbers here)
// =====================================================================
const CFG = {
  MAX_PER_DAY: 70,          // max alerts per day
  MAX_PER_RUN: 8,           // max alerts per run
  MAX_HOLDERS: 2,           // real wallets allowed (1 or 2). Curve and pool vaults are ignored
  MIN_TOP_HOLDER_USD: 2,    // biggest wallet must hold at least this much
  MAX_TOKEN_ACCOUNTS: 6,    // reject if the token has more big token accounts than this
  GECKO_PAGES: 3,           // how many pages of new pools to read (20 pools per page)
  GT_DELAY_MS: 2200,        // pause between GeckoTerminal calls (free limit is ~30 per minute)
  MAX_DEEP: 15,             // holder checks per run (each one uses Helius credits)
  MAX_AGE_MIN: 180,         // ignore pools older than this many minutes
  RETRY_MAX: 4,             // how many runs a token gets another chance (for example creator has not bought yet)
  ONLY_PUMP: true,          // only tokens whose address ends with "pump"
  SKIP_MAYHEM: true,        // skip Mayhem Mode coins (they launch with 2 billion supply instead of 1 billion)
  NORMAL_SUPPLY_MAX: 1050000000, // a normal pump.fun coin never has more than 1 billion tokens
  UNKNOWN_X: "send",        // if the X check keeps failing: "send" (flagged) or "skip"
  USE_DEX_FALLBACK: true,   // if GeckoTerminal is down, use DexScreener instead
  MAX_RUN_SECONDS: 240,     // the run stops itself after this long, so it never hangs
  HEARTBEAT_HOURS: 6,       // "bot is alive" message every X hours (0 = off)
  KEEP_SEEN: 3000,
  WARN_EVERY_HOURS: 6,
};

// =====================================================================
//  SECRETS
// =====================================================================
const TG_TOKEN = (process.env.TG_TOKEN || "").trim();
const TG_CHAT = (process.env.TG_CHAT || "").trim();
const HELIUS_KEY = (process.env.HELIUS_KEY || "").trim().replace(/^["']|["']$/g, "");

if (!TG_TOKEN || !TG_CHAT || !HELIUS_KEY) {
  console.log("Missing TG_TOKEN, TG_CHAT or HELIUS_KEY secret");
  process.exit(1);
}

const T0 = Date.now();
const timeUp = () => Date.now() - T0 > CFG.MAX_RUN_SECONDS * 1000;
const mask = (s) => String(s ?? "").split(HELIUS_KEY).join("***");

const UA = "pumpfun-no-x-scanner/2.0";
const GT_ROOT = "https://api.geckoterminal.com/api/v2";
const GT_ACCEPT = "application/json;version=20230302";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const EXCLUDE_OWNERS = new Set([SYSTEM_PROGRAM, "1nc1nerator11111111111111111111111111111111"]);

// Pump.fun's Mayhem Mode AI agent wallet(s), from pump.fun/docs/mayhem-mode.
// Backup check: if one of these holds the token, it is a Mayhem coin.
// If pump.fun ever adds more agent wallets, paste them in here.
const MAYHEM_WALLETS = new Set([
  "BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s",
]);

const isAddr = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s || "");
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;")
  .replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// =====================================================================
//  STATE (saved to state.json and committed back by the workflow)
// =====================================================================
const STATE_FILE = "state.json";
let st = {};
try { st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) || {}; } catch {}
if (typeof st !== "object" || Array.isArray(st)) st = {};
const today = new Date().toISOString().slice(0, 10);
if (st.day !== today) { st.day = today; st.count = 0; }
st.count = Number(st.count) || 0;
st.lastWarn = Number(st.lastWarn) || 0;
st.lastBeat = Number(st.lastBeat) || 0;
st.tries = st.tries && typeof st.tries === "object" && !Array.isArray(st.tries) ? st.tries : {};
const seen = new Set(Array.isArray(st.seen) ? st.seen : []);

function save() {
  try {
    st.seen = [...seen].slice(-CFG.KEEP_SEEN);
    st.tries = Object.fromEntries(Object.entries(st.tries).slice(-300));
    fs.writeFileSync(STATE_FILE, JSON.stringify(st));
  } catch (e) { console.log("Could not save state:", String(e?.message || e)); }
}

// Counters for this run (shown in the log and in the "alive" message)
const stats = {
  pools: 0, notPump: 0, tooOld: 0, deferred: 0, checked: 0,
  mayhem: 0, tooManyHolders: 0, noWallet: 0, lowTop: 0, noPrice: 0,
  hasX: 0, xErr: 0, rpcErr: 0, gaveUp: 0, passed: 0, sent: 0,
};

// =====================================================================
//  HELPERS
// =====================================================================
// True if a link points to X / Twitter in any form
function isXLink(url) {
  try {
    const host = new URL(url).hostname.replace(/^(www\.|mobile\.)/, "").toLowerCase();
    return host === "x.com" || host === "twitter.com" || host === "t.co";
  } catch { return false; }
}

async function getJson(url, opts = {}) {
  try {
    const res = await fetch(url, {
      ...opts,
      headers: { accept: "application/json", "user-agent": UA, ...(opts.headers || {}) },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { ok: false, status: res.status };
    try { return { ok: true, data: await res.json() }; }
    catch { return { ok: false, status: "bad-json" }; }
  } catch { return { ok: false, status: "network" }; }
}

// ---------- Telegram ----------
async function tgSend(text, html) {
  const body = { chat_id: TG_CHAT, text, disable_web_page_preview: true };
  if (html) body.parse_mode = "HTML";
  try {
    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return { ok: true };
    let detail = "";
    try { detail = (await res.text()).slice(0, 150); } catch {}
    console.log("Telegram error", res.status, detail);
    return { ok: false, status: res.status };
  } catch {
    console.log("Telegram network error");
    return { ok: false, status: "network" };
  }
}

async function tg(text) {
  let r = await tgSend(text, true);
  if (r.ok) return true;
  if (r.status === 400) { // formatting problem: try again as plain text
    r = await tgSend(text.replace(/<[^>]+>/g, ""), false);
    return r.ok;
  }
  return false;
}

async function warn(msg) {
  if (Date.now() - st.lastWarn < CFG.WARN_EVERY_HOURS * 3600000) return;
  if (await tg("⚠️ Scanner warning: " + esc(msg))) st.lastWarn = Date.now();
}

// ---------- GeckoTerminal (slow down, retry, respect rate limits) ----------
let lastGt = 0;
async function gt(path, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const wait = lastGt + CFG.GT_DELAY_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastGt = Date.now();
    try {
      const res = await fetch(GT_ROOT + path, {
        headers: { accept: GT_ACCEPT, "user-agent": UA },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 429) {
        const ra = Number(res.headers.get("retry-after"));
        const ms = Math.min(30000, (ra > 0 ? ra : 10) * 1000);
        console.log("GeckoTerminal rate limit, waiting", ms / 1000, "s");
        if (i < tries - 1) { await sleep(ms); continue; }
        return { ok: false, status: 429 };
      }
      if (res.status === 404) return { ok: false, status: 404 };
      if (!res.ok) {
        if (res.status >= 500 && i < tries - 1) { await sleep(3000); continue; }
        return { ok: false, status: res.status };
      }
      try { return { ok: true, data: await res.json() }; }
      catch { return { ok: false, status: "bad-json" }; }
    } catch {
      if (i < tries - 1) { await sleep(3000); continue; }
      return { ok: false, status: "network" };
    }
  }
  return { ok: false, status: "failed" };
}

// =====================================================================
//  SOURCES
// =====================================================================
// Main source: newest Solana pools on GeckoTerminal (newest first)
async function fromGecko() {
  const byAddr = new Map();
  let anyPage = false, lastStatus = "none";
  for (let p = 1; p <= CFG.GECKO_PAGES; p++) {
    if (timeUp()) break;
    const r = await gt("/networks/solana/new_pools?page=" + p);
    if (!r.ok) { lastStatus = r.status; break; }
    const rows = Array.isArray(r.data?.data) ? r.data.data : null;
    if (!rows) { lastStatus = "format"; break; }
    anyPage = true;
    for (const row of rows) {
      const id = row?.relationships?.base_token?.data?.id;
      if (typeof id !== "string") continue;
      const addr = id.replace(/^solana_/, "");
      if (byAddr.has(addr)) continue;
      const a = row.attributes || {};
      const price = parseFloat(a.base_token_price_usd);
      const created = Date.parse(a.pool_created_at);
      byAddr.set(addr, {
        addr,
        price: price > 0 ? price : null,
        poolAddr: typeof a.address === "string" ? a.address : "",
        ageMin: Number.isFinite(created) ? (Date.now() - created) / 60000 : null,
        desc: "",
        src: "gecko",
      });
    }
  }
  if (!anyPage) return { ok: false, status: lastStatus };
  return { ok: true, cands: [...byAddr.values()] };
}

// Backup source: DexScreener latest profiles (only tokens with NO X link)
async function fromDex() {
  const r = await getJson("https://api.dexscreener.com/token-profiles/latest/v1");
  if (!r.ok || !Array.isArray(r.data)) return { ok: false, status: r.ok ? "format" : r.status };
  const cands = [];
  for (const p of r.data.slice(0, 60)) {
    if (!p || p.chainId !== "solana" || typeof p.tokenAddress !== "string") continue;
    if (Array.isArray(p.links) && p.links.some((l) => isXLink(l?.url))) continue;
    cands.push({
      addr: p.tokenAddress, price: null, poolAddr: "", ageMin: null,
      desc: typeof p.description === "string" ? p.description : "",
      src: "dex",
    });
  }
  return { ok: true, cands };
}

// Does the token have an X account on GeckoTerminal?
async function geckoInfo(addr) {
  const r = await gt("/networks/solana/tokens/" + addr + "/info");
  if (!r.ok) {
    if (r.status === 404) return { hasX: false, desc: "" }; // no info page means no X listed
    return { error: true, status: r.status };
  }
  const a = r.data?.data?.attributes;
  if (!a) return { hasX: false, desc: "" };
  const tw = typeof a.twitter_handle === "string" ? a.twitter_handle.trim() : "";
  const sites = Array.isArray(a.websites) ? a.websites : [];
  const hasX = tw.length > 0 || sites.some((s) => isXLink(s));
  return { hasX, desc: typeof a.description === "string" ? a.description : "" };
}

// =====================================================================
//  HOLDERS (Helius)
// =====================================================================
async function rpc(method, params) {
  const res = await fetch("https://mainnet.helius-rpc.com/?api-key=" + HELIUS_KEY, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error("Helius HTTP " + res.status);
  const j = await res.json();
  if (j && j.error) throw new Error("Helius: " + String(j.error.message || "error").slice(0, 80));
  if (!j || j.result === undefined) throw new Error("Helius empty result");
  return j.result;
}

async function priceDex(mint) {
  const r = await getJson("https://api.dexscreener.com/latest/dex/tokens/" + mint);
  if (!r.ok) throw new Error("price HTTP " + r.status);
  const pairs = Array.isArray(r.data?.pairs) ? r.data.pairs : [];
  let best = null;
  for (const p of pairs) {
    if (p?.chainId !== "solana") continue;
    const price = parseFloat(p.priceUsd);
    if (!(price > 0)) continue;
    const liq = Number(p.liquidity?.usd) || 0;
    if (!best || liq > best.liq) best = { price, liq };
  }
  return best ? best.price : null;
}

async function priceGecko(mint) {
  const r = await gt("/simple/networks/solana/token_price/" + mint, 2);
  if (!r.ok) {
    if (r.status === 404) return null;
    throw new Error("price HTTP " + r.status);
  }
  const tp = r.data?.data?.attributes?.token_prices;
  if (!tp || typeof tp !== "object") return null;
  const v = parseFloat(tp[mint] ?? Object.values(tp)[0]);
  return v > 0 ? v : null;
}

// Price: use the price we already have from the pool, otherwise look it up
async function getPrice(mint, known) {
  if (known > 0) return known;
  let anyOk = false;
  try { const v = await priceDex(mint); anyOk = true; if (v !== null) return v; } catch {}
  try { const v = await priceGecko(mint); anyOk = true; if (v !== null) return v; } catch {}
  if (anyOk) return null;
  throw new Error("price lookup failed");
}

// Mayhem Mode coins are created with 2 billion tokens (normal coins have 1 billion).
async function isMayhemSupply(mint) {
  const r = await rpc("getTokenSupply", [mint, { commitment: "confirmed" }]);
  const v = r?.value;
  const supply = parseFloat(v?.uiAmountString ?? v?.uiAmount ?? "0") || 0;
  return supply > CFG.NORMAL_SUPPLY_MAX;
}

// Counts only real wallets (owned by the System Program).
// Curve and pool vaults are ignored.
// Result: pass, or a "hard" fail (never retry) or a "soft" fail (try again next run).
async function checkHolders(mint, knownPrice) {
  const big = await rpc("getTokenLargestAccounts", [mint, { commitment: "confirmed" }]);
  const accts = (Array.isArray(big?.value) ? big.value : []).filter((a) => Number(a.amount) > 0);
  if (!accts.length) return { pass: false, soft: true, reason: "noWallet", holders: 0 };
  if (accts.length > CFG.MAX_TOKEN_ACCOUNTS) {
    return { pass: false, soft: false, reason: "tooManyHolders", holders: accts.length };
  }

  const infos = await rpc("getMultipleAccounts", [
    accts.map((a) => a.address), { encoding: "jsonParsed", commitment: "confirmed" }]);
  const vals = Array.isArray(infos?.value) ? infos.value : [];
  const ownerOf = accts.map((a, i) => {
    const v = vals[i];
    if (!v) return null;
    const o = v?.data?.parsed?.info?.owner;
    if (typeof o !== "string") throw new Error("unparsed token account");
    return o;
  });
  const owners = [...new Set(ownerOf.filter(Boolean))];
  if (!owners.length) return { pass: false, soft: true, reason: "noWallet", holders: 0 };
  if (CFG.SKIP_MAYHEM && owners.some((o) => MAYHEM_WALLETS.has(o))) {
    return { pass: false, soft: false, reason: "mayhem", holders: 0 };
  }

  const oi = await rpc("getMultipleAccounts", [
    owners, { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" }]);
  const ov = Array.isArray(oi?.value) ? oi.value : [];
  const isWallet = {};
  owners.forEach((o, i) => {
    const v = ov[i];
    isWallet[o] = !!v && v.owner === SYSTEM_PROGRAM && !EXCLUDE_OWNERS.has(o);
  });

  const bal = {};
  accts.forEach((a, i) => {
    const o = ownerOf[i];
    if (!o || !isWallet[o]) return;
    const amt = parseFloat(a.uiAmountString ?? a.uiAmount ?? "0") || 0;
    bal[o] = (bal[o] || 0) + amt;
  });
  const n = Object.keys(bal).length;
  if (n === 0) return { pass: false, soft: true, reason: "noWallet", holders: 0 };
  if (n > CFG.MAX_HOLDERS) return { pass: false, soft: false, reason: "tooManyHolders", holders: n };

  const price = await getPrice(mint, knownPrice);
  if (price === null) return { pass: false, soft: true, reason: "noPrice", holders: n };
  const topUsd = Math.max(...Object.values(bal)) * price;
  if (topUsd < CFG.MIN_TOP_HOLDER_USD) {
    return { pass: false, soft: true, reason: "lowTop", holders: n, topUsd };
  }
  return { pass: true, holders: n, topUsd };
}

// =====================================================================
//  RETRY HELPERS
// =====================================================================
// Count one more try for this token. Returns true when it has used up all its tries.
function usedUp(addr) {
  const n = (st.tries[addr] || 0) + 1;
  if (n >= CFG.RETRY_MAX) {
    seen.add(addr);
    delete st.tries[addr];
    stats.gaveUp++;
    return true;
  }
  st.tries[addr] = n;
  return false;
}

// =====================================================================
//  MAIN
// =====================================================================
async function startupPing() {
  if (st.started) return;
  const ok = await tg("✅ Scanner connected. You will get an alert here when a token passes your filters.");
  if (ok) { st.started = true; st.lastBeat = Date.now(); }
}

async function run() {
  await startupPing();

  if (st.count >= CFG.MAX_PER_DAY) {
    console.log("daily cap reached");
    return;
  }

  let cands = [];
  let source = "gecko";
  const g = await fromGecko();
  if (g.ok) {
    cands = g.cands;
  } else {
    console.log("GeckoTerminal failed:", g.status);
    if (!CFG.USE_DEX_FALLBACK) {
      await warn("GeckoTerminal failing (" + g.status + ")");
      return;
    }
    const d = await fromDex();
    if (!d.ok) {
      console.log("DexScreener failed:", d.status);
      await warn(`All data sources failing (gecko:${g.status} dex:${d.status})`);
      return;
    }
    cands = d.cands;
    source = "dex-backup";
  }
  stats.pools = cands.length;

  let sent = 0, deep = 0;
  for (const c of cands) {
    if (timeUp()) { console.log("time limit reached, stopping early"); break; }
    if (sent >= CFG.MAX_PER_RUN || st.count >= CFG.MAX_PER_DAY) break;

    const addr = c.addr;
    if (!isAddr(addr) || seen.has(addr)) continue;
    if (CFG.ONLY_PUMP && !addr.endsWith("pump")) { stats.notPump++; continue; }
    if (c.ageMin !== null && c.ageMin > CFG.MAX_AGE_MIN) { stats.tooOld++; continue; }
    if (deep >= CFG.MAX_DEEP) { stats.deferred++; continue; } // checked on a later run
    deep++;
    stats.checked++;

    // ----- Step 1: holders (cheap and very selective, so it goes first) -----
    let hold;
    try {
      if (CFG.SKIP_MAYHEM && (await isMayhemSupply(addr))) {
        hold = { pass: false, soft: false, reason: "mayhem" }; // 2 billion supply = Mayhem coin
      } else {
        hold = await checkHolders(addr, c.price);
      }
    } catch (e) {
      const msg = mask(e && e.message ? e.message : "error").slice(0, 100);
      console.log("Holder check error:", msg);
      if (/40[13]|429/.test(msg)) {
        await warn("Holder check problem: " + msg + ". Check your Helius key and credits.");
        break;
      }
      stats.rpcErr++;
      usedUp(addr);
      continue;
    }
    if (!hold.pass) {
      stats[hold.reason] = (stats[hold.reason] || 0) + 1;
      if (hold.soft) usedUp(addr);          // might pass later (creator buys, price appears)
      else { seen.add(addr); delete st.tries[addr]; } // can never pass
      continue;
    }
    stats.passed++;

    // ----- Step 2: confirm there is NO X account -----
    let desc = c.desc || "";
    let xUnknown = false;
    if (c.src === "gecko") {
      const info = await geckoInfo(addr);
      if (info.error) {
        if (info.status === 429) { console.log("GeckoTerminal rate limit, stopping"); break; }
        stats.xErr++;
        const n = (st.tries[addr] || 0) + 1;
        st.tries[addr] = n;
        if (n < CFG.RETRY_MAX) continue; // try again next run
        if (CFG.UNKNOWN_X !== "send") { seen.add(addr); delete st.tries[addr]; continue; }
        xUnknown = true;
      } else if (info.hasX) {
        stats.hasX++;
        seen.add(addr); delete st.tries[addr];
        continue;
      } else {
        desc = info.desc || "";
      }
    }

    // ----- Step 3: send the alert -----
    const chart = c.poolAddr
      ? "https://www.geckoterminal.com/solana/pools/" + c.poolAddr
      : "https://dexscreener.com/solana/" + addr;
    const lines = [
      `🆕 <b>New pump.fun token (no X account)</b>`,
      `CA: <code>${esc(addr)}</code>`,
      `Holders: ${hold.holders} | Top holder: $${hold.topUsd.toFixed(2)}`,
    ];
    if (xUnknown) lines.splice(1, 0, "⚠️ X check failed, please verify manually");
    if (c.ageMin !== null) lines.push(`Age: ${Math.round(c.ageMin)} min`);
    lines.push(`Pump: https://pump.fun/coin/${esc(addr)}`);
    lines.push(`Chart: ${esc(chart)}`);
    if (desc) lines.push("", esc(desc.slice(0, 200)));

    // Reserve first, then send, so a failed save never causes duplicate alerts.
    seen.add(addr); st.count++; delete st.tries[addr];
    save();
    const ok = await tg(lines.join("\n"));
    if (!ok) {
      seen.delete(addr); st.count--;
      console.log("Telegram send failed, stopping");
      break;
    }
    sent++;
    stats.sent++;
  }

  console.log(JSON.stringify({ source, today: st.count, ...stats }));
}

async function heartbeat() {
  if (!CFG.HEARTBEAT_HOURS) return;
  if (Date.now() - st.lastBeat < CFG.HEARTBEAT_HOURS * 3600000) return;
  const msg = `💓 Scanner alive. Last run: ${stats.pools} pools seen, ${stats.checked} checked, ` +
    `${stats.sent} sent. Alerts today: ${st.count}. ` +
    `Dropped: ${stats.mayhem} mayhem, ${stats.hasX} had X, ${stats.tooManyHolders} too many holders, ` +
    `${stats.lowTop} low top holder, ${stats.noWallet} no wallet yet.`;
  if (await tg(msg)) st.lastBeat = Date.now();
}

async function main() {
  try { await run(); } finally {
    try { await heartbeat(); } catch {}
    save();
  }
}

main().catch((e) => {
  console.log("Fatal:", mask(e && e.message ? e.message : e).slice(0, 150));
  try { save(); } catch {}
});
