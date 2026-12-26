// COMPACT_SPARE_FILE: which provider of the chain writes a compaction's summary, by how much of its weekly allowance is
// going spare. Off unless the variable names an absolute file. The file is written by something else (this process asks
// no provider for figures) and holds, per plan, the share still left and when the week ends:
//   { "at": <epoch s>, "plans": { "glm": { "left": <percent>, "reset": <epoch s> }, "claude-cli": ..., "codex-cli": ..., "agy-cli": ... } }
// Spare = the share left minus the share of the week still to run: above 0 a provider is used slower than its week.
// The chain is only re-sorted, so every model of it stays a fallback. A model without a usable figure, or with no more
// than its floor left (COMPACT_SPARE_FLOOR, percent, "10" or "10,codex-cli=30"; default 10), goes behind the others in
// the configured order. A file that is missing, not readable, or older than 30 minutes changes nothing.
import fs from 'node:fs';
import path from 'node:path';

const WEEK_S = 7 * 86400, STALE_S = 30 * 60, MAX_BYTES = 65536, FLOOR = 10;
const num = (v) => typeof v === 'number' && Number.isFinite(v);

export function spareFloors(spec) {
  const out = { '*': FLOOR };
  for (const part of String(spec ?? '').split(',')) {
    const m = /^\s*(?:([a-z-]+)\s*=\s*)?(\d{1,3}(?:\.\d+)?)\s*$/.exec(part);
    if (m && Number(m[2]) <= 100) out[m[1] || '*'] = Number(m[2]);
  }
  return out;
}

// `chain` (models in the configured order) re-sorted by the figures: { order, line }, `line` for the log. `planOf`: the
// plan a model is charged to. Models of one plan keep their order.
export function spareOrder(chain, planOf, figures, { now = Date.now() / 1000, floors = spareFloors() } = {}) {
  const seen = new Map();
  const spareOf = (plan) => {
    if (seen.has(plan)) return seen.get(plan);
    const f = figures && Object.hasOwn(figures, plan) ? figures[plan] : null;
    let r = { ok: false, text: `${plan} no figure` };
    if (num(f?.left) && f.left >= 0 && f.left <= 100 && num(f?.reset) && f.reset > now && f.reset - now <= WEEK_S + 3600) {
      const spare = f.left - Math.min(100, ((f.reset - now) / WEEK_S) * 100), floor = floors[plan] ?? floors['*'];
      const low = f.left <= floor;
      r = { ok: !low, spare, text: `${plan} ${spare >= 0 ? '+' : ''}${spare.toFixed(0)} (${f.left.toFixed(0)}% left${low ? `, floor ${floor}` : ''})` };
    }
    seen.set(plan, r);
    return r;
  };
  const rows = chain.map((m, i) => ({ m, i, ...spareOf(planOf(m)) }));
  const order = [...rows.filter((r) => r.ok).sort((a, b) => b.spare - a.spare || a.i - b.i), ...rows.filter((r) => !r.ok)].map((r) => r.m);
  return { order, line: `spare usage: ${order[0]} first; ${[...seen.values()].map((r) => r.text).join(', ')}` };
}

// The figures in the file, or { problem } (a fixed text: nothing of the file reaches the log).
export function readSpare(file, now = Date.now() / 1000) {
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return { problem: 'not a small regular file' };
    // no more than that is read, whatever the file grew to since
    const buf = Buffer.allocUnsafe(MAX_BYTES + 1);
    let n = 0;
    for (let got; n < buf.length && (got = fs.readSync(fd, buf, n, buf.length - n, null)) > 0;) n += got;
    if (n > MAX_BYTES) return { problem: 'not a small regular file' };
    const j = JSON.parse(buf.toString('utf8', 0, n));
    if (!num(j?.at) || !j.plans || typeof j.plans !== 'object') return { problem: 'not in the expected form' };
    if (now - j.at > STALE_S || j.at - now > 300) return { problem: 'out of date' };
    return { plans: j.plans };
  } catch (e) { return { problem: e?.code === 'ENOENT' ? 'missing' : 'not readable' }; } finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
}

// The chain in the order this compaction uses, from the environment. The same array when the setting is off.
export function spareOrderFromEnv(chain, planOf, log = () => {}, env = process.env) {
  const file = (env.COMPACT_SPARE_FILE || '').trim();
  if (!path.isAbsolute(file) || chain.length < 2) return chain;
  const got = readSpare(file);
  if (got.problem) { log(`spare usage: the file is ${got.problem}; configured order kept`); return chain; }
  const { order, line } = spareOrder(chain, planOf, got.plans, { floors: spareFloors(env.COMPACT_SPARE_FLOOR) });
  log(line);
  return order;
}
