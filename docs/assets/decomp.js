// 기간별 비중변화 분해 계산.
// streamlit_app.py 의 get_period_pp_decomp() 와 대시보드 집계 함수
// (make_top_change, make_effect_rank, summarize_by_fund, summarize_by_stock) 를 그대로 옮긴 것이다.
// 화면 코드와 분리해 두어 Node 에서도 같은 파일로 검산할 수 있다.

// numpy 의 round 와 같은 방식: 10^digits 를 곱해 짝수 반올림(rint)한 뒤 다시 나눈다.
export function npRound(x, digits) {
  const m = 10 ** digits;
  const y = x * m;
  let r = Math.round(y);
  if (r - y === 0.5 && r % 2 !== 0) r -= 1;
  return r / m;
}

// 스냅샷의 "f" 는 [펀드번호, 행수, 펀드번호, 행수, ...] 로 접혀 있다.
function eachRow(snap, fn) {
  let i = 0;
  for (let k = 0; k < snap.f.length; k += 2) {
    const f = snap.f[k];
    for (const stop = i + snap.f[k + 1]; i < stop; i++) fn(f, i);
  }
}

/**
 * 시작일 스냅샷과 종료일 스냅샷으로 종목별 비중변동을 가격효과 / 수량효과로 나눈다.
 * 반환 행: { f, s, fund, stock, weight(%), change(%p), priceEff(%p), qtyEff(%p) }
 * 두 날짜 모두에 보유한 (펀드, 종목) 만 나온다 (원본과 동일).
 */
export function decompose(start, end, meta) {
  const stride = meta.stocks.length + 1;
  const endIndex = new Map();
  eachRow(end, (f, i) => endIndex.set(f * stride + end.s[i], i));

  const rows = [];
  const perFund = new Map(); // 펀드번호 -> 시작비중 합계, 가격만 반영한 비중 합계
  eachRow(start, (f, i) => {
    const j = endIndex.get(f * stride + start.s[i]);
    if (j === undefined) return;
    const w0 = start.w[i];
    const numer = w0 * Math.exp(end.p[j] - start.p[i]); // 시작비중 x 가격배율
    let agg = perFund.get(f);
    if (!agg) perFund.set(f, (agg = { w0: 0, numer: 0 }));
    agg.w0 += w0;
    agg.numer += numer;
    rows.push({ f, s: start.s[i], w0, w1: end.w[j], numer });
  });

  return rows.map((r) => {
    const agg = perFund.get(r.f);
    // 현금·선물 등 제외된 비중은 가격 변화가 없는 것으로 본다 (배율 1)
    const excluded = Math.max(0, 1 - agg.w0);
    const priceOnly = r.numer / (agg.numer + excluded); // 가격만 반영한 가상 비중
    return {
      f: r.f,
      s: r.s,
      fund: meta.funds[r.f].name,
      stock: meta.stocks[r.s].name,
      weight: r.w1 * 100,
      change: (r.w1 - r.w0) * 100,
      priceEff: (priceOnly - r.w0) * 100,
      qtyEff: (r.w1 - priceOnly) * 100,
    };
  });
}

const VALUE_KEYS = ["weight", "change", "priceEff", "qtyEff"];

/** 원본과 같은 순서로 반올림(6자리 -> 4자리)하고 상품명 오름차순, 비중 내림차순으로 정렬한다. */
export function finalize(rows) {
  const out = rows.map((r) => {
    const c = { ...r };
    for (const k of VALUE_KEYS) c[k] = npRound(npRound(r[k], 6), 4);
    return c;
  });
  return out.sort((a, b) => (a.fund < b.fund ? -1 : a.fund > b.fund ? 1 : b.weight - a.weight));
}

// --- 합계: 원본(pandas)과 마지막 자리까지 같게 하려고 더하는 순서도 맞춘다 ---
// 강도(절대값 합 / 2)는 0.00005 단위 값이라 4자리 반올림의 경계에 자주 놓이고,
// 순위표는 동률이 흔해서, 부동소수점 오차 한 비트로도 표시값·순위가 달라질 수 있다.

// Series.sum() = numpy 의 pairwise 합 (8개 누산기, 128개 초과 시 반으로 나눔)
function pairwiseSum(a, lo = 0, n = a.length) {
  if (n < 8) {
    let res = 0;
    for (let i = lo; i < lo + n; i++) res += a[i];
    return res;
  }
  if (n <= 128) {
    const r = a.slice(lo, lo + 8);
    let i = 8;
    for (; i < n - (n % 8); i += 8) for (let k = 0; k < 8; k++) r[k] += a[lo + i + k];
    let res = (r[0] + r[1] + (r[2] + r[3])) + (r[4] + r[5] + (r[6] + r[7]));
    for (; i < n; i++) res += a[lo + i];
    return res;
  }
  let half = Math.floor(n / 2);
  half -= half % 8;
  return pairwiseSum(a, lo, half) + pairwiseSum(a, lo + half, n - half);
}

// groupby 의 sum / mean = Kahan 보정 합
function kahanSum(a) {
  let total = 0;
  let comp = 0;
  for (const v of a) {
    const y = v - comp;
    const t = total + y;
    comp = t - total - y;
    total = t;
  }
  return total;
}

/** 값 배열의 합 (pandas Series.sum 과 같은 순서로 더한다) */
export const seriesSum = (values) => pairwiseSum(values);

/** 절대값 합 / 2 (변동 강도) */
export function strength(rows, key) {
  return pairwiseSum(rows.map((r) => Math.abs(r[key]))) / 2;
}

function groupBy(rows, key) {
  const groups = new Map();
  for (const r of rows) {
    let g = groups.get(r[key]);
    if (!g) groups.set(r[key], (g = []));
    g.push(r);
  }
  // pandas groupby 와 같이 키 오름차순
  return [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

const sum = (rows, key) => kahanSum(rows.map((r) => r[key]));
const mean = (rows, key) => sum(rows, key) / rows.length;
const countUnique = (rows, key) => new Set(rows.map((r) => r[key])).size;

/** 종목명 기준 집계: 포함펀드수, 평균 비중, 비중변동·가격효과·수량효과 합계 */
export function aggregateByStock(rows) {
  return groupBy(rows, "stock").map(([stock, g]) => ({
    stock,
    funds: countUnique(g, "fund"),
    weight: mean(g, "weight"),
    change: sum(g, "change"),
    priceEff: sum(g, "priceEff"),
    qtyEff: sum(g, "qtyEff"),
  }));
}

/** key 기준 상위 n / 하위 n (동률이면 앞선 행 우선 = pandas nlargest/nsmallest) */
export function topBottom(stockAgg, key, n) {
  const up = [...stockAgg].sort((a, b) => b[key] - a[key]).slice(0, n);
  const down = [...stockAgg].sort((a, b) => a[key] - b[key]).slice(0, n);
  const seen = new Set();
  const combined = [];
  for (const r of [...up, ...down]) {
    if (seen.has(r.stock)) continue;
    seen.add(r.stock);
    combined.push(r);
  }
  return { up, down, combined };
}

const round4 = (obj) => {
  for (const k of Object.keys(obj)) if (typeof obj[k] === "number") obj[k] = npRound(obj[k], 4);
  return obj;
};

export function summarizeByFund(rows) {
  return groupBy(rows, "fund")
    .map(([fund, g]) =>
      round4({
        fund,
        stocks: countUnique(g, "stock"),
        avgWeight: mean(g, "weight"),
        changeSum: sum(g, "change"),
        priceSum: sum(g, "priceEff"),
        qtySum: sum(g, "qtyEff"),
        changeStrength: strength(g, "change"),
        priceStrength: strength(g, "priceEff"),
        qtyStrength: strength(g, "qtyEff"),
      })
    )
    .sort((a, b) => b.changeStrength - a.changeStrength);
}

export function summarizeByStock(rows) {
  return groupBy(rows, "stock")
    .map(([stock, g]) =>
      round4({
        stock,
        funds: countUnique(g, "fund"),
        avgWeight: mean(g, "weight"),
        avgChange: mean(g, "change"),
        avgPrice: mean(g, "priceEff"),
        avgQty: mean(g, "qtyEff"),
        changeSum: sum(g, "change"),
        priceSum: sum(g, "priceEff"),
        qtySum: sum(g, "qtyEff"),
      })
    )
    .sort((a, b) => b.avgWeight - a.avgWeight);
}
