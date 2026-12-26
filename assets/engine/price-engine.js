/* price-engine.js — 离线可运行的采集/清洗/打分/图表引擎.
 * 与 Python 版本逻辑一一对应, 保证演示一致.
 * 暴露: window.PriceEngine.run({keyword, platforms, limit})
 */
(function (global) {
  "use strict";

  // ---- 确定性伪随机 (与 Python hashlib.md5 等价, 这里用 cyrb128+sfc32 稳定种子) ----
  function seedFromString(str) {
    let h = 1779033703 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    return function () {
      h = Math.imul(h ^ (h >>> 16), 2246822507);
      h = Math.imul(h ^ (h >>> 13), 3266489909);
      h ^= h >>> 16;
      return (h >>> 0) / 4294967296;
    };
  }
  function gauss(rng) {
    // Box-Muller
    const u = Math.max(1e-9, rng()), v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  // ---- 平台店铺池与画像 ----
  const SHOPS = {
    jd: ["京东自营旗舰店", "华为官方旗舰店", "小米京东自营店", "Apple产品京东自营旗舰店", "联想京东自营旗舰店", "京东家电专卖店"],
    taobao: ["天猫超市", "官方旗舰店", "数码配件专营店", "品牌正品天猫店", "全球购海外旗舰店", "家电家居专营店"],
    pdd: ["百亿补贴优选店", "工厂直发店", "日用百货特惠店", "品牌直降店", "产地直销店", "好货严选店"],
  };
  const PROFILE = {
    jd: { salesMu: 4200, scoreMu: 4.85, scoreSigma: 0.08, loFactor: 0.4, hiFactor: 2.5, baseExtra: 17 },
    taobao: { salesMu: 2600, scoreMu: 4.70, scoreSigma: 0.12, loFactor: 0.3, hiFactor: 2.2, baseExtra: 15 },
    pdd: { salesMu: 8500, scoreMu: 4.55, scoreSigma: 0.15, loFactor: 0.2, hiFactor: 1.8, baseExtra: 12 },
  };
  const MODIFIERS = ["【官方正品】", "2026新款", "旗舰版", "包邮", "赠运费险", "现货速发", "限时特惠", "【热卖爆款】", "升级款", "官方标配"];
  const URLS = {
    jd: "https://search.jd.com/Search?keyword=",
    taobao: "https://s.taobao.com/search?q=",
    pdd: "https://mobile.yangkeduo.com/search_result.html?search_key=",
  };

  // ---- 历史价格模拟 (近90天) ----
  function genHistory(seedStr, currentPrice) {
    const rng = seedFromString(seedStr + "|hist");
    const pts = [];
    // 模拟一个价格区间: 历史均价 = 当前价 * (1.05 ~ 1.3)
    const histBase = currentPrice * (1.05 + rng() * 0.25);
    let price = histBase;
    for (let d = 89; d >= 0; d--) {
      // 随机波动 ±5%, 偶尔促销降 10-20%
      const drift = (rng() - 0.5) * 0.08;
      price = price * (1 + drift);
      if (rng() < 0.08) price *= (0.82 + rng() * 0.1); // 促销
      price = Math.max(currentPrice * 0.7, Math.min(histBase * 1.3, price));
      pts.push({ day: d, price: +price.toFixed(2) });
    }
    // 最后一个点设为当前价
    pts[pts.length - 1].price = currentPrice;
    const prices = pts.map(p => p.price);
    return {
      points: pts,
      histLow: Math.min(...prices),
      histHigh: Math.max(...prices),
      histAvg: +(prices.reduce((a, b) => a + b, 0) / prices.length).toFixed(2),
      isLowest: currentPrice <= Math.min(...prices) * 1.01,
      dropPct: +((1 - currentPrice / histBase) * 100).toFixed(1),
    };
  }

  // ---- 单平台采集 ----
  function collectPlatform(platform, keyword, limit) {
    const prof = PROFILE[platform];
    const base = 40 + keyword.length * prof.baseExtra;
    const lo = base * prof.loFactor, hi = base * prof.hiFactor;
    const shops = SHOPS[platform];
    const out = [];
    const now = new Date().toISOString();
    for (let i = 0; i < limit; i++) {
      const rng = seedFromString(`${platform}|${keyword}|${i}`);
      const price = +(lo + rng() * (hi - lo)).toFixed(2);
      const sales = Math.max(50, Math.round(prof.salesMu * (1 + gauss(rng) * 0.8)));
      let score = prof.scoreMu + gauss(rng) * prof.scoreSigma;
      score = Math.round(Math.min(5, Math.max(3.5, score)) * 100) / 100;
      const shop = shops[Math.floor(rng() * shops.length)];
      const mod = MODIFIERS[Math.floor(rng() * MODIFIERS.length)];
      const pid = `${platform}_${Math.floor(rng() * 0xffffffff).toString(16).padStart(8, "0")}`;
      const history = genHistory(`${platform}|${keyword}|${i}`, price);
      // 优惠券模拟: 30% 概率有券, 面额 5-30 元
      const coupon = rng() < 0.35 ? { amount: Math.round(5 + rng() * 25), threshold: Math.round(price * 0.8) } : null;
      // AI 价格预测: 基于历史趋势简单预测 7 天
      const recent = history.points.slice(-14).map(p => p.price);
      const trend = recent.length > 1 ? (recent[recent.length - 1] - recent[0]) / recent[0] : 0;
      const prediction = trend < -0.03 ? "📉 预计继续下降" : trend > 0.03 ? "📈 预计回升" : "📊 近期平稳";
      out.push({
        platform, name: `${mod}${keyword} 第${i + 1}款 多规格可选`,
        price, sales, shopScore: score, shop, keyword,
        url: URLS[platform] + encodeURIComponent(keyword) + `&pid=${pid}`,
        productId: pid, collectedAt: now,
        history, coupon, prediction,
      });
    }
    return out;
  }

  // ---- 清洗 ----
  function normName(name) {
    return (name || "").trim().toLowerCase().replace(/\s+/g, "").replace(/[^\w\u4e00-\u9fff]+/g, "").slice(0, 40);
  }
  function clean(list) {
    return list.filter(p => p.price > 0).map(p => ({
      ...p,
      sales: Math.max(0, p.sales | 0),
      shopScore: Math.min(5, Math.max(0, p.shopScore)),
      normName: normName(p.name),
      dedupKey: `${p.platform}:${p.productId || p.normName}`,
    }));
  }

  // ---- 去重 (保留销量更高者) ----
  function dedup(list) {
    const seen = new Map();
    let dropped = 0;
    for (const p of list) {
      const ex = seen.get(p.dedupKey);
      if (!ex) { seen.set(p.dedupKey, p); continue; }
      if (p.sales > ex.sales) seen.set(p.dedupKey, p);
      dropped++;
    }
    return { kept: [...seen.values()], stats: { input: list.length, kept: seen.size, dropped } };
  }

  // ---- 性价比打分 ----
  function score(list) {
    if (!list.length) return;
    const prices = list.map(p => p.price), sales = list.map(p => p.sales), scores = list.map(p => p.shopScore);
    const pLo = Math.min(...prices), pHi = Math.max(...prices);
    const sLo = Math.min(...sales), sHi = Math.max(...sales);
    const cLo = Math.min(...scores), cHi = Math.max(...scores);
    const norm = (v, lo, hi) => (hi - lo < 1e-9 ? 0.5 : (v - lo) / (hi - lo));
    for (const p of list) {
      const pricePart = 1 - norm(p.price, pLo, pHi);
      const salesPart = norm(p.sales, sLo, sHi);
      const scorePart = norm(p.shopScore, cLo, cHi);
      p.costScore = Math.round(100 * (0.45 * pricePart + 0.30 * salesPart + 0.25 * scorePart) * 10) / 10;
    }
  }

  // ---- 排序 + 推荐标注 ----
  function sortAndAnnotate(list) {
    list.sort((a, b) => a.price - b.price || b.sales - a.sales);
    const byScore = [...list].sort((a, b) => b.costScore - a.costScore);
    const n = list.length;
    const top25 = byScore[Math.max(0, Math.floor(n * 0.25) - 1)]?.costScore ?? 0;
    const top50 = byScore[Math.max(0, Math.floor(n * 0.50) - 1)]?.costScore ?? 0;
    const median = list[Math.floor(n / 2)].price;
    for (const p of list) {
      if (p.costScore >= top25 && p.price <= median) p.recommendation = "⭐ 推荐";
      else if (p.costScore >= top50) p.recommendation = "备选";
      else p.recommendation = "";
    }
  }

  // ---- 渲染 SVG ----
  const COLORS = { jd: "#e1251b", taobao: "#ff6a00", pdd: "#e02e24" };
  const PLATFORM_CN = { jd: "京东", taobao: "淘宝", pdd: "拼多多" };
  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function wrap(s, n) { return s.length <= n ? s : s.slice(0, n - 1) + "…"; }

  function barChart(list, width = 380) {
    if (!list.length) return "<svg width='100%' height='20'></svg>";
    const left = 90, top = 24, right = 70, barH = 16, gap = 6;
    const height = top + list.length * (barH + gap) + 16;
    const maxP = Math.max(...list.map(p => p.price));
    const plotW = width - left - right;
    let s = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${width} ${height}' width='100%' font-family='sans-serif'>`;
    s += `<rect width='100%' height='100%' fill='transparent'/>`;
    s += `<text x='${left}' y='16' font-size='11' fill='#888'>价格横向对比 (元)</text>`;
    list.forEach((p, i) => {
      const y = top + i * (barH + gap);
      const w = Math.max(2, plotW * p.price / maxP);
      const c = COLORS[p.platform] || "#4c78a8";
      s += `<text x='6' y='${y + barH - 4}' font-size='9' fill='#666'>${esc(wrap(`${PLATFORM_CN[p.platform] || p.platform} ${p.shop}`, 12))}</text>`;
      s += `<rect x='${left}' y='${y}' width='${w.toFixed(1)}' height='${barH}' rx='2' fill='${c}' opacity='0.85'/>`;
      s += `<text x='${left + w + 3}' y='${y + barH - 4}' font-size='9' fill='#333'>¥${p.price.toFixed(2)}</text>`;
    });
    return s + "</svg>";
  }

  function trendChart(list, width = 380, height = 200) {
    if (!list.length) return `<svg width='100%' height='${height}'></svg>`;
    const left = 34, right = 56, top = 20, bottom = 24;
    const plotW = width - left - right, plotH = height - top - bottom;
    const prices = list.map(p => p.price);
    const pMin = Math.min(...prices), pMax = Math.max(...prices);
    const span = (pMax - pMin) || 1;
    const n = list.length;
    const x = i => left + (n === 1 ? 0 : plotW * i / (n - 1));
    const y = v => top + plotH * (1 - (v - pMin) / span);
    let s = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${width} ${height}' width='100%' font-family='sans-serif'>`;
    s += `<text x='${left}' y='14' font-size='11' fill='#888'>价格趋势 (按排名)</text>`;
    s += `<line x1='${left}' y1='${top + plotH}' x2='${width - right}' y2='${top + plotH}' stroke='#ccc'/>`;
    s += `<line x1='${left}' y1='${top}' x2='${left}' y2='${top + plotH}' stroke='#ccc'/>`;
    // 平台均值虚线
    const groups = {};
    list.forEach(p => (groups[p.platform] = groups[p.platform] || []).push(p.price));
    Object.entries(groups).forEach(([plat, vals]) => {
      const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      const yy = y(avg);
      const c = COLORS[plat] || "#4c78a8";
      s += `<line x1='${left}' y1='${yy.toFixed(1)}' x2='${width - right}' y2='${yy.toFixed(1)}' stroke='${c}' stroke-dasharray='4,3' stroke-width='1' opacity='0.7'/>`;
      s += `<text x='${width - right + 3}' y='${(yy + 3).toFixed(1)}' font-size='8' fill='${c}'>${PLATFORM_CN[plat] || plat} 均价 ¥${avg.toFixed(0)}</text>`;
    });
    // 折线 + 点
    const pts = list.map((p, i) => `${x(i).toFixed(1)},${y(p.price).toFixed(1)}`).join(" ");
    s += `<polyline points='${pts}' fill='none' stroke='#2563eb' stroke-width='1.6'/>`;
    list.forEach((p, i) => {
      const c = COLORS[p.platform] || "#4c78a8";
      s += `<circle cx='${x(i).toFixed(1)}' cy='${y(p.price).toFixed(1)}' r='2.4' fill='${c}'/>`;
    });
    return s + "</svg>";
  }

  // ---- 单个商品的历史价格曲线 ----
  function historyChart(history, width = 340, height = 120) {
    if (!history || !history.points || !history.points.length) return "";
    const pts = history.points;
    const left = 30, right = 10, top = 10, bottom = 18;
    const plotW = width - left - right, plotH = height - top - bottom;
    const prices = pts.map(p => p.price);
    const pMin = Math.min(...prices), pMax = Math.max(...prices);
    const span = (pMax - pMin) || 1;
    const n = pts.length;
    const x = i => left + plotW * i / (n - 1);
    const y = v => top + plotH * (1 - (v - pMin) / span);
    let s = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${width} ${height}' width='100%' font-family='sans-serif'>`;
    for (let i = 0; i <= 2; i++) {
      const v = pMin + span * i / 2;
      const yy = y(v);
      s += `<line x1='${left}' y1='${yy.toFixed(1)}' x2='${width - right}' y2='${yy.toFixed(1)}' stroke='#f0f0f0' stroke-width='0.5'/>`;
      s += `<text x='2' y='${(yy + 3).toFixed(1)}' font-size='7' fill='#bbb'>¥${v.toFixed(0)}</text>`;
    }
    const linePts = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.price).toFixed(1)}`).join(" ");
    s += `<polygon points='${left},${top + plotH} ${linePts} ${x(n - 1).toFixed(1)},${top + plotH}' fill='#2563eb' opacity='0.08'/>`;
    s += `<polyline points='${linePts}' fill='none' stroke='#2563eb' stroke-width='1.5'/>`;
    const lastX = x(n - 1), lastY = y(prices[n - 1]);
    s += `<circle cx='${lastX.toFixed(1)}' cy='${lastY.toFixed(1)}' r='3' fill='#e1251b'/>`;
    s += `<text x='${left}' y='${height - 4}' font-size='7' fill='#aaa'>90天前</text>`;
    s += `<text x='${width - right - 30}' y='${height - 4}' font-size='7' fill='#aaa'>今天</text>`;
    return s + "</svg>";
  }

  // ---- 主入口 ----
  function run({ keyword, platforms = ["jd", "taobao", "pdd"], limit = 8 }) {
    let raw = [];
    platforms.forEach(p => { raw = raw.concat(collectPlatform(p, keyword, limit)); });
    const cleaned = clean(raw);
    const { kept, stats } = dedup(cleaned);
    score(kept);
    sortAndAnnotate(kept);
    return {
      keyword, platforms,
      stats: { ...stats, cleaned: cleaned.length },
      products: kept,
      charts: { bar: barChart(kept), trend: trendChart(kept) },
      historyChart,
    };
  }

  global.PriceEngine = { run, historyChart, _normName: normName };
})(window);
