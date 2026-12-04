// BTC Ledger bot (protocol btc-ledger/v1).
// Reads one JSON candle line per asset per step from stdin and answers
// exactly one JSON action line per input line on stdout.
// Plain erasable style: no imports, no enums, no randomness.

const ASSETS = ["ETH", "SOL", "RAY"];
const SCALE = 1000000000000; // 1e12 pBTC per BTC / price scale

// ---- strategy thresholds (tuned on practice backtest) ----
const MOM16_MIN = 0.008;
const GUARANTEE_STEP = 200;
const GUARANTEE_MOM16 = 0.003;
const LAST_BUY_STEP = 276;
const COOLDOWN_STEPS = 8;
const MAX_HOLD_STEPS = 96;
const TRAIL_MIN = 0.02;
const TRAIL_VOL_MULT = 2.2;
const MOM16_EXIT = -0.004;
const BRAKE_DD = 0.95;

// ---- ledger state (mirrors the harness) ----
let cash = SCALE; // pBTC, starts at 1.0 BTC
let peakE = SCALE;
let halted = false;
let filledBuys = 0;
let lastExitStep = -1000000;
let positionAsset = null; // asset with qty > 0
let entryStep = 0;
let peakCloseSinceEntry = 0;

const qty = {}; // scaled units (units * 1e12) per asset
const pendingBuy = {}; // asset -> spend in pBTC, fills at next open of that asset
const pendingSell = {}; // asset -> true, fills at next open of that asset
const closes = {}; // asset -> array of close prices (float BTC per unit)
const lastClose = {}; // asset -> last close (float)
const ema12 = {};
const ema40 = {};
for (const a of ASSETS) {
  qty[a] = 0;
  closes[a] = [];
  lastClose[a] = 0;
  ema12[a] = 0;
  ema40[a] = 0;
}

// step = number of unique t values seen so far (1-based)
let step = 0;
let lastT = null;

function equity() {
  let e = cash;
  for (const a of ASSETS) {
    if (qty[a] > 0 && lastClose[a] > 0) e += (qty[a] * lastClose[a]) / 1;
  }
  return e;
}
// qty is units*1e12 and lastClose is BTC per unit, so qty*lastClose is pBTC.

function indicators(a) {
  const c = closes[a];
  const n = c.length;
  const out = { ok: false, close: 0, e12: 0, e40: 0, mom16: 0, mom48: 0, vol: 0, strength: 0 };
  if (n === 0) return out;
  out.close = c[n - 1];
  out.e12 = ema12[a];
  out.e40 = ema40[a];
  if (n > 16) out.mom16 = c[n - 1] / c[n - 1 - 16] - 1;
  if (n > 48) out.mom48 = c[n - 1] / c[n - 1 - 48] - 1;
  if (n > 24) {
    let mean = 0;
    const rets = [];
    for (let i = n - 24; i < n; i++) {
      const r = Math.log(c[i] / c[i - 1]);
      rets.push(r);
      mean += r;
    }
    mean /= rets.length;
    let v = 0;
    for (const r of rets) v += (r - mean) * (r - mean);
    out.vol = Math.sqrt(v / rets.length);
  }
  const vol = Math.max(out.vol, 0.000001);
  out.strength = out.mom16 / vol;
  out.ok = n >= 49;
  return out;
}

function qualifies(ind) {
  return ind.ok && ind.close > ind.e40 && ind.e12 > ind.e40 && ind.mom16 > MOM16_MIN && ind.mom48 > 0;
}

function weakQualifies(ind) {
  return ind.ok && ind.mom16 > GUARANTEE_MOM16 && ind.close > ind.e40;
}

function fillPending(a, openP) {
  // openP: integer pBTC per unit
  if (pendingSell[a]) {
    pendingSell[a] = false;
    if (qty[a] > 0) {
      const proceeds = (qty[a] * openP * 9970) / (SCALE * 10000);
      cash += proceeds;
      qty[a] = 0;
    }
    if (positionAsset === a) {
      positionAsset = null;
      lastExitStep = step;
    }
  }
  if (pendingBuy[a] !== undefined && pendingBuy[a] !== null) {
    let spend = pendingBuy[a];
    pendingBuy[a] = null;
    if (spend > cash) spend = Math.floor(cash);
    if (spend > 0 && openP > 0) {
      const net = Math.floor((spend * 9970) / 10000);
      const q = Number((BigInt(net) * BigInt(SCALE)) / BigInt(openP));
      cash -= spend;
      qty[a] += q;
      filledBuys += 1;
      positionAsset = a;
      entryStep = step;
      peakCloseSinceEntry = 0;
    }
  }
}

function decide(a) {
  const ind = indicators(a);
  const e = equity();
  if (e > peakE) peakE = e;

  // drawdown brake
  if (!halted && e < peakE * BRAKE_DD) halted = true;
  if (halted) {
    if (positionAsset === a && qty[a] > 0 && !pendingSell[a]) {
      pendingSell[a] = true;
      return { action: "sell", pct: 100 };
    }
    return { action: "hold" };
  }

  // exit checks on the held asset
  if (positionAsset === a && qty[a] > 0) {
    if (ind.close > peakCloseSinceEntry) peakCloseSinceEntry = ind.close;
    const trail = Math.max(TRAIL_MIN, TRAIL_VOL_MULT * ind.vol);
    const held = step - entryStep;
    if (
      ind.close < ind.e12 ||
      (peakCloseSinceEntry > 0 && ind.close < peakCloseSinceEntry * (1 - trail)) ||
      ind.mom16 < MOM16_EXIT ||
      held >= MAX_HOLD_STEPS
    ) {
      pendingSell[a] = true;
      return { action: "sell", pct: 100 };
    }
    return { action: "hold" };
  }

  // entry: only when flat, no pending buy anywhere
  if (positionAsset !== null) return { action: "hold" };
  for (const x of ASSETS) if (pendingBuy[x]) return { action: "hold" };
  if (step > LAST_BUY_STEP) return { action: "hold" };
  if (step - lastExitStep < COOLDOWN_STEPS) return { action: "hold" };

  // normal entry: this asset must qualify and be the strongest qualifier
  if (qualifies(ind)) {
    let strongest = true;
    for (const x of ASSETS) {
      if (x === a) continue;
      const xi = indicators(x);
      if (qualifies(xi) && xi.strength > ind.strength) strongest = false;
    }
    if (strongest) {
      const s = ind.strength;
      // Gentler sizing slope: practice backtest showed the same score with
      // lower drawdown, which the F*(1-D) scoring rewards directly.
      let pct = Math.round(25 + 25 * Math.min(1, Math.max(0, (s - 1) / 4)));
      if (pct < 25) pct = 25;
      if (pct > 50) pct = 50;
      pendingBuy[a] = Math.floor((e * pct) / 100);
      return { action: "buy", pct: pct };
    }
    return { action: "hold" };
  }

  // guarantee at least one filled trade
  if (filledBuys === 0 && step >= GUARANTEE_STEP && weakQualifies(ind)) {
    let strongest = true;
    for (const x of ASSETS) {
      if (x === a) continue;
      const xi = indicators(x);
      if (weakQualifies(xi) && xi.strength > ind.strength) strongest = false;
    }
    if (strongest) {
      pendingBuy[a] = Math.floor((e * 20) / 100);
      return { action: "buy", pct: 20 };
    }
  }

  return { action: "hold" };
}

function handleLine(line) {
  let obj = null;
  try {
    obj = JSON.parse(line);
  } catch (err) {
    return { action: "hold" };
  }
  if (!obj || typeof obj !== "object") return { action: "hold" };
  const a = obj.asset;
  if (ASSETS.indexOf(a) < 0) return { action: "hold" };
  const openP = Number(obj.open);
  const closeP = Number(obj.close);
  if (!isFinite(openP) || !isFinite(closeP) || openP <= 0 || closeP <= 0) return { action: "hold" };

  if (obj.t !== lastT) {
    lastT = obj.t;
    step += 1;
  }

  // (1) fill pending order for this asset at this open
  fillPending(a, Math.round(openP));

  // (2) update history and EMAs
  const close = closeP / SCALE;
  closes[a].push(close);
  lastClose[a] = close;
  if (closes[a].length === 1) {
    ema12[a] = close;
    ema40[a] = close;
  } else {
    ema12[a] += (2 / 13) * (close - ema12[a]);
    ema40[a] += (2 / 41) * (close - ema40[a]);
  }
  if (positionAsset === a && close > peakCloseSinceEntry) peakCloseSinceEntry = close;

  // (3)+(4) equity/peak update and decision happen inside decide()
  return decide(a);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    const res = line.trim() === "" ? { action: "hold" } : handleLine(line);
    process.stdout.write(JSON.stringify(res) + "\n");
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buffer.trim() !== "") {
    const res = handleLine(buffer);
    process.stdout.write(JSON.stringify(res) + "\n");
  }
});
