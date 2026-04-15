/**
 * server.js — 持股追蹤代理後端
 * 在伺服器端抓取 stooq.com 股價（無 CORS 限制），回傳給前端
 * Port: 8000
 */
const express = require('express');
const https   = require('https');

const app = express();

// 允許前端跨域呼叫
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// 通用 HTTPS GET，回傳純文字
function httpsGetText(url) {
  return new Promise((resolve, reject) => {
    https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        'Accept': 'text/csv,text/plain,*/*',
      }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return httpsGetText(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}

// stooq.com CSV 格式：Symbol,Date,Open,High,Low,Close,Volume（或簡化版）
// 用 f=sd2c 取得：Symbol, Date, Close
async function fetchStooqPrice(stooqSymbol) {
  const url = `https://stooq.com/q/l/?s=${encodeURIComponent(stooqSymbol)}&f=sd2c&h&e=csv`;
  const text = await httpsGetText(url);
  const lines = text.trim().split('\n');
  if (lines.length < 2) throw new Error(`No data for ${stooqSymbol}`);
  const cols = lines[1].split(',');
  if (cols.length < 3) throw new Error(`Invalid CSV for ${stooqSymbol}`);
  const price = parseFloat(cols[2]);
  if (isNaN(price)) throw new Error(`Invalid price: ${cols[2]}`);
  const date  = cols[1]?.trim() || '';
  return { price, date };
}

// Ticker → stooq symbol 對應
const STOOQ_SUFFIX = {
  default: '.us',  // 美股
};
function toStooqSymbol(ticker) {
  // 特殊 ticker
  if (ticker === 'USDTWD=X' || ticker === 'USDTWD') return 'usdtwd';
  return ticker.toLowerCase() + STOOQ_SUFFIX.default;
}

// ── GET /api/quotes?symbols=NVDA,GOOGL,... ──────────────
app.get('/api/quotes', async (req, res) => {
  const raw = (req.query.symbols || '').toString().trim();
  if (!raw) return res.status(400).json({ error: 'symbols 參數必填' });

  const symbols = raw.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);

  const results = await Promise.allSettled(
    symbols.map(sym => fetchStooqPrice(toStooqSymbol(sym)))
  );

  const quotes = {};
  const errors = {};
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      quotes[symbols[i]] = {
        symbol: symbols[i],
        price:  r.value.price,
        date:   r.value.date,
      };
    } else {
      errors[symbols[i]] = r.reason?.message ?? 'unknown';
    }
  });

  res.json({ quotes, errors, ts: Date.now() });
});

// ── GET /api/fx ─────────────────────────────────────────
app.get('/api/fx', async (req, res) => {
  try {
    const { price, date } = await fetchStooqPrice('usdtwd');
    res.json({ rate: price, date, pair: 'USD/TWD', ts: Date.now() });
  } catch (e) {
    // fallback: open.er-api.com
    try {
      const fxText = await new Promise((resolve, reject) => {
        https.get('https://open.er-api.com/v6/latest/USD', {
          headers: { 'User-Agent': 'Mozilla/5.0' }
        }, (r) => {
          let d = '';
          r.on('data', c => d += c);
          r.on('end', () => resolve(d));
        }).on('error', reject);
      });
      const fxData = JSON.parse(fxText);
      const rate = fxData?.rates?.TWD || 32.3;
      res.json({ rate, pair: 'USD/TWD', ts: Date.now() });
    } catch (e2) {
      res.json({ rate: 32.3, pair: 'USD/TWD', fallback: true, ts: Date.now() });
    }
  }
});

// ── GET /api/ma?symbols=NVDA,GOOGL — 季/半年/年線 ────────
function httpsGetJSON(url) {
  return new Promise((resolve, reject) => {
    https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        'Accept': 'application/json',
      }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location)
        return httpsGetJSON(res.headers.location).then(resolve).catch(reject);
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch(e) { reject(e); } });
    }).on('error', reject);
  });
}

async function fetchMA(symbol) {
  const hosts = ['query2', 'query1'];
  let lastErr;
  for (const host of hosts) {
    try {
      const url = `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=2y&interval=1d`;
      const data = await httpsGetJSON(url);
      const result = data?.chart?.result?.[0];
      if (!result) throw new Error(`No chart data`);
      const closes = (result.indicators?.quote?.[0]?.close || []).filter(c => c != null);
      if (closes.length < 60) throw new Error(`Not enough data (${closes.length} days)`);
      const avg = arr => arr.reduce((s, v) => s + v, 0) / arr.length;
      return {
        symbol,
        ma60:  parseFloat(avg(closes.slice(-60)).toFixed(2)),
        ma126: closes.length >= 126 ? parseFloat(avg(closes.slice(-126)).toFixed(2)) : null,
        ma252: closes.length >= 252 ? parseFloat(avg(closes.slice(-252)).toFixed(2)) : null,
        days:  closes.length,
      };
    } catch(e) { lastErr = e; }
  }
  throw lastErr;
}

app.get('/api/ma', async (req, res) => {
  const raw = (req.query.symbols || '').toString().trim();
  if (!raw) return res.status(400).json({ error: 'symbols 參數必填' });
  const symbols = raw.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  const results = await Promise.allSettled(symbols.map(fetchMA));
  const ma = {}, errors = {};
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') ma[symbols[i]] = r.value;
    else errors[symbols[i]] = r.reason?.message ?? 'unknown';
  });
  res.json({ ma, errors, ts: Date.now() });
});

// ── 健康檢查 ────────────────────────────────────────────
app.get('/api/health', (_req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 8000;
app.listen(PORT, '0.0.0.0', () => console.log(`[proxy] ready on :${PORT}`));
