import fs from "node:fs";

const CFG = {
  MAX_PER_DAY: 70,
  MAX_PER_RUN: 8,
  MAX_FOLLOWERS: 15,        // alert only if followers are LESS than this
  MAX_HOLDERS: 2,           // real wallets only (curve and pool vaults ignored)
  MIN_TOP_HOLDER_USD: 50,
  MAX_TOKEN_ACCOUNTS: 6,
  MAX_GECKO_INFO: 15,       // GeckoTerminal token lookups per run (backup source only)
  MAX_DEEP: 10,             // holder checks per run
  ONLY_PUMP: true,
  UNKNOWN_FOLLOWERS: "send", // "send" (flagged) or "skip"
  KEEP_SEEN: 3000,
  KEEP_HANDLES: 1500,
  WARN_EVERY_HOURS: 6,
};

const TG_TOKEN = (process.env.TG_TOKEN || "").trim();
const TG_CHAT = (process.env.TG_CHAT || "").trim();
const HELIUS_KEY = (process.env.HELIUS_KEY || "").trim().replace(/^["']|["']$/g, "");

if (!TG_TOKEN || !TG_CHAT || !HELIUS_KEY) {
  console.log("Missing TG_TOKEN, TG_CHAT or HELIUS_KEY secret");
  process.exit(1);
}

const UA = "pumpfun-x-scanner/6.0";
const GT = "https://api.geckoterminal.com/api/v2/networks/solana";
const GT_ACCEPT = "application/json;version=20230302";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const EXCLUDE_OWNERS = new Set([SYSTEM_PROGRAM, "1nc1nerator11111111111111111111111111111111"]);

const PROJECT_WORDS = [
  "platform","protocol","infrastructure","ecosystem","defi","dex","dao",
  "launchpad","marketplace","staking","yield","liquidity","bridge","wallet",
  "sdk","api","framework","toolkit","tool","tools","dashboard","analytics",
  "bot","bots","saas","app","dapp","game","games","gaming","rpg","p2e","nft",
  "nfts","roadmap","whitepaper","utility","tokenomics","revenue","product",
  "building","developers","ai agent","ai agents","agentic","automation",
  "rwa","depin","web3","blockchain","smart contract","smart contracts",
];
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PROJECT_RE = new RegExp("\\b(" + PROJECT_WORDS.map(escRe).join("|") + ")\\b", "i");
const isProject = (t) => PROJECT_RE.test(t || "");

const RESERVED = new Set(["home","i","intent","share","search","hashtag",
  "explore","settings","login","signup","tos","privacy","messages",
  "notifications","compose","about"]);

const isAddr = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s || "");
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;")
  .replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- state (saved to state.json, committed back by the workflow) ----------
const STATE_FILE = "state.json";
let st = {};
try { st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) || {}; } catch {}
if (typeof st !== "object" || Array.isArray(st)) st = {};
const today = new Date().toISOString().slice(0, 10);
if (st.day !== today) { st.day = today; st.count = 0; }
st.count = Number(st.count) || 0;
st.lastWarn = Number(st.lastWarn) || 0;
st.tries = st.tries && typeof st.tries === "object" && !Array.isArray(st.tries) ? st.tries : {};
const seen = new Set(Array.isArray(st.seen) ? st.seen : []);
const handles = new Set(Array.isArray(st.handles) ? st.handles : []);

function save() {
  st.seen = [...seen].slice(-CFG.KEEP_SEEN);
  st.handles = [...handles].slice(-CFG.KEEP_HANDLES);
  st.tries = Object.fromEntries(Object.entries(st.tries).slice(-200));
  fs.writeFileSync(STATE_FILE, JSON.stringify(st));
}

// ---------- helpers ----------
function xHandle(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^(www\.|mobile\.)/, "").toLowerCase();
    if (host !== "x.com" && host !== "twitter.com") return null;
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length !== 1) return null;
    const h = parts[0];
    if (!/^[A-Za-z0-9_]{1,15}$/.test(h)) return null;
    if (RESERVED.has(h.toLowerCase())) return null;
    return h.toLowerCase();
  } catch { return null; }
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

async function tg(text, html = true) {
  try {
    const body = { chat_id: TG_CHAT, text, disable_web_page_preview: true };
    if (html) body.parse_mode = "HTML";
    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return true;
    console.log("Telegram error", res.status);
  } catch { console.log("Telegram network error"); }
  return false;
}

async function warn(msg) {
  if (Date.now() - st.lastWarn < CFG.WARN_EVERY_HOURS * 3600000) return;
  if (await tg("⚠️ Scanner warning: " + esc(msg))) st.lastWarn = Date.now();
}

// ---------- sources ----------
async function fromDex() {
  const r = await getJson("https://api.dexscreener.com/token-profiles/latest/v1");
  if (!r.ok || !Array.isArray(r.data)) return { ok: false, status: r.ok ? "format" : r.status };
  const cands = [];
  for (const p of r.data.slice(0, 60)) {
    if (!p || p.chainId !== "solana" || typeof p.tokenAddress !== "string") continue;
    let handle = null;
    if (Array.isArray(p.links)) {
      for (const l of p.links) {
        const h = xHandle(l?.url);
        if (h) { handle = h; break; }
      }
    }
    cands.push({
      addr: p.tokenAddress, handle,
      desc: typeof p.description === "string" ? p.description : "",
      url: typeof p.url === "string" ? p.url : "https://dexscreener.com/solana/" + p.tokenAddress,
      needInfo: false, src: "dex",
    });
  }
  return { ok: true, cands: cands.reverse() }; // oldest first
}

async function fromGecko() {
  const r = await getJson(GT + "/new_pools?page=1", { headers: { accept: GT_ACCEPT } });
  if (!r.ok) return { ok: false, status: r.status };
  const rows = Array.isArray(r.data?.data) ? r.data.data : null;
  if (!rows) return { ok: false, status: "format" };
  const cands = [];
  for (const row of rows) {
    const id = row?.relationships?.base_token?.data?.id;
    if (typeof id !== "string") continue;
    const addr = id.replace(/^solana_/, "");
    cands.push({ addr, handle: null, desc: "", url: "https://pump.fun/coin/" + addr,
      needInfo: true, src: "gecko" });
  }
  return { ok: true, cands: cands.reverse() };
}

async function geckoInfo(addr) {
  const r = await getJson(GT + "/tokens/" + addr + "/info", { headers: { accept: GT_ACCEPT } });
  if (!r.ok) {
    if (r.status === 404) return { handle: null, desc: "" };
    return { error: true, status: r.status };
  }
  const a = r.data?.data?.attributes;
  if (!a) return { handle: null, desc: "" };
  let handle = null;
  const t = typeof a.twitter_handle === "string" ? a.twitter_handle.trim() : "";
  if (t) {
    handle = t.includes("/") ? xHandle(t)
      : (/^@?[A-Za-z0-9_]{1,15}$/.test(t) ? t.replace(/^@/, "").toLowerCase() : null);
    if (handle && RESERVED.has(handle)) handle = null;
  }
  return { handle, desc: typeof a.description === "string" ? a.description : "" };
}

// ---------- X followers ----------
async function getFollowers(handle) {
  const res = await fetch("https://api.fxtwitter.com/" + handle, {
    headers: { accept: "application/json", "user-agent": UA },
    signal: AbortSignal.timeout(10000),
  });
  if (res.status === 404) return { gone: true };
  if (!res.ok) throw new Error("FxTwitter HTTP " + res.status);
  const data = await res.json();
  const u = data?.user;
  if (!u || typeof u.followers !== "number") throw new Error("FxTwitter bad format");
  return { followers: u.followers, bio: typeof u.description === "string" ? u.description : "" };
}

// ---------- holders (Helius) ----------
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
  const r = await getJson(GT + "/simple/networks/solana/token_price/" + mint,
    { headers: { accept: GT_ACCEPT } });
  if (!r.ok) {
    if (r.status === 404) return null;
    throw new Error("price HTTP " + r.status);
  }
  const tp = r.data?.data?.attributes?.token_prices;
  if (!tp || typeof tp !== "object") return null;
  const v = parseFloat(tp[mint] ?? Object.values(tp)[0]);
  return v > 0 ? v : null;
}

async function getPrice(mint, preferGecko) {
  const order = preferGecko ? [priceGecko, priceDex] : [priceDex, priceGecko];
  let anyOk = false;
  for (const fn of order) {
    try {
      const v = await fn(mint);
      anyOk = true;
      if (v !== null) return v;
    } catch {}
  }
  if (anyOk) return null;
  throw new Error("price lookup failed");
}

// Counts only real wallets (System-Program owned). Curve and pool vaults are ignored.
async function checkHolders(mint, preferGecko) {
  const big = await rpc("getTokenLargestAccounts", [mint, { commitment: "confirmed" }]);
  const accts = (Array.isArray(big?.value) ? big.value : []).filter((a) => Number(a.amount) > 0);
  if (!accts.length) return { pass: false, holders: 0 };
  if (accts.length > CFG.MAX_TOKEN_ACCOUNTS) return { pass: false, holders: accts.length };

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
  if (!owners.length) return { pass: false, holders: 0 };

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
  if (n === 0 || n > CFG.MAX_HOLDERS) return { pass: false, holders: n };

  const price = await getPrice(mint, preferGecko);
  if (price === null) return { pass: false, noPrice: true, holders: n };
  const topUsd = Math.max(...Object.values(bal)) * price;
  return { pass: topUsd >= CFG.MIN_TOP_HOLDER_USD, holders: n, topUsd };
}

// ---------- main ----------
async function main() {
  if (st.count >= CFG.MAX_PER_DAY) {
    console.log("daily cap reached");
    save();
    return;
  }

  let cands = [];
  let dexOk = false;
  const d = await fromDex();
  if (d.ok) { dexOk = true; cands = d.cands; }
  else {
    console.log("DexScreener failed:", d.status, "- trying GeckoTerminal");
    const g = await fromGecko();
    if (g.ok) cands = g.cands;
    else {
      console.log("GeckoTerminal failed:", g.status);
      await warn(`All data sources failing (dex:${d.status} gecko:${g.status})`);
      save();
      return;
    }
  }

  let sent = 0, geckoCalls = 0, deep = 0, checked = 0;
  for (const c of cands) {
    if (sent >= CFG.MAX_PER_RUN || st.count >= CFG.MAX_PER_DAY) break;
    const addr = c.addr;
    if (!isAddr(addr) || seen.has(addr)) continue;
    if (CFG.ONLY_PUMP && !addr.endsWith("pump")) continue;
    checked++;

    let handle = c.handle, desc = c.desc;
    if (c.needInfo) {
      if (geckoCalls >= CFG.MAX_GECKO_INFO) continue;
      geckoCalls++;
      await sleep(2200); // GeckoTerminal free limit is about 30 calls/min
      const info = await geckoInfo(addr);
      if (info.error) {
        if (info.status === 429) { console.log("GeckoTerminal rate limit, stopping"); break; }
        continue;
      }
      if (!info.handle) {
        const k = "i:" + addr;
        const n = (st.tries[k] || 0) + 1;
        if (n >= 2) { seen.add(addr); delete st.tries[k]; } else st.tries[k] = n;
        continue;
      }
      handle = info.handle; desc = info.desc || "";
    }

    if (!handle || handles.has(handle)) { seen.add(addr); continue; }
    if (isProject(desc)) { seen.add(addr); continue; }

    let followers = null, bio = "";
    try {
      await sleep(300);
      const r = await getFollowers(handle);
      if (r.gone) { handles.add(handle); seen.add(addr); continue; }
      followers = r.followers; bio = r.bio;
    } catch {
      const n = (st.tries[addr] || 0) + 1;
      st.tries[addr] = n;
      if (n < 3) continue;
      if (CFG.UNKNOWN_FOLLOWERS === "skip") { seen.add(addr); delete st.tries[addr]; continue; }
    }

    if (followers !== null) {
      if (followers >= CFG.MAX_FOLLOWERS) { handles.add(handle); seen.add(addr); continue; }
      if (isProject(bio)) { handles.add(handle); seen.add(addr); continue; }
    }

    if (deep >= CFG.MAX_DEEP) continue; // retry next run
    deep++;
    let hold;
    try {
      hold = await checkHolders(addr, !dexOk);
    } catch (e) {
      const msg = String(e && e.message ? e.message : "error").replace(HELIUS_KEY, "***").slice(0, 100);
      console.log("Holder check error:", msg);
      if (/40[13]|429/.test(msg)) {
        await warn("Holder check problem: " + msg + ". Check your Helius key and credits.");
        break;
      }
      const k = "h:" + addr;
      const n = (st.tries[k] || 0) + 1;
      st.tries[k] = n;
      if (n >= 3) { seen.add(addr); delete st.tries[k]; }
      continue;
    }
    if (!hold.pass) { seen.add(addr); continue; }

    const tag = c.src === "dex" ? "New memecoin candidate" : "New memecoin candidate (pump.fun launch)";
    const lines = [
      `🆕 <b>${tag}</b>`,
      `CA: <code>${esc(addr)}</code>`,
      `X: https://x.com/${handle}`,
      followers === null ? "⚠️ Followers: unknown (check manually)" : `Followers: ${followers}`,
      `Holders: ${hold.holders} | Top holder: $${hold.topUsd.toFixed(0)}`,
      `Chart: ${esc(c.url || "")}`,
    ];
    if (bio) lines.push("", "Bio: " + esc(bio.slice(0, 120)));
    if (desc) lines.push("", esc(desc.slice(0, 200)));

    // Reserve first, then send, so a failed save never causes duplicate alerts.
    seen.add(addr); handles.add(handle); st.count++; delete st.tries[addr];
    save();
    const ok = await tg(lines.join("\n"));
    if (!ok) {
      seen.delete(addr); handles.delete(handle); st.count--;
      break;
    }
    sent++;
  }

  save();
  console.log(JSON.stringify({ source: dexOk ? "dex" : "gecko", checked, sent, today: st.count }));
}

main().catch((e) => {
  console.log("Fatal:", String(e && e.message ? e.message : e).replace(HELIUS_KEY, "***").slice(0, 150));
  try { save(); } catch {}
});
