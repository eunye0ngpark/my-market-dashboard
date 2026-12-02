"use strict";

// 腾讯公开行情适配器：仅返回真实报价和 K 线，不生成任何模拟价格。
window.MarketData = (() => {
  const INDEX_CODES = {
    "^GSPC": "usINX", "^IXIC": "usIXIC", "^NDX": "usNDX", "^DJI": "usDJI",
    "^RUT": "usRUT", "^VIX": "usVIX", "^HSI": "hkHSI", "^HSTECH": "hkHSTECH",
    "^HSCE": "hkHSCEI", "^SOX": "usSOX",
    "000001.SS": "sh000001", "000300.SS": "sh000300", "000905.SS": "sh000905",
    "000852.SS": "sh000852", "000688.SS": "sh000688", "399001.SZ": "sz399001",
    "399006.SZ": "sz399006", "399808.SZ": "sz399808", "399997.SZ": "sz399997",
    "399989.SZ": "sz399989", "399967.SZ": "sz399967", "399975.SZ": "sz399975",
    "399986.SZ": "sz399986", "399998.SZ": "sz399998", "399971.SZ": "sz399971"
  };

  function tencentCode(symbol) {
    if (INDEX_CODES[symbol]) return INDEX_CODES[symbol];
    if (/^\d{4,5}\.HK$/.test(symbol)) return `hk${String(Number(symbol.split(".")[0])).padStart(5, "0")}`;
    if (/^\d{6}\.SS$/.test(symbol)) return `sh${symbol.slice(0, 6)}`;
    if (/^\d{6}\.SZ$/.test(symbol)) return `sz${symbol.slice(0, 6)}`;
    if (/^\d{6}\.BJ$/.test(symbol)) return `bj${symbol.slice(0, 6)}`;
    if (/^[A-Z][A-Z0-9.-]*$/.test(symbol)) return `us${symbol}`;
    throw new Error(`暂不支持 ${symbol} 的腾讯行情代码`);
  }

  function loadScript(url, globalName, charset = "UTF-8", timeout = 10000) {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        script.remove();
      };
      const fail = message => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(message));
      };
      const timer = setTimeout(() => fail("腾讯行情请求超时"), timeout);
      script.charset = charset;
      script.src = url;
      script.onload = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(window[globalName]);
      };
      script.onerror = () => fail("腾讯行情脚本加载失败");
      document.head.appendChild(script);
    });
  }

  function variableName(prefix, code) {
    return `${prefix}_${code.replace(/\W/g, "_")}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  }

  async function fetchQuote(symbol) {
    const code = tencentCode(symbol);
    const raw = await loadScript(`https://qt.gtimg.cn/q=${encodeURIComponent(code)}&_=${Date.now()}`, `v_${code}`, "GBK");
    if (typeof raw !== "string" || !raw.includes("~")) throw new Error(`${symbol} 没有有效报价`);
    const fields = raw.split("~");
    const price = Number(fields[3]);
    const previousClose = Number(fields[4]);
    if (!Number.isFinite(price) || !Number.isFinite(previousClose) || previousClose <= 0) {
      throw new Error(`${symbol} 报价字段不完整`);
    }
    return { code, fields, price, previousClose };
  }

  function parseTime(value) {
    if (!value) return null;
    if (/^\d{14}$/.test(value)) {
      return Date.parse(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(8, 10)}:${value.slice(10, 12)}:${value.slice(12, 14)}+08:00`);
    }
    const parsed = Date.parse(value.replace(" ", "T"));
    return Number.isFinite(parsed) ? parsed : null;
  }

  async function fetchDailySeries(code) {
    const variable = variableName("kline", code);
    const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=${encodeURIComponent(`${code},day,,,320,qfq`)}&_var=${variable}&_=${Date.now()}`;
    const payload = await loadScript(url, variable);
    const container = payload?.data?.[code] || Object.values(payload?.data || {})[0];
    const rows = container?.day || container?.qfqday;
    if (!Array.isArray(rows) || rows.length < 2) throw new Error(`${code} 没有有效日 K 数据`);
    return rows.map(row => ({
      timestamp: Date.parse(`${row[0]}T00:00:00+08:00`),
      open: Number(row[1]),
      close: Number(row[2]),
      high: Number(row[3]),
      low: Number(row[4]),
      volume: Number(row[5])
    })).filter(point => Number.isFinite(point.close));
  }

  async function fetchMinuteSeries(code) {
    const variable = variableName("minute", code);
    const payload = await loadScript(`https://proxy.finance.qq.com/ifzqgtimg/appstock/app/minute/query?code=${encodeURIComponent(code)}&_var=${variable}&_=${Date.now()}`, variable);
    const container = payload?.data?.[code]?.data;
    const rows = container?.data;
    const date = container?.date;
    if (!Array.isArray(rows) || !date || rows.length < 2) return [];
    return rows.map(row => {
      const [time, close, volume] = String(row).trim().split(/\s+/);
      return {
        timestamp: Date.parse(`${date}T${time}:00+08:00`),
        close: Number(close),
        volume: Number(volume)
      };
    }).filter(point => Number.isFinite(point.close));
  }

  function normalize(symbol, known, quote, series) {
    const fields = quote.fields;
    const price = quote.price;
    const previousClose = quote.previousClose;
    const changePercent = Number(fields[32]);
    return {
      ...known,
      symbol,
      name: known.name || fields[1] || symbol,
      price,
      previousClose,
      change: price - previousClose,
      changePercent: Number.isFinite(changePercent) ? changePercent : (price - previousClose) / previousClose * 100,
      open: Number(fields[5]) || previousClose,
      high: Number(fields[33]) || price,
      low: Number(fields[34]) || price,
      volume: Number(fields[6]) || 0,
      currency: symbol.endsWith(".HK") ? "HKD" : /\.(SS|SZ|BJ)$/.test(symbol) ? "CNY" : "USD",
      marketTime: parseTime(fields[30]) || series[series.length - 1]?.timestamp || Date.now(),
      marketTimeText: fields[30] || "以日 K 日期为准",
      series,
      demo: false,
      source: "腾讯行情"
    };
  }

  async function fetchAsset(symbol, known = {}) {
    const quote = await fetchQuote(symbol);
    const klineCode = quote.code.startsWith("us") && fieldsValidUSCode(quote.fields[2]) ? `us${quote.fields[2]}` : quote.code;
    const series = await fetchDailySeries(klineCode);
    return { ...normalize(symbol, known, quote, series), tencentCode: klineCode };
  }

  function fieldsValidUSCode(code) {
    return typeof code === "string" && /^[A-Z0-9-]+(\.[A-Z]+)?$/i.test(code) && !code.startsWith(".");
  }

  async function fetchPeriodChart(symbol, known, period) {
    const asset = await fetchAsset(symbol, known);
    if (period === "1d") {
      try {
        const minute = await fetchMinuteSeries(asset.tencentCode);
        if (minute.length > 1) asset.series = minute;
        else asset.series = asset.series.slice(-2);
      } catch {
        asset.series = asset.series.slice(-2);
      }
      return asset;
    }
    const counts = { "3d": 3, "1w": 5, "1m": 22, "3m": 64, "6m": 126, "1y": 252 };
    asset.series = asset.series.slice(-(counts[period] || 64));
    return asset;
  }

  return { fetchAsset, fetchPeriodChart, tencentCode };
})();
