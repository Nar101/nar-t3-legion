#!/usr/bin/env node
// AI 军团：派活前替主对话做检查，派出去以后记账。不联网，不调用任何模型，没有依赖。
import { execSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, existsSync, fstatSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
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
const TITLE = "## AI 军团：派活规矩";
const QUOTA_HOURS = 5;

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

// 用户自己的调整放在仓库外面，更新仓库时不会冲突
export function mergeModels(base, own = {}) {
  const out = structuredClone(base);
  const odd = Object.keys(own).filter((k) => !["families", "roles", "reserve"].includes(k));
  if (odd.length) stop(`你自己的模型档案里有不认识的部分：${odd.join("、")}。只能写 families、roles、reserve`);
  for (const part of ["families", "roles"]) for (const [name, value] of Object.entries(own[part] ?? {})) out[part][name] = { ...out[part][name], ...value };
  Object.assign(out.reserve, own.reserve);
  for (const [name, f] of Object.entries(out.families)) {
    if (!f.vendor || !f.match) stop(`模型档案里的 ${name} 缺少 vendor 或 match`);
    try { new RegExp(f.match); } catch { stop(`模型档案里 ${name} 的 match 写错了：${f.match}`); }
  }
  for (const [name, r] of Object.entries(out.roles)) {
    if (!Object.hasOwn(base.roles, name)) stop(`模型档案里多了一种不认识的活：${name}`);
    const lost = (Array.isArray(r.from) ? r.from : [""]).filter((f) => !Object.hasOwn(out.families, f));
    if (lost.length) stop(`${name} 的 from 里有不认识的模型：${lost.join("、")}`);
  }
  for (const [name, n] of Object.entries(out.reserve)) if (!Object.hasOwn(base.reserve, name) || !(n >= 0 && n < 100)) stop(`reserve 里的 ${name} 写错了`);
  return out;
}
const catalog = () => {
  const own = join(STATE, "models.json");
  return mergeModels(readJson(join(REPO, "models.json"), "模型档案"), existsSync(own) ? readJson(own, "你自己的模型档案") : {});
};

// ---------- 模型和分工 ----------

export function familyOf(models, id) {
  return Object.keys(models.families).find((name) => new RegExp(models.families[name].match).test(id)) ?? null;
}
// 名字后面的日期不算版本号
const versionOf = (id) => (id.match(/\d+/g) ?? []).filter((n) => n.length < 6).map(Number);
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
  // 同一种入口登录了几个账号时，额度必须对得上名字才算数
  const same = (e, test) => caps.providers.filter((p) => (p.driverKind ?? "") === e.driver && test(p)).length === 1;
  for (const e of Object.values(found).flat()) Object.assign(e, { only: same(e, () => true), named: same(e, (p) => (p.displayName ?? "") === e.name) });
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

export function parseQuota(text, known = null) {
  const manual = {};
  for (const part of String(text).split(",")) {
    const hit = /^([^=\s]+)=(ok|\d{1,3})%?$/.exec(part.trim());
    if (!hit || Number(hit[2]) > 100) stop(`额度要写成 名称=剩余百分比，例如 codex=40；用户看过说够用，就写 codex=ok。看不懂：${part}`);
    if (known && !known.includes(hit[1])) stop(`没有叫 ${hit[1]} 的账号。可以填 ${known.join("、")}`);
    manual[hit[1]] = hit[2] === "ok" ? "ok" : Number(hit[2]);
  }
  return manual;
}

// t3 usage limits 是较新版本的 T3 Code 才有的命令，没有就返回 null
export function readLimits(run = () => execSync("t3 usage limits", { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "ignore"] })) {
  try {
    const report = JSON.parse(run());
    return Array.isArray(report.accounts) ? report : null;
  } catch { return null; }
}

// 返回剩余百分比；"ok" 是用户看过说够用；null 是不知道
export function remaining(entry, limits, manual = {}, fresh = {}, now = Date.now()) {
  if (Object.hasOwn(manual, entry.instance)) return manual[entry.instance];
  const same = (limits?.accounts ?? []).filter((a) => a.driver === entry.driver);
  const named = same.filter((a) => entry.name && entry.named && a.displayName === entry.name);
  const account = same.length === 1 && entry.only ? same[0] : named.length === 1 ? named[0] : null;
  const before = Object.hasOwn(fresh, entry.instance) ? fresh[entry.instance] : null;
  if (!account) return before;
  const windows = (account.limits?.windows ?? []).filter((w) =>
    !(w.resetsAt && Date.parse(w.resetsAt) <= now) && (!w.modelIds?.length || w.modelIds.includes(entry.model)));
  // 有一条线读不出来：没人说过够用就算不知道，说过也不能盖住已经读到的低额度
  const read = windows.map((w) => w.remainingPercent).filter(Number.isFinite);
  if (read.length < windows.length) {
    return before === null || !read.length ? before : Math.min(...read, ...(before === "ok" ? [] : [before]));
  }
  // 一个账号里几条额度线都要够，取最紧的
  return read.length ? Math.min(...read) : before;
}
const enough = (left, line) => left === "ok" || (left !== null && left > line);

// 用户说过的额度记 5 小时，过了要重新问；能自动读到的以读到的为准
const quotaFile = () => join(STATE, "quota.json");
function quotaNow(opts, table, limits) {
  const known = [...new Set(Object.values(table.found).flat().map((e) => e.instance))];
  const told = opts.quota ? parseQuota(opts.quota, known) : {};
  const saved = existsSync(quotaFile()) ? readJson(quotaFile(), "额度记录") : {};
  const fresh = Object.fromEntries(Object.entries(saved).filter(([, v]) => Date.now() - v.at < QUOTA_HOURS * 3600000).map(([k, v]) => [k, v.left]));
  // 登记以后账号可能增减过，按现在的分工表重新对一遍
  const now = (e) => Object.values(table.found).flat().find((x) => x.instance === e.instance && x.model === e.model);
  return { told, saved, gone: (e) => !now(e), left: (e) => (now(e) ? remaining(now(e), limits, told, fresh) : null) };
}
const saveQuota = ({ told, saved }) => {
  if (Object.keys(told).length) saveJson(quotaFile(), { ...saved, ...Object.fromEntries(Object.entries(told).map(([k, left]) => [k, { left, at: Date.now() }])) });
};

// ---------- 计划检查 ----------

const RISKY = [
  /(支付|付款|收款|扣款|退款|转账|结算|充值|提现|金额|余额|积分)/,
  /(登录|鉴权|权限|访问控制|密码|密钥|令牌|证书)/,
  /(删除|清空|清除|覆盖|销毁|迁移)[^，。；\n]{0,8}(数据|数据库|记录|用户|文件|备份|表)/,
  /(公开发布|对外发布|正式发布|上线|部署到生产|群发)/,
  /(发|发送|推送|寄)[^，。；\n]{0,8}(邮件|短信|消息|通知|信件)/,
  /\bsend(s|ing)?\b[^.\n]{0,40}\b(e-?mails?|sms|messages?|notifications?)\b/i,
  /\b(payments?|billing|checkout|charges?|refunds?|log[ -]?in|sign[ -]?in|oauth|access tokens?|auth(entication|orization)?|permissions?|passwords?|secrets?|api[ _-]?keys?|credentials?|drop table|delete (all|data|users?|records?)|deploy|publish|release to prod\w*)\b/i,
];
const SECRET = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|rk|pk)[-_][A-Za-z0-9_-]{20,}/, /\bgh[pousr]_[A-Za-z0-9]{30,}/, /\bgithub_pat_[A-Za-z0-9_]{30,}/, /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/, /\bxox[abprs]-[A-Za-z0-9-]{20,}/, /\bAIza[0-9A-Za-z_-]{35}/, /\bxai-[A-Za-z0-9]{20,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /:\/\/[^\s/:@]+:[^\s/@]+@/,
  /(password|passwd|secret|token|api[ _-]?key|密码|口令|密钥|令牌)["']?\s*(是|为|[:=：])\s*["']?(?=[^\s"']*\d)[A-Za-z0-9+/_.!@#$%^&*-]{8,}/i,
];
export const hasSecret = (text) => SECRET.some((r) => r.test(text));
const noSecret = (value, where) => {
  if (value && hasSecret(typeof value === "string" ? value : Object.values(value).flat().join("\n"))) stop(`${where}里像是有密钥或口令。任务正文会发给模型公司，请拿掉`);
};
const LOCAL = /(^|[^A-Za-z0-9_./-])(\/(Users|home|root|var|tmp|private|opt|srv|mnt|Volumes)\/|~[\\/]|[A-Za-z]:[\\/]|\\\\\w|file:|localhost\b|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+)/i;
// 只认带正式域名的网址。纯数字地址、没有点的主机名和内网后缀都不算公开
// 有的编码解不开（比如 GBK），也不能让整串都不解
const unescapeLoose = (text) => text.replace(/(%[0-9a-f]{2})+/gi, (part) => {
  try { return decodeURIComponent(part); } catch { return Buffer.from(part.replaceAll("%", ""), "hex").toString("latin1"); }
});
export function isPublicUrl(text) {
  let url;
  try { url = new URL(text); } catch { return false; }
  // 搜索链接里可能带着本机路径，解开编码再看
  let extra = url.search + url.hash;
  for (let i = 0; i < 3; i++) extra = unescapeLoose(extra.replaceAll("+", " "));
  if (LOCAL.test(extra) || urlsIn(extra.slice(1)).some((u) => !isPublicUrl(u))) return false;
  return /^https?:$/.test(url.protocol) && !url.username && !url.password &&
    /^([a-z0-9-]+\.)+[a-z][a-z0-9-]*[a-z0-9]$/i.test(url.hostname) && !/\.(local|localhost|internal|intranet|lan|home|corp|private|test|arpa)$/i.test(url.hostname);
}
const urlsIn = (text) => text.match(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>（）()，。、；]+/gi) ?? [];

const words = (t) => [t.goal, t.done, t.title, t.subject].filter(Boolean).join("\n");
export const looksRisky = (t) => RISKY.some((r) => r.test(words(t)));
const isUrl = (s) => /^https?:\/\//i.test(s);

// 取真实位置。文件可能还没建出来，软链接也可能指向不存在的地方，都要认得出来
export function realPath(path, depth = 0) {
  if (depth > 60) stop(`软链接绕了太多层：${path}`);
  try { return realpathSync.native(path); } catch { /* 不存在，往下自己解析 */ }
  let info = null;
  try { info = lstatSync(path); } catch { /* 真的没有 */ }
  if (info?.isSymbolicLink()) return realPath(resolve(realPath(dirname(path), depth + 1), readlinkSync(path)), depth + 1);
  const parent = dirname(path);
  return parent === path ? path : join(realPath(parent, depth + 1), basename(path));
}
// 不管系统分不分大小写，只有大小写不同的一律当成同一份
const fold = (p) => p.normalize("NFC").toLowerCase();
export function overlap(a, b) {
  const [x, y] = [fold(a), fold(b)];
  const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
  return inside(x, y) || inside(y, x);
}
// 依赖和缓存。比对审查前后的文件时不看这些
const SKIP = [".git", "node_modules", ".venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".DS_Store"];
const inProject = (path, project) => { const rel = relative(project, path); return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); };
// 一组位置实际会碰到哪些地方。目录里的软链接指向别处，那边也算；同一份文件的几个硬链接，用文件编号认出来
export function zone(paths, project) {
  const out = new Set(), queue = paths.map((p) => realPath(p));
  let count = 0;
  const number = (path) => { const i = statSync(path, { throwIfNoEntry: false, bigint: true }); if (i?.isFile() && i.nlink > 1n) out.add(`文件编号:${i.dev}:${i.ino}`); };
  // deps：在依赖目录里。指回自己源码的链接要跟；指向装好的依赖，或项目外的单个文件（多半是解释器）不跟
  const matters = (target) => !target.split(sep).some((name) => SKIP.includes(name)) && (inProject(target, project) || statSync(target, { throwIfNoEntry: false })?.isDirectory());
  const visit = (path, deps) => {
    let entries;
    try { entries = readdirSync(path, { withFileTypes: true }); } catch (error) {
      if (error.code === "ENOTDIR") number(path);
      if (["ENOENT", "ENOTDIR"].includes(error.code)) return;
      stop(`看不全 ${path} 里有什么，没法确认会不会和别的活撞上。请把要改的范围写小一点`);
    }
    if ((count += entries.length) > 400000) stop("要改的范围太大，没法确认会不会和别的活撞上。请写得小一点");
    for (const e of entries) {
      const full = join(path, e.name), inner = deps || SKIP.includes(e.name);
      if (e.isSymbolicLink()) { const target = realPath(full); if (!inner || matters(target)) queue.push(target); }
      else if (e.isDirectory()) visit(full, inner);
      else if (!inner) number(full);
    }
  };
  while (queue.length) {
    const next = queue.pop();
    if (out.has(next)) continue;
    const covered = [...out].some((p) => next.startsWith(p + sep));
    out.add(next);
    if (!covered) visit(next, false);
  }
  return [...out];
}
const spot = (hit) => (isNumber(hit) ? "同一份文件（两个名字，硬链接）" : hit);
const isNumber = (x) => x.startsWith("文件编号:");
const clash = (a, b) => {
  const numbers = new Set(b.filter(isNumber)), places = b.filter((x) => !isNumber(x));
  return a.find((x) => (isNumber(x) ? numbers.has(x) : places.some((y) => overlap(x, y))));
};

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
  noSecret(plan.goal, "计划的 goal ");
  const known = ["id", "title", "role", "goal", "materials", "writes", "done", "after", "model", "effort", "risk", "riskWhy", "priority", "of", "subject", "level"];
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
    if (t.model !== undefined && !Object.hasOwn(models.families, t.model)) stop(`${t.id} 点名的模型不认识：${t.model}。可以填 ${Object.keys(models.families).join("、")}`);
    const review = t.role === REVIEW;
    const writes = list(t, "writes").map((w) => {
      const full = realPath(isAbsolute(w) ? w : resolve(project, w));
      if (!inProject(full, project)) stop(`${t.id} 要改的位置在项目外面：${w}`);
      return full;
    });
    if (review && writes.length) stop(`${t.id} 是审查，只看不改，不能填 writes`);
    if (!review && ["of", "subject", "level"].some((k) => t[k] !== undefined)) stop(`${t.id} 不是审查，不能填 of、subject、level`);
    if (!review && (typeof t.done !== "string" || !t.done.trim())) stop(`${t.id} 缺少 done：怎么算做完`);
    if (review && (typeof t.subject !== "string" || !t.subject.trim())) stop(`${t.id} 缺少 subject：给这件事起一个固定的名字，返工后再审用同一个`);
    if (review && !t.level) stop(`${t.id} 缺少 level：普通功能填 single，涉及钱、权限、密钥、删数据、对外发布填 double`);
    if (review && t.level === "double" && t.model) stop(`${t.id} 是两家各审各的，不能只点名一个模型`);
    const materials = list(t, "materials");
    if (t.role === "public") {
      if (writes.length || materials.some((m) => !isPublicUrl(m))) stop(`${t.id} 是公开调研，只能给公开网址，不能给本机文件或内网地址，网址里也不能带着这些（可以去掉问号后面的部分），也不能改文件`);
      if (list(t, "after").length) stop(`${t.id} 是公开调研，不能接在别的任务后面，免得把内部结果带出去`);
      if (LOCAL.test(words(t)) || urlsIn(words(t)).some((u) => !isPublicUrl(u))) stop(`${t.id} 是公开调研，正文里不能写本机路径或内网地址`);
    }
    noSecret(t, `${t.id} `);
    const of = review ? list(t, "of") : [];
    if (review && !of.length && !materials.length) stop(`${t.id} 要写清审什么：用 of 指本批的任务，或用 materials 指已有的文件`);
    return { ...t, writes, materials, of, after: [...new Set([...list(t, "after"), ...of])], priority: t.priority ?? "normal" };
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
  const zones = new Map(tasks.map((t) => [t.id, zone(t.writes, project)]));
  for (const [i, a] of tasks.entries()) for (const b of tasks.slice(i + 1)) {
    if (before.get(a.id).has(b.id) || before.get(b.id).has(a.id)) continue;
    const hit = clash(zones.get(a.id), zones.get(b.id));
    if (hit) stop(`${a.id} 和 ${b.id} 会同时改 ${hit.startsWith(project) ? relative(project, hit) || "整个项目" : spot(hit)}。让一个等另一个（after），或把文件分开`);
  }
  for (const t of tasks) for (const m of t.materials) {
    if (isUrl(m)) continue;
    const full = realPath(resolve(project, m));
    if (!existsSync(full) && ![...before.get(t.id)].some((id) => clash(byId.get(id).writes, [full]))) stop(`${t.id} 要看的材料不存在：${m}`);
  }
  const subjects = new Set();
  for (const t of tasks) {
    if (t.role !== REVIEW) continue;
    if (!reviewed({ project, tasks }, t).length) stop(`${t.id} 没有可以核对的文件。只读的活交回来的是文字，网页也会变，请先存成文件，再用 materials 指给审查`);
    if (subjects.has(sameName(t.subject))) stop(`一份计划里，“${t.subject}”只能审一轮。先看这一轮的结果，再另写计划`);
    subjects.add(sameName(t.subject));
  }
  for (const t of tasks) {
    const review = t.role === REVIEW, risky = looksRisky(t);
    if (risky && t.risk === "normal" && (typeof t.riskWhy !== "string" || !t.riskWhy.trim())) {
      stop(`${t.id} 的文字里提到了钱、权限、密钥、删数据、发布或发消息，却写了 risk 为 normal。请用 riskWhy 写清为什么不会动到这些，check 会把它列出来`);
    }
    t.high = t.risk === "high" || (t.risk === undefined && risky && (review || t.writes.length > 0));
    const hint = t.risk ? "" : "如果只是文字里提到，并不会动到这些，请写 risk 为 normal，再用 riskWhy 说明原因";
    if (!t.high) continue;
    if (review && t.level !== "double") stop(`${t.id} 审的是高风险的事，level 要填 double。${hint}`);
    if (!review && !tasks.some((r) => r.role === REVIEW && r.level === "double" && r.of.includes(t.id))) {
      stop(`${t.id} 涉及钱、权限、密钥、删数据、对外发布或发消息，要在同一份计划里安排 level 为 double 的审查。${hint}`);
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

// 不自动抢别人的锁：抢错了，两个对话会同时登记
function withLock(work) {
  const lock = join(STATE, "lock");
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  for (let i = 0; ; i++) {
    try { mkdirSync(lock); break; } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (i > 80) stop(`另一个对话正在登记，请稍后再试。一直这样，多半是上次中途断了：确认没有别的 legion 在运行，再删掉 ${lock}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  try { return work(); } finally { rmSync(lock, { recursive: true, force: true }); }
}

// 审查前后比对文件，确认审的是同一版。软链接连同它指向的内容一起算
export function fingerprint(paths) {
  const hash = createHash("sha256"), seen = new Set();
  let count = 0;
  const visit = (path) => {
    let info;
    try { info = lstatSync(path); } catch { hash.update(`${path}\0缺\0`); return; }
    if (seen.has(path)) return;
    seen.add(path);
    if (++count > 50000) stop("要审的文件太多，请把范围写小一点");
    hash.update(`${path}\0`);
    if (info.isSymbolicLink()) { hash.update(`→${readlinkSync(path)}\0`); visit(realPath(path)); }
    else if (info.isDirectory()) for (const name of readdirSync(path).sort()) { if (!SKIP.includes(name)) visit(join(path, name)); }
    else if (info.isFile()) hash.update(sha(readFileSync(path)));
  };
  [...paths].sort().forEach(visit);
  return hash.digest("hex");
}

const sameName = (s) => s.normalize("NFC").replace(/\s+/g, "").toLowerCase();
// 同一个仓库里换个子目录当项目，还是同一件事
const rootOf = (project) => {
  for (let p = project; ; p = dirname(p)) {
    if (existsSync(join(p, ".git"))) return p;
    if (dirname(p) === p) return project;
  }
};
// 有一家给出结论就算一轮；全部作废的不算
export function rounds(runs, project, subject) {
  let done = 0, open = null;
  const root = rootOf(project);
  for (const r of runs) for (const t of r.tasks) {
    if (t.role !== REVIEW || sameName(t.subject) !== sameName(subject) || !overlap(rootOf(r.project), root)) continue;
    const parts = r.parts.filter((p) => p.task === t.id);
    if (parts.some((p) => !p.result)) open ??= r.id;
    else if (parts.some((p) => ["pass", "block"].includes(p.result))) done++;
  }
  return { done, open };
}

// ---------- 选人 ----------

export function assign(plan, roster, models, { left: leftOf = () => null, runs = [] } = {}) {
  const parts = [], notes = [];
  const score = (left) => (left === "ok" ? 101 : left ?? -1);
  const choose = (task, role, banned = null) => {
    const label = role === "review-second" ? `${task.id} 的第二家审查` : task.id;
    const pool = task.model ? roster.found[task.model] ?? [] : roster.roles[role]?.from ?? [];
    if (task.model && !pool.length) stop(`${label} 点名用 ${task.model}，但这台电脑上没有。请告诉用户，由用户决定换谁`);
    const fits = pool.filter((e) => e.vendor !== banned);
    if (!fits.length) return null;
    const skipped = [];
    // 同一个模型有几个账号时，先用剩得多的
    const order = [...new Set(fits.map((e) => e.model))].flatMap((m) => fits.filter((e) => e.model === m)
      .map((e) => ({ e, left: leftOf(e) })).sort((a, b) => score(b.left) - score(a.left)));
    for (const { e: entry, left } of order) {
      if (left !== null && !enough(left, models.reserve[task.priority])) { skipped.push(`${entry.model}（${entry.instance}）只剩 ${left}%`); continue; }
      const floor = role.startsWith(REVIEW) || task.high ? "high" : null;
      let wanted = task.effort ?? models.roles[role].effort;
      if (floor && EFFORTS.indexOf(wanted) < EFFORTS.indexOf(floor)) wanted = floor;
      if (skipped.length) notes.push(`${label} 改用 ${entry.model}，因为 ${skipped.join("，")}`);
      return { model: entry.model, family: entry.family, vendor: entry.vendor, instance: entry.instance,  effortId: entry.effortId, effort: pickEffort(entry, wanted), left };
    }
    stop(`${label} 找不到额度够的模型：${skipped.join("，")}。${task.model ? "这是点名的模型，请告诉用户，不要自己换人" : "可以等额度恢复，或请用户决定"}`);
  };
  for (const task of plan.tasks) {
    if (task.role !== REVIEW) {
      const who = choose(task, task.role) ?? stop(`${task.id}：你现有的模型里没有能做 ${task.role} 的`);
      parts.push({ key: task.id, task: task.id, role: task.role, who });
      continue;
    }
    const { done, open } = rounds(runs, plan.project, task.subject);
    if (open) stop(`“${task.subject}”上一轮审查还没登记完，在批次 ${open}。先收完那一轮，不做了就登记成 cancelled`);
    const max = task.level === "double" ? 3 : 1;
    if (done >= max) {
      stop(max === 3 ? `“${task.subject}”已经审了 ${done} 轮。最多三轮，请把剩下的问题交给用户决定`
        : `“${task.subject}”已经审过一轮。普通审查只审一轮，修完由你自己测。如果改动变成高风险，请写 level 为 double`);
    }
    task.round = done + 1;
    const first = choose(task, REVIEW) ?? stop(`${task.id}：没有能做审查的模型`);
    parts.push({ key: task.level === "double" ? `${task.id}.a` : task.id, task: task.id, role: REVIEW, who: first });
    if (task.level !== "double") continue;
    const second = choose(task, "review-second", first.vendor)
      ?? stop(`${task.id} 需要两家公司的模型各审各的，你只接了一家。请用户再接一家；不接的话，这件事不要派出去，由用户自己把关`);
    parts.push({ key: `${task.id}.b`, task: task.id, role: "review-second", who: second });
  }
  return { parts, notes };
}

function conflicts(plan, runs) {
  const out = [], mine = plan.tasks.map((t) => [t, zone(t.writes, plan.project)]);
  for (const run of runs) for (const part of openParts(run)) {
    const theirs = zone(run.tasks.find((t) => t.id === part.task).writes, run.project);
    for (const [task, area] of mine) {
      const hit = clash(area, theirs);
      if (hit) out.push(`${task.id} 要改的 ${spot(hit)} 正由批次 ${run.id} 的 ${part.key} 占用`);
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
  // 公开调研不带项目位置、总目标和内部结果
  if (task.role === "public") return ["【派来的任务】", "你是被派来查公开资料的。只用下面写的问题和网址。", "",
    `要查的：${task.goal}`, "", `怎么算做完：${task.done}`, ...(task.materials.length ? ["", "先看这些：", ...task.materials.map((m) => `- ${m}`)] : []), "",
    "规矩：", "- 只查公开网页。不读、不改、也不提到当前文件夹里的任何文件。", "- 每条结论附上原文链接。分清是大家在说，还是有证据。", "- 不登录，不发帖，不给别人发消息。没查到就写没查到。", "",
    "不要再派别的模型，也不要直接找用户。"].join("\n");
  const lines = ["【派来的任务】", "你是被派来做其中一步的。看不到主对话和用户说过的话，以下面写的为准。", "",
    `整件事：${run.goal}`, `项目位置：${run.project}`, "", `你这一步：${task.goal}`];
  if (task.done) lines.push("", `怎么算做完：${task.done}`);
  if (task.materials.length) lines.push("", "先看这些：", ...task.materials.map((m) => `- ${isUrl(m) ? m : resolve(run.project, m)}`));
  const earlier = task.after.map((id) => {
    const t = run.tasks.find((x) => x.id === id);
    const p = run.parts.filter((x) => x.task === id);
    return `- ${id}（${t.goal}）${t.writes.length ? `\n  改动位置：${t.writes.map(rel).join("、")}` : ""}\n  交回时说：${p.map((x) => x.note).filter(Boolean).join("；") || "没有留说明"}`;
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

function call(run, part, index) {
  const task = run.tasks.find((t) => t.id === part.task);
  return {
    part: part.key, tool: "delegate_task",
    args: {
      clientRequestId: `legion-${run.id}-${index + 1}`,
      title: `${part.key} · ${(task.title ?? task.goal).split("\n")[0].slice(0, 40)}`,
      role: T3_ROLE[part.role] ?? "general", mode: "async", isolation: "shared",
      target: { providerInstanceId: part.who.instance, model: part.who.model, ...(part.who.effortId && part.who.effort ? { options: { [part.who.effortId]: part.who.effort } } : {}) },
      task: brief(run, part),
    },
  };
}

// 轮到谁由这里决定。每次给参数之前，重新查一遍额度、占用和审查对应的版本
function release(run, quota) {
  const models = catalog(), taskOf = (r, p) => r.tasks.find((t) => t.id === p.task), held = [];
  const partsOf = (id) => run.parts.filter((p) => p.task === id);
  const passed = (id) => partsOf(id).every((p) => p.result === "pass");
  const running = [...loadRuns().filter((r) => r.id !== run.id), run].flatMap((r) => r.parts.filter((p) => p.readyAt && !p.result)
    .map((p) => ({ name: r.id === run.id ? p.key : `批次 ${r.id} 的 ${p.key}`, area: zone(taskOf(r, p).writes, r.project) })));
  const calls = [];
  for (const task of run.tasks) {
    const parts = partsOf(task.id);
    if (parts.some((p) => p.result || p.readyAt) || !task.after.every(passed)) continue;
    const hold = (why) => held.push({ parts, why: `${parts.map((p) => p.key).join("、")} 轮到了，但${why}` });
    // 两家要审同一版，所以额度都够才一起派
    for (const p of parts) p.who.left = quota.left(p.who);
    const gone = parts.filter((p) => quota.gone(p.who));
    if (gone.length) { hold(`${gone.map((p) => `${p.who.model}（${p.who.instance}）`).join("、")} 已经不在分工表里。请登记成 cancelled，重新写计划`); continue; }
    const short = parts.filter((p) => !enough(p.who.left, models.reserve[task.priority]));
    if (short.length) {
      hold(`${short.map((p) => (p.who.left === null ? `不知道 ${p.who.instance} 还剩多少额度` : `${p.who.instance} 只剩 ${p.who.left}%`)).join("，")}。请用户看一眼 T3 Code 的 Usage 页，再加上 --quota ${short.map((p) => `${p.who.instance}=剩余百分比`).join(",")}`);
      continue;
    }
    const stale = task.after.map((id) => run.tasks.find((t) => t.id === id)).find((r) => r.role === REVIEW && r.before !== fingerprint(reviewed(run, r)));
    if (stale) { hold(`${stale.id} 审过以后，文件又变了，那份结论对不上现在的文件。请登记成 cancelled，重新送审`); continue; }
    const strayed = task.writes.find((w) => !inProject(realPath(w), run.project));
    if (strayed) { hold(`${strayed} 现在指到项目外面去了。先查清是谁改的，要改那边就登记成 cancelled，另写计划`); continue; }
    const area = zone(task.writes, run.project);
    const busy = running.map((r) => [r.name, clash(area, r.area)]).find(([, hit]) => hit);
    if (busy) { hold(`它要改的 ${spot(busy[1])} 正由 ${busy[0]} 占用，等那边做完`); continue; }
    if (task.role === REVIEW) {
      const files = reviewed(run, task);
      if (!files.some((f) => existsSync(f))) { hold("要审的文件一个都不存在。先查清前一步到底改了什么，再登记成 cancelled，用 materials 指对文件重新送审"); continue; }
      task.before = fingerprint(files);
    }
    for (const p of parts) {
      const c = call(run, p, run.parts.indexOf(p));
      noSecret(c.args.task, `${p.key} 的任务正文`);
      p.readyAt = new Date().toISOString();
      calls.push(c);
    }
    running.push({ name: task.id, area });
  }
  return { calls, held };
}
function reviewed(run, task) {
  return [
    ...task.of.flatMap((id) => run.tasks.find((t) => t.id === id)?.writes ?? []),
    ...task.materials.filter((m) => !isUrl(m)).map((m) => resolve(run.project, m)),
  ];
}
const heldText = (run, held) => held.length ? `${held.map((h) => h.why).join("\n")}\n先不派。处理好以后运行 legion next ${run.id}，额度不够又不想等，就登记成 cancelled，另写计划换人` : "";

// ---------- 命令 ----------

const roster = () => {
  const file = join(STATE, "roster.json");
  if (!existsSync(file)) stop("还没有配置。请先照 SETUP.md 做一遍");
  return readJson(file, "分工表");
};
const line = (w) => `${w.model}${w.effort ? ` · ${w.effort}` : ""}（${w.instance}${w.left === "ok" ? "，用户说额度够" : w.left === null || w.left === undefined ? "，额度未知" : `，剩 ${w.left}%`}）`;

function prepare(file, opts, limits) {
  const models = catalog();
  const plan = normalize(readJson(resolve(file), "计划"), models, dirname(resolve(file)));
  const table = roster(), quota = quotaNow(opts, table, limits);
  const runs = loadRuns();
  const busy = conflicts(plan, runs);
  if (busy.length) stop(`${busy.join("\n")}\n先等它做完并登记，或把文件分开`);
  const { parts, notes } = assign(plan, table, models, { left: quota.left, runs });
  const lessons = runs.flatMap((r) => r.parts.filter((p) => p.lesson).map((p) => ({ role: p.role, family: p.who.family, project: r.project, text: p.lesson })))
    .filter((l) => parts.some((p) => p.role === l.role || p.who.family === l.family)).slice(-5);
  for (const t of plan.tasks) if (t.riskWhy) notes.push(`${t.id} 提到了敏感的事，但按普通处理，理由是：${t.riskWhy}`);
  const unknown = [...new Set(parts.filter((p) => p.who.left === null).map((p) => p.who.instance))];
  return { plan, parts, notes: [...new Set(notes)], lessons, quota, ask: unknown.length ? `不知道 ${unknown.join("、")} 还剩多少额度。请用户看一眼 T3 Code 的 Usage 页，再加上 --quota ${unknown.map((u) => `${u}=剩余百分比`).join(",")}。用户只说够用，就写 ${unknown[0]}=ok。记住 ${QUOTA_HOURS} 小时，不用每次都问` : "" };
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
const verdict = (task, twins) => {
  if (twins.some((p) => p.result === "block")) return `“${task.subject}”第 ${task.round} 轮：没放行。`;
  if (twins.every((p) => p.result === "pass")) return `“${task.subject}”第 ${task.round} 轮：两家都放行。`;
  return `“${task.subject}”第 ${task.round} 轮：有一家没给出结论，这一轮不能算过。`;
};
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
const ruleBlock = () => `${BEGIN}\n${readFileSync(join(REPO, "rules/main.md"), "utf8").replaceAll("\r\n", "\n").replaceAll("{{REPO}}", sep === "\\" ? REPO.replaceAll("\\", "/") : REPO).trim()}\n${END}`;

const halfFile = () => join(STATE, "写到一半.json");
const noHalf = () => {
  if (!existsSync(halfFile())) return;
  const { backup, files } = readJson(halfFile(), "上次的记录");
  stop(`上次写规则文件时中途断了。请对照备份 ${backup} 检查这些文件，缺了的补回来：${files.join("、")}。确认没问题以后，删掉 ${halfFile()} 再来`);
};
const recordFile = () => join(STATE, "installed.json");
const loadRecord = () => (existsSync(recordFile()) ? readJson(recordFile(), "安装记录") : {});

// 按原始字节读。认不准的情况一律停下，不猜
export function readRules(path) {
  let probe = path, info = null;
  for (;;) {
    try { info = lstatSync(probe); break; } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) stop(`读不了 ${path}：${error.message}`);
      if (dirname(probe) === probe) break;
      probe = dirname(probe);
    }
  }
  if (info?.isSymbolicLink() && !existsSync(probe)) stop(`${probe} 是软链接，但它指向的位置现在找不到。可能是磁盘没挂上，先恢复再来`);
  if (probe !== path) return { path, file: join(realpathSync(probe), relative(probe, path)), raw: null, text: "" };
  const file = realpathSync(path);
  if (!statSync(file).isFile()) stop(`${path} 不是普通文件`);
  if (statSync(file).nlink > 1) stop(`${path} 和别的文件是硬链接，改一个会连着改另一个。请先分开，再重新运行`);
  let raw, text;
  try { raw = readFileSync(file); } catch (error) { stop(`读不了 ${path}：${error.message}`); }
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw); } catch { stop(`${path} 不是 UTF-8 编码，硬改会变成乱码。请先另存为 UTF-8，再重新运行`); }
  if (text.includes("\0")) stop(`${path} 里有不是文字的内容，不敢改`);
  return { path, file, raw, text };
}

function findBlock(text, name, rec) {
  const [starts, ends] = [text.split(BEGIN).length - 1, text.split(END).length - 1];
  // 整段删干净了就当没装过；只剩一部分，不能当成没装
  if (!starts && !ends && !text.includes(TITLE.slice(3)) && !(rec && text.includes("bin/legion.mjs"))) return null;
  const [from, end] = [text.indexOf(BEGIN), text.indexOf(END)];
  const alone = (at, mark) => (at === 0 || text[at - 1] === "\n" || text[at - 1] === "\uFEFF") && /^(\r?\n|$)/.test(text.slice(at + mark.length));
  if (starts !== 1 || ends !== 1 || end < from || !alone(from, BEGIN) || !alone(end, END)) stop(`${name} 里 ai-legion 那一段的开头或结尾标记被改过，分不清哪些是你自己写的。请先手动整理这一段，再重新运行`);
  return { from, to: end + END.length };
}
const untouched = (current, rec, body, name) => {
  if (![rec?.sha, rec?.old].includes(sha(current)) && current !== body) stop(`${name} 里 ai-legion 那一段的内容被改过。请先把你自己加的话挪到这一段外面，并把这一段恢复原样或整段删掉，再重新运行`);
};
// rec 记下当时加了什么，撤掉时照着去掉，别的字节不动
export function addBlock(text, block, rec = null, name = "规则文件") {
  const eol = text.includes("\r\n") ? "\r\n" : "\n", body = block.replaceAll("\n", eol), at = findBlock(text, name, rec);
  if (at) {
    untouched(text.slice(at.from, at.to), rec, body, name);
    return { after: text.slice(0, at.from) + body + text.slice(at.to), rec: { created: false, lead: "", tail: "", ...rec, old: sha(text.slice(at.from, at.to)), sha: sha(body) } };
  }
  const lead = !text ? "" : text.endsWith("\n") ? eol : eol + eol;
  return { after: text + lead + body + eol, rec: { created: false, lead, tail: eol, sha: sha(body) } };
}
export function dropBlock(text, block, rec = null, name = "规则文件") {
  const at = findBlock(text, name, rec);
  if (!at) return text;
  const body = text.slice(at.from, at.to);
  untouched(body, rec, block.replaceAll("\n", body.includes("\r\n") ? "\r\n" : "\n"), name);
  let [head, rest] = [text.slice(0, at.from), text.slice(at.to)];
  // 整个文件后来换过换行符的话，按现在的来
  const eol = body.includes("\r\n") ? "\r\n" : "\n", fit = (x = "", has) => [x, x.replace(/\r?\n/g, eol)].find((y) => y && has(y)) ?? "";
  const lead = fit(rec?.lead, (x) => head.endsWith(x) && !(x[0] === "\n" && head.at(-x.length - 1) === "\r")), tail = fit(rec?.tail, (x) => rest.startsWith(x));
  if (lead) head = head.slice(0, -lead.length);
  if (tail) rest = rest.slice(tail.length);
  // 用户后来在下面接着写了，别和上面粘成一行
  return head + (head && rest && !head.endsWith("\n") ? eol : "") + rest;
}

const readRaw = (file) => { try { return readFileSync(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; } };
const sameRaw = (a, b) => (a === null || b === null ? a === b : a.equals(b));
// 已有的文件在原处改写，所属的人、权限和软链接都不变。改之前核对一次，中间有人保存过就不动
export function swapFile(file, before, after) {
  const moved = () => stop(`${file} 刚刚被别的程序改过，没有动它。请重新看一遍要改的内容`);
  if (before === null) {
    mkdirSync(dirname(file), { recursive: true });
    const draft = `${file}.ai-legion-new-${process.pid}`;
    try {
      writeFileSync(draft, after, { mode: 0o600, flag: "wx" });
      // 先写完整再放过去；已经有同名文件就不放
      try { linkSync(draft, file); } catch (error) {
        if (error.code === "EEXIST") moved();
        writeFileSync(file, after, { mode: 0o600, flag: "wx" });
      }
    } catch (error) { if (error.code === "EEXIST") moved(); throw error; } finally { rmSync(draft, { force: true }); }
    return;
  }
  if (after === null) {
    const old = `${file}.ai-legion-old-${process.pid}`;
    if (!sameRaw(readRaw(file), before)) moved();
    renameSync(file, old);
    if (!sameRaw(readRaw(old), before)) { renameSync(old, file); moved(); }
    rmSync(old);
    return;
  }
  const put = (fd, data) => {
    for (let at = 0; at < data.length;) at += writeSync(fd, data, at, data.length - at, at);
    ftruncateSync(fd, data.length);
  };
  const next = Buffer.from(after), fd = openSync(file, "r+");
  try {
    if (!sameRaw(readFileSync(fd), before)) moved();
    try { put(fd, next); } catch (error) { try { put(fd, before); } catch { error.halfway = true; } throw error; }
    // 别的程序刚好换成了新文件：我们写的是旧的那份，新的没有动到。两边都用打开的文件来比，Windows 上按路径查到的编号对不上
    let again = null;
    try {
      again = openSync(file, "r");
      const [mine, now] = [fd, again].map((x) => fstatSync(x, { bigint: true }));
      if (now.ino !== mine.ino || now.dev !== mine.dev) moved();
    } catch (error) { if (error.code === "ENOENT") moved(); throw error; } finally { if (again !== null) closeSync(again); }
  } finally { closeSync(fd); }
}

// 先算出要改什么和一个确认码；带着同一个确认码再来一次才写入，中间文件变了就作废
function applyChanges(changes, extra, opts, next) {
  const code = sha(JSON.stringify([changes.map((c) => [c.file, c.raw && sha(c.raw), c.after]), extra])).slice(0, 10);
  if (!opts.write) return `${next}\n\n用户同意后，原命令加上 --write ${code}`;
  if (opts.write !== code) stop("要改的内容和刚才给用户看的不一样了。请去掉 --write 重新看一遍");
  const folder = join(STATE, "backups", `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(2).toString("hex")}`);
  const saved = [];
  for (const [i, c] of changes.entries()) {
    if (c.raw === null) continue;
    const backup = join(folder, `${i + 1}-${basename(c.file)}`);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(backup, c.raw, { mode: 0o600, flag: "wx" });
    saved.push({ file: c.file, backup });
  }
  if (saved.length) saveJson(join(folder, "清单.json"), saved);
  const old = loadRecord(), record = { ...old };
  for (const c of changes) if (c.rec) record[c.file] = { path: c.path, ...c.rec };
  if (changes.length) saveJson(recordFile(), record);
  const written = [];
  let current;
  // 写到一半断电或被强行结束，下次能认出来
  if (changes.length) saveJson(halfFile(), { backup: folder, files: changes.map((c) => c.file) });
  try {
    for (const c of changes) { current = c.file; swapFile(c.file, c.raw, c.after); written.push(c); }
  } catch (error) {
    // 有一个没写成，就把前面写好的都退回去
    const stuck = error.halfway ? [current] : [];
    for (const c of written.reverse()) try { swapFile(c.file, c.after === null ? null : Buffer.from(c.after), c.raw); } catch { stuck.push(c.file); }
    if (!stuck.length) { saveJson(recordFile(), old); rmSync(halfFile(), { force: true }); }
    stop(`${error.message}\n${stuck.length ? `这些文件没能退回，请对照备份 ${folder} 处理：${stuck.join("、")}` : "这次什么都没改。"}`);
  }
  for (const c of changes) if (!c.rec) delete record[c.file];
  if (changes.length) saveJson(recordFile(), record);
  rmSync(halfFile(), { force: true });
  return saved.length ? `已写入。原来的内容备份在 ${folder}` : "已写入。";
}
const eachOnce = (paths) => {
  const seen = new Set();
  return paths.map(readRules).filter((r) => !seen.has(r.file) && seen.add(r.file));
};

const commands = {
  setup(args, opts) {
    noHalf();
    if (!opts.caps) stop("用法：legion setup --caps 能力清单.json。清单怎么来见 SETUP.md 第 1 步");
    const models = catalog();
    const table = buildRoster(models, readJson(resolve(opts.caps), "能力清单"));
    const drivers = new Set(Object.values(table.found).flat().map((e) => e.driver));
    const targets = Object.entries(TARGETS()).filter(([d]) => drivers.has(d)).map(([, f]) => f);
    if (!targets.length) stop("至少要在 T3 Code 里接通 Claude、Codex（ChatGPT）、Antigravity（Gemini）中的一家。只有别家的话，规则没有地方写，大部分活也没有模型能接");
    targets.push(...(opts.file ?? []).map((f) => resolve(f)));
    const block = ruleBlock(), record = loadRecord();
    // 以前自选过的文件，更新时一起带上
    targets.push(...Object.entries(record).filter(([file]) => existsSync(file) && readRules(file).text.includes(TITLE.slice(3))).map(([file]) => file));
    const changes = eachOnce(targets).map((r) => {
      const { after, rec } = addBlock(r.text, block, record[r.file], r.path);
      return { ...r, after, rec: { ...rec, created: r.raw === null || rec.created } };
    }).filter((c) => c.raw === null || c.text !== c.after);
    const { savedAt, ...stable } = table;
    const out = ["分工（按你现有的模型）："];
    for (const [role, r] of Object.entries(table.roles)) {
      let from = r.from;
      if (role === "review-second") from = from.filter((e) => e.vendor !== table.roles.review.from[0]?.vendor);
      const names = [...new Set(from.map((e) => e.model))];
      out.push(`- ${r.use}：${names[0] ?? "没有合适的"}${names[1] ? `，备选 ${names[1]}` : ""}`);
    }
    if (table.vendors.length < 2) out.push("", "只接了一家公司的模型。高风险的活需要两家各审各的，现在做不到，到时会停下来。");
    out.push("", `会写入分工表：${join(STATE, "roster.json")}`);
    if (changes.length) out.push("", "会改这些全局规则文件，原有内容不动：",
      ...changes.map((c) => `- ${c.path}${c.path === c.file ? "" : `（实际位置 ${c.file}）`}：${c.raw === null ? "新建" : c.text.includes(BEGIN) ? "更新 ai-legion 那一段" : "在末尾加一段"}`),
      "", "加的内容：", "", block);
    else out.push("", "全局规则文件不用改。");
    const codex = join(dirname(TARGETS().codex), "AGENTS.override.md");
    if (drivers.has("codex") && existsSync(codex)) out.push("", `注意：你有 ${codex}，Codex 会优先读它，读不到新加的规则。要用的话，请用户决定是否加上 --file "${codex}"`);
    const result = applyChanges(changes, stable, opts, out.join("\n"));
    if (opts.write) saveJson(join(STATE, "roster.json"), table);
    return result;
  },
  uninstall(args, opts) {
    noHalf();
    const record = loadRecord(), block = ruleBlock();
    const written = Object.entries(record).flatMap(([file, r]) => [file, r.path]);
    const files = eachOnce([...written, ...(opts.file ?? []).map((f) => resolve(f))]), skipped = [];
    const plan = (r) => {
      const after = dropBlock(r.text, block, record[r.file], r.path);
      return { ...r, after: after === "" && record[r.file]?.created ? null : after, rec: null };
    };
    const changes = files.filter((r) => r.raw !== null).map(plan);
    // 没有记录的只是顺便看一眼。读不了、认不准就跳过，不耽误撤掉别的
    for (const f of [...Object.values(TARGETS()), join(dirname(TARGETS().codex), "AGENTS.override.md")]) {
      try {
        const r = readRules(f);
        if (r.raw !== null && ![...files, ...changes].some((x) => x.file === r.file)) changes.push(plan(r));
      } catch (error) { skipped.push(`- ${error.message}`); }
    }
    const aside = skipped.length ? `\n\n这些文件没有写入记录，也认不准，跳过了：\n${skipped.join("\n")}` : "";
    for (let i = changes.length; i--;) if (changes[i].text === changes[i].after) changes.splice(i, 1);
    if (!changes.length) return `规则文件里没有 ai-legion 的内容。${aside}`;
    return applyChanges(changes, null, opts, `会从这些文件里去掉 ai-legion 那一段，其他内容不动：\n${changes.map((c) => `- ${c.path}${c.after === null ? "（当时新建的，里面没有别的内容，会删掉）" : ""}`).join("\n")}\n\n分工表和派活记录留在 ${STATE}，不需要的话由用户自己删。${aside}`);
  },
  roles() {
    const table = existsSync(join(STATE, "roster.json")) ? roster() : null;
    return Object.entries(catalog().roles).filter(([r]) => r !== "review-second")
      .map(([r, d]) => `${r}　${d.use}${table ? `　→ ${table.roles[r]?.from[0]?.model ?? "没有合适的"}` : ""}`).join("\n");
  },
  check([file], opts) {
    if (!file) stop("用法：legion check 计划.json");
    const ready = prepare(file, opts, readLimits());
    return `${ready.ask ? `计划没问题，还差一步：${ready.ask}` : "可以派。"}\n\n${describe(ready)}`;
  },
  start([file], opts) {
    if (!file) stop("用法：legion start 计划.json");
    // 查用量可能要等几秒，放在排队之前；用户说过的额度在排队之后再读，免得用到旧的
    const limits = readLimits();
    return withLock(() => {
      const ready = prepare(file, opts, limits);
      if (ready.ask) stop(`还不能派。${ready.ask}`);
      const now = new Date();
      const run = {
        id: `${now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-")}-${randomBytes(4).toString("hex")}`,
        startedAt: now.toISOString(), goal: ready.plan.goal, project: ready.plan.project, tasks: ready.plan.tasks, parts: ready.parts,
      };
      const { calls, held } = release(run, ready.quota);
      saveQuota(ready.quota);
      saveRun(run);
      return [`批次 ${run.id}`, describe(ready), calls.length || !held.length ? showCalls(calls) : "", heldText(run, held)].filter(Boolean).join("\n\n");
    });
  },
  next([id], opts) {
    const limits = readLimits();
    return withLock(() => {
      const quota = quotaNow(opts, roster(), limits);
      const run = findRun(id), { calls, held } = release(run, quota);
      saveQuota(quota);
      saveRun(run);
      return [calls.length || !held.length ? showCalls(calls) : "", heldText(run, held)].filter(Boolean).join("\n\n");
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
    noSecret(opts.note, "--note ");
    noSecret(opts.lesson, "--lesson ");
    const limits = readLimits();
    return withLock(() => {
      const quota = quotaNow(opts, roster(), limits);
      const run = findRun(id), part = findPart(run, key), task = run.tasks.find((t) => t.id === part.task);
      if (part.result) stop(`${key} 已经登记过：${part.result}`);
      if (!part.readyAt && opts.result !== "cancelled") stop(`${key} 还没轮到。不做了请填 cancelled`);
      if (opts.result === "block" && task.role !== REVIEW) stop("block 只用于审查没放行。没做成请填 failed");
      if (["pass", "block"].includes(opts.result) && !opts.note?.trim()) stop("请用 --note 写一句做了什么、怎么验证的，后面的人要看");
      if (task.role === REVIEW && ["pass", "block"].includes(opts.result) && fingerprint(reviewed(run, task)) !== task.before) {
        stop(`审查期间文件变了，这份结论对不上现在的文件。先查清是谁改的，把 ${key} 登记成 cancelled，再重新送审`);
      }
      Object.assign(part, { result: opts.result, endedAt: new Date().toISOString(), note: opts.note?.trim() ?? "", ...(opts.lesson ? { lesson: opts.lesson.trim() } : {}) });
      saveQuota(quota);
      saveRun(run);
      let calls = [], held = [];
      try { ({ calls, held } = release(run, quota)); } catch (error) {
        if (!(error instanceof Stop)) throw error;
        return `${key} 已登记：${opts.result}。\n\n下一步还给不出来：${error.message}\n处理好以后运行 legion next ${run.id}`;
      }
      saveRun(run);
      const left = openParts(run), stuck = left.filter((p) => !p.readyAt && !held.some((h) => h.parts.includes(p)));
      const out = [`${key} 已登记：${opts.result}。`];
      const twins = run.parts.filter((p) => p.task === part.task);
      if (twins.length > 1 && twins.every((p) => p.result)) out.push(verdict(task, twins));
      if (calls.length) out.push("", showCalls(calls));
      if (held.length) out.push("", heldText(run, held));
      if (!left.length) {
        const bad = run.parts.filter((p) => p.result !== "pass");
        const changed = run.tasks.filter((t) => t.role === REVIEW && t.before && t.before !== fingerprint(reviewed(run, t)));
        if (!bad.length && changed.length) out.push(`这一批都结束了，但 ${changed.map((t) => t.id).join("、")} 审过以后文件又变了，后来的改动没有审过。高风险的要重新送审，普通的自己测，再告诉用户。`);
        else if (!bad.length) out.push("这一批都结束了。自己按真实用法再走一遍，然后告诉用户。");
        else if (bad.length === run.parts.length && bad.every((p) => p.result === "cancelled")) out.push("这一批都取消了。");
        else out.push(`这一批都结束了，但 ${bad.map((p) => `${p.key} 是 ${p.result}`).join("，")}。不能告诉用户已经做好，先处理，或如实说明还差什么。`);
      } else if (!calls.length && !held.length) {
        out.push(stuck.length === left.length ? `前面没过，${stuck.map((p) => p.key).join("、")} 不会开始。请登记成 cancelled，处理好以后另写一份计划。`
          : `还在等：${left.filter((p) => p.readyAt).map((p) => p.key).join("、")}`);
      }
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
    const record = loadRecord(), files = new Set([...Object.values(record).map((r) => r.path), ...Object.values(TARGETS())]);
    for (const f of files) {
      let text;
      try { text = readRules(f).text.replaceAll("\r\n", "\n"); } catch (error) { out.push(`${f}　${error.message}`); continue; }
      out.push(`${f}　${text.includes(ruleBlock()) ? "规则是最新的" : text.includes(BEGIN) ? "规则是旧的，或仓库换了位置，请重新跑一次 setup" : "没有写入规则"}`);
    }
    out.push(readLimits() ? "能读到额度" : "读不到额度（T3 Code 版本较旧，或没在运行）。派活时用 --quota 告诉它");
    return out.join("\n");
  },
  help: () => `legion：派活前的检查和记账

  setup --caps 清单.json      按你有的模型分工，列出要改什么
  roles                       有哪些活，分别给谁
  check 计划.json             检查计划，不登记
  start 计划.json             检查并登记，给出 delegate_task 的参数
  sent 批次 编号 taskId       记下派出去的任务
  done 批次 编号 --result …   登记结果，给出下一步
  next 批次                   额度够了以后，继续给出轮到的参数
  status [批次]               没做完的活
  report                      各模型做过多少、教训
  doctor                      检查安装
  uninstall                   撤掉写进规则文件的内容

  check、start、next、done 可以加 --quota codex=40,claudeAgent=ok`,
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
    // 改规则文件时也要排队，两个对话不会同时改
    console.log(opts.write ? withLock(() => command(args, opts)) : command(args, opts));
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
