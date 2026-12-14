// ETF 구성종목 비중변화 대시보드 (정적 페이지 버전)
// 데이터: data/meta.json + data/snap/<날짜>.json  (scripts/build_data.py 가 만든다)
// 계산: decomp.js  (streamlit_app.py 의 계산을 그대로 옮긴 것)

import {
  decompose, finalize, strength, seriesSum,
  aggregateByStock, topBottom, summarizeByFund, summarizeByStock,
} from "./decomp.js";

// ------------------------------------------------------------
// 작은 도구
// ------------------------------------------------------------

const $ = (id) => document.getElementById(id);
const PROPS = new Set(["hidden", "disabled", "selected", "checked", "value", "open"]);

/** DOM 요소 만들기. 문자열 자식은 텍스트 노드로 들어가므로 외부 데이터(종목명 등)를 넣어도 안전하다. */
function h(tag, props, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "style") node.style.cssText = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (PROPS.has(k)) node[k] = v;
    else node.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) node.append(kid);
  return node;
}

function svgEl(tag, attrs, ...kids) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) node.setAttribute(k, v);
  node.append(...kids);
  return node;
}

const fmtDate = (ymd) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;

const formatters = new Map();
function num(v, digits = 4) {
  if (v == null || Number.isNaN(v)) return "";
  if (!formatters.has(digits)) {
    formatters.set(digits, new Intl.NumberFormat("ko-KR", { minimumFractionDigits: digits, maximumFractionDigits: digits }));
  }
  const m = 10 ** digits;
  return formatters.get(digits).format(Math.round(v * m) / m + 0); // "+ 0" 은 -0 을 0 으로
}
const signed = (v, digits = 4) => (Math.round(v * 10 ** digits) > 0 ? "+" : "") + num(v, digits);

function niceTicks(lo, hi, count = 5) {
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm < 1.5 ? 1 : norm < 3.5 ? 2 : norm < 7.5 ? 5 : 10) * mag;
  const ticks = [];
  for (let k = Math.ceil(lo / step - 1e-9); k * step <= hi + step * 1e-9; k++) ticks.push(k * step);
  return { ticks, digits: Math.min(4, Math.max(0, -Math.floor(Math.log10(step) + 1e-9))) };
}

function downloadCsv(filename, header, rows) {
  const esc = (v) => {
    if (v == null) return "";
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const text = "﻿" + [header, ...rows].map((r) => r.map(esc).join(",")).join("\n") + "\n";
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = h("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// 색: 역할별 CSS 변수. 증감의 크기는 "변동 없음" 회색에서 증가/감소 색으로 섞어 나타낸다.
const COLOR = { price: "var(--price)", qty: "var(--qty)", pos: "var(--pos)", neg: "var(--neg)", total: "var(--total)" };
const signColor = (v) => (v >= 0 ? COLOR.pos : COLOR.neg);
function divergeColor(v, max) {
  const t = Math.max(-1, Math.min(1, v / max));
  return `color-mix(in oklab, ${t >= 0 ? COLOR.pos : COLOR.neg} ${Math.round(Math.abs(t) * 100)}%, var(--mid))`;
}
function divergeMax(values) {
  const abs = values.map(Math.abs).sort((a, b) => a - b);
  return Math.max(abs[Math.floor((abs.length - 1) * 0.95)] || 0, 0.0001);
}

// ------------------------------------------------------------
// 툴팁
// ------------------------------------------------------------

const tooltip = h("div", { class: "tooltip", role: "tooltip", hidden: true });
document.body.append(tooltip);

function showTip(x, y, { title, sub, lines }) {
  // h() 가 빈 값과 배열을 정리해 주므로 한 번 감싼 뒤 자식만 옮긴다
  tooltip.replaceChildren(...h("div", null,
    h("div", { class: "tt-title" }, title),
    sub && h("div", { class: "tt-sub" }, sub),
    lines.map(([name, value, color]) =>
      h("div", { class: "tt-row" },
        color && h("span", { class: "tt-key", style: `background:${color}` }),
        h("span", { class: "tt-name" }, name),
        h("b", null, value)))).childNodes);
  tooltip.hidden = false;
  const box = tooltip.getBoundingClientRect();
  let left = x + 14;
  let top = y + 14;
  if (left + box.width > innerWidth - 8) left = x - box.width - 14;
  if (top + box.height > innerHeight - 8) top = y - box.height - 14;
  tooltip.style.left = `${Math.max(8, left)}px`;
  tooltip.style.top = `${Math.max(8, top)}px`;
}
const hideTip = () => { tooltip.hidden = true; };
addEventListener("scroll", hideTip, { passive: true, capture: true });

function attachTip(node, getTip) {
  const atPointer = (e) => showTip(e.clientX, e.clientY, getTip());
  node.addEventListener("pointermove", atPointer);
  node.addEventListener("pointerdown", atPointer);
  node.addEventListener("pointerleave", hideTip);
  node.addEventListener("focus", () => {
    const r = node.getBoundingClientRect();
    showTip(r.left + r.width / 2, r.top + r.height / 2, getTip());
  });
  node.addEventListener("blur", hideTip);
}

// ------------------------------------------------------------
// 차트 부품
// ------------------------------------------------------------

/** 가격효과·수량효과처럼 부호가 섞인 값을 0 기준으로 쌓는다 (양수는 오른쪽, 음수는 왼쪽). */
function stackSegs(parts) {
  let pos = 0;
  let neg = 0;
  const segs = [];
  for (const p of parts) {
    if (!p.value) continue;
    const from = p.value > 0 ? pos : neg;
    const seg = { from, to: from + p.value, color: p.color, round: false };
    if (p.value > 0) pos = seg.to; else neg = seg.to;
    segs.push(seg);
  }
  // 바깥쪽 끝만 둥글게
  const lastPos = segs.findLast((s) => s.to > s.from);
  const lastNeg = segs.findLast((s) => s.to < s.from);
  if (lastPos) lastPos.round = true;
  if (lastNeg) lastNeg.round = true;
  return segs;
}

/**
 * 가로 막대 차트.
 * rows: [{ label, segs: [{from, to, color, round}], valueText, tip, onClick }]
 */
function barChart({ rows, axisTitle }) {
  if (!rows.length) return h("p", { class: "hint" }, "표시할 데이터가 없습니다.");

  let lo = 0;
  let hi = 0;
  for (const r of rows) for (const s of r.segs) {
    lo = Math.min(lo, s.from, s.to);
    hi = Math.max(hi, s.from, s.to);
  }
  if (hi === lo) hi = lo + 1;
  const pad = (hi - lo) * 0.03;
  const d0 = lo < 0 ? lo - pad : 0;
  const d1 = hi > 0 ? hi + pad : 0;
  const x = (v) => ((v - d0) / (d1 - d0)) * 100;
  const { ticks, digits } = niceTicks(d0, d1);

  const body = h("div", { class: "bars-body" },
    h("div", { class: "bars-grid" }, ticks.map((t) => h("i", { class: t === 0 ? "zero" : null, style: `left:${x(t)}%` }))));

  for (const r of rows) {
    const track = h("div", { class: "bar-track" });
    for (const s of r.segs) {
      if (s.from === s.to) continue;
      const right = s.to > s.from;
      const a = x(Math.min(s.from, s.to));
      const b = x(Math.max(s.from, s.to));
      let style = `left:${a}%;width:${b - a}%;background-color:${s.color};`;
      if (s.round !== false) style += `border-radius:${right ? "0 4px 4px 0" : "4px 0 0 4px"};`;
      if (s.from !== 0) style += `border-${right ? "left" : "right"}:2px solid transparent;`; // 맞닿은 조각 사이 2px 틈
      track.append(h("i", { class: "seg", style }));
    }
    const row = h("div", { class: "bar-row" },
      h("div", { class: "bar-label", title: r.label }, r.label), track, h("div", { class: "bar-value" }, r.valueText));
    if (r.onClick) {
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      row.addEventListener("click", r.onClick);
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); r.onClick(); }
      });
    }
    attachTip(row, () => r.tip);
    body.append(row);
  }

  return h("div", { class: "bars" }, body,
    h("div", { class: "bars-axis" }, ticks.map((t) => h("span", { style: `left:${x(t)}%` }, num(t, digits)))),
    axisTitle && h("div", { class: "bars-axis-title" }, axisTitle));
}

const legend = (items) => h("div", { class: "legend" },
  items.map(([name, color]) => h("span", null, h("i", { class: "swatch", style: `background:${color}` }), name)));

const scaleLegend = (max, label) => h("div", { class: "scale-legend" },
  h("span", null, `${label} ${signed(-max, 2)} 이하`),
  h("i", { style: "background:linear-gradient(90deg, var(--neg), var(--mid), var(--pos))" }),
  h("span", null, `${signed(max, 2)} 이상`));

/** 가격효과 vs 수량효과 산점도. 점 크기 = 비중, 색 = 비중변동 */
function scatterChart(rows) {
  const wrap = h("div", { class: "scatter" });
  const H = 340;
  const M = { l: 48, r: 16, t: 14, b: 40 };
  const max = divergeMax(rows.map((r) => r.change));
  let width = 0;

  function draw() {
    const W = Math.max(280, Math.round(wrap.clientWidth));
    if (W === width) return;
    width = W;

    const extent = (key) => {
      let lo = 0;
      let hi = 0;
      for (const r of rows) { lo = Math.min(lo, r[key]); hi = Math.max(hi, r[key]); }
      const pad = (hi - lo || 1) * 0.06;
      return [lo - pad, hi + pad];
    };
    const [x0, x1] = extent("priceEff");
    const [y0, y1] = extent("qtyEff");
    const sx = (v) => M.l + ((v - x0) / (x1 - x0)) * (W - M.l - M.r);
    const sy = (v) => H - M.b - ((v - y0) / (y1 - y0)) * (H - M.t - M.b);
    const xt = niceTicks(x0, x1, W < 480 ? 4 : 6);
    const yt = niceTicks(y0, y1, 5);

    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": "가격효과와 수량효과 산점도" });
    for (const t of xt.ticks) {
      svg.append(
        svgEl("line", { class: t === 0 ? "zeroline" : "gridline", x1: sx(t), x2: sx(t), y1: M.t, y2: H - M.b }),
        svgEl("text", { x: sx(t), y: H - M.b + 15, "text-anchor": "middle" }, num(t, xt.digits)));
    }
    for (const t of yt.ticks) {
      svg.append(
        svgEl("line", { class: t === 0 ? "zeroline" : "gridline", x1: M.l, x2: W - M.r, y1: sy(t), y2: sy(t) }),
        svgEl("text", { x: M.l - 6, y: sy(t) + 4, "text-anchor": "end" }, num(t, yt.digits)));
    }
    svg.append(
      svgEl("text", { x: (M.l + W - M.r) / 2, y: H - 6, "text-anchor": "middle" }, "가격효과(%p)"),
      svgEl("text", { x: 4, y: 10 }, "수량효과(%p)"));

    // 비중변동 = 0 인 선 (가격효과 + 수량효과 = 0). 이 선 위쪽이 비중 증가
    const a = Math.max(x0, -y1);
    const b = Math.min(x1, -y0);
    if (a < b) {
      svg.append(
        svgEl("line", { class: "refline", x1: sx(a), y1: sy(-a), x2: sx(b), y2: sy(-b) }),
        svgEl("text", { x: sx(b) - 4, y: sy(-b) - 8, "text-anchor": "end" }, "비중변동 0"));
    }

    const points = rows
      .map((r) => ({ r, cx: sx(r.priceEff), cy: sy(r.qtyEff), rad: Math.min(12, 2 + Math.sqrt(Math.max(r.weight, 0.01)) * 1.5) }))
      .sort((p, q) => q.rad - p.rad); // 큰 점을 먼저 그려 작은 점이 가려지지 않게
    const layer = svgEl("g", null);
    for (const p of points) {
      layer.append(svgEl("circle", { class: "pt", cx: p.cx, cy: p.cy, r: p.rad, "fill-opacity": 0.82, style: `fill:${divergeColor(p.r.change, max)}` }));
    }
    const ring = svgEl("circle", { class: "hover", r: 0, visibility: "hidden" });
    svg.append(layer, ring);

    // 가장 가까운 점을 찾아 보여 준다 (점을 정확히 짚지 않아도 된다)
    const onMove = (e) => {
      const box = svg.getBoundingClientRect();
      const k = W / box.width;
      const px = (e.clientX - box.left) * k;
      const py = (e.clientY - box.top) * k;
      let best = null;
      let bestD = Infinity;
      for (const p of points) {
        const d = Math.hypot(p.cx - px, p.cy - py) - p.rad;
        if (d < bestD) { bestD = d; best = p; }
      }
      if (!best || bestD > 16) { ring.setAttribute("visibility", "hidden"); hideTip(); return; }
      ring.setAttribute("cx", best.cx);
      ring.setAttribute("cy", best.cy);
      ring.setAttribute("r", best.rad + 2);
      ring.setAttribute("visibility", "visible");
      showTip(e.clientX, e.clientY, rowTip(best.r, best.r.stock, best.r.fund));
    };
    svg.addEventListener("pointermove", onMove);
    svg.addEventListener("pointerdown", onMove);
    svg.addEventListener("pointerleave", () => { ring.setAttribute("visibility", "hidden"); hideTip(); });
    wrap.replaceChildren(svg);
  }

  new ResizeObserver(draw).observe(wrap);
  return { node: wrap, max };
}

// ------------------------------------------------------------
// 표
// ------------------------------------------------------------

/**
 * columns: [{ key, label, digits?, signed?, cell?(row) }]  digits 가 있으면 숫자 열
 * 헤더를 누르면 정렬, pageSize 가 있으면 쪽 나눔, search 가 있으면 검색창
 */
function dataTable({ columns, rows, pageSize = 0, search = null, sort = null, tools = [] }) {
  let sortKey = sort ? sort.key : null;
  let sortDir = sort ? sort.dir : 1;
  let page = 0;
  let query = "";

  const info = h("span");
  const prev = h("button", { class: "ghost-btn", type: "button" }, "이전");
  const next = h("button", { class: "ghost-btn", type: "button" }, "다음");
  const thead = h("thead");
  const tbody = h("tbody");

  function visibleRows() {
    let list = rows;
    if (query) {
      const q = query.toLowerCase();
      list = list.filter((r) => search.some((k) => String(r[k] ?? "").toLowerCase().includes(q)));
    }
    if (sortKey != null) {
      list = [...list].sort((a, b) => {
        const x = a[sortKey];
        const y = b[sortKey];
        if (x == null || y == null) return (x == null) - (y == null); // 빈 값은 항상 뒤로
        return (x < y ? -1 : x > y ? 1 : 0) * sortDir;
      });
    }
    return list;
  }

  function draw() {
    const list = visibleRows();
    const pages = pageSize ? Math.max(1, Math.ceil(list.length / pageSize)) : 1;
    page = Math.min(page, pages - 1);
    const shown = pageSize ? list.slice(page * pageSize, (page + 1) * pageSize) : list;

    thead.replaceChildren(h("tr", null, columns.map((c) => {
      const active = sortKey === c.key;
      const th = h("th", {
        class: `sortable${c.digits != null ? " num" : ""}`, scope: "col", tabindex: 0,
        "aria-sort": active ? (sortDir > 0 ? "ascending" : "descending") : null,
      }, c.label, h("span", { class: "arrow" }, active ? (sortDir > 0 ? "▲" : "▼") : ""));
      const toggle = () => {
        if (sortKey === c.key) sortDir = -sortDir;
        else { sortKey = c.key; sortDir = c.digits != null ? -1 : 1; }
        page = 0;
        draw();
      };
      th.addEventListener("click", toggle);
      th.addEventListener("keydown", (e) => { if (e.key === "Enter") toggle(); });
      return th;
    })));

    tbody.replaceChildren(...shown.map((r) => h("tr", null, columns.map((c) => {
      if (c.cell) return h("td", { class: c.digits != null ? "num" : null }, c.cell(r));
      const v = r[c.key];
      if (c.digits != null && typeof v === "number") return h("td", { class: "num" }, c.signed ? signed(v, c.digits) : num(v, c.digits));
      return h("td", null, v == null ? "" : String(v));
    }))));

    info.textContent = pageSize
      ? `${list.length ? num(page * pageSize + 1, 0) : 0}–${num(Math.min(list.length, (page + 1) * pageSize), 0)} / ${num(list.length, 0)}행`
      : `${num(list.length, 0)}행`;
    prev.disabled = page === 0;
    next.disabled = page >= pages - 1;
  }

  prev.addEventListener("click", () => { page -= 1; draw(); });
  next.addEventListener("click", () => { page += 1; draw(); });
  const searchBox = search && h("input", { type: "search", placeholder: "상품명·종목명 검색", "aria-label": "표 검색" });
  if (searchBox) searchBox.addEventListener("input", () => { query = searchBox.value.trim(); page = 0; draw(); });

  draw();
  return h("div", null,
    h("div", { class: "table-tools" }, searchBox, info, h("span", { class: "spacer" }), pageSize ? [prev, next] : null, tools),
    h("div", { class: "table-wrap" }, h("table", null, thead, tbody)));
}

// ------------------------------------------------------------
// 화면 조각
// ------------------------------------------------------------

function card({ title, sub, head, body, table }) {
  const content = h("div", null, head, body);
  const tools = h("div", { class: "card-tools" });
  if (table) {
    let showTable = false;
    const btn = h("button", { class: "ghost-btn", type: "button", "aria-pressed": "false" }, "표로 보기");
    btn.addEventListener("click", () => {
      showTable = !showTable;
      btn.textContent = showTable ? "차트로 보기" : "표로 보기";
      btn.setAttribute("aria-pressed", String(showTable));
      content.replaceChildren(...(showTable ? [table()] : [head, body].filter(Boolean)));
    });
    tools.append(btn);
  }
  return h("section", { class: "card" },
    h("div", { class: "card-head" }, h("div", null, h("h2", null, title), sub && h("p", null, sub)), tools),
    content);
}

const kpi = (label, value, unit) => h("div", { class: "kpi" },
  h("div", { class: "k-label" }, label),
  h("div", { class: "k-value" }, value, unit && h("span", { class: "k-unit" }, unit)));

const linkButton = (text, onClick) => h("button", { class: "link", type: "button", onclick: onClick }, text);
const stockLink = (name) => linkButton(name, () => openStock(name));
const fundLink = (name) => linkButton(name, () => openFund(name));

/** 한 (펀드, 종목) 행의 툴팁 */
function rowTip(r, title, sub) {
  return {
    title, sub,
    lines: [
      ["비중", `${num(r.weight, 3)}%`],
      ["비중변동", `${signed(r.change)}%p`, signColor(r.change)],
      ["가격효과", `${signed(r.priceEff)}%p`, COLOR.price],
      ["수량효과", `${signed(r.qtyEff)}%p`, COLOR.qty],
    ],
  };
}

/** 종목 집계 행의 툴팁 */
const aggTip = (r) => ({
  title: r.stock,
  sub: `포함 펀드 ${r.funds}개 · 평균 비중 ${num(r.weight, 3)}%`,
  lines: [
    ["비중변동 합계", `${signed(r.change)}%p`, signColor(r.change)],
    ["가격효과 합계", `${signed(r.priceEff)}%p`, COLOR.price],
    ["수량효과 합계", `${signed(r.qtyEff)}%p`, COLOR.qty],
  ],
});

const AGG_COLUMNS = [
  { key: "stock", label: "종목명", cell: (r) => stockLink(r.stock) },
  { key: "funds", label: "포함펀드수", digits: 0 },
  { key: "weight", label: "비중", digits: 3 },
  { key: "change", label: "비중변동", digits: 4, signed: true },
  { key: "priceEff", label: "가격효과", digits: 4, signed: true },
  { key: "qtyEff", label: "수량효과", digits: 4, signed: true },
];

const effectLegend = () => legend([["가격효과", COLOR.price], ["수량효과", COLOR.qty]]);
const signLegend = () => legend([["증가", COLOR.pos], ["감소", COLOR.neg]]);

/** 한 값(key)의 증감 막대: 0 을 기준으로 증가는 오른쪽, 감소는 왼쪽 */
function signedBars(list, key, axisTitle, { label = (r) => r.stock, tip = aggTip, onClick = (r) => openStock(r.stock) } = {}) {
  return barChart({
    axisTitle,
    rows: [...list].sort((a, b) => b[key] - a[key]).map((r) => ({
      label: label(r),
      segs: [{ from: 0, to: r[key], color: signColor(r[key]) }],
      valueText: signed(r[key]),
      tip: tip(r),
      onClick: onClick && (() => onClick(r)),
    })),
  });
}

/** 가격효과 + 수량효과를 쌓은 막대. 오른쪽 숫자는 둘의 합(= 비중변동) */
function effectBars(list, { label, tip, onClick }) {
  return barChart({
    axisTitle: "효과(%p)",
    rows: list.map((r) => ({
      label: label(r),
      segs: stackSegs([{ value: r.priceEff, color: COLOR.price }, { value: r.qtyEff, color: COLOR.qty }]),
      valueText: signed(r.change),
      tip: tip(r),
      onClick: onClick && (() => onClick(r)),
    })),
  });
}

/** 현재 비중 막대. 색은 비중변동(증가/감소)의 크기 */
function weightBars(list, { label, tip, onClick }) {
  const max = divergeMax(list.map((r) => r.change));
  return {
    head: scaleLegend(max, "비중변동(%p)"),
    body: barChart({
      axisTitle: "비중(%)",
      rows: list.map((r) => ({
        label: label(r),
        segs: [{ from: 0, to: r.weight, color: divergeColor(r.change, max) }],
        valueText: num(r.weight, 3),
        tip: tip(r),
        onClick: onClick && (() => onClick(r)),
      })),
    }),
  };
}

// ------------------------------------------------------------
// 상태
// ------------------------------------------------------------

const state = {
  meta: null,
  start: "",
  end: "",
  topN: 20,
  tab: "overview",
  rankBy: "priceEff",
  stock: "",
  fund: "",
  waterfall: "",
  model: null,
};
const snapCache = new Map();

async function loadSnapshot(ymd) {
  const key = `${state.meta.generated_at}|${ymd}`;
  if (!snapCache.has(key)) {
    const url = `data/snap/${ymd}.json?v=${encodeURIComponent(state.meta.generated_at)}`;
    snapCache.set(key, fetch(url).then((res) => {
      if (!res.ok) throw new Error(`${ymd} 데이터를 불러오지 못했습니다 (HTTP ${res.status}).`);
      return res.json();
    }).then((snap) => {
      // 누적값은 같은 빌드의 스냅샷끼리만 뺄 수 있다. 페이지를 연 뒤 데이터가 새로 배포됐으면 다시 열어야 한다.
      if (snap.b !== state.meta.generated_at) throw new Error("데이터가 새로 갱신되었습니다. 페이지를 새로고침해 주세요.");
      return snap;
    }));
  }
  return snapCache.get(key);
}

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const dates = state.meta.dates;
  if (dates.includes(p.get("s"))) state.start = p.get("s");
  if (dates.includes(p.get("e"))) state.end = p.get("e");
  const n = Number(p.get("n"));
  if (n >= 5 && n <= 50 && n % 5 === 0) state.topN = n;
  if (TABS.some(([id]) => id === p.get("t"))) state.tab = p.get("t");
  state.stock = p.get("stock") || "";
  state.fund = p.get("fund") || "";
}

function writeHash() {
  const p = new URLSearchParams({ s: state.start, e: state.end, n: state.topN, t: state.tab });
  if (state.stock) p.set("stock", state.stock);
  if (state.fund) p.set("fund", state.fund);
  history.replaceState(null, "", `#${p}`);
}

function showNotice(text) {
  $("notice").textContent = text;
  $("notice").hidden = !text;
}

// ------------------------------------------------------------
// 탭별 화면
// ------------------------------------------------------------

function renderOverview(panel) {
  const { rows, fundSummary, kpis } = state.model;

  const funds = fundSummary.slice(0, 20)
    .map((f) => ({ ...f, total: f.priceStrength + f.qtyStrength }))
    .sort((a, b) => b.total - a.total);
  const fundTip = (f) => ({
    title: f.fund,
    sub: `종목 ${f.stocks}개 · 비중변동 강도 ${num(f.changeStrength, 2)}%p`,
    lines: [["가격효과 강도", `${num(f.priceStrength)}%p`, COLOR.price], ["수량효과 강도", `${num(f.qtyStrength)}%p`, COLOR.qty]],
  });
  const fundCard = card({
    title: "펀드별 변동 강도",
    sub: "비중변동 강도 상위 20개 펀드 · 가격효과 강도 + 수량효과 강도(%p)",
    head: effectLegend(),
    body: barChart({
      axisTitle: "절대 강도(%p)",
      rows: funds.map((f) => ({
        label: f.fund,
        segs: stackSegs([{ value: f.priceStrength, color: COLOR.price }, { value: f.qtyStrength, color: COLOR.qty }]),
        valueText: num(f.total, 2),
        tip: fundTip(f),
        onClick: () => openFund(f.fund),
      })),
    }),
    table: () => dataTable({
      rows: funds,
      columns: [
        { key: "fund", label: "상품명", cell: (f) => fundLink(f.fund) },
        { key: "changeStrength", label: "비중변동강도", digits: 4 },
        { key: "priceStrength", label: "가격효과강도", digits: 4 },
        { key: "qtyStrength", label: "수량효과강도", digits: 4 },
      ],
    }),
  });

  const totalStrength = kpis.priceStrength + kpis.qtyStrength;
  const share = (v) => (totalStrength ? Math.round((v / totalStrength) * 100) : 0);
  const block = (v, color, name) => {
    const div = h("div", { style: `flex:${Math.max(v, 0)} 1 0;background:${color}`, tabindex: 0 }, share(v) >= 12 ? `${share(v)}%` : "");
    attachTip(div, () => ({ title: name, lines: [["강도", `${num(v, 2)}%p`], ["기여도", `${share(v)}%`]] }));
    return div;
  };
  const shareCard = card({
    title: "효과 기여도",
    sub: "전체 변동 강도 중 가격효과와 수량효과가 차지하는 몫",
    head: legend([[`가격효과 ${num(kpis.priceStrength, 2)}%p`, COLOR.price], [`수량효과 ${num(kpis.qtyStrength, 2)}%p`, COLOR.qty]]),
    body: h("div", { class: "segbar", role: "img", "aria-label": `가격효과 ${share(kpis.priceStrength)}%, 수량효과 ${share(kpis.qtyStrength)}%` },
      block(kpis.priceStrength, COLOR.price, "가격효과"), block(kpis.qtyStrength, COLOR.qty, "수량효과")),
  });

  const scatter = scatterChart(rows);
  const scatterCard = card({
    title: "가격효과 vs 수량효과",
    sub: "점 하나 = 펀드가 보유한 종목 하나 · 점 크기 = 비중",
    head: scaleLegend(scatter.max, "비중변동(%p)"),
    body: scatter.node,
    table: () => detailTable(rows, 50),
  });

  panel.append(h("div", { class: "grid-2" }, fundCard, h("div", { class: "stack" }, shareCard, scatterCard)));
}

function upDownTables(up, down, upTitle, downTitle) {
  return h("div", { class: "grid-2 even" },
    card({ title: upTitle, body: dataTable({ rows: up, columns: AGG_COLUMNS }) }),
    card({ title: downTitle, body: dataTable({ rows: down, columns: AGG_COLUMNS }) }));
}

function renderChange(panel) {
  const { change } = state.model;
  panel.append(h("div", { class: "stack" },
    card({
      title: `비중변동 상위/하위 ${state.topN}개`,
      sub: "종목별 비중변동을 모든 펀드에 걸쳐 합한 값(%p)",
      head: signLegend(),
      body: signedBars(change.combined, "change", "비중변동(%p)"),
    }),
    upDownTables(change.up, change.down, "비중 증가", "비중 감소")));
}

function renderEffect(panel) {
  const { change } = state.model;
  const list = [...change.combined].sort((a, b) => b.change - a.change);
  if (!list.some((r) => r.stock === state.waterfall)) state.waterfall = list.length ? list[0].stock : "";

  const waterfallBox = h("div");
  const drawWaterfall = () => {
    const r = list.find((x) => x.stock === state.waterfall);
    if (!r) { waterfallBox.replaceChildren(); return; }
    waterfallBox.replaceChildren(barChart({
      axisTitle: "%p",
      rows: [
        { label: "가격효과", segs: [{ from: 0, to: r.priceEff, color: COLOR.price }], valueText: signed(r.priceEff), tip: aggTip(r) },
        { label: "수량효과", segs: [{ from: r.priceEff, to: r.priceEff + r.qtyEff, color: COLOR.qty }], valueText: signed(r.qtyEff), tip: aggTip(r) },
        { label: "비중변동", segs: [{ from: 0, to: r.change, color: COLOR.total }], valueText: signed(r.change), tip: aggTip(r) },
      ],
    }));
  };
  const select = h("select", { "aria-label": "워터폴로 볼 종목" }, list.map((r) => h("option", { value: r.stock }, r.stock)));
  select.value = state.waterfall;
  select.addEventListener("change", () => { state.waterfall = select.value; drawWaterfall(); });
  drawWaterfall();

  panel.append(h("div", { class: "stack" },
    card({
      title: "Top 변동 종목의 가격효과 / 수량효과",
      sub: "막대 길이 = 각 효과(%p) · 오른쪽 숫자 = 비중변동 합계",
      head: effectLegend(),
      body: effectBars(list, { label: (r) => r.stock, tip: aggTip, onClick: (r) => openStock(r.stock) }),
      table: () => dataTable({ rows: list, columns: AGG_COLUMNS }),
    }),
    card({
      title: "종목별 효과 분해",
      sub: "가격효과에 수량효과를 더하면 비중변동이 된다",
      head: h("div", { class: "controls" }, h("label", null, "워터폴로 볼 종목", select)),
      body: waterfallBox,
    })));
}

function renderRank(panel) {
  const name = { priceEff: "가격효과", qtyEff: "수량효과" };
  const box = h("div", { class: "stack" });
  const control = h("div", { class: "seg-control", role: "group", "aria-label": "효과 선택" });
  const draw = () => {
    control.replaceChildren(...Object.entries(name).map(([key, label]) =>
      h("button", { type: "button", "aria-pressed": String(state.rankBy === key), onclick: () => { state.rankBy = key; draw(); } }, label)));
    const rank = state.model[state.rankBy];
    const title = name[state.rankBy];
    box.replaceChildren(
      card({
        title: `${title} 상위/하위 ${state.topN}개 종목`,
        sub: `종목별 ${title}를 모든 펀드에 걸쳐 합한 값(%p)`,
        head: signLegend(),
        body: signedBars(rank.combined, state.rankBy, `${title}(%p)`),
      }),
      upDownTables(rank.up, rank.down, `${title} 상위`, `${title} 하위`));
  };
  draw();
  panel.append(control, box);
}

/** 이름 목록에서 하나 고르는 선택 상자 + 검색창 */
function picker({ label, names, value, onChange }) {
  const select = h("select", { "aria-label": label });
  const fill = (query) => {
    const q = query.trim().toLowerCase();
    const list = q ? names.filter((n) => n.toLowerCase().includes(q) || n === value) : names;
    select.replaceChildren(h("option", { value: "" }, "선택하세요"), ...list.map((n) => h("option", { value: n }, n)));
    select.value = value;
  };
  const filter = h("input", { type: "search", placeholder: "이름으로 찾기", "aria-label": `${label} 검색` });
  filter.addEventListener("input", () => fill(filter.value));
  select.addEventListener("change", () => { value = select.value; onChange(value); });
  fill("");
  return h("div", { class: "controls" }, h("label", null, label, select), h("label", null, "검색", filter));
}

function renderStock(panel) {
  const box = h("div");
  const names = [...new Set(state.meta.stocks.map((s) => s.name))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const fundTip = (r) => rowTip(r, r.fund, r.stock);

  const draw = () => {
    writeHash();
    if (!state.stock) {
      box.replaceChildren(h("p", { class: "hint" }, "종목을 하나 선택하면, 해당 종목을 보유한 ETF별 비중과 비중변동을 볼 수 있습니다."));
      return;
    }
    const view = state.model.rows.filter((r) => r.stock === state.stock).sort((a, b) => b.weight - a.weight);
    if (!view.length) {
      box.replaceChildren(h("p", { class: "hint" }, "선택한 종목에 대한 기간 분석 결과가 없습니다."));
      return;
    }
    const weights = weightBars(view, { label: (r) => r.fund, tip: fundTip, onClick: (r) => openFund(r.fund) });
    box.replaceChildren(
      h("div", { class: "kpis sub" },
        kpi("보유 ETF 수", num(new Set(view.map((r) => r.fund)).size, 0)),
        kpi("평균 비중", num(seriesSum(view.map((r) => r.weight)) / view.length, 3), "%"),
        kpi("비중변동 합계", signed(seriesSum(view.map((r) => r.change))), "%p"),
        kpi("수량효과 합계", signed(seriesSum(view.map((r) => r.qtyEff))), "%p")),
      h("div", { class: "stack" },
        card({ title: `${state.stock} ETF별 현재 비중`, sub: "막대 길이 = 기준일자 비중 · 색 = 기간 중 비중변동", ...weights }),
        card({
          title: `${state.stock} ETF별 가격효과 / 수량효과`,
          sub: "오른쪽 숫자 = 비중변동(%p)",
          head: effectLegend(),
          body: effectBars(view, { label: (r) => r.fund, tip: fundTip, onClick: (r) => openFund(r.fund) }),
        }),
        card({
          title: `${state.stock} 보유 ETF`,
          body: dataTable({
            rows: view,
            columns: [
              { key: "fund", label: "상품명", cell: (r) => fundLink(r.fund) },
              { key: "weight", label: "비중", digits: 3 },
              { key: "change", label: "비중변동", digits: 4, signed: true },
              { key: "priceEff", label: "가격효과", digits: 4, signed: true },
              { key: "qtyEff", label: "수량효과", digits: 4, signed: true },
            ],
          }),
        })));
  };

  panel.append(picker({ label: "분석할 종목", names, value: state.stock, onChange: (v) => { state.stock = v; draw(); } }), box);
  draw();
}

function renderFund(panel) {
  const box = h("div");
  const names = state.meta.funds.filter((f) => f.data).map((f) => f.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const stockTip = (r) => rowTip(r, r.stock, r.fund);

  const draw = () => {
    writeHash();
    if (!state.fund) {
      box.replaceChildren(h("p", { class: "hint" }, "펀드를 하나 선택하면, 해당 펀드의 구성종목 비중과 비중변동을 볼 수 있습니다."));
      return;
    }
    const view = state.model.rows.filter((r) => r.fund === state.fund).sort((a, b) => b.change - a.change);
    if (!view.length) {
      box.replaceChildren(h("p", { class: "hint" }, "선택한 펀드에 대한 기간 분석 결과가 없습니다."));
      return;
    }
    const n = state.topN;
    const top = [...new Set([...view.slice(0, n), ...view.slice(-n).reverse()])];
    const byWeight = [...view].sort((a, b) => b.weight - a.weight).slice(0, n);
    const weights = weightBars(byWeight, { label: (r) => r.stock, tip: stockTip, onClick: (r) => openStock(r.stock) });

    box.replaceChildren(
      h("div", { class: "kpis sub" },
        kpi("구성종목 수", num(new Set(view.map((r) => r.stock)).size, 0)),
        kpi("비중변동 강도", num(strength(view, "change"), 2), "%p"),
        kpi("가격효과 강도", num(strength(view, "priceEff"), 2), "%p"),
        kpi("수량효과 강도", num(strength(view, "qtyEff"), 2), "%p")),
      h("div", { class: "stack" },
        card({
          title: `${state.fund} 구성종목 비중변동 상위/하위 ${n}개`,
          head: signLegend(),
          body: signedBars(top, "change", "비중변동(%p)", { label: (r) => r.stock, tip: stockTip, onClick: (r) => openStock(r.stock) }),
        }),
        card({ title: `${state.fund} 주요 보유종목 현재 비중`, sub: "막대 길이 = 기준일자 비중 · 색 = 기간 중 비중변동", ...weights }),
        card({ title: `${state.fund} 구성종목 변화`, body: detailTable(view, 0, { key: "change", dir: -1 }) })));
  };

  panel.append(picker({ label: "분석할 펀드", names, value: state.fund, onChange: (v) => { state.fund = v; draw(); } }), box);
  draw();
}

const DETAIL_COLUMNS = () => [
  { key: "startDate", label: "시작일자", cell: () => state.start },
  { key: "endDate", label: "기준일자", cell: () => state.end },
  { key: "fund", label: "상품명", cell: (r) => fundLink(r.fund) },
  { key: "stock", label: "종목명", cell: (r) => stockLink(r.stock) },
  { key: "weight", label: "비중", digits: 3 },
  { key: "change", label: "비중변동", digits: 4, signed: true },
  { key: "priceEff", label: "가격효과", digits: 4, signed: true },
  { key: "qtyEff", label: "수량효과", digits: 4, signed: true },
];

function detailTable(rows, pageSize, sort = null, tools = []) {
  return dataTable({ rows, columns: DETAIL_COLUMNS(), pageSize, sort, search: ["fund", "stock"], tools });
}

function renderData(panel) {
  const { rows, fundSummary, stockSummary } = state.model;
  const csv = h("button", { class: "ghost-btn", type: "button" }, "결과 CSV 다운로드");
  csv.addEventListener("click", () => downloadCsv(
    "ETF_비중변화_분해결과.csv",
    ["시작일자", "기준일자", "상품명", "종목명", "비중", "비중변동", "가격효과", "수량효과"],
    rows.map((r) => [state.start, state.end, r.fund, r.stock, r.weight, r.change, r.priceEff, r.qtyEff])));

  panel.append(h("div", { class: "stack" },
    card({ title: "기간별 분해 결과", body: detailTable(rows, 100, null, [csv]) }),
    card({
      title: "펀드별 요약",
      body: dataTable({
        rows: fundSummary,
        columns: [
          { key: "fund", label: "상품명", cell: (r) => fundLink(r.fund) },
          { key: "stocks", label: "종목수", digits: 0 },
          { key: "avgWeight", label: "평균비중", digits: 4 },
          { key: "changeSum", label: "비중변동합계", digits: 4, signed: true },
          { key: "priceSum", label: "가격효과합계", digits: 4, signed: true },
          { key: "qtySum", label: "수량효과합계", digits: 4, signed: true },
          { key: "changeStrength", label: "비중변동강도", digits: 4 },
          { key: "priceStrength", label: "가격효과강도", digits: 4 },
          { key: "qtyStrength", label: "수량효과강도", digits: 4 },
        ],
      }),
    }),
    card({
      title: "종목별 요약",
      body: dataTable({
        rows: stockSummary,
        pageSize: 100,
        columns: [
          { key: "stock", label: "종목명", cell: (r) => stockLink(r.stock) },
          { key: "funds", label: "포함펀드수", digits: 0 },
          { key: "avgWeight", label: "평균비중", digits: 4 },
          { key: "avgChange", label: "평균비중변동", digits: 4, signed: true },
          { key: "avgPrice", label: "평균가격효과", digits: 4, signed: true },
          { key: "avgQty", label: "평균수량효과", digits: 4, signed: true },
          { key: "changeSum", label: "비중변동합계", digits: 4, signed: true },
          { key: "priceSum", label: "가격효과합계", digits: 4, signed: true },
          { key: "qtySum", label: "수량효과합계", digits: 4, signed: true },
        ],
      }),
    })));
}

function renderEtf(panel) {
  const { columns, rows } = state.meta.etf_info;
  const records = rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])));
  const shown = ["상품명", "운용사명", "기초지수", "운용규모", "상장일", "ETF유형", "위험등급", "총보수", "1일", "0주", "1개월", "YTD", "ETF링크"]
    .filter((c) => columns.includes(c));

  const csv = h("button", { class: "ghost-btn", type: "button" }, "ETF 정보 CSV 다운로드");
  csv.addEventListener("click", () => downloadCsv("ETF_기본정보.csv", columns, rows));

  panel.append(card({
    title: "ETF 기본 정보",
    sub: `국내주식 액티브 ETF ${records.length}개 · 목록 기준일 ${fmtDate(state.meta.etf_list_date)}`,
    body: dataTable({
      rows: records,
      tools: [csv],
      columns: shown.map((c) => {
        if (c === "ETF링크") {
          return { key: c, label: "FunETF", cell: (r) => h("a", { class: "link", href: r[c], target: "_blank", rel: "noopener noreferrer" }, "열기") };
        }
        if (c === "상품명") return { key: c, label: c, cell: (r) => fundLink(String(r[c]).trim()) };
        const numeric = records.some((r) => typeof r[c] === "number");
        return {
          key: c, label: c, digits: numeric ? 2 : null,
          cell: numeric ? (r) => (typeof r[c] === "number" ? new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 4 }).format(r[c]) : String(r[c] ?? "")) : null,
        };
      }),
    }),
  }));
}

const TABS = [
  ["overview", "개요", renderOverview],
  ["change", "Top 변동", renderChange],
  ["effect", "효과 분해", renderEffect],
  ["rank", "효과별 변동", renderRank],
  ["stock", "종목 분석", renderStock],
  ["fund", "펀드 분석", renderFund],
  ["data", "상세 데이터", renderData],
  ["etf", "ETF 정보", renderEtf],
];

function openStock(name) { state.stock = name; setTab("stock"); }
function openFund(name) { state.fund = name; setTab("fund"); }

function setTab(id) {
  state.tab = id;
  hideTip();
  renderTabs();
  renderPanel();
  writeHash();
  $("tabs").scrollIntoView({ block: "nearest" });
}

function renderTabs() {
  $("tabs").replaceChildren(...TABS.map(([id, label]) =>
    h("button", { type: "button", role: "tab", "aria-selected": String(state.tab === id), onclick: () => setTab(id) }, label)));
}

function renderPanel() {
  const panel = $("panel");
  panel.replaceChildren();
  TABS.find(([id]) => id === state.tab)[2](panel);
}

function renderKpis() {
  const k = state.model.kpis;
  $("kpis").replaceChildren(
    kpi("펀드 수", num(k.funds, 0)),
    kpi("종목 수", num(k.stocks, 0)),
    kpi("비중변동 강도", num(k.changeStrength, 2), "%p"),
    kpi("가격효과 강도", num(k.priceStrength, 2), "%p"),
    kpi("수량효과 강도", num(k.qtyStrength, 2), "%p"));
}

// ------------------------------------------------------------
// 계산 + 갱신
// ------------------------------------------------------------

function buildModel(rows) {
  const agg = aggregateByStock(rows);
  return {
    rows,
    fundSummary: summarizeByFund(rows),
    stockSummary: summarizeByStock(rows),
    change: topBottom(agg, "change", state.topN),
    priceEff: topBottom(agg, "priceEff", state.topN),
    qtyEff: topBottom(agg, "qtyEff", state.topN),
    kpis: {
      funds: new Set(rows.map((r) => r.fund)).size,
      stocks: new Set(rows.map((r) => r.stock)).size,
      changeStrength: strength(rows, "change"),
      priceStrength: strength(rows, "priceEff"),
      qtyStrength: strength(rows, "qtyEff"),
    },
  };
}

let updateSeq = 0;

async function update() {
  const seq = ++updateSeq;
  const content = $("content");
  $("start-date").value = state.start;
  $("end-date").value = state.end;
  $("top-n").value = String(state.topN);
  writeHash();

  if (state.start >= state.end) {
    content.hidden = true;
    showNotice("시작일자는 기준일자보다 이전이어야 합니다.");
    return;
  }

  content.classList.add("is-loading"); // 이전 화면을 흐리게 둔 채 새 데이터를 받는다
  try {
    const [start, end] = await Promise.all([loadSnapshot(state.start), loadSnapshot(state.end)]);
    if (seq !== updateSeq) return;
    const rows = finalize(decompose(start, end, state.meta));
    if (!rows.length) {
      content.hidden = true;
      showNotice("선택 조건에 맞는 결과가 없습니다.");
      return;
    }
    state.model = buildModel(rows);
    showNotice("");
    content.hidden = false;
    renderKpis();
    renderTabs();
    renderPanel();
  } catch (error) {
    if (seq !== updateSeq) return;
    content.hidden = true;
    showNotice(error.message);
  } finally {
    if (seq === updateSeq) content.classList.remove("is-loading");
  }
}

/** end 에서 days 일 전(이하)인 날짜 중 가장 늦은 날짜 */
function dateBefore(end, days) {
  const d = new Date(Date.UTC(+end.slice(0, 4), +end.slice(4, 6) - 1, +end.slice(6, 8)) - days * 86400000);
  const target = d.toISOString().slice(0, 10).replace(/-/g, "");
  const earlier = state.meta.dates.filter((x) => x <= target);
  return earlier.length ? earlier[earlier.length - 1] : state.meta.dates[0];
}

async function init() {
  let meta;
  try {
    const res = await fetch("data/meta.json", { cache: "no-store" });
    if (!res.ok) throw new Error(String(res.status));
    meta = await res.json();
  } catch {
    showNotice("아직 수집된 데이터가 없습니다. 저장소의 Actions 탭에서 데이터 수집 워크플로가 끝나면 이 페이지에 표시됩니다.");
    return;
  }
  if (meta.dates.length < 2) {
    showNotice("기준일자가 2개 이상 필요합니다. 수집된 날짜가 아직 부족합니다.");
    return;
  }

  state.meta = meta;
  state.start = meta.dates[0];
  state.end = meta.dates[meta.dates.length - 1];
  readHash();

  const options = () => meta.dates.map((d) => h("option", { value: d }, fmtDate(d)));
  $("start-date").replaceChildren(...options());
  $("end-date").replaceChildren(...options());
  $("top-n").replaceChildren(...[5, 10, 15, 20, 25, 30, 35, 40, 45, 50].map((n) => h("option", { value: String(n) }, String(n))));

  $("start-date").addEventListener("change", (e) => { state.start = e.target.value; update(); });
  $("end-date").addEventListener("change", (e) => { state.end = e.target.value; update(); });
  $("top-n").addEventListener("change", (e) => { state.topN = Number(e.target.value); update(); });
  for (const btn of document.querySelectorAll("[data-preset]")) {
    btn.addEventListener("click", () => {
      if (btn.dataset.preset === "all") {
        state.start = meta.dates[0];
        state.end = meta.dates[meta.dates.length - 1];
      } else {
        state.start = dateBefore(state.end, Number(btn.dataset.preset));
      }
      update();
    });
  }

  const generated = meta.generated_at.replace("T", " ").slice(0, 16);
  $("footer").replaceChildren(
    "데이터: ", h("a", { href: "https://www.funetf.co.kr", target: "_blank", rel: "noopener noreferrer" }, "FunETF"),
    ` 국내주식 액티브 ETF 구성종목 · 수집 기간 ${fmtDate(meta.collect_start)} ~ ${fmtDate(meta.collect_end)} · 마지막 수집 ${generated} (KST)`,
    meta.pending_requests ? ` · 아직 받지 못한 요청 ${num(meta.pending_requests, 0)}건은 다음 수집 때 이어서 받습니다` : "");

  update();
}

init();
