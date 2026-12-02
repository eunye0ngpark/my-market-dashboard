#!/usr/bin/env python3
"""Generate a real-market static snapshot using only public Tencent endpoints."""

import concurrent.futures
import datetime as dt
import json
import re
import time
import urllib.parse
import urllib.request
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
WEB_DIR = ROOT / "Web" if (ROOT / "Web" / "app.js").exists() else ROOT
OUTPUT = WEB_DIR / "data" / "market.json"
USER_AGENT = "MY-MARKET-Daily-Snapshot/1.0"

INDEX_CODES = {
    "^GSPC": "usINX", "^IXIC": "usIXIC", "^NDX": "usNDX", "^DJI": "usDJI",
    "^RUT": "usRUT", "^VIX": "usVIX", "^HSI": "hkHSI", "^HSTECH": "hkHSTECH",
    "^HSCE": "hkHSCEI", "^SOX": "usSOX", "000001.SS": "sh000001",
    "000300.SS": "sh000300", "000905.SS": "sh000905", "000852.SS": "sh000852",
    "000688.SS": "sh000688", "399001.SZ": "sz399001", "399006.SZ": "sz399006",
    "399808.SZ": "sz399808", "399997.SZ": "sz399997", "399989.SZ": "sz399989",
    "399967.SZ": "sz399967", "399975.SZ": "sz399975", "399986.SZ": "sz399986",
    "399998.SZ": "sz399998", "399971.SZ": "sz399971",
}


def tencent_code(symbol):
    if symbol in INDEX_CODES:
        return INDEX_CODES[symbol]
    if re.fullmatch(r"\d{4,5}\.HK", symbol):
        return "hk" + str(int(symbol.split(".")[0])).zfill(5)
    if re.fullmatch(r"\d{6}\.SS", symbol):
        return "sh" + symbol[:6]
    if re.fullmatch(r"\d{6}\.SZ", symbol):
        return "sz" + symbol[:6]
    if re.fullmatch(r"\d{6}\.BJ", symbol):
        return "bj" + symbol[:6]
    if re.fullmatch(r"[A-Z][A-Z0-9.-]*", symbol):
        return "us" + symbol
    raise ValueError("Unsupported symbol")


def get_text(url, encoding="utf-8"):
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=20) as response:
        return response.read().decode(encoding, "replace")


def number(fields, index, default=0):
    try:
        return float(fields[index])
    except (IndexError, ValueError, TypeError):
        return default


def market_time(fields, us_market):
    value = fields[30] if len(fields) > 30 else ""
    if not value:
        return None
    formats = ("%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S", "%Y%m%d%H%M%S")
    for format_string in formats:
        try:
            parsed = dt.datetime.strptime(value, format_string)
            zone = ZoneInfo("America/New_York") if us_market else ZoneInfo("Asia/Shanghai")
            return int(parsed.replace(tzinfo=zone).timestamp() * 1000)
        except ValueError:
            pass
    return None


def fetch_asset(symbol):
    code = tencent_code(symbol)
    separator = "&" if "?" in code else "?"
    quote_url = f"https://qt.gtimg.cn/q={urllib.parse.quote(code)}{separator}_={int(time.time() * 1000)}"
    raw = get_text(quote_url, "gb18030")
    match = re.search(r'="(.*)";', raw)
    fields = match.group(1).split("~") if match else []
    if len(fields) < 35:
        raise ValueError("Incomplete quote")
    price = number(fields, 3)
    previous_close = number(fields, 4)
    if price <= 0 or previous_close <= 0:
        raise ValueError("Invalid price")

    us_code = fields[2] if len(fields) > 2 else ""
    kline_code = "us" + us_code if code.startswith("us") and re.fullmatch(r"[A-Za-z0-9-]+(\.[A-Za-z]+)?", us_code) and not us_code.startswith(".") else code
    param = f"{kline_code},day,,,320,qfq"
    kline_url = "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?" + urllib.parse.urlencode({"param": param, "_var": "snapshot_kline"})
    payload_text = get_text(kline_url)
    payload = json.loads(payload_text[payload_text.find("{"):payload_text.rfind("}") + 1])
    container = payload.get("data", {}).get(kline_code) or next(iter(payload.get("data", {}).values()))
    rows = container.get("day") or container.get("qfqday") or []
    series = []
    for row in rows:
        try:
            series.append({
                "timestamp": int(dt.datetime.strptime(row[0], "%Y-%m-%d").replace(tzinfo=ZoneInfo("Asia/Shanghai")).timestamp() * 1000),
                "open": float(row[1]), "close": float(row[2]), "high": float(row[3]),
                "low": float(row[4]), "volume": float(row[5]),
            })
        except (ValueError, IndexError, TypeError):
            continue
    if len(series) < 2:
        raise ValueError("Insufficient daily K-line data")
    change_percent = number(fields, 32, (price - previous_close) / previous_close * 100)
    currency = "HKD" if symbol.endswith(".HK") else "CNY" if symbol.endswith((".SS", ".SZ", ".BJ")) else "USD"
    return symbol, {
        "symbol": symbol,
        "price": price,
        "previousClose": previous_close,
        "change": price - previous_close,
        "changePercent": change_percent,
        "open": number(fields, 5, previous_close),
        "high": number(fields, 33, price),
        "low": number(fields, 34, price),
        "volume": number(fields, 6),
        "currency": currency,
        "marketTime": market_time(fields, code.startswith("us")) or series[-1]["timestamp"],
        "marketTimeText": fields[30] if len(fields) > 30 and fields[30] else series[-1]["timestamp"],
        "series": series,
        "demo": False,
        "source": "腾讯行情",
        "tencentCode": kline_code,
    }


def configured_symbols():
    source = (WEB_DIR / "app.js").read_text()
    symbols = re.findall(r'makeSignal\("([^"]+)"', source)
    symbols += re.findall(r'\{ symbol: "([^"]+)"', source)
    return list(dict.fromkeys(symbols))


def main():
    symbols = configured_symbols()
    assets, failures = {}, {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as executor:
        jobs = {executor.submit(fetch_asset, symbol): symbol for symbol in symbols}
        for job in concurrent.futures.as_completed(jobs):
            symbol = jobs[job]
            try:
                key, asset = job.result()
                assets[key] = asset
            except Exception as error:
                failures[symbol] = str(error)
    if not assets:
        raise SystemExit("No real market data was downloaded; existing snapshot was not changed")
    snapshot = {
        "updatedAt": int(time.time() * 1000),
        "source": "腾讯行情",
        "assets": assets,
        "failures": failures,
    }
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")))
    print(f"Snapshot updated: {len(assets)}/{len(symbols)} assets, {len(failures)} failed")
    if "NVDA" in assets:
        nvda = assets["NVDA"]
        print(f"NVDA: {nvda['price']} {nvda['currency']}, previous close {nvda['previousClose']}, time {nvda['marketTimeText']}")
    if failures:
        print("Failed symbols:", ", ".join(failures))


if __name__ == "__main__":
    main()
