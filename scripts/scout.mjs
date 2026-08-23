#!/usr/bin/env node
// scout — brzi pregled tokena sa dexscreener-a.
//   node scripts/scout.mjs <ticker|adresa|link>          -> detaljan izvestaj
//   node scripts/scout.mjs <cilj> <cilj> [...]           -> tabela poredjenja
// Bez API kljuca; koristi javni dexscreener API.

import { pathToFileURL } from "node:url";

const API = "https://api.dexscreener.com";
const TIMEOUT_MS = 15000;

async function api(path) {
  let res;
  try {
    res = await fetch(API + path, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    if (e.name === "TimeoutError") throw new Error("dexscreener ne odgovara (timeout)");
    throw new Error(`mreza: ${e.message}`);
  }
  if (res.status === 429) throw new Error("dexscreener rate limit — sacekaj minut");
  if (!res.ok) throw new Error(`dexscreener HTTP ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------- razresavanje cilja

const EVM_ADDR = /^0x[a-fA-F0-9]{40}$/;
const B58_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function classify(target) {
  const t = String(target).trim();
  if (/^https?:\/\//i.test(t)) return { kind: "url", value: t };
  if (EVM_ADDR.test(t) || B58_ADDR.test(t)) return { kind: "address", value: t };
  return { kind: "ticker", value: t.replace(/^\$/, "") };
}

// dexscreener.com/<chain>/<pairAddress> (uz eventualni ?query i /amm sufikse)
function parseDexUrl(url) {
  let path;
  try { path = new URL(url).pathname; } catch { return null; }
  const parts = path.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  return { chain: parts[0], pair: parts[parts.length - 1] };
}

async function candidates(target) {
  const { kind, value } = classify(target);

  if (kind === "url") {
    const parsed = parseDexUrl(value);
    if (parsed) {
      const { pairs } = await api(`/latest/dex/pairs/${parsed.chain}/${parsed.pair}`);
      if (pairs?.length) return pairs;
      // link mozda pokazuje na token, ne na pool
      const byToken = await api(`/latest/dex/tokens/${parsed.pair}`);
      if (byToken.pairs?.length) return byToken.pairs;
    }
    throw new Error(`link nije prepoznat: ${value}`);
  }

  if (kind === "address") {
    const byToken = await api(`/latest/dex/tokens/${value}`);
    if (byToken.pairs?.length) return byToken.pairs;
    // mozda je adresa pool-a, ne tokena
    const found = await api(`/latest/dex/search?q=${encodeURIComponent(value)}`);
    if (found.pairs?.length) return found.pairs;
    throw new Error(`nema pulova za adresu ${value}`);
  }

  const found = await api(`/latest/dex/search?q=${encodeURIComponent(value)}`);
  const all = found.pairs ?? [];
  if (!all.length) throw new Error(`nema rezultata za "${value}"`);
  // search vraca i delimicna poklapanja i quote-token pogotke — trazi tacan ticker
  const exact = all.filter((p) => p.baseToken?.symbol?.toLowerCase() === value.toLowerCase());
  return exact.length ? exact : all;
}

const liqOf = (p) => p.liquidity?.usd ?? 0;
const vol24Of = (p) => p.volume?.h24 ?? 0;

// najdublji pool je referentna cena; pri istoj likvidnosti presudjuje promet
function pickPair(pairs) {
  return [...pairs].sort((a, b) => liqOf(b) - liqOf(a) || vol24Of(b) - vol24Of(a))[0];
}

function ratio(t) {
  if (!t || !t.sells) return null;
  return t.buys / t.sells;
}

async function scout(target) {
  const pair = pickPair(await candidates(target));
  const addr = pair.baseToken?.address;

  // koliko jos pulova postoji za isti token (fragmentisana likvidnost = oprez)
  let siblings = 0;
  if (addr) {
    try {
      const { pairs } = await api(`/latest/dex/tokens/${addr}`);
      const own = (pairs ?? []).filter(
        (p) => p.baseToken?.address?.toLowerCase() === addr.toLowerCase(),
      );
      siblings = Math.max(0, own.length - 1);
    } catch {
      siblings = 0; // sporedna informacija, ne rusi izvestaj
    }
  }

  const mcap = pair.marketCap ?? pair.fdv ?? null;
  const liquidity = pair.liquidity?.usd ?? null;
  const volume = {
    m5: pair.volume?.m5 ?? null,
    h1: pair.volume?.h1 ?? null,
    h6: pair.volume?.h6 ?? null,
    h24: pair.volume?.h24 ?? null,
  };
  const txns = {
    h1: pair.txns?.h1 ?? null,
    h6: pair.txns?.h6 ?? null,
    h24: pair.txns?.h24 ?? null,
  };

  return {
    symbol: pair.baseToken?.symbol ?? "?",
    name: pair.baseToken?.name ?? "nepoznato",
    address: addr ?? null,
    chain: pair.chainId ?? "?",
    dex: pair.dexId ?? "?",
    url: pair.url ?? (addr ? `https://dexscreener.com/${pair.chainId}/${pair.pairAddress}` : ""),
    ageMs: pair.pairCreatedAt ? Date.now() - pair.pairCreatedAt : null,
    siblings,
    price: pair.priceUsd ? Number(pair.priceUsd) : null,
    mcap,
    fdv: pair.fdv ?? null,
    liquidity,
    liqRatio: mcap && liquidity ? liquidity / mcap : null,
    turnover: mcap && volume.h24 ? volume.h24 / mcap : null,
    change: {
      m5: pair.priceChange?.m5 ?? null,
      h1: pair.priceChange?.h1 ?? null,
      h6: pair.priceChange?.h6 ?? null,
      h24: pair.priceChange?.h24 ?? null,
    },
    volume,
    txns,
    ratios: { h1: ratio(txns.h1), h6: ratio(txns.h6), h24: ratio(txns.h24) },
    socials: pair.info?.socials ?? [],
    websites: pair.info?.websites ?? [],
  };
}

// ---------------------------------------------------------------- formatiranje

function money(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "n/a";
  const a = Math.abs(n);
  const s = n < 0 ? "-$" : "$";
  if (a >= 1e9) return `${s}${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${s}${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${s}${(a / 1e3).toFixed(1)}K`;
  return `${s}${a.toFixed(a < 10 ? 2 : 0)}`;
}

function age(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "n/a";
  const min = ms / 60000;
  if (min < 60) return `${Math.round(min)}min`;
  const h = min / 60;
  if (h < 24) return `${h < 10 ? h.toFixed(1) : Math.round(h)}h`;
  const d = h / 24;
  if (d < 365) return `${Math.round(d)}d`;
  return `${(d / 365).toFixed(1)}g`;
}

function sign(pct) {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return "n/a";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function format(s) {
  const L = [];
  L.push(`$${s.symbol} — ${s.name}`);
  L.push(`${s.chain} · ${s.dex} · star ${age(s.ageMs)}${s.siblings ? ` · ${s.siblings} ${s.siblings === 1 ? "drugi pool" : "drugih pulova"}` : ""}`);
  L.push("");
  L.push(`cena       ${s.price ? "$" + s.price.toPrecision(4) : "n/a"}`);
  L.push(`mcap       ${money(s.mcap)}${s.fdv && s.fdv !== s.mcap ? `   (fdv ${money(s.fdv)})` : ""}`);
  L.push(`likvidnost ${money(s.liquidity)}` +
    (s.liqRatio ? `   (${(s.liqRatio * 100).toFixed(0)}% mcap-a${s.liqRatio < 0.05 ? " — TANKO" : ""})` : ""));
  L.push("");
  L.push(`momentum   5m ${sign(s.change.m5)} · 1h ${sign(s.change.h1)} · 6h ${sign(s.change.h6)} · 24h ${sign(s.change.h24)}`);
  L.push(`volumen    5m ${money(s.volume.m5)} · 1h ${money(s.volume.h1)} · 6h ${money(s.volume.h6)} · 24h ${money(s.volume.h24)}`);
  if (s.turnover) {
    const read = s.turnover > 3 ? "ludilo" : s.turnover > 1 ? "vrlo visoko" : s.turnover > 0.3 ? "visoko" : "normalno";
    L.push(`turnover   ${(s.turnover * 100).toFixed(0)}% mcap-a za 24h — ${read}`);
  }
  const press = [];
  for (const w of ["h1", "h6", "h24"]) {
    const t = s.txns[w];
    if (t) press.push(`${w.slice(1)}h ${t.buys}/${t.sells}${s.ratios[w] ? ` (${s.ratios[w].toFixed(2)}:1)` : ""}`);
  }
  if (press.length) L.push(`kupovine/prodaje  ${press.join(" · ")}`);
  if (s.ratios.h1 && s.ratios.h24) {
    const d = s.ratios.h1 - s.ratios.h24;
    if (d > 0.15) L.push(`  → pritisak kupovine RASTE u poslednjih sat vremena`);
    else if (d < -0.15) L.push(`  → pritisak kupovine SLABI`);
  }
  if (s.volume.m5 && s.volume.h1) {
    const pace = (s.volume.m5 * 12) / s.volume.h1;
    if (pace < 0.4) L.push(`  → promet se GASI (tempo zadnjih 5min je ${Math.round(pace * 100)}% satnog)`);
    else if (pace > 2) L.push(`  → promet UBRZAVA (tempo zadnjih 5min je ${Math.round(pace * 100)}% satnog)`);
  }
  const links = [...s.socials.map((x) => `${x.type}: ${x.url}`), ...s.websites.map((x) => `web: ${x.url}`)];
  L.push("", links.length ? "linkovi    " + links.join("\n           ")
    : "linkovi    NEMA REGISTROVANIH na dexscreeneru — proveri X rucno, ne znaci da ih nema");
  L.push("", s.url);
  if (s.address) L.push(`CA: ${s.address}`);
  return L.join("\n");
}

async function compare(targets) {
  const rows = await Promise.all(targets.map(async (t) => {
    try { return { ok: true, data: await scout(t) }; }
    catch (e) { return { ok: false, target: t, error: e.message }; }
  }));
  const good = rows.filter((r) => r.ok).map((r) => r.data).sort((a, b) => (b.mcap ?? 0) - (a.mcap ?? 0));
  const L = ["TICKER".padEnd(12) + "MCAP".padEnd(10) + "LIQ".padEnd(10) + "24h".padEnd(9) +
    "VOL24h".padEnd(10) + "STAROST".padEnd(10) + "B/S", "-".repeat(70)];
  for (const s of good) {
    L.push(`$${s.symbol}`.padEnd(12) + money(s.mcap).padEnd(10) + money(s.liquidity).padEnd(10) +
      sign(s.change.h24).padEnd(9) + money(s.volume.h24).padEnd(10) + age(s.ageMs).padEnd(10) +
      (s.ratios.h24 ? s.ratios.h24.toFixed(2) : "n/a"));
  }
  for (const r of rows.filter((r) => !r.ok)) L.push(`${r.target}: ${r.error}`);
  return L.join("\n");
}

export { scout, format, compare, money, age, sign, classify, parseDexUrl, pickPair, ratio };

// ---------------------------------------------------------------- CLI

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.log("node scripts/scout.mjs <ticker|adresa|link>  ·  vise argumenata = tabela poredjenja");
    process.exit(0);
  }
  try {
    console.log(args.length > 1 ? await compare(args) : format(await scout(args[0])));
  } catch (e) {
    console.error("✗ " + e.message);
    process.exit(1);
  }
}
