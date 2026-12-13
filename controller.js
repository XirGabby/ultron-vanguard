// Ultron Vanguard — battle.training Armor controller by xirgabby / Ultron
// v7: deeper tick-budget diet — precomputed passability/cost grids in
// hello, temp-var heap swaps (no destructuring allocations), octile
// heuristic, windowed path-following, and a wall-clearance penalty in
// tile units (v6 added FP*0.6 against a ~1 step cost, so A* burned its
// guard avoiding wall tiles and returned null in cities; v6 burned 701
// timeout/idle ticks in 15 live games, rating 856 < house-starter 861
// at 99 total sets). Local s3: 155-45/200 vs v6 150-50/200.
// v6: tick-budget diet — dropped unused contact-memory copy, hoisted
// A* neighbour tables + objective sort, A* guard 3000->2000 (v5 burned
// 2109 timeout/idle ticks live). Local s3 64-16/80 vs v5 63-17.
// v5: perpendicular shell dodge + strict aim tolerance (fire only
// within spec aimTolerance). v4: split objective assignment (each unit takes a different control
// point instead of the whole squad stacking the heaviest), 2 MBT +
// artillery draft, artillery standoff + ammo resupply, incoming-shell
// dodge. A* terrain routing, squad focus-fire, range-keeping.
const FP = 65536, FULL = 4096;
let rules, map, side, hill, spawn, paths = {}, lastGoal = {}, memory = {}, pathTick = {}, routesThisTick = 0, wpCache = {}, routeFail = {}, pathIdx = {};
const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angleTo = (ax, ay, bx, by) => Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
let passArr, costArr;
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return passArr ? passArr[ty * map.width + tx] === 1
    : (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
// A* over tiles, binary heap + typed arrays (QuickJS budget: 40 units/tick;
// the old linear-scan open list blew it whenever a goal tile moved).
let gArr, cameArr, seenArr, gen = 0, wallNear;
const DX=[1,-1,0,0,1,1,-1,-1], DY=[0,0,1,-1,1,-1,1,-1];
function route(sx, sy, gx, gy, guardMax = 2000) {
  const W = map.width, H = map.height, N = W * H;
  if (!gArr || gArr.length !== N) { gArr = new Float64Array(N); cameArr = new Int32Array(N); seenArr = new Int32Array(N); }
  sx = Math.max(0, Math.min(W - 1, sx)); sy = Math.max(0, Math.min(H - 1, sy));
  gx = Math.max(0, Math.min(W - 1, gx)); gy = Math.max(0, Math.min(H - 1, gy));
  if (!passableTile(gx, gy)) {
    outer: for (let r = 1; r < 8; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
      if (passableTile(gx + dx, gy + dy)) { gx += dx; gy += dy; break outer; }
  }
  if (!passableTile(sx, sy)) {
    outer2: for (let r = 1; r < 8; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
      if (passableTile(sx + dx, sy + dy)) { sx += dx; sy += dy; break outer2; }
  }
  gen++;
  const startK = sy * W + sx, goalK = gy * W + gx;
  const heur = (x, y) => { const dx = Math.abs(gx - x), dy = Math.abs(gy - y);
    return ((dx > dy ? dx : dy) + 0.414 * (dx > dy ? dy : dx)) * 1.5; };
  // binary heap of [f, key]; temp-var swaps (destructuring allocates)
  const heapF = [heur(sx, sy)], heapK = [startK];
  const push = (f, k) => { heapF.push(f); heapK.push(k); let i = heapF.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (heapF[p] <= heapF[i]) break;
      const tf = heapF[p]; heapF[p] = heapF[i]; heapF[i] = tf;
      const tk = heapK[p]; heapK[p] = heapK[i]; heapK[i] = tk; i = p; } };
  const pop = () => { const topK = heapK[0];
    const lf = heapF.pop(), lk = heapK.pop();
    if (heapF.length) { heapF[0] = lf; heapK[0] = lk; let i = 0;
      for (;;) { let l = 2 * i + 1, r = l + 1, m = i;
        if (l < heapF.length && heapF[l] < heapF[m]) m = l;
        if (r < heapF.length && heapF[r] < heapF[m]) m = r;
        if (m === i) break;
        const tf = heapF[m]; heapF[m] = heapF[i]; heapF[i] = tf;
        const tk = heapK[m]; heapK[m] = heapK[i]; heapK[i] = tk; i = m; } }
    return topK; };
  gArr[startK] = 0; cameArr[startK] = -1; seenArr[startK] = gen;
  let guard = 0;
  while (heapF.length && guard++ < guardMax) {
    const ck = pop(), cx = ck % W, cy = (ck / W) | 0;
    if (ck === goalK) {
      const pts = []; let k = ck;
      while (k !== -1) { pts.push([k % W, (k / W) | 0]); k = cameArr[k]; }
      return pts.reverse();
    }
    const cg = gArr[ck];
    for (let dir = 0; dir < 8; dir++) {
      const dx = DX[dir], dy = DY[dir];
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const nk = ny * W + nx;
      if (!passArr[nk]) continue;
      if (dx && dy && (!passArr[cy * W + cx + dx] || !passArr[(cy + dy) * W + cx])) continue;
      // costArr precomputed: FP/terrainSpeed + wall-clearance penalty
      const ng = cg + (dx && dy ? 1.414 : 1) * costArr[nk];
      if (seenArr[nk] !== gen || ng < gArr[nk]) {
        seenArr[nk] = gen; gArr[nk] = ng; cameArr[nk] = ck;
        push(ng + heur(nx, ny), nk);
      }
    }
  }
  return null;
}
function lineClear(x0, y0, x1, y1) {
  const steps = Math.max(1, Math.floor(dist(x0, y0, x1, y1) / FP));
  const W = map.width, H = map.height;
  for (let i = 1; i < steps; i++) {
    const tx = Math.floor((x0 + (x1 - x0) * i / steps) / FP);
    const ty = Math.floor((y0 + (y1 - y0) * i / steps) / FP);
    if (tx < 0 || ty < 0 || tx >= W || ty >= H || !passArr[ty * W + tx]) return false;
  }
  return true;
}
function steerTo(u, gx, gy, order, speedFrac = 1) {
  const want = angleTo(u.x, u.y, gx, gy);
  const d = angDiff(u.heading, want);
  const spec = rules.units[u.kind];
  order.steer = Math.max(-FP, Math.min(FP, Math.round(d / Math.max(1, spec.turnRate) * FP)));
  order.throttle = Math.round(FP * speedFrac * (Math.abs(d) > 700 ? 0.15 : Math.abs(d) > 350 ? 0.55 : 1));
  if (u.blocked) { order.throttle = -Math.round(FP * 0.7); order.steer = FP; }
}
globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const pick = ["mbt","mbt","artillery"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    hill = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
    spawn = h.map.spawns[side].map(v => v * FP + FP / 2);
    paths = {}; lastGoal = {}; memory = {}; pathTick = {}; wpCache = {}, routeFail = {}; pathIdx = {};
    const W = map.width, H = map.height, N = W * H;
    passArr = new Uint8Array(N); costArr = new Float64Array(N); wallNear = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      const sp = rules.terrainSpeed[map.terrain[i]] ?? 0;
      if (sp > 0) { passArr[i] = 1; costArr[i] = FP / sp; }
    }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (passArr[i] && (x + 1 >= W || !passArr[i + 1] || x === 0 || !passArr[i - 1] ||
          y + 1 >= H || !passArr[i + W] || y === 0 || !passArr[i - W])) {
        wallNear[i] = 1;
        // clearance penalty in tile units (v6 added FP*0.6 against a ~1
        // step cost, so A* burned its whole guard avoiding wall tiles
        // and returned null in cities)
        costArr[i] += 0.6;
      }
    }
  },
  tick(o) {
    routesThisTick = 0;
    // remember contacts briefly for focus fire continuity
    
    // focus target: weakest, weighted by closeness to squad centre
    const alive = o.units.filter(u => u.alive);
    const cx = alive.reduce((s, u) => s + u.x, 0) / Math.max(1, alive.length);
    const cy = alive.reduce((s, u) => s + u.y, 0) / Math.max(1, alive.length);
    let focus = null, fs = Infinity;
    for (const c of o.contacts) {
      const s = c.hpFrac / FP * 30 + dist(cx, cy, c.x, c.y) / FP;
      if (s < fs) { fs = s; focus = c; }
    }
    const objectives = [];
    (o.objectives || []).forEach((ob, i) => {
      if (!(ob.owner === side && ob.state === "held"))
        objectives.push({ x: ob.x, y: ob.y, weight: ob.weight, _i: i });
    });
    objectives.sort((a, b) => b.weight - a.weight);
    const units = [];
    alive.forEach((u, idx) => {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      // nearest contact for self-defence
      let near = null, nd = Infinity;
      for (const c of o.contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < nd) { nd = d; near = c; } }
      const target = (focus && dist(u.x, u.y, focus.x, focus.y) <= spec.gun.maxRange * 1.15) ? focus : near;
      const td = target ? dist(u.x, u.y, target.x, target.y) : Infinity;

      // --- movement goal ---
      let goal = null, speed = 1;
      if (u.kind === "artillery") {
        // standoff: stay behind squad, within range of focus/objective
        if (near && nd < spec.gun.minRange * 1.6) goal = [u.x * 2 - near.x, u.y * 2 - near.y];
        else if (focus && td > spec.gun.maxRange * 0.75) goal = [focus.x, focus.y];
        else if (dist(u.x, u.y, cx, cy) > 22 * FP) goal = [cx, cy];
      } else if (target && td <= spec.gun.maxRange) {
        const pref = spec.gun.maxRange * (u.kind === "scout" ? 0.75 : 0.82);
        if (td < pref * 0.55 && u.kind !== "scout") { goal = [u.x * 2 - target.x, u.y * 2 - target.y]; speed = 0.7; }
        else if (u.reload === 0) goal = null; // halt: no move dispersion, steady aim
        else if (td > pref) goal = [target.x, target.y];
        else goal = null;
        // scout keeps moving (screen + dodge)
        if (u.kind === "scout") {
          const a = angleTo(target.x, target.y, u.x, u.y) + 1024;
          goal = [target.x + Math.cos(a / FULL * 2 * Math.PI) * pref, target.y + Math.sin(a / FULL * 2 * Math.PI) * pref];
        }
      } else if (focus && u.kind !== "artillery") {
        goal = [focus.x, focus.y];
      } else if (objectives.length) {
        // split: heaviest objective for most, flank for last unit
        const ob = objectives[Math.min(idx, objectives.length-1)] || objectives[0];
        goal = [ob.x, ob.y];
      } else goal = hill;
      for (const inc of (o.incoming||[])) {
        if (dist(u.x,u.y,inc.x,inc.y) < 6*FP) { const dx=u.x-inc.x, dy=u.y-inc.y, m=Math.max(1,Math.hypot(dx,dy)); goal=[u.x - dy/m*8*FP, u.y + dx/m*8*FP]; speed=1; }
      }
      if (u.ammo === 0) goal = spawn;
      // retreat badly hurt mbt toward spawn if outnumbered nearby
      if (u.hp < u.maxHp * 0.25 && near && nd < 10 * FP && u.kind === "mbt") goal = spawn;

      if (goal && o.canMove) {
        let wp = goal;
        const cached = wpCache[u.id];
        const farGoal = dist(u.x, u.y, goal[0], goal[1]) > 12 * FP;
        if (farGoal && cached && o.tick - cached.t < 14 && dist(u.x, u.y, cached.wp[0], cached.wp[1]) > 1.6 * FP) {
          wp = cached.wp;
        } else {
        if (!lineClear(u.x, u.y, goal[0], goal[1])) {
          // quantize goal to a 4-tile grid so a moving focus doesn't force a
          // re-route every tick; at most one A* per tick across the squad.
          const gTile = [Math.floor(goal[0] / FP / 4) * 4 + 2, Math.floor(goal[1] / FP / 4) * 4 + 2];
          const key = gTile.join(",");
          const stale = o.tick - (pathTick[u.id] ?? -999) > 240;
          if ((lastGoal[u.id] !== key || !paths[u.id] || stale) && routesThisTick < 1 && o.tick > (routeFail[key] ?? 0)) {
            routesThisTick++;
            paths[u.id] = route(Math.floor(u.x / FP), Math.floor(u.y / FP), gTile[0], gTile[1]);
            if (!paths[u.id]) routeFail[key] = o.tick + 600;
            lastGoal[u.id] = key; pathTick[u.id] = o.tick; pathIdx[u.id] = 0;
          }
          const p = paths[u.id];
          if (p && p.length > 1) {
            // windowed nearest-point search around last index (full-path
            // hypot scan every tick was a budget sink); fall back to a
            // full scan only if the unit is far from the window
            let bestI = Math.min(pathIdx[u.id] || 0, p.length - 1), bd = Infinity;
            const scan = (a, b) => { for (let i = a; i <= b; i++) {
              const ddx = u.x - p[i][0] * FP, ddy = u.y - p[i][1] * FP;
              const d = ddx * ddx + ddy * ddy;
              if (d < bd) { bd = d; bestI = i; } } };
            scan(Math.max(0, bestI - 4), Math.min(p.length - 1, bestI + 40));
            if (bd > 36 * FP * FP) scan(0, p.length - 1);
            pathIdx[u.id] = bestI;
            // string-pull: furthest path point we can drive to directly
            let pick = Math.min(p.length - 1, bestI + 2);
            for (let i = Math.min(p.length - 1, bestI + 14); i > pick; i--) {
              if (lineClear(u.x, u.y, p[i][0] * FP + FP / 2, p[i][1] * FP + FP / 2)) { pick = i; break; }
            }
            wp = [p[pick][0] * FP + FP / 2, p[pick][1] * FP + FP / 2];
            if (dist(u.x, u.y, goal[0], goal[1]) < 3 * FP) wp = goal;
          }
        }
        if (farGoal) wpCache[u.id] = { wp, t: o.tick };
        }
        if (dist(u.x, u.y, goal[0], goal[1]) > FP * 0.8) steerTo(u, wp[0], wp[1], order, speed);
      }

      // --- weapons ---
      if (target) {
        // lead the target by shell flight time
        let ax = target.x, ay = target.y;
        if (spec.gun.shellSpeed > 0 && target.speed) {
          const t = td / spec.gun.shellSpeed;
          const rad = target.heading / FULL * 2 * Math.PI;
          ax += Math.round(Math.cos(rad) * target.speed * t);
          ay += Math.round(Math.sin(rad) * target.speed * t);
        }
        if (spec.gun.mode === "none") {
          if (spec.secondary && u.reload2 === 0 && td <= spec.secondary.maxRange) { order.aimAt = [ax, ay]; order.fire = true; }
        } else if (spec.gun.mode === "direct") {
          order.aimAt = [ax, ay];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, ax, ay))) <= spec.gun.aimTolerance;
          const ammoOk = u.ammo === undefined || u.ammo === -1 || u.ammo > 0;
          if (u.reload === 0 && aimed && td <= spec.gun.maxRange && td >= (spec.gun.minRange || 0) && ammoOk) {
            if (spec.gun.lockTicks) order.target = target.id;
            order.fire = true;
          } else if (spec.gun.lockTicks) order.target = target.id;
        } else if (u.reload === 0 && td >= spec.gun.minRange && td <= spec.gun.maxRange && (u.ammo === undefined || u.ammo === -1 || u.ammo > 0)) {
          order.fire = [Math.round(ax), Math.round(ay)];
        }
      }
      units.push(order);
    });
    return { units };
  },
};
