#!/usr/bin/env node
// AI 军团：派活前替主对话做检查，派出去以后记账。不联网，不调用任何模型，没有依赖。
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE = process.env.AI_LEGION_HOME ? resolve(process.env.AI_LEGION_HOME) : join(homedir(), ".ai-legion");
const BEGIN = "<!-- ai-legion:begin 由 ai-legion 写入，用 legion uninstall 撤掉 -->";
const END = "<!-- ai-legion:end -->";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_IDS = ["reasoningEffort", "effort", "thought_level"];
const RESULTS = ["pass", "block", "failed", "cancelled"];
const REVIEW = "review";

class Stop extends Error {}
const stop = (message) => { throw new Stop(message); };
const readJson = (file, what) => {
  let text;
  try { text = readFileSync(file, "utf8"); } catch { stop(`读不到${what}：${file}`); }
  try { return JSON.parse(text); } catch (error) { stop(`${what}不是有效的 JSON：${error.message}`); }
};
const saveText = (file, text) => {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o600;
  writeFileSync(temp, text, { mode });
  renameSync(temp, file);
};
const saveJson = (file, value) => saveText(file, `${JSON.stringify(value, null, 2)}\n`);
const sha = (text) => createHash("sha256").update(text).digest("hex");
const catalog = () => readJson(join(REPO, "models.json"), "模型档案");

// ---------- 模型和分工 ----------

export function familyOf(models, id) {
  return Object.keys(models.families).find((name) => new RegExp(models.families[name].match).test(id)) ?? null;
}
const versionOf = (id) => (id.match(/\d+/g) ?? []).map(Number);
const newer = (a, b) => {
  const [x, y] = [versionOf(a), versionOf(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  return 0;
};

// 每种模型只留最新的一版；同一版在几个账号里都有，就都留着
export function available(models, caps) {
  if (!Array.isArray(caps?.providers)) stop("能力清单里没有 providers，请按 SETUP.md 第 1 步重新保存");
  const found = {};
  for (const p of caps.providers) {
    if (!p.canRunChildTask || !p.providerInstanceId) continue;
    for (const m of p.models ?? []) {
      const family = familyOf(models, m.id);
      if (!family) continue;
      const effort = (m.options ?? []).find((o) => EFFORT_IDS.includes(o.id));
      (found[family] ??= []).push({
        family, vendor: models.families[family].vendor, model: m.id,
        instance: p.providerInstanceId, driver: p.driverKind ?? "", name: p.displayName ?? "",
        effortId: effort?.id ?? null, efforts: (effort?.values ?? []).filter((v) => EFFORTS.includes(v)),
      });
    }
  }
  for (const [family, list] of Object.entries(found)) {
    // 同一家公司自己的入口排在转接的入口前面
    const own = { anthropic: "claudeAgent", openai: "codex", google: "antigravity" }[models.families[family].vendor];
    list.sort((a, b) => newer(a.model, b.model) || Number(b.driver === own) - Number(a.driver === own));
    found[family] = list.filter((x) => x.model === list[0].model);
  }
  return found;
}

export function buildRoster(models, caps) {
  const found = available(models, caps);
  if (!Object.keys(found).length) stop("能力清单里没有认识的模型。请先在 T3 Code 的 Settings → Providers 里登录至少一家，或在 models.json 里补上你的模型");
  const roles = {};
  for (const [role, def] of Object.entries(models.roles)) {
    roles[role] = { use: def.use, effort: def.effort, from: def.from.filter((f) => found[f]).flatMap((f) => found[f]) };
  }
  const vendors = [...new Set(Object.values(found).flat().map((x) => x.vendor))];
  return { version: 1, savedAt: new Date().toISOString(), modelsAsOf: models.asOf, vendors, roles, found };
}

const pickEffort = (entry, wanted) => {
  if (!entry.efforts.length) return null;
  if (entry.efforts.includes(wanted)) return wanted;
  const rank = EFFORTS.indexOf(wanted);
  return entry.efforts.reduce((best, v) =>
    Math.abs(EFFORTS.indexOf(v) - rank) < Math.abs(EFFORTS.indexOf(best) - rank) ? v : best);
};

// ---------- 额度 ----------

export function parseQuota(text) {
  const manual = {};
  for (const part of String(text).split(",")) {
    const hit = /^([^=\s]+)=(\d{1,3})%?$/.exec(part.trim());
    if (!hit || Number(hit[2]) > 100) stop(`额度要写成 名称=剩余百分比，例如 codex=40。看不懂：${part}`);
    manual[hit[1]] = Number(hit[2]);
  }
  return manual;
}

// t3 usage limits 是较新版本的 T3 Code 才有的命令，没有就返回 null
export function readLimits(run = () => execFileSync("t3", ["usage", "limits"], {
  encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "ignore"], shell: process.platform === "win32",
})) {
  try {
    const report = JSON.parse(run());
    return Array.isArray(report.accounts) ? report : null;
  } catch { return null; }
}

export function remaining(entry, limits, manual = {}, now = Date.now()) {
  if (Object.hasOwn(manual, entry.instance)) return manual[entry.instance];
  if (Object.hasOwn(manual, entry.driver)) return manual[entry.driver];
  const same = (limits?.accounts ?? []).filter((a) => a.driver === entry.driver);
  const account = same.length === 1 ? same[0] : same.find((a) => entry.name && a.displayName === entry.name);
  if (!account) return null;
  const windows = (account.limits?.windows ?? []).filter((w) =>
    Number.isFinite(w.remainingPercent) && !(w.resetsAt && Date.parse(w.resetsAt) <= now) &&
    (!w.modelIds?.length || w.modelIds.includes(entry.model)));
  // 一个账号里几条额度线都要够，取最紧的
  return windows.length ? Math.min(...windows.map((w) => w.remainingPercent)) : null;
}

// ---------- 计划检查 ----------

const RISKY = [
  /(支付|付款|收款|扣款|退款|转账|结算|充值|提现|金额|余额|积分)/,
  /(登录|鉴权|权限|访问控制|密码|密钥|令牌|证书)/,
  /(删除|清空|清除|覆盖|销毁|迁移)[^，。；\n]{0,8}(数据|数据库|记录|用户|文件|备份|表)/,
  /(公开发布|对外发布|正式发布|上线|部署到生产|群发|发送(邮件|短信|消息))/,
  /\b(payments?|billing|checkout|refunds?|auth(entication|orization)?|permissions?|passwords?|secrets?|api[ _-]?keys?|credentials?|drop table|delete (all|data|users?|records?)|deploy|publish|release to prod\w*)\b/i,
];
const SECRET = /(-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[A-Za-z0-9-]{20,}|\bAIza[0-9A-Za-z_-]{35}\b)/;
const words = (t) => [t.goal, t.done, t.title].filter(Boolean).join("\n");
export const looksRisky = (t) => RISKY.some((r) => r.test(words(t)));
const isUrl = (s) => /^https?:\/\//i.test(s);

// 文件可能还没建出来，所以从最近的已有上级目录取真实位置，避免软链接绕过占用检查
export function realPath(path) {
  let head = path, tail = [];
  while (!existsSync(head) && dirname(head) !== head) { tail.unshift(basename(head)); head = dirname(head); }
  try { head = realpathSync.native(head); } catch { /* 用原路径 */ }
  return join(head, ...tail);
}
const fold = (p) => (process.platform === "linux" ? p : p.toLowerCase()).normalize("NFC");
export function overlap(a, b) {
  const [x, y] = [fold(a), fold(b)];
  const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
  return inside(x, y) || inside(y, x);
}

const list = (t, key) => {
  const v = t[key] ?? [];
  if (!Array.isArray(v) || v.some((s) => typeof s !== "string" || !s.trim())) stop(`${t.id} 的 ${key} 要写成一组文字`);
  return v;
};

export function normalize(plan, models, cwd = process.cwd()) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) stop("计划要写成一个 JSON 对象");
  if (typeof plan.goal !== "string" || !plan.goal.trim()) stop("计划缺少 goal：这批活要做成什么");
  if (typeof plan.project !== "string" || !plan.project.trim()) stop("计划缺少 project：项目的位置");
  if (!Array.isArray(plan.tasks) || !plan.tasks.length) stop("计划里没有 tasks");
  const project = realPath(resolve(cwd, plan.project));
  if (!existsSync(project) || !statSync(project).isDirectory()) stop(`项目目录不存在：${project}`);
  const known = ["id", "title", "role", "goal", "materials", "writes", "done", "after", "model", "effort", "risk", "priority", "isolated", "of", "subject", "level", "sameVendorOk"];
  const ids = new Set();
  const tasks = plan.tasks.map((t) => {
    if (!t || !/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(t.id ?? "")) stop(`任务编号只能用字母、数字、- 和 _，最长 40 个字：${t?.id}`);
    if (ids.has(t.id)) stop(`任务编号重复：${t.id}`);
    ids.add(t.id);
    const odd = Object.keys(t).filter((k) => !known.includes(k));
    if (odd.length) stop(`${t.id} 有不认识的字段：${odd.join("、")}`);
    if (t.role === "review-second") stop(`${t.id}：第二位审查由程序安排，请写 role 为 review、level 为 double`);
    if (!Object.hasOwn(models.roles, t.role ?? "")) stop(`${t.id} 的 role 不认识：${t.role}。用 legion roles 看有哪些`);
    if (typeof t.goal !== "string" || !t.goal.trim()) stop(`${t.id} 缺少 goal`);
    for (const [key, values] of [["risk", ["normal", "high"]], ["priority", Object.keys(models.reserve)], ["effort", EFFORTS], ["level", ["single", "double"]]]) {
      if (t[key] !== undefined && !values.includes(t[key])) stop(`${t.id} 的 ${key} 只能填 ${values.join("、")}`);
    }
    if (t.isolated !== undefined && typeof t.isolated !== "boolean") stop(`${t.id} 的 isolated 只能填 true 或 false`);
    if (t.model !== undefined && !Object.hasOwn(models.families, t.model)) stop(`${t.id} 点名的模型不认识：${t.model}。可以填 ${Object.keys(models.families).join("、")}`);
    const review = t.role === REVIEW;
    const writes = list(t, "writes").map((w) => {
      const full = realPath(isAbsolute(w) ? w : resolve(project, w));
      const rel = relative(project, full);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) stop(`${t.id} 要改的位置在项目外面：${w}`);
      return full;
    });
    if (review && writes.length) stop(`${t.id} 是审查，只看不改，不能填 writes`);
    if (!review && ["of", "subject", "level", "sameVendorOk"].some((k) => t[k] !== undefined)) stop(`${t.id} 不是审查，不能填 of、subject、level、sameVendorOk`);
    if (!review && (typeof t.done !== "string" || !t.done.trim())) stop(`${t.id} 缺少 done：怎么算做完`);
    if (review && (typeof t.subject !== "string" || !t.subject.trim())) stop(`${t.id} 缺少 subject：给这件事起一个固定的名字，返工后再审用同一个`);
    if (review && !t.level) stop(`${t.id} 缺少 level：普通功能填 single，涉及钱、权限、密钥、删数据、对外发布填 double`);
    if (review && t.sameVendorOk !== undefined && (typeof t.sameVendorOk !== "string" || !t.sameVendorOk.trim())) stop(`${t.id} 的 sameVendorOk 要写用户同意时的原话`);
    if (review && t.level === "double" && t.model) stop(`${t.id} 是两家各审各的，不能只点名一个模型`);
    const materials = list(t, "materials");
    if (t.role === "public" && (writes.length || materials.some((m) => !isUrl(m)))) stop(`${t.id} 是公开调研，只能给公开网址，不能给本机文件，也不能改文件`);
    if (SECRET.test(JSON.stringify(t))) stop(`${t.id} 里像是有密钥或口令。任务正文会发给模型公司，请拿掉`);
    const of = review ? list(t, "of") : [];
    if (review && !of.length && !materials.length) stop(`${t.id} 要写清审什么：用 of 指本批的任务，或用 materials 指已有的文件`);
    return { ...t, writes, materials, of, after: [...new Set([...list(t, "after"), ...of])], priority: t.priority ?? "normal", isolated: t.isolated ?? false };
  });
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const t of tasks) for (const id of t.after) if (!byId.has(id)) stop(`${t.id} 要等的任务不存在：${id}`);
  const before = new Map();
  const walk = (id, path = []) => {
    if (path.includes(id)) stop(`任务互相等，永远开始不了：${[...path, id].join(" → ")}`);
    if (!before.has(id)) before.set(id, new Set(byId.get(id).after.flatMap((x) => [x, ...walk(x, [...path, id])])));
    return before.get(id);
  };
  tasks.forEach((t) => walk(t.id));
  for (const [i, a] of tasks.entries()) for (const b of tasks.slice(i + 1)) {
    if (a.isolated || b.isolated || before.get(a.id).has(b.id) || before.get(b.id).has(a.id)) continue;
    const hit = a.writes.find((x) => b.writes.some((y) => overlap(x, y)));
    if (hit) stop(`${a.id} 和 ${b.id} 会同时改 ${relative(project, hit) || "整个项目"}。让一个等另一个（after），或把文件分开`);
  }
  for (const t of tasks) {
    if (t.role === REVIEW || !t.writes.length) continue;
    const high = t.risk === "high" || (t.risk === undefined && looksRisky(t));
    t.high = high;
    if (!high) continue;
    if (!tasks.some((r) => r.role === REVIEW && r.level === "double" && r.of.includes(t.id))) {
      stop(`${t.id} 涉及钱、权限、密钥、删数据或对外发布，要在同一份计划里安排 level 为 double 的审查。${t.risk ? "" : "如果只是文字里提到，并不会改到这些行为，请写 risk 为 normal"}`);
    }
  }
  return { goal: plan.goal.trim(), project, tasks };
}

// ---------- 记录 ----------

const runsDir = () => join(STATE, "runs");
export function loadRuns() {
  if (!existsSync(runsDir())) return [];
  return readdirSync(runsDir()).filter((f) => f.endsWith(".json")).sort().map((f) => readJson(join(runsDir(), f), "派活记录"));
}
const saveRun = (run) => saveJson(join(runsDir(), `${run.id}.json`), run);
const openParts = (run) => run.parts.filter((p) => !p.result);

function withLock(work) {
  const lock = join(STATE, "lock");
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  for (let i = 0; ; i++) {
    try { mkdirSync(lock); break; } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let age = 0;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
      if (age > 60000) { try { rmdirSync(lock); } catch { /* 别人先清掉了 */ } continue; }
      if (i > 50) stop("另一个对话正在登记，请稍后再试");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  try { return work(); } finally { try { rmdirSync(lock); } catch { /* 已经没了 */ } }
}

// 审查前后比对文件，确认审的是同一版
export function fingerprint(paths) {
  const hash = createHash("sha256");
  let count = 0;
  const visit = (path) => {
    let info;
    try { info = lstatSync(path); } catch { hash.update(`${path}\0缺\0`); return; }
    if (info.isDirectory()) {
      for (const name of readdirSync(path).sort()) if (![".git", "node_modules", ".DS_Store"].includes(name)) visit(join(path, name));
      return;
    }
    if (++count > 20000) stop("要审的文件太多，请把范围写小一点");
    hash.update(`${path}\0`);
    if (info.isFile()) hash.update(sha(readFileSync(path)));
  };
  [...paths].sort().forEach(visit);
  return hash.digest("hex");
}

export const roundsDone = (runs, project, subject) => new Set(runs.filter((r) => r.project === project).flatMap((r) =>
  r.tasks.filter((t) => t.role === REVIEW && t.subject === subject &&
    r.parts.some((p) => p.task === t.id && ["pass", "block"].includes(p.result))).map((t) => `${r.id}/${t.id}`))).size;

// ---------- 选人 ----------

export function assign(plan, roster, models, { limits = null, manual = {}, runs = [] } = {}) {
  const parts = [], notes = [];
  const usable = (entry, priority) => {
    const left = remaining(entry, limits, manual);
    return { left, ok: left === null || left > models.reserve[priority] };
  };
  const choose = (task, role, banned = null) => {
    const label = role === "review-second" ? `${task.id} 的第二家审查` : task.id;
    const pool = task.model ? roster.found[task.model] ?? [] : roster.roles[role]?.from ?? [];
    if (task.model && !pool.length) stop(`${label} 点名用 ${task.model}，但这台电脑上没有。请告诉用户，由用户决定换谁`);
    const fits = pool.filter((e) => e.vendor !== banned);
    if (!fits.length) return null;
    const skipped = [];
    // 同一个模型有几个账号时，先用剩得多的
    const order = [...new Set(fits.map((e) => e.model))].flatMap((m) => fits.filter((e) => e.model === m)
      .map((e) => ({ e, left: remaining(e, limits, manual) })).sort((a, b) => (b.left ?? -1) - (a.left ?? -1)).map((x) => x.e));
    for (const entry of order) {
      const { left, ok } = usable(entry, task.priority);
      if (!ok) { skipped.push(`${entry.model}（${entry.instance}）只剩 ${left}%`); continue; }
      const floor = role.startsWith(REVIEW) || task.high ? "high" : null;
      let wanted = task.effort ?? models.roles[role].effort;
      if (floor && EFFORTS.indexOf(wanted) < EFFORTS.indexOf(floor)) wanted = floor;
      if (skipped.length) notes.push(`${label} 改用 ${entry.model}，因为 ${skipped.join("，")}`);
      if (left === null) notes.push(`${label} 用的 ${entry.instance} 读不到额度，派之前请用户看一眼 T3 Code 的 Usage 页`);
      return { model: entry.model, family: entry.family, vendor: entry.vendor, instance: entry.instance, effortId: entry.effortId, effort: pickEffort(entry, wanted), left };
    }
    stop(`${label} 找不到额度够的模型：${skipped.join("，")}。${task.model ? "这是点名的模型，请告诉用户，不要自己换人" : "可以等额度恢复，或请用户决定"}`);
  };
  for (const task of plan.tasks) {
    if (task.role !== REVIEW) {
      const who = choose(task, task.role) ?? stop(`${task.id}：你现有的模型里没有能做 ${task.role} 的`);
      parts.push({ key: task.id, task: task.id, role: task.role, who });
      continue;
    }
    const done = roundsDone(runs, plan.project, task.subject);
    const max = task.level === "double" ? 3 : 1;
    if (done >= max) {
      stop(max === 3 ? `“${task.subject}”已经审了 ${done} 轮。最多三轮，请把剩下的问题交给用户决定`
        : `“${task.subject}”已经审过一轮。普通审查只审一轮，修完由你自己测。如果改动变成高风险，请写 level 为 double`);
    }
    task.round = done + 1;
    const first = choose(task, REVIEW) ?? stop(`${task.id}：没有能做审查的模型`);
    parts.push({ key: task.level === "double" ? `${task.id}-a` : task.id, task: task.id, role: REVIEW, who: first });
    if (task.level !== "double") continue;
    let second = choose(task, "review-second", first.vendor);
    if (!second) {
      if (!task.sameVendorOk) stop(`${task.id} 需要两家公司的模型各审各的，你只接了一家。请用户再登录一家；或者问清楚用户，愿意只用一家的话，把用户的原话写进 sameVendorOk`);
      second = choose(task, "review-second");
      notes.push(`${task.id} 只有一家公司的模型，两份审查来自同一家，把关会弱一些`);
    }
    parts.push({ key: `${task.id}-b`, task: task.id, role: "review-second", who: second });
  }
  return { parts, notes };
}

function conflicts(plan, runs) {
  const out = [];
  for (const run of runs) for (const part of openParts(run)) {
    const other = run.tasks.find((t) => t.id === part.task);
    if (other.isolated) continue;
    for (const task of plan.tasks) {
      if (task.isolated) continue;
      const hit = task.writes.find((x) => other.writes.some((y) => overlap(x, y)));
      if (hit) out.push(`${task.id} 要改的 ${hit} 正由批次 ${run.id} 的 ${part.key} 占用`);
    }
  }
  return out;
}

// ---------- 任务单 ----------

const T3_ROLE = { ui: "implementation", backend: "implementation", hard: "implementation", visual: "design", research: "research", public: "research", "second-look": "research", execute: "test", review: "review", "review-second": "review" };

export function brief(run, part) {
  const task = run.tasks.find((t) => t.id === part.task);
  const review = task.role === REVIEW;
  const rel = (p) => relative(run.project, p) || "整个项目";
  const lines = ["【派来的任务】", "你是被派来做其中一步的。看不到主对话和用户说过的话，以下面写的为准。", "",
    `整件事：${run.goal}`, `项目位置：${run.project}`, "", `你这一步：${task.goal}`];
  if (task.done) lines.push("", `怎么算做完：${task.done}`);
  if (task.materials.length) lines.push("", "先看这些：", ...task.materials.map((m) => `- ${isUrl(m) ? m : resolve(run.project, m)}`));
  const earlier = task.after.map((id) => {
    const t = run.tasks.find((x) => x.id === id);
    const p = run.parts.filter((x) => x.task === id);
    return `- ${id}（${t.goal}）${t.writes.length ? `\n  改动位置：${t.writes.map(rel).join("、")}` : ""}${t.isolated ? "\n  它在单独的项目文件里做，改动可能还没合回来" : ""}\n  交回时说：${p.map((x) => x.note).filter(Boolean).join("；") || "没有留说明"}`;
  });
  if (earlier.length) lines.push("", review ? "要审的是这些，交回时说的话只当线索，自己核实：" : "前面几步的结果：", ...earlier);
  if (review) {
    lines.push("", `这是第 ${task.round} 轮审查。你和做这件事的不是同一个对话。${task.level === "double" ? "另一家公司的模型也在审，你们互相看不到，各审各的。" : ""}`, "",
      "规矩：",
      "- 只看不改。不改文件，不提交，不发布，也不要顺手修。可以运行只读的检查和测试。",
      "- 找真的会出事的问题。每一条写清：在哪里、怎么操作会出现、会造成什么后果。没有证据的猜测单独列，不算问题。",
      "- 会出错、丢数据、泄露、多扣钱、让人用不了的，标“阻断”。其余标“建议”。",
      "- 没查到的部分要写明没查，不要写成没问题。", "",
      "交回时第一行只写“结论：放行”或“结论：不放行”。有任何一条阻断就是不放行。");
  } else {
    lines.push("", task.writes.length ? `只能改这些：\n${task.writes.map((w) => `- ${rel(w)}`).join("\n")}` : "这一步只读，不改任何文件。", "",
      "规矩：",
      "- 只做这一步。需要改清单以外的地方，停下来说明，不要自己扩大范围。",
      "- 改之前先看文件现在的样子。有别人刚改的内容，保留下来并说明。",
      "- 不删数据，不花钱，不对外发布，不推送，不改权限和密钥，不给别人发消息。",
      "- 自己照真实用法测过再交。没测的、没做完的，如实写。", "",
      "交回时写：做了什么、改了哪些文件、怎么验证的、还有什么没解决。");
  }
  lines.push("", "不要再派别的模型，也不要直接找用户。拿不准的写在交回的内容里。");
  return lines.join("\n");
}

function call(run, part) {
  const task = run.tasks.find((t) => t.id === part.task);
  return {
    part: part.key, tool: "delegate_task",
    args: {
      clientRequestId: `legion-${run.id}-${part.key}`,
      title: `${part.key} · ${(task.title ?? task.goal).split("\n")[0].slice(0, 40)}`,
      role: T3_ROLE[part.role] ?? "general", mode: "async", isolation: task.isolated ? "worktree" : "shared",
      target: { providerInstanceId: part.who.instance, model: part.who.model, ...(part.who.effortId ? { options: { [part.who.effortId]: part.who.effort } } : {}) },
      task: brief(run, part),
    },
  };
}

// 前面几步都放行了，而且自己还没给出过参数，才轮到它
function release(run) {
  const passed = (id) => run.parts.filter((p) => p.task === id).every((p) => p.result === "pass");
  const ready = run.parts.filter((p) => !p.result && !p.readyAt && run.tasks.find((t) => t.id === p.task).after.every(passed));
  for (const part of ready) {
    part.readyAt = new Date().toISOString();
    const task = run.tasks.find((t) => t.id === part.task);
    if (task.role === REVIEW) part.before = fingerprint(reviewed(run, task));
  }
  return ready.map((p) => call(run, p));
}
const reviewed = (run, task) => [
  ...task.of.flatMap((id) => run.tasks.find((t) => t.id === id)).filter((t) => !t.isolated).flatMap((t) => t.writes),
  ...task.materials.filter((m) => !isUrl(m)).map((m) => resolve(run.project, m)),
];

// ---------- 命令 ----------

const roster = () => {
  const file = join(STATE, "roster.json");
  if (!existsSync(file)) stop("还没有配置。请先照 SETUP.md 做一遍");
  return readJson(file, "分工表");
};
const line = (w) => `${w.model}${w.effort ? ` · ${w.effort}` : ""}（${w.instance}${w.left === null || w.left === undefined ? "，额度未知" : `，剩 ${w.left}%`}）`;

function prepare(file, opts) {
  const models = catalog();
  const plan = normalize(readJson(resolve(file), "计划"), models, dirname(resolve(file)));
  const runs = loadRuns();
  const busy = conflicts(plan, runs);
  if (busy.length) stop(`${busy.join("\n")}\n先等它做完并登记，或把文件分开`);
  const { parts, notes } = assign(plan, roster(), models, { limits: readLimits(), manual: opts.quota ? parseQuota(opts.quota) : {}, runs });
  const lessons = runs.flatMap((r) => r.parts.filter((p) => p.lesson).map((p) => ({ role: p.role, family: p.who.family, project: r.project, text: p.lesson })))
    .filter((l) => parts.some((p) => p.role === l.role || p.who.family === l.family)).slice(-5);
  return { plan, parts, notes: [...new Set(notes)], lessons };
}
function describe({ plan, parts, notes, lessons }) {
  const out = [`目标：${plan.goal}`, ""];
  for (const part of parts) {
    const t = plan.tasks.find((x) => x.id === part.task);
    out.push(`${part.key}　${line(part.who)}`, `  ${t.goal.split("\n")[0]}`);
    if (t.writes.length) out.push(`  可以改：${t.writes.map((w) => relative(plan.project, w) || "整个项目").join("、")}`);
    if (t.after.length) out.push(`  要等：${t.after.join("、")}`);
    if (t.round) out.push(`  第 ${t.round} 轮审查，${t.level === "double" ? "两家各审各的" : "审一轮"}`);
  }
  if (notes.length) out.push("", "注意：", ...notes.map((n) => `- ${n}`));
  if (lessons.length) out.push("", "以前的教训：", ...lessons.map((l) => `- ${l.family}：${l.text}`));
  return out.join("\n");
}
const showCalls = (calls) => calls.length
  ? `照下面的参数调用 delegate_task，一项一次：\n${JSON.stringify(calls, null, 2)}` : "现在没有可以开始的任务。";

const findRun = (id) => {
  if (!/^[\w-]+$/.test(id ?? "")) stop("请写批次号，用 legion status 查");
  const file = join(runsDir(), `${id}.json`);
  if (!existsSync(file)) stop(`没有这个批次：${id}`);
  return readJson(file, "派活记录");
};
const findPart = (run, key) => run.parts.find((p) => p.key === key) ?? stop(`批次 ${run.id} 里没有 ${key}。有：${run.parts.map((p) => p.key).join("、")}`);

const TARGETS = () => ({
  claudeAgent: join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "CLAUDE.md"),
  codex: join(process.env.CODEX_HOME || join(homedir(), ".codex"), "AGENTS.md"),
  antigravity: join(homedir(), ".gemini", "GEMINI.md"),
});
const ruleBlock = () => `${BEGIN}\n${readFileSync(join(REPO, "rules/main.md"), "utf8").replaceAll("{{HOME}}", REPO).trim()}\n${END}`;

export function placeBlock(text, block) {
  const [starts, ends] = [text.split(BEGIN).length - 1, text.split(END).length - 1];
  if (starts !== ends || starts > 1) stop("规则文件里 ai-legion 的标记不完整，请先手动清理，再重新运行");
  if (!starts) return block ? `${text.trimEnd()}${text.trim() ? "\n\n" : ""}${block}\n` : text;
  const [from, to] = [text.indexOf(BEGIN), text.indexOf(END) + END.length];
  if (to < from) stop("规则文件里 ai-legion 的标记顺序不对，请先手动清理，再重新运行");
  if (block) return text.slice(0, from) + block + text.slice(to);
  const [head, tail] = [text.slice(0, from).trimEnd(), text.slice(to).trimStart()];
  return head && tail ? `${head}\n\n${tail}` : head ? `${head}\n` : tail;
}

// 先算出要改什么和一个确认码；带着同一个确认码再来一次才写入，中间文件变了就作废
function applyChanges(changes, extra, opts, next) {
  const code = sha(JSON.stringify([changes, extra])).slice(0, 10);
  if (!opts.write) return `${next}\n\n用户同意后，原命令加上 --write ${code}`;
  if (opts.write !== code) stop("要改的内容和刚才给用户看的不一样了。请去掉 --write 重新看一遍");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const saved = [];
  for (const [i, c] of changes.entries()) {
    if (c.before !== null) {
      const backup = join(STATE, "backups", stamp, `${i + 1}-${basename(c.file)}`);
      saveText(backup, c.before);
      saved.push({ file: c.file, backup });
    }
  }
  if (saved.length) saveJson(join(STATE, "backups", stamp, "清单.json"), saved);
  for (const c of changes) saveText(c.file, c.after);
  return saved.length ? `已写入。原来的内容备份在 ${join(STATE, "backups", stamp)}` : "已写入。";
}
const change = (path, block) => {
  const file = existsSync(path) ? realpathSync(path) : path;
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  const after = placeBlock(before ?? "", block);
  return { path, file, before, after };
};

const commands = {
  setup(args, opts) {
    if (!opts.caps) stop("用法：legion setup --caps 能力清单.json。清单怎么来见 SETUP.md 第 1 步");
    const models = catalog();
    const table = buildRoster(models, readJson(resolve(opts.caps), "能力清单"));
    const drivers = new Set(Object.values(table.found).flat().map((e) => e.driver));
    const targets = Object.entries(TARGETS()).filter(([d]) => drivers.has(d)).map(([, f]) => f);
    targets.push(...(opts.file ?? []).map((f) => resolve(f)));
    const block = ruleBlock();
    const seen = new Set();
    const changes = targets.map((f) => change(f, block)).filter((c) => !seen.has(c.file) && seen.add(c.file) && c.before !== c.after);
    const { savedAt, ...stable } = table;
    const out = ["分工（按你现有的模型）："];
    for (const [role, r] of Object.entries(table.roles)) {
      let from = r.from;
      if (role === "review-second") from = from.filter((e) => e.vendor !== table.roles.review.from[0]?.vendor);
      const names = [...new Set(from.map((e) => e.model))];
      out.push(`- ${r.use}：${names[0] ?? "没有合适的"}${names[1] ? `，备选 ${names[1]}` : ""}`);
    }
    if (table.vendors.length < 2) out.push("", "只接了一家公司的模型。高风险的活需要两家各审各的，到时会停下来问用户。");
    out.push("", `会写入分工表：${join(STATE, "roster.json")}`);
    if (changes.length) out.push("", "会改这些全局规则文件，原有内容不动：",
      ...changes.map((c) => `- ${c.path}${c.path === c.file ? "" : `（实际位置 ${c.file}）`}：${c.before === null ? "新建" : c.before.includes(BEGIN) ? "更新 ai-legion 那一段" : "在末尾加一段"}`),
      "", "加的内容：", "", block);
    else out.push("", "全局规则文件不用改。");
    const codex = join(dirname(TARGETS().codex), "AGENTS.override.md");
    if (drivers.has("codex") && existsSync(codex)) out.push("", `注意：你有 ${codex}，Codex 会优先读它，读不到新加的规则。要用的话，请用户决定是否加上 --file "${codex}"`);
    const result = applyChanges(changes, stable, opts, out.join("\n"));
    if (opts.write) saveJson(join(STATE, "roster.json"), table);
    return result;
  },
  uninstall(args, opts) {
    const files = [...new Set([...Object.values(TARGETS()), join(dirname(TARGETS().codex), "AGENTS.override.md"), ...(opts.file ?? []).map((f) => resolve(f))])].filter(existsSync);
    const seen = new Set();
    const changes = files.map((f) => change(f, null)).filter((c) => !seen.has(c.file) && seen.add(c.file) && c.before !== c.after);
    if (!changes.length) return "规则文件里没有 ai-legion 的内容。";
    return applyChanges(changes, null, opts, `会从这些文件里去掉 ai-legion 那一段，其他内容不动：\n${changes.map((c) => `- ${c.path}`).join("\n")}\n\n分工表和派活记录留在 ${STATE}，不需要的话由用户自己删。`);
  },
  roles() {
    const table = existsSync(join(STATE, "roster.json")) ? roster() : null;
    return Object.entries(catalog().roles).filter(([r]) => r !== "review-second")
      .map(([r, d]) => `${r}　${d.use}${table ? `　→ ${table.roles[r]?.from[0]?.model ?? "没有合适的"}` : ""}`).join("\n");
  },
  check([file], opts) {
    if (!file) stop("用法：legion check 计划.json");
    return `可以派。\n\n${describe(prepare(file, opts))}`;
  },
  start([file], opts) {
    if (!file) stop("用法：legion start 计划.json");
    return withLock(() => {
      const ready = prepare(file, opts);
      const now = new Date();
      const run = {
        id: `${now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-")}-${randomBytes(2).toString("hex")}`,
        startedAt: now.toISOString(), goal: ready.plan.goal, project: ready.plan.project, tasks: ready.plan.tasks, parts: ready.parts,
      };
      const calls = release(run);
      saveRun(run);
      return `批次 ${run.id}\n\n${describe(ready)}\n\n${showCalls(calls)}`;
    });
  },
  sent([id, key, taskId]) {
    if (!taskId) stop("用法：legion sent 批次 编号 taskId");
    return withLock(() => {
      const run = findRun(id), part = findPart(run, key);
      if (!part.readyAt) stop(`${key} 还没轮到，不该派出去`);
      if (part.taskId && part.taskId !== taskId) stop(`${key} 已经记过另一个 taskId：${part.taskId}。先核实是不是派了两次`);
      part.taskId = taskId;
      saveRun(run);
      return "记下了。";
    });
  },
  done([id, key], opts) {
    if (!RESULTS.includes(opts.result)) stop(`用法：legion done 批次 编号 --result ${RESULTS.join("|")} --note "做了什么，怎么验证的"`);
    return withLock(() => {
      const run = findRun(id), part = findPart(run, key), task = run.tasks.find((t) => t.id === part.task);
      if (part.result) stop(`${key} 已经登记过：${part.result}`);
      if (!part.readyAt && opts.result !== "cancelled") stop(`${key} 还没轮到。不做了请填 cancelled`);
      if (opts.result === "block" && task.role !== REVIEW) stop("block 只用于审查没放行。没做成请填 failed");
      if (["pass", "block"].includes(opts.result) && !opts.note?.trim()) stop("请用 --note 写一句做了什么、怎么验证的，后面的人要看");
      if (task.role === REVIEW && ["pass", "block"].includes(opts.result) && fingerprint(reviewed(run, task)) !== part.before) {
        stop(`审查期间文件变了，这份结论对不上现在的文件。先查清是谁改的，把 ${key} 登记成 cancelled，再重新送审`);
      }
      Object.assign(part, { result: opts.result, endedAt: new Date().toISOString(), note: opts.note?.trim() ?? "", ...(opts.lesson ? { lesson: opts.lesson.trim() } : {}) });
      const calls = release(run);
      saveRun(run);
      const left = openParts(run);
      const stuck = left.filter((p) => !p.readyAt);
      const out = [`${key} 已登记：${opts.result}。`];
      if (calls.length) out.push("", showCalls(calls));
      else if (!left.length) out.push("这一批都结束了。自己按真实用法再走一遍，然后告诉用户。");
      else if (stuck.length === left.length) out.push(`前面没过，${stuck.map((p) => p.key).join("、")} 不会开始。请登记成 cancelled，处理好以后另写一份计划。`);
      else out.push(`还在等：${left.filter((p) => p.readyAt).map((p) => p.key).join("、")}`);
      return out.join("\n");
    });
  },
  status([id]) {
    const runs = id ? [findRun(id)] : loadRuns().filter((r) => openParts(r).length);
    if (!runs.length) return "没有在进行的活。";
    return runs.map((run) => [`批次 ${run.id}　${run.goal}`, `  ${run.project}`, ...run.parts.map((p) => {
      const state = p.result ?? (p.taskId ? `在做，taskId ${p.taskId}` : p.readyAt ? "给过参数，没有记 taskId，先核实有没有派出去" : "还没轮到");
      return `  ${p.key}　${p.who.model}　${state}${p.note ? `　${p.note}` : ""}`;
    })].join("\n")).join("\n\n");
  },
  report() {
    const parts = loadRuns().flatMap((r) => r.parts).filter((p) => p.result);
    if (!parts.length) return "还没有做完的活。";
    const rows = {};
    for (const p of parts) {
      const row = (rows[p.who.model] ??= { did: 0, bad: 0, reviews: 0, blocks: 0, lessons: [] });
      if (p.role.startsWith(REVIEW)) { if (p.result === "pass" || p.result === "block") row.reviews++; if (p.result === "block") row.blocks++; }
      else { if (p.result === "pass") row.did++; if (p.result === "failed") row.bad++; }
      if (p.lesson) row.lessons.push(p.lesson);
    }
    return Object.entries(rows).map(([m, r]) => [`${m}　做成 ${r.did}，没做成 ${r.bad}，审查 ${r.reviews}，其中没放行 ${r.blocks}`, ...r.lessons.slice(-3).map((l) => `  - ${l}`)].join("\n")).join("\n");
  },
  doctor() {
    const out = [`Node ${process.versions.node}`, `仓库 ${REPO}`];
    const table = existsSync(join(STATE, "roster.json")) ? roster() : null;
    out.push(table ? `分工表 ${table.savedAt.slice(0, 10)}，${table.vendors.length} 家公司` : "还没有分工表，请照 SETUP.md 配置");
    if (table && table.modelsAsOf !== catalog().asOf) out.push("模型档案更新过，请重新跑一次 setup");
    for (const f of Object.values(TARGETS())) {
      const text = existsSync(f) ? readFileSync(f, "utf8") : "";
      out.push(`${f}　${text.includes(ruleBlock()) ? "规则是最新的" : text.includes(BEGIN) ? "规则是旧的，或仓库换了位置，请重新跑一次 setup" : "没有写入规则"}`);
    }
    out.push(readLimits() ? "能读到额度" : "读不到额度（T3 Code 版本较旧，或没在运行）。派活时用 --quota 手动告诉它");
    return out.join("\n");
  },
  help: () => `legion：派活前的检查和记账

  setup --caps 清单.json      按你有的模型分工，列出要改什么
  roles                       有哪些活，分别给谁
  check 计划.json             检查计划，不登记
  start 计划.json             检查并登记，给出 delegate_task 的参数
  sent 批次 编号 taskId       记下派出去的任务
  done 批次 编号 --result …   登记结果，给出下一步
  status [批次]               没做完的活
  report                      各模型做过多少、教训
  doctor                      检查安装
  uninstall                   撤掉写进规则文件的内容

  check 和 start 可以加 --quota codex=40,claudeAgent=65`,
};

export function parseArgs(argv) {
  const args = [], opts = {};
  const allowed = ["caps", "write", "file", "quota", "result", "note", "lesson"];
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) { args.push(argv[i]); continue; }
    const key = argv[i].slice(2);
    if (!allowed.includes(key)) stop(`不认识的选项：${argv[i]}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) stop(`${argv[i - 1]} 后面要写内容`);
    if (key === "file") (opts.file ??= []).push(value); else opts[key] = value;
  }
  return { args, opts };
}

const direct = process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct) {
  try {
    const [name = "help", ...rest] = process.argv.slice(2);
    const command = Object.hasOwn(commands, name) ? commands[name] : ["-h", "--help"].includes(name) ? commands.help : stop(`没有这个命令：${name}。用 legion help 看有哪些`);
    const { args, opts } = parseArgs(rest);
    console.log(command(args, opts));
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
