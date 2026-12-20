// 15분마다 자동 실행: 공포탐욕지수 + 나스닥 선물 + 코스피 마감 + 알트코인지수 + 한·미·일 금리 + 코인 기사를 모아서 data.json 으로 저장합니다.
import { readFile, writeFile } from "node:fs/promises";

const FEEDS = [
  { name: "블록미디어", url: "https://www.blockmedia.co.kr/feed" },
  { name: "토큰포스트", url: "https://www.tokenpost.kr/rss" },
  { name: "코인데스크코리아", url: "https://www.coindeskkorea.com/rss/allArticle.xml" },
  { name: "Coingeek", url: "https://coingeek.com/feed/" },
];
const PER_FEED = 8;
const MAX_ITEMS = 30;

function decode(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
}
function tag(block, name) {
  const m = block.match(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">", "i"));
  return m ? decode(m[1]) : "";
}
export function parseFeed(xml, source) {
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>|<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  const out = [];
  for (const b of blocks) {
    const title = tag(b, "title");
    let link = tag(b, "link");
    if (!link) { const m = b.match(/<link[^>]*href=["']([^"']+)["']/i); link = m ? m[1] : ""; }
    const date = tag(b, "pubDate") || tag(b, "published") || tag(b, "updated") || tag(b, "dc:date");
    const ts = Date.parse(date);
    if (title && /^https?:\/\//.test(link) && !Number.isNaN(ts)) out.push({ title, link, source, ts });
  }
  return out.sort((a, b) => b.ts - a.ts).slice(0, PER_FEED);
}

async function get(url, extraHeaders = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Accept: "application/rss+xml, application/xml, text/xml, application/json, text/html, */*",
        ...extraHeaders,
      },
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.text();
  } finally { clearTimeout(t); }
}

async function fetchYahooQuote(symbol, label) {
  const raw = await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`);
  const j = JSON.parse(raw);
  const meta = j?.chart?.result?.[0]?.meta;
  const price = Number(meta?.regularMarketPrice);
  const prev = Number(meta?.chartPreviousClose ?? meta?.previousClose);
  if (!Number.isFinite(price)) throw new Error(`${label} 가격 값 없음`);
  const chg = Number.isFinite(prev) && prev > 0 ? +(((price - prev) / prev) * 100).toFixed(2) : 0;
  const tsSec = Number(meta?.regularMarketTime);
  const kst = Number.isFinite(tsSec) ? new Date((tsSec + 9 * 3600) * 1000) : null;
  const date = kst ? `${kst.getUTCMonth() + 1}/${kst.getUTCDate()} 마감` : "최근 마감";
  return { price: +price.toFixed(2), chg, date };
}

async function fetchNasdaq(fallback) {
  try {
    const q = await fetchYahooQuote("NQ=F", "나스닥 선물");
    const out = { price: q.price, chg: q.chg };
    console.log("OK   나스닥 선물", out.price, out.chg + "%");
    return out;
  } catch (e) {
    console.log("SKIP 나스닥 선물 -", e.message);
    return fallback ?? null;
  }
}

async function fetchKospi(fallback) {
  try {
    const q = await fetchYahooQuote("^KS11", "코스피");
    const out = { close: q.price, chg: q.chg, date: q.date };
    console.log("OK   코스피 마감", out.close, out.chg + "%", out.date);
    return out;
  } catch (e) {
    console.log("SKIP 코스피 마감 -", e.message);
    return fallback ?? null;
  }
}

async function fetchBisPolicyRate(countryCode) {
  const url = `https://stats.bis.org/api/v2/data/dataflow/BIS/WS_CBPOL/1.0/D.${countryCode}?lastNObservations=1&format=csv`;
  const csv = await get(url);
  const lines = csv.trim().split(/\r?\n/);
  const headers = lines[0].split(",");
  const periodIdx = headers.indexOf("TIME_PERIOD");
  const valIdx = headers.indexOf("OBS_VALUE");
  if (periodIdx === -1 || valIdx === -1 || lines.length < 2) {
    throw new Error(`BIS ${countryCode} 파싱 실패`);
  }
  const cols = lines[lines.length - 1].split(",");
  const date = cols[periodIdx];
  const val = Number(cols[valIdx]);
  if (!date || !Number.isFinite(val)) throw new Error(`BIS ${countryCode} 값 없음`);
  return { date, val };
}

async function fetchRates(fallback) {
  const baseFallback = fallback || {
    updatedAt: new Date().toISOString().slice(0, 10),
    us: { rate: "--", date: "연동 대기" },
    kr: { rate: "--", date: "연동 대기" },
    jp: { rate: "--", date: "연동 대기" },
  };

  const next = {
    updatedAt: new Date().toISOString().slice(0, 10),
    us: baseFallback.us,
    kr: baseFallback.kr,
    jp: baseFallback.jp,
  };

  try {
    const us = await fetchBisPolicyRate("US");
    const lower = Math.max(0, us.val - 0.25);
    next.us = {
      rate: `${lower.toFixed(2)}~${us.val.toFixed(2)}%`,
      date: `BIS ${us.date}`,
    };
    console.log("OK   미국 기준금리", next.us.rate);
  } catch (e) {
    console.log("SKIP 미국 기준금리 -", e.message);
  }

  try {
    const kr = await fetchBisPolicyRate("KR");
    next.kr = {
      rate: `${kr.val.toFixed(2)}%`,
      date: `BIS ${kr.date}`,
    };
    console.log("OK   한국 기준금리", next.kr.rate);
  } catch (e) {
    console.log("SKIP 한국 기준금리 -", e.message);
  }

  try {
    const jp = await fetchBisPolicyRate("JP");
    next.jp = {
      rate: `${jp.val.toFixed(2)}%`,
      date: `BIS ${jp.date}`,
    };
    console.log("OK   일본 기준금리", next.jp.rate);
  } catch (e) {
    console.log("SKIP 일본 기준금리 -", e.message);
  }

  return next;
}

async function fetchAltseason(fallback) {
  const sources = [
    "https://www.blockchaincenter.net/en/altcoin-season-index/",
    "https://www.coinglass.com/pro/i/alt-coin-index",
  ];
  for (const url of sources) {
    try {
      const
