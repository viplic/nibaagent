import { describe, it, expect, afterEach, vi } from "vitest";
// scout.mjs is a standalone CLI script with no app dependencies; only its
// pure helpers and the fetch-driven pipeline are exercised here (network is mocked).
import { scout, format, compare, money, age, sign, classify, parseDexUrl, pickPair } from "../scripts/scout.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const SOL = "So11111111111111111111111111111111111111112";

function pair(over: Record<string, unknown> = {}) {
  return {
    chainId: "solana",
    dexId: "raydium",
    url: "https://dexscreener.com/solana/pool1",
    pairAddress: "pool1",
    baseToken: { address: SOL, name: "Test Token", symbol: "TEST" },
    quoteToken: { address: "quote", name: "USD Coin", symbol: "USDC" },
    priceUsd: "0.0123456",
    priceChange: { m5: 1.2, h1: -3.4, h6: 12, h24: 44.5 },
    volume: { m5: 5_000, h1: 60_000, h6: 300_000, h24: 900_000 },
    txns: { m5: { buys: 10, sells: 5 }, h1: { buys: 300, sells: 100 }, h6: { buys: 600, sells: 400 }, h24: { buys: 1000, sells: 1000 } },
    liquidity: { usd: 250_000 },
    fdv: 3_000_000,
    marketCap: 2_000_000,
    pairCreatedAt: Date.now() - 3 * DAY,
    info: { socials: [{ type: "twitter", url: "https://x.com/test" }], websites: [{ url: "https://test.xyz" }] },
    ...over,
  };
}

/** Route mocked responses by URL path fragment. */
function mockFetch(routes: Array<[RegExp, unknown]>) {
  const spy = vi.fn(async (url: string) => {
    for (const [re, body] of routes) {
      if (re.test(String(url))) {
        return { ok: true, status: 200, json: async () => body } as Response;
      }
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  });
  vi.stubGlobal("fetch", spy);
  return spy;
}

afterEach(() => vi.unstubAllGlobals());

describe("helpers", () => {
  it("money scales and degrades to n/a", () => {
    expect(money(null)).toBe("n/a");
    expect(money(NaN)).toBe("n/a");
    expect(money(4.2)).toBe("$4.20");
    expect(money(420)).toBe("$420");
    expect(money(12_345)).toBe("$12.3K");
    expect(money(2_500_000)).toBe("$2.50M");
    expect(money(3_100_000_000)).toBe("$3.10B");
    expect(money(-1500)).toBe("-$1.5K");
  });

  it("age reports the coarsest useful unit", () => {
    expect(age(null)).toBe("n/a");
    expect(age(-5)).toBe("n/a");
    expect(age(20 * MIN)).toBe("20min");
    expect(age(3 * HOUR)).toBe("3.0h");
    expect(age(20 * HOUR)).toBe("20h");
    expect(age(45 * DAY)).toBe("45d");
    expect(age(500 * DAY)).toBe("1.4g");
  });

  it("sign keeps the plus so momentum reads at a glance", () => {
    expect(sign(null)).toBe("n/a");
    expect(sign(0)).toBe("0.0%");
    expect(sign(12.34)).toBe("+12.3%");
    expect(sign(-7)).toBe("-7.0%");
  });
});

describe("target resolution", () => {
  it("classifies links, addresses and tickers", () => {
    expect(classify("https://dexscreener.com/solana/pool1").kind).toBe("url");
    expect(classify("0x" + "a".repeat(40)).kind).toBe("address");
    expect(classify(SOL).kind).toBe("address");
    expect(classify("$wif")).toEqual({ kind: "ticker", value: "wif" });
  });

  it("pulls chain and pair out of a dexscreener link", () => {
    expect(parseDexUrl("https://dexscreener.com/solana/pool1?maker=x")).toEqual({ chain: "solana", pair: "pool1" });
    expect(parseDexUrl("not a url")).toBeNull();
  });

  it("picks the deepest pool, breaking ties on 24h volume", () => {
    const thin = pair({ pairAddress: "thin", liquidity: { usd: 10_000 } });
    const deep = pair({ pairAddress: "deep", liquidity: { usd: 900_000 } });
    const tieA = pair({ pairAddress: "tieA", liquidity: { usd: 900_000 }, volume: { h24: 5 } });
    expect(pickPair([thin, deep, tieA]).pairAddress).toBe("deep");
    expect(pickPair([thin]).pairAddress).toBe("thin");
  });
});

describe("scout", () => {
  it("derives ratios, liquidity share and turnover from the chosen pool", async () => {
    mockFetch([
      [/\/search\?/, { pairs: [pair({ baseToken: { address: SOL, name: "Other", symbol: "NOPE" } }), pair()] }],
      [/\/tokens\//, { pairs: [pair(), pair({ pairAddress: "pool2" }), pair({ baseToken: { address: "zzz", symbol: "TEST" } })] }],
    ]);

    const s = await scout("TEST");
    expect(s.symbol).toBe("TEST");
    expect(s.price).toBeCloseTo(0.0123456);
    expect(s.liqRatio).toBeCloseTo(0.125);
    expect(s.turnover).toBeCloseTo(0.45);
    expect(s.ratios).toMatchObject({ h1: 3, h6: 1.5, h24: 1 });
    expect(s.siblings).toBe(1); // the third pool has a different base token
  });

  it("prefers an exact ticker match over partial search hits", async () => {
    mockFetch([
      [/\/search\?/, { pairs: [
        pair({ liquidity: { usd: 9_000_000 }, baseToken: { address: "x", name: "Test Wrapped", symbol: "TESTW" } }),
        pair({ liquidity: { usd: 1_000 } }),
      ] }],
      [/\/tokens\//, { pairs: [] }],
    ]);
    expect((await scout("TEST")).symbol).toBe("TEST");
  });

  it("falls back to the search endpoint when an address has no token pools", async () => {
    const calls = mockFetch([
      [/\/tokens\//, { pairs: [] }],
      [/\/search\?/, { pairs: [pair()] }],
    ]);
    expect((await scout(SOL)).symbol).toBe("TEST");
    expect(calls.mock.calls[0][0]).toContain("/latest/dex/tokens/");
  });

  it("resolves a dexscreener link through the pairs endpoint", async () => {
    mockFetch([
      [/\/pairs\/solana\/pool1/, { pairs: [pair()] }],
      [/\/tokens\//, { pairs: [pair()] }],
    ]);
    const s = await scout("https://dexscreener.com/solana/pool1");
    expect(s.chain).toBe("solana");
    expect(s.siblings).toBe(0);
  });

  it("survives a missing sibling lookup and empty market data", async () => {
    mockFetch([
      [/\/search\?/, { pairs: [pair({ marketCap: null, fdv: null, liquidity: null, volume: {}, txns: {}, priceChange: {}, pairCreatedAt: null, info: undefined })] }],
    ]);
    const s = await scout("TEST");
    expect(s.mcap).toBeNull();
    expect(s.turnover).toBeNull();
    expect(s.liqRatio).toBeNull();
    expect(s.socials).toEqual([]);
    expect(s.siblings).toBe(0);
  });

  it("reports a clear error when nothing matches", async () => {
    mockFetch([[/\/search\?/, { pairs: [] }]]);
    await expect(scout("GHOST")).rejects.toThrow(/nema rezultata/);
  });
});

describe("format", () => {
  it("renders the full report with the derived reads", async () => {
    mockFetch([
      [/\/search\?/, { pairs: [pair()] }],
      [/\/tokens\//, { pairs: [pair()] }],
    ]);
    const out = format(await scout("TEST"));
    expect(out).toContain("$TEST — Test Token");
    expect(out).toContain("solana · raydium · star 3d");
    expect(out).toContain("mcap       $2.00M   (fdv $3.00M)");
    expect(out).toContain("likvidnost $250.0K   (13% mcap-a)");
    expect(out).toContain("turnover   45% mcap-a za 24h — visoko");
    expect(out).toContain("1h 300/100 (3.00:1)");
    expect(out).toContain("pritisak kupovine RASTE");
    expect(out).toContain("twitter: https://x.com/test");
    expect(out).toContain(`CA: ${SOL}`);
  });

  it("flags thin liquidity, dying volume and missing links", async () => {
    mockFetch([
      [/\/search\?/, { pairs: [pair({
        liquidity: { usd: 20_000 },
        volume: { m5: 100, h1: 60_000, h24: 900_000 },
        txns: { h1: { buys: 50, sells: 100 }, h24: { buys: 1000, sells: 1000 } },
        info: {},
      })] }],
      [/\/tokens\//, { pairs: [] }],
    ]);
    const out = format(await scout("TEST"));
    expect(out).toContain("— TANKO");
    expect(out).toContain("promet se GASI");
    expect(out).toContain("pritisak kupovine SLABI");
    expect(out).toContain("NEMA REGISTROVANIH");
  });

  it("marks accelerating volume", async () => {
    mockFetch([
      [/\/search\?/, { pairs: [pair({ volume: { m5: 20_000, h1: 60_000, h24: 900_000 } })] }],
      [/\/tokens\//, { pairs: [] }],
    ]);
    expect(format(await scout("TEST"))).toContain("promet UBRZAVA");
  });
});

describe("compare", () => {
  it("sorts by mcap and lists failures below the table", async () => {
    mockFetch([
      [/q=BIG/, { pairs: [pair({ baseToken: { address: "b", name: "Big", symbol: "BIG" }, marketCap: 50_000_000 })] }],
      [/q=SMALL/, { pairs: [pair({ baseToken: { address: "s", name: "Small", symbol: "SMALL" }, marketCap: 100_000 })] }],
      [/q=GHOST/, { pairs: [] }],
      [/\/tokens\//, { pairs: [] }],
    ]);
    const table = await compare(["SMALL", "BIG", "GHOST"]);
    const lines = table.split("\n");
    expect(lines[0]).toContain("TICKER");
    expect(lines[2]).toContain("$BIG");
    expect(lines[3]).toContain("$SMALL");
    expect(table).toContain("GHOST: nema rezultata za \"GHOST\"");
  });
});
