#!/usr/bin/env python3
"""FunETF 수집기 + 정적 대시보드(docs/)용 데이터 빌더.

streamlit_app.py 의 load_etf_holdings() 와 같은 API, 같은 정제 규칙을 쓴다.
다른 점은 두 가지뿐이다.

  1. 증분 수집: (날짜, ETF) 단위 원본을 캐시에 쌓아 두고 없는 것만 새로 받는다.
  2. 결과를 pickle 대신 docs/data/ 아래 JSON 으로 내보낸다.
     기간 분해(가격효과/수량효과)는 브라우저가 이 JSON 으로 계산한다.

사용 예:
    python scripts/build_data.py                    # 20260101 ~ 오늘(KST)
    python scripts/build_data.py --start 20260601   # 수집 시작일 변경
"""

import argparse
import gzip
import json
import math
import os
import re
import sys
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests
from bs4 import BeautifulSoup

BASE_URL = "https://www.funetf.co.kr"
KST = timezone(timedelta(hours=9))
DEFAULT_START = "20260101"  # streamlit_app.py 의 DEFAULT_COLLECT_START_DATE 와 동일

# ETF 목록 API 키 -> 표시 컬럼명 (streamlit_app.py 와 동일)
ETF_INFO_COLUMNS = {
    "itemId": "표준코드",
    "sotCd": "상품코드",
    "itemNm": "상품명",
    "etfTypeCd": "ETF유형코드",
    "etfSTypeNm": "ETF유형",
    "investGrade": "위험등급",
    "feeTot": "총보수",
    "lstnDt": "상장일",
    "unyongCd": "운용사코드",
    "unyongNm": "운용사명",
    "bmIdx": "기초지수",
    "univCd": "대분류코드",
    "univCdNm": "대분류명",
    "univSCd": "소분류코드",
    "univSCdNm": "소분류명",
    "curp": "현재가",
    "nav": "운용규모",
    "avgRat": "3개월괴리율",
    "suikRt": "1일",
    "suikRt0": "0주",
    "suikRt1": "1개월",
    "suikRt3": "3개월",
    "suikRt6": "6개월",
    "suikRt99": "YTD",
    "suikRt12": "1년",
}

# 구성종목 API 에서 캐시에 남기는 키 (이 순서의 리스트로 저장)
HOLDING_KEYS = ["grpItmNo", "ticker", "citmNm", "evAmt", "evP", "curp", "icuStkc"]

# 현금 / 선물 제외 패턴 (streamlit_app.py 와 동일)
EXCLUDE_PATTERN = re.compile(
    "원화현금|현금|예수금|"
    "선물|F 20|F202|"
    "코스피200 F|KOSPI200 F|"
    "KRW CASH|CASH|"
    "코스닥150 F|KOSDAQ150 F",
    re.IGNORECASE,
)

NAN = float("nan")


def log(*args):
    print(*args, file=sys.stderr, flush=True)


# ------------------------------------------------------------
# 1. FunETF API
# ------------------------------------------------------------

class FunEtfClient:
    def __init__(self, base_url=BASE_URL, timeout=30, retries=3):
        self.base_url = base_url.rstrip("/")
        self.filter_page_url = self.base_url + "/product/etf/filter"
        self.etf_list_api_url = self.base_url + "/api/public/product/etf/filter/search"
        self.holding_api_url = self.base_url + "/api/public/product/view/etfpdf"
        self.timeout = timeout
        self.retries = retries
        self.headers = {
            "User-Agent": "Mozilla/5.0",
            "Referer": self.filter_page_url,
            "X-Requested-With": "XMLHttpRequest",
            "Accept": "application/json, text/javascript, */*; q=0.01",
        }
        self.csrf_token = ""
        self._cookies = None
        self._local = threading.local()

    def _session(self):
        # requests.Session 은 스레드 간 공유가 안전하지 않아 스레드마다 하나씩 둔다.
        session = getattr(self._local, "session", None)
        if session is None:
            session = requests.Session()
            if self._cookies is not None:
                session.cookies.update(self._cookies)
            self._local.session = session
        return session

    def _get(self, url, headers, params=None):
        last_error = None
        for attempt in range(self.retries):
            try:
                res = self._session().get(url, headers=headers, params=params, timeout=self.timeout)
                res.raise_for_status()
                return res
            except requests.RequestException as e:
                last_error = e
                if attempt < self.retries - 1:
                    time.sleep(1.5 * (attempt + 1))
        raise last_error

    def open(self):
        """필터 페이지에 접속해 세션 쿠키와 CSRF 토큰을 받는다."""
        res = self._get(self.filter_page_url, self.headers)
        csrf_tag = BeautifulSoup(res.text, "html.parser").find("input", {"name": "_csrf"})
        self.csrf_token = csrf_tag.get("value") if csrf_tag is not None else ""
        self._cookies = self._session().cookies.copy()

    def fetch_etf_list(self, ymd):
        """국내주식 + 액티브 ETF 목록 (기준일 ymd)."""
        params = {
            "gijunYmd": ymd,
            "page": 0,
            "size": 50,
            "_csrf": self.csrf_token,
            "schActiveDvsnM": "A",   # 액티브
            "schEtfTypeCdM": "11",   # 국내주식
            "prodType": "ETF",
            "schActiveDvsn": "A",
            "schEtfTypeCd": "11",
        }
        all_rows = []
        first_payload = None
        while True:
            data = self._get(self.etf_list_api_url, self.headers, params).json()
            if first_payload is None:
                first_payload = data
            if isinstance(data, dict):
                if "content" in data:
                    rows = data["content"]
                elif "data" in data:
                    rows = data["data"]
                elif "list" in data:
                    rows = data["list"]
                else:
                    rows = data
            else:
                rows = data
            if not rows:
                break
            all_rows.extend(rows)
            if len(rows) < params["size"]:
                break
            params["page"] += 1
        return all_rows, first_payload

    def fetch_holdings(self, item_id, ymd):
        """한 ETF 의 ymd 일자 구성종목. (행 dict 목록, 원본 응답) 을 돌려준다."""
        headers = dict(self.headers)
        headers["Referer"] = self.base_url + "/product/etf/view/" + item_id
        params = {"itemId": item_id, "etfPdfYmd": ymd}
        data = self._get(self.holding_api_url, headers, params).json()
        return extract_holding_rows(data), data


def extract_holding_rows(data):
    """응답 구조가 조금 달라도 행 목록을 꺼낸다 (streamlit_app.py 와 같은 순서)."""
    rows = None
    if isinstance(data, dict):
        for key in ["data", "list", "content", "result", "etfPdfList", "pdfList"]:
            if key in data:
                rows = data[key]
                break
        if rows is None:
            rows = next((v for v in data.values() if isinstance(v, list)), None)
    elif isinstance(data, list):
        rows = data

    if isinstance(rows, dict):
        rows = next((v for v in rows.values() if isinstance(v, list)), None)
    if not isinstance(rows, list):
        return []
    return [r for r in rows if isinstance(r, dict)]


# ------------------------------------------------------------
# 2. 날짜별 원본 캐시
# ------------------------------------------------------------

def raw_path(cache_dir, ymd):
    return Path(cache_dir) / "raw" / f"{ymd}.json.gz"


def load_raw(cache_dir, ymd):
    path = raw_path(cache_dir, ymd)
    if not path.exists():
        return {}
    try:
        with gzip.open(path, "rt", encoding="utf-8") as f:
            return json.load(f)["funds"]
    except (OSError, ValueError, KeyError):
        log(f"캐시 파일이 손상되어 다시 받습니다: {path}")
        return {}


def save_raw(cache_dir, ymd, funds):
    path = raw_path(cache_dir, ymd)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    with gzip.open(tmp, "wt", encoding="utf-8") as f:
        json.dump({"date": ymd, "funds": funds}, f, ensure_ascii=False, separators=(",", ":"))
    tmp.replace(path)


def date_range(start, end):
    cur = datetime.strptime(start, "%Y%m%d")
    last = datetime.strptime(end, "%Y%m%d")
    out = []
    while cur <= last:
        out.append(cur.strftime("%Y%m%d"))
        cur += timedelta(days=1)
    return out


def collect(client, item_ids, dates, cache_dir, refetch_from, workers, deadline, diag):
    """캐시에 없는 (날짜, ETF) 만 받아 캐시에 저장한다. 최신 날짜부터 처리한다."""
    stats = {"requested": 0, "failed": 0, "stopped_early": False, "failed_samples": []}

    def fetch_one(item_id, ymd):
        try:
            rows, payload = client.fetch_holdings(item_id, ymd)
            return item_id, rows, payload, None
        except Exception as e:  # 실패한 건은 캐시에 남기지 않고 다음 실행 때 다시 받는다
            return item_id, None, None, e

    dead_dates = 0  # 요청이 전부 실패한 날짜가 연속으로 몇 번 나왔는지
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for n, ymd in enumerate(reversed(dates)):
            if dead_dates >= 3:
                stats["stopped_early"] = True
                log("요청이 계속 실패해 수집을 멈춥니다. 받은 데이터까지만 사용합니다.")
                break
            if deadline and time.time() > deadline:
                stats["stopped_early"] = True
                log("시간 예산을 다 써서 수집을 멈춥니다. 남은 날짜는 다음 실행 때 이어서 받습니다.")
                break

            cached = load_raw(cache_dir, ymd)
            force = ymd >= refetch_from  # 최근 날짜는 늦게 공시될 수 있어 매번 다시 받는다
            todo = [i for i in item_ids if force or i not in cached]
            if not todo:
                continue

            ok = 0
            for item_id, rows, payload, error in pool.map(lambda i: fetch_one(i, ymd), todo):
                stats["requested"] += 1
                if error is not None:
                    stats["failed"] += 1
                    if len(stats["failed_samples"]) < 5:
                        stats["failed_samples"].append(f"{ymd} {item_id}: {error!r}"[:200])
                    continue
                ok += 1
                cached[item_id] = [[r.get(k) for k in HOLDING_KEYS] for r in rows]
                if diag is not None and rows and "holding_sample" not in diag:
                    diag["holding_sample"] = {
                        "item_id": item_id,
                        "date": ymd,
                        "payload_type": type(payload).__name__,
                        "payload_keys": sorted(payload)[:20] if isinstance(payload, dict) else None,
                        "row_keys": sorted(rows[0]),
                        "rows": rows[:3],
                    }

            if n == 0 and ok == 0:
                raise SystemExit(
                    f"FunETF 구성종목 API 요청이 모두 실패했습니다 ({ymd}, {len(todo)}건). "
                    f"예: {stats['failed_samples'][:2]}"
                )
            dead_dates = dead_dates + 1 if ok == 0 else 0
            save_raw(cache_dir, ymd, cached)
            log(f"{ymd}: {ok}/{len(todo)}건 수집")

    return stats


# ------------------------------------------------------------
# 3. 정제 + 일자별 로그 변화율 누적 (make_log_base 와 같은 규칙)
# ------------------------------------------------------------

def to_float(value):
    """'1,234.5' / '12.3%' / None / '' 등을 float 로. 못 읽으면 NaN."""
    if value is None:
        return NAN
    if isinstance(value, bool):
        return NAN
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).replace(",", "").replace("%", "")
    if text in ("", "nan", "None", "NaN"):
        return NAN
    try:
        return float(text)
    except ValueError:
        return NAN


def valid_stock_code(ticker):
    """streamlit_app.py 에서 실제로 분석에 남는 종목코드 조건.

    원본은 종목코드를 zfill(6) 로 정규화한 표를 원본 표에 다시 merge 하므로,
    정규화 전후가 같은(=6자리 이상 문자열) 종목만 비중이 붙어 분석에 남는다.
    """
    if not isinstance(ticker, str):
        return False
    return len(ticker) >= 6 and ".0" not in ticker


def safe_div(a, b):
    try:
        return a / b
    except ZeroDivisionError:
        return NAN


def log_ratio(now, prev):
    if now > 0 and prev > 0 and math.isfinite(now) and math.isfinite(prev):
        return math.log(now / prev)
    return NAN


def clean_fund_day(rows, counts):
    """한 ETF·한 날짜의 원본 행 -> {종목코드: [종목명, 비중(소수), 가격, 수량]}."""
    parsed = []
    value_sum = 0.0
    for row in rows:
        _grp, ticker, name, ev_amt, ev_p, curp, qty = row
        name = str(name).strip()
        if EXCLUDE_PATTERN.search(name):
            counts["excluded_cash_futures"] += 1
            continue
        value = to_float(ev_amt)
        if not math.isnan(value):
            value_sum += value
        parsed.append((ticker, name, value, to_float(ev_p), to_float(curp), to_float(qty)))

    out = {}
    for ticker, name, value, weight_pct, price, qty in parsed:
        if not valid_stock_code(ticker):
            counts["dropped_invalid_code"] += 1
            if len(counts.samples) < 8 and (ticker, name) not in counts.samples:
                counts.samples.append((ticker, name))
            continue
        code = ticker.strip()

        # 가격: 종가가 없거나 0 이하이면 평가금액 / 수량으로 대체
        if math.isnan(price) or price <= 0:
            price = safe_div(value, qty)
        # 비중: 원자료가 % 단위. 비어 있으면 평가금액 기준으로 계산
        weight = weight_pct / 100
        if math.isnan(weight):
            weight = safe_div(value, value_sum)

        if code in out:
            # 같은 ETF·날짜에 같은 종목코드가 두 번 나오면 합친다 (원본에는 없는 방어 처리)
            counts["merged_duplicate_code"] += 1
            prev = out[code]
            prev[1] += weight
            prev[3] += qty
            continue
        out[code] = [name, weight, price, qty]
    return out


class Counts(Counter):
    def __init__(self):
        super().__init__()
        self.samples = []


def build_dataset(funds, dates, cache_dir):
    """캐시된 원본 -> 날짜별 스냅샷.

    스냅샷 한 행 = (ETF, 종목, 비중, 누적 ln가격변화, 누적 ln수량변화).
    기간 [시작일, 종료일] 의 ln 변화 합계는 누적값의 차이로 구한다.
    (원본의 "시작일 초과 ~ 종료일 이하 ln 변화 합산" 과 같은 값)
    """
    counts = Counts()
    item_ids = {f["item_id"] for f in funds}

    # series[(item_id, code)] = [(ymd, 종목명, 비중, 가격, 수량), ...] 날짜 오름차순
    series = {}
    rows_per_date = {}
    for ymd in dates:
        raw = load_raw(cache_dir, ymd)
        n = 0
        for item_id, rows in raw.items():
            if item_id not in item_ids or not rows:
                continue
            for code, (name, weight, price, qty) in clean_fund_day(rows, counts).items():
                series.setdefault((item_id, code), []).append((ymd, name, weight, price, qty))
                n += 1
        rows_per_date[ymd] = n

    stock_names = {}   # 종목코드 -> (가장 최근 날짜, 종목명)
    snapshots = {}     # ymd -> {item_id: [(code, weight, cum_ln_price, cum_ln_qty), ...]}
    for (item_id, code), points in series.items():
        cum_price = cum_qty = 0.0
        prev_price = prev_qty = NAN
        for ymd, name, weight, price, qty in points:
            ln_price = log_ratio(price, prev_price)
            ln_qty = log_ratio(qty, prev_qty)
            prev_price, prev_qty = price, qty
            if math.isnan(weight) or math.isinf(weight):
                counts["dropped_no_weight"] += 1
                continue
            if not math.isnan(ln_price):
                cum_price += ln_price
            if not math.isnan(ln_qty):
                cum_qty += ln_qty
            snapshots.setdefault(ymd, {}).setdefault(item_id, []).append(
                (code, weight, cum_price, cum_qty)
            )
            if code not in stock_names or stock_names[code][0] <= ymd:
                stock_names[code] = (ymd, name)

    return snapshots, stock_names, rows_per_date, counts


# ------------------------------------------------------------
# 4. docs/data 출력
# ------------------------------------------------------------

def write_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def write_site_data(out_dir, etf_rows, funds, snapshots, stock_names, build_id, meta_extra):
    out_dir = Path(out_dir)
    snap_dir = out_dir / "snap"
    snap_dir.mkdir(parents=True, exist_ok=True)

    stock_codes = sorted(stock_names)
    stock_index = {code: i for i, code in enumerate(stock_codes)}
    fund_index = {f["item_id"]: i for i, f in enumerate(funds)}

    dates = sorted(snapshots)
    for ymd in dates:
        f_runs, s, w, p, q = [], [], [], [], []
        for item_id in sorted(snapshots[ymd], key=fund_index.get):
            rows = sorted(snapshots[ymd][item_id])
            f_runs += [fund_index[item_id], len(rows)]
            for code, weight, cum_price, cum_qty in rows:
                s.append(stock_index[code])
                w.append(round(weight, 12))
                p.append(round(cum_price, 12))
                q.append(round(cum_qty, 12))
        # "b" = 빌드 ID. 누적값은 같은 빌드의 스냅샷끼리만 빼야 하므로 페이지가 meta 와 대조한다.
        write_json(snap_dir / f"{ymd}.json", {"d": ymd, "b": build_id, "f": f_runs, "s": s, "w": w, "p": p, "q": q})

    # 예전 실행에서 남은, 이번 기간에 없는 스냅샷은 지운다
    for old in snap_dir.glob("*.json"):
        if old.stem not in snapshots:
            old.unlink()

    info_columns = ["기준일자"] + list(ETF_INFO_COLUMNS.values()) + ["ETF링크"]
    with_data = {item_id for by_fund in snapshots.values() for item_id in by_fund}
    meta = {
        "generated_at": build_id,
        "dates": dates,
        "funds": [{"code": f["code"], "name": f["name"], "data": f["item_id"] in with_data} for f in funds],
        "stocks": [{"code": c, "name": stock_names[c][1]} for c in stock_codes],
        "etf_info": {"columns": info_columns, "rows": [[r.get(c) for c in info_columns] for r in etf_rows]},
    }
    meta.update(meta_extra)
    write_json(out_dir / "meta.json", meta)
    return meta


def json_safe(value):
    """NaN/Infinity 는 JSON 에 못 쓰므로 None 으로 바꾼다."""
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def make_etf_rows(list_rows, list_ymd):
    """ETF 목록 응답 -> ETF 정보 행 (컬럼명 변경 + 상세 링크), 표준코드 기준 중복 제거."""
    etf_rows, funds, seen = [], [], set()
    for row in list_rows:
        item_id = row.get("itemId")
        if not item_id or item_id in seen:
            continue
        seen.add(item_id)
        info = {"기준일자": list_ymd}
        for key, col in ETF_INFO_COLUMNS.items():
            info[col] = json_safe(row.get(key))
        info["ETF링크"] = BASE_URL + "/product/etf/view/" + str(item_id)
        etf_rows.append(info)
        funds.append({
            "item_id": str(item_id),
            "code": str(row.get("sotCd")).strip(),
            "name": str(row.get("itemNm")).strip(),
        })
    return etf_rows, funds


# ------------------------------------------------------------
# 5. 실행
# ------------------------------------------------------------

def emit_notice(title, payload):
    """GitHub Actions 실행 화면에 진단 정보를 남긴다."""
    text = json.dumps(payload, ensure_ascii=False, default=str)
    if os.environ.get("GITHUB_ACTIONS") == "true":
        text = text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
        print(f"::notice title={title}::{text[:6000]}", flush=True)
    else:
        log(f"[{title}] {text[:6000]}")


def describe_refusal(error):
    """거부된 응답이 무엇이었는지(상태 코드, 주요 헤더, 본문 앞부분) 정리한다. 추가 요청은 보내지 않는다."""
    res = getattr(error, "response", None)
    if res is None:
        return {"error": repr(error)[:300]}
    keep = ("server", "via", "content-type", "content-length", "location", "x-cache")
    return {
        "status": res.status_code,
        "url": res.url,
        "response_headers": {k.lower(): v[:120] for k, v in res.headers.items() if k.lower() in keep},
        "body": re.sub(r"\s+", " ", res.text)[:400],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    today = datetime.now(KST).strftime("%Y%m%d")
    parser.add_argument("--start", default=DEFAULT_START, help="수집 시작일 YYYYMMDD")
    parser.add_argument("--end", default=today, help="수집 종료일 YYYYMMDD (기본: 오늘, KST)")
    parser.add_argument("--out", default="docs/data", help="대시보드 데이터 출력 폴더")
    parser.add_argument("--cache-dir", default=".cache/funetf", help="원본 캐시 폴더")
    parser.add_argument("--workers", type=int, default=6, help="동시 요청 수")
    parser.add_argument("--refetch-days", type=int, default=7, help="최근 며칠은 캐시가 있어도 다시 받는다")
    parser.add_argument("--time-budget-min", type=float, default=0, help="수집에 쓸 최대 시간(분). 0 이면 제한 없음")
    parser.add_argument("--base-url", default=BASE_URL, help=argparse.SUPPRESS)
    parser.add_argument("--diagnose", action="store_true", help="응답 구조 진단 정보를 출력")
    args = parser.parse_args()

    start = args.start.strip().replace("-", "")
    end = args.end.strip().replace("-", "")
    try:
        if datetime.strptime(start, "%Y%m%d") > datetime.strptime(end, "%Y%m%d"):
            raise SystemExit("수집 시작일은 수집 종료일보다 이전이어야 합니다.")
    except ValueError:
        raise SystemExit("수집 시작일과 종료일은 YYYYMMDD 형식으로 입력하세요. 예: 20260501")

    dates = date_range(start, end)
    diag = {} if args.diagnose else None
    started = time.time()
    deadline = started + args.time_budget_min * 60 if args.time_budget_min > 0 else None

    client = FunEtfClient(args.base_url)
    try:
        client.open()
    except requests.RequestException as e:
        if args.diagnose:
            emit_notice("funetf-refused", describe_refusal(e))
        raise SystemExit(f"FunETF 에 접속하지 못했습니다: {e!r}")

    # ETF 목록: 종료일 기준. 당일 목록이 아직 비어 있으면 하루씩 거슬러 올라간다.
    list_rows, list_ymd, list_payload = [], end, None
    for back in range(8):
        list_ymd = (datetime.strptime(end, "%Y%m%d") - timedelta(days=back)).strftime("%Y%m%d")
        list_rows, list_payload = client.fetch_etf_list(list_ymd)
        if list_rows:
            break
    if not list_rows:
        raise SystemExit("FunETF 에서 ETF 목록을 받지 못했습니다.")
    etf_rows, funds = make_etf_rows(list_rows, list_ymd)
    log(f"ETF {len(funds)}개 (목록 기준일 {list_ymd}), 수집 기간 {start} ~ {end} ({len(dates)}일)")

    refetch_from = (datetime.strptime(end, "%Y%m%d") - timedelta(days=args.refetch_days - 1)).strftime("%Y%m%d")
    stats = collect(
        client, [f["item_id"] for f in funds], dates, args.cache_dir,
        refetch_from, args.workers, deadline, diag,
    )

    snapshots, stock_names, rows_per_date, counts = build_dataset(funds, dates, args.cache_dir)
    if not snapshots:
        raise SystemExit("분석 가능한 데이터가 없습니다. (모든 날짜의 구성종목이 비어 있음)")

    # 아직 캐시에 없는 (날짜, ETF) 수: 실패했거나 시간 예산 때문에 못 받은 요청
    missing = 0
    if stats["failed"] or stats["stopped_early"]:
        for ymd in dates:
            cached = load_raw(args.cache_dir, ymd)
            missing += sum(1 for f in funds if f["item_id"] not in cached)

    build_id = datetime.now(KST).isoformat(timespec="seconds")
    meta = write_site_data(args.out, etf_rows, funds, snapshots, stock_names, build_id, {
        "source": "FunETF (www.funetf.co.kr) 국내주식 액티브 ETF 구성종목",
        "collect_start": start,
        "collect_end": end,
        "etf_list_date": list_ymd,
        "pending_requests": missing,
    })

    elapsed = time.time() - started
    log(
        f"완료: 날짜 {len(meta['dates'])}개, 종목 {len(meta['stocks'])}개, "
        f"요청 {stats['requested']}건(실패 {stats['failed']}건), {elapsed:.0f}초"
    )

    emit_notice("funetf-summary", {
        "etf": len(funds),
        "dates_with_data": len(meta["dates"]),
        "last_date": meta["dates"][-1],
        "requested": stats["requested"],
        "failed": stats["failed"],
        "pending": missing,
        "elapsed_sec": round(elapsed),
    })

    if diag is not None:
        first = list_rows[0]
        emit_notice("funetf-list", {
            "payload_type": type(list_payload).__name__,
            "payload_keys": sorted(list_payload)[:30] if isinstance(list_payload, dict) else None,
            "etf_count": len(funds),
            "list_date": list_ymd,
            "csrf_found": bool(client.csrf_token),
            "missing_columns": [k for k in ETF_INFO_COLUMNS if k not in first],
            "first_row": {k: first.get(k) for k in ETF_INFO_COLUMNS},
        })
        emit_notice("funetf-holding", diag.get("holding_sample"))
        emit_notice("funetf-stats", {
            "requests": stats,
            "elapsed_sec": round(elapsed, 1),
            "sec_per_request": round(elapsed / max(stats["requested"], 1), 3),
            "rows_per_date_last14": dict(sorted(rows_per_date.items())[-14:]),
            "dates_with_data": len(meta["dates"]),
            "stocks": len(meta["stocks"]),
            "row_counts": dict(counts),
            "invalid_code_samples": counts.samples,
        })

    if missing:
        log(f"아직 받지 못한 요청이 {missing}건 있습니다. 다음 실행 때 이어서 받습니다.")
    elif stats["failed"]:
        log(f"다시 받기에 실패한 {stats['failed']}건은 캐시에 있던 값을 그대로 썼습니다.")


if __name__ == "__main__":
    main()
