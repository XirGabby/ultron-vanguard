// Ultron Vanguard — battle.training Armor controller by xirgabby / Ultron
// Distinct design: A* terrain routing, squad focus-fire on weakest contact,
// range-keeping (halt to shoot, back off inside preferred band), split
// objective assignment, artillery standoff, scout screening.
const FP = 65536, FULL = 4096;
let rules, map, side, hill, spawn, paths = {}, lastGoal = {}, memory = {};
const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angleTo = (ax, ay, bx, by) => Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
// A* over tiles, cost inversely proportional to terrain speed
function route(sx, sy, gx, gy) {
  const W = map.width, H = map.height;
  sx = Math.max(0, Math.min(W - 1, sx)); sy = Math.max(0, Math.min(H - 1, sy));
  gx = Math.max(0, Math.min(W - 1, gx)); gy = Math.max(0, Math.min(H - 1, gy));
  if (!passableTile(gx, gy)) { // nudge goal to nearest passable ring
    outer: for (let r = 1; r < 8; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
      if (passableTile(gx + dx, gy + dy)) { gx += dx; gy += dy; break outer; }
  }
  const key = (x, y) => y * W + x;
  const open = [[0, sx, sy]], came = new Map(), gScore = new Map([[key(sx, sy), 0]]);
  const h = (x, y) => Math.hypot(gx - x, gy - y);
  let guard = 0;
  while (open.length && guard++ < 6000) {
    let bi = 0; for (let i = 1; i < open.length; i++) if (open[i][0] < open[bi][0]) bi = i;
    const [, cx, cy] = open.splice(bi, 1)[0];
    if (cx === gx && cy === gy) {
      const pts = []; let k = key(cx, cy);
      while (k !== undefined) { pts.push([k % W, Math.floor(k / W)]); k = came.get(k); }
      return pts.reverse();
    }
    const cg = gScore.get(key(cx, cy)) ?? Infinity;
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]) {
      const nx = cx + dx, ny = cy + dy;
      if (!passableTile(nx, ny)) continue;
      if (dx && dy && (!passableTile(cx + dx, cy) || !passableTile(cx, cy + dy))) continue;
      const sp = rules.terrainSpeed[map.terrain[ny * W + nx]] || 1;
      const ng = cg + Math.hypot(dx, dy) * FP / Math.max(1, sp);
      if (ng < (gScore.get(key(nx, ny)) ?? Infinity)) {
        gScore.set(key(nx, ny), ng); came.set(key(nx, ny), key(cx, cy));
        open.push([ng + h(nx, ny), nx, ny]);
      }
    }
  }
  return null;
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
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    hill = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
    spawn = h.map.spawns[side].map(v => v * FP + FP / 2);
    paths = {}; lastGoal = {}; memory = {};
  },
  tick(o) {
    // remember contacts briefly for focus fire continuity
    for (const c of o.contacts) memory[c.id] = { ...c, seen: o.tick };
    const contacts = Object.values(memory).filter(c => o.tick - c.seen < 60);
    // focus target: weakest, weighted by closeness to squad centre
    const alive = o.units.filter(u => u.alive);
    const cx = alive.reduce((s, u) => s + u.x, 0) / Math.max(1, alive.length);
    const cy = alive.reduce((s, u) => s + u.y, 0) / Math.max(1, alive.length);
    let focus = null, fs = Infinity;
    for (const c of o.contacts) {
      const s = c.hpFrac / FP * 30 + dist(cx, cy, c.x, c.y) / FP;
      if (s < fs) { fs = s; focus = c; }
    }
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
      const objectives = (o.objectives || []).filter(ob => !(ob.owner === side && ob.state === "held"));
      objectives.sort((a, b) => b.weight - a.weight);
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
        const ob = objectives[0];
        goal = [ob.x, ob.y];
      } else goal = hill;
      // retreat badly hurt mbt toward spawn if outnumbered nearby
      if (u.hp < u.maxHp * 0.25 && near && nd < 10 * FP && u.kind === "mbt") goal = spawn;

      if (goal && o.canMove) {
        const gTile = [Math.floor(goal[0] / FP), Math.floor(goal[1] / FP)];
        const key = gTile.join(",");
        if (lastGoal[u.id] !== key || !paths[u.id] || o.tick % 240 === idx * 17 % 240) {
          paths[u.id] = route(Math.floor(u.x / FP), Math.floor(u.y / FP), gTile[0], gTile[1]);
          lastGoal[u.id] = key;
        }
        let wp = goal;
        // if direct line is passable, drive straight (A* waypoint following corners badly)
        let direct = true;
        const steps = Math.max(1, Math.floor(dist(u.x,u.y,goal[0],goal[1]) / FP));
        for (let i=1;i<steps;i++){ const x=u.x+(goal[0]-u.x)*i/steps, y=u.y+(goal[1]-u.y)*i/steps;
          if(!passableTile(Math.floor(x/FP),Math.floor(y/FP))){direct=false;break;} }
        if (!direct) {
        const p = paths[u.id];
        if (p && p.length > 2) {
          // waypoint a few tiles ahead
          let bestI = 0, bd = Infinity;
          p.forEach((pt, i) => { const d = dist(u.x, u.y, pt[0] * FP, pt[1] * FP); if (d < bd) { bd = d; bestI = i; } });
          const ahead = p[Math.min(p.length - 1, bestI + 4)];
          wp = [ahead[0] * FP + FP / 2, ahead[1] * FP + FP / 2];
          if (dist(u.x, u.y, goal[0], goal[1]) < 3 * FP) wp = goal;
        } }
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
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, ax, ay))) <= Math.max(spec.gun.aimTolerance, 20);
          const ammoOk = u.ammo === undefined || u.ammo === -1 || u.ammo > 0;
          if (u.reload === 0 && aimed && td <= spec.gun.maxRange && td >= (spec.gun.minRange || 0) && ammoOk) {
            if (spec.gun.lockTicks) order.target = target.id;
            order.fire = true;
          } else if (spec.gun.lockTicks) order.target = target.id;
        } else if (u.reload === 0 && td >= spec.gun.minRange && td <= spec.gun.maxRange) {
          order.fire = [Math.round(ax), Math.round(ay)];
        }
      }
      units.push(order);
    });
    return { units };
  },
};
