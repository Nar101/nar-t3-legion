import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assign, buildRoster, looksRisky, normalize, overlap, parseQuota, placeBlock, readLimits, remaining, roundsDone } from "../bin/legion.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(ROOT, "bin/legion.mjs");
const models = JSON.parse(readFileSync(join(ROOT, "models.json"), "utf8"));
const effort = (id) => [{ id, values: ["low", "medium", "high"] }];
const provider = (instance, driver, ids, opt, more = {}) => ({ providerInstanceId: instance, driverKind: driver, displayName: instance, canRunChildTask: true, models: ids.map((id) => ({ id, options: effort(opt) })), ...more });
const claude = provider("claudeAgent", "claudeAgent", ["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-6"], "effort");
const codex = provider("codex", "codex", ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra"], "reasoningEffort");
const google = provider("antigravity", "antigravity", ["gemini-4-neon", "gemini-4-carbon", "claude-opus-5-5"], "thought_level");
const all = { providers: [claude, codex, google] };

function sandbox(caps = all) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "legion-")));
  const home = join(root, "home"), project = join(root, "proj");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src/a.txt"), "1");
  const env = { ...process.env, HOME: home, USERPROFILE: home, AI_LEGION_HOME: join(home, ".ai-legion"), PATH: dirname(process.execPath) };
  delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME;
  writeFileSync(join(root, "caps.json"), JSON.stringify(caps));
  const run = (...args) => { const r = spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" }); return { ok: r.status === 0, out: r.stdout + r.stderr }; };
  const plan = (tasks, name = "plan.json") => { const f = join(root, name); writeFileSync(f, JSON.stringify({ goal: "目标", project, tasks })); return f; };
  const setup = () => {
    const code = run("setup", "--caps", join(root, "caps.json")).out.match(/--write (\w+)/)[1];
    return run("setup", "--caps", join(root, "caps.json"), "--write", code);
  };
  return { root, home, project, run, plan, setup, env };
}
const calls = (out) => JSON.parse(out.slice(out.indexOf("[\n")));
const batch = (out) => out.match(/批次 (\S+)/)[1];
const work = (id, writes, more = {}) => ({ id, role: "backend", goal: "改一处文字", done: "看过", writes, ...more });

test("分工：每种只留最新一版，自家入口优先，第二家审查换公司", () => {
  const roster = buildRoster(models, all);
  assert.equal(roster.roles.visual.from[0].model, "claude-opus-5-6");
  assert.ok(!roster.found.opus.some((e) => e.model === "claude-opus-5-5"));
  const plan = normalize({ goal: "g", project: ROOT, tasks: [{ id: "r", role: "review", level: "double", subject: "s", goal: "审", materials: ["README.md"] }] }, models);
  const { parts } = assign(plan, roster, models);
  assert.deepEqual(parts.map((p) => p.who.vendor), ["openai", "anthropic"]);
  assert.ok(parts.every((p) => p.who.effort === "high"));
});

test("只有一家公司：双审停下来，用户同意才放行", () => {
  const roster = buildRoster(models, { providers: [claude] });
  const make = (more) => normalize({ goal: "g", project: ROOT, tasks: [{ id: "r", role: "review", level: "double", subject: "s", goal: "审", materials: ["README.md"], ...more }] }, models);
  assert.throws(() => assign(make({}), roster, models), /只接了一家/);
  const { parts, notes } = assign(make({ sameVendorOk: "就用一家吧" }), roster, models);
  assert.equal(parts.length, 2);
  assert.match(notes.join(), /同一家/);
});

test("额度：不够就换备选并说明，点名的不换，未知不当成够", () => {
  const roster = buildRoster(models, all);
  const make = (more = {}) => normalize({ goal: "g", project: ROOT, tasks: [{ id: "a", role: "backend", goal: "看", done: "好", ...more }] }, models);
  const swapped = assign(make(), roster, models, { manual: { codex: 5, claudeAgent: 60 } });
  assert.equal(swapped.parts[0].who.family, "sonnet");
  assert.match(swapped.notes.join(), /改用/);
  assert.throws(() => assign(make({ model: "sol" }), roster, models, { manual: { codex: 5 } }), /点名/);
  assert.equal(assign(make({ priority: "urgent" }), roster, models, { manual: { codex: 5 } }).parts[0].who.family, "sol");
  assert.match(assign(make(), roster, models).notes.join(), /读不到额度/);
  assert.throws(() => assign(make({ model: "grok" }), roster, models), /没有/);
  assert.throws(() => parseQuota("codex=400"), /看不懂/);
});

test("额度读数：取最紧的一条，过期的和别的模型的不算", () => {
  const sol = { instance: "codex", driver: "codex", name: "Codex", model: "gpt-6.2-sol" };
  const w = (remainingPercent, more = {}) => ({ remainingPercent, ...more });
  const limits = { accounts: [{ driver: "codex", limits: { windows: [w(40), w(20), w(1, { resetsAt: "2000-01-01T00:00:00Z" }), w(0, { modelIds: ["别的"] })] } }] };
  assert.equal(remaining(sol, limits), 20);
  assert.equal(remaining({ ...sol, driver: "x" }, limits), null);
  assert.equal(remaining(sol, { accounts: [limits.accounts[0], limits.accounts[0]] }), null);
  assert.equal(readLimits(() => { throw new Error("没有命令"); }), null);
  assert.equal(readLimits(() => "帮助文字"), null);
});

test("计划：同一份文件不能同时改，等前一个做完就可以", () => {
  const { project } = sandbox();
  const make = (...tasks) => normalize({ goal: "g", project, tasks }, models);
  assert.throws(() => make(work("a", ["src"]), work("b", ["src/a.txt"])), /同时改/);
  assert.ok(make(work("a", ["src"]), work("b", ["src/a.txt"], { after: ["a"] })));
  assert.ok(make(work("a", ["src/a.txt"]), work("b", ["src/ab.txt"])));
  assert.throws(() => make(work("a", ["../别处"])), /项目外面/);
  assert.throws(() => make(work("a", [], { after: ["b"] }), work("b", [], { after: ["a"] })), /互相等/);
  symlinkSync(join(project, "src"), join(project, "link"));
  assert.throws(() => make(work("a", ["link/a.txt"]), work("b", ["src/a.txt"])), /同时改/);
  assert.ok(!overlap("/a/b", "/a/bc"));
});

test("计划：高风险必须双审，审查不能改文件，密钥不能写进去", () => {
  const { project } = sandbox();
  const make = (...tasks) => normalize({ goal: "g", project, tasks }, models);
  const pay = work("pay", ["src"], { goal: "接上收款" });
  assert.ok(looksRisky(pay));
  assert.throws(() => make(pay), /double/);
  assert.throws(() => make({ ...pay, risk: "high", goal: "改文字" }), /double/);
  assert.ok(make({ ...pay, risk: "normal" }));
  const review = { id: "r", role: "review", of: ["pay"], level: "double", subject: "收款", goal: "审" };
  assert.ok(make(pay, review));
  assert.throws(() => make(pay, { ...review, level: "single" }), /double/);
  assert.throws(() => make(pay, { ...review, writes: ["src"] }), /只看不改/);
  assert.throws(() => make(pay, { ...review, model: "sol" }), /点名/);
  assert.throws(() => make(work("a", [], { goal: "用 ghp_" + "a".repeat(36) })), /密钥/);
  assert.throws(() => make({ id: "p", role: "public", goal: "查", done: "好", materials: ["a.md"] }), /公开网址/);
  assert.throws(() => make(work("a", [], { rol: 1 })), /不认识的字段/);
});

test("规则文件：写入、更新、撤掉都不动别的内容", () => {
  const B = "<!-- ai-legion:begin 由 ai-legion 写入，用 legion uninstall 撤掉 -->", E = "<!-- ai-legion:end -->";
  const block = (x) => `${B}\n${x}\n${E}`;
  const one = placeBlock("# 我的规则\n", block("一"));
  const two = placeBlock(`${one}\n后来写的\n`, block("二"));
  assert.ok(two.includes("二") && !two.includes("一\n"));
  assert.equal(placeBlock(one, null), "# 我的规则\n");
  assert.equal(placeBlock(two, null), "# 我的规则\n\n后来写的\n");
  assert.throws(() => placeBlock(`${B}\n坏了`, block("一")), /不完整/);
});

test("配置：先看后写，备份，软链接保留，内容变了确认码作废", () => {
  const s = sandbox();
  const real = join(s.root, "我的规则.md"), link = join(s.home, ".claude/CLAUDE.md");
  writeFileSync(real, "# 原来的\n");
  symlinkSync(real, link);
  const look = s.run("setup", "--caps", join(s.root, "caps.json"));
  assert.ok(look.ok, look.out);
  assert.equal(readFileSync(real, "utf8"), "# 原来的\n");
  assert.ok(!existsSync(join(s.home, ".ai-legion")));
  const code = look.out.match(/--write (\w+)/)[1];
  writeFileSync(real, "# 改过了\n");
  assert.match(s.run("setup", "--caps", join(s.root, "caps.json"), "--write", code).out, /不一样了/);
  assert.equal(readFileSync(real, "utf8"), "# 改过了\n");
  assert.ok(s.setup().ok);
  const text = readFileSync(link, "utf8");
  assert.ok(text.startsWith("# 改过了\n") && text.includes(join(ROOT, "bin/legion.mjs")) && !text.includes("{{"));
  assert.equal(realpathSync(link), real);
  const backups = join(s.home, ".ai-legion/backups");
  assert.equal(readFileSync(join(backups, readdirSync(backups)[0], "1-我的规则.md"), "utf8"), "# 改过了\n");
  assert.match(s.run("setup", "--caps", join(s.root, "caps.json")).out, /不用改/);
  const off = s.run("uninstall").out.match(/--write (\w+)/)[1];
  assert.ok(s.run("uninstall", "--write", off).ok);
  assert.equal(readFileSync(real, "utf8"), "# 改过了\n");
});

test("整条路：占用、前后顺序、双审、返工、最多三轮", () => {
  const s = sandbox();
  assert.ok(s.setup().ok);
  const tasks = [work("pay", ["src"], { risk: "high" }), { id: "chk", role: "review", of: ["pay"], level: "double", subject: "收款", goal: "审" }];
  const file = s.plan(tasks);
  let last;
  for (let round = 1; round <= 3; round++) {
    const begun = s.run("start", file);
    assert.ok(begun.ok, begun.out);
    const id = batch(begun.out);
    assert.deepEqual(calls(begun.out).map((c) => c.part), ["pay"]);
    assert.match(s.run("start", s.plan([work("x", ["src/a.txt"])], "x.json")).out, /占用/);
    assert.match(s.run("done", id, "chk-a", "--result", "pass", "--note", "x").out, /还没轮到/);
    assert.ok(s.run("sent", id, "pay", "t1").ok);
    assert.match(s.run("sent", id, "pay", "t2").out, /派了两次/);
    const next = calls(s.run("done", id, "pay", "--result", "pass", "--note", "改好了").out);
    assert.deepEqual(next.map((c) => c.part), ["chk-a", "chk-b"]);
    assert.match(next[0].args.task, new RegExp(`第 ${round} 轮审查`));
    assert.match(next[0].args.task, /只看不改/);
    assert.match(next[0].args.task, /改好了/);
    assert.notEqual(next[0].args.target.providerInstanceId, next[1].args.target.providerInstanceId);
    assert.ok(s.run("done", id, "chk-a", "--result", "pass", "--note", "没问题").ok);
    last = s.run("done", id, "chk-b", "--result", "block", "--note", "一处").out;
    assert.match(last, /都结束了/);
  }
  assert.match(s.run("start", file).out, /最多三轮/);
  assert.match(s.run("status").out, /没有在进行/);
  assert.match(s.run("report").out, /没放行 3/);
});

test("审查期间文件变了，结论不算数", () => {
  const s = sandbox();
  s.setup();
  const id = batch(s.run("start", s.plan([{ id: "r", role: "review", level: "single", subject: "s", goal: "审", materials: ["src"] }])).out);
  writeFileSync(join(s.project, "src/a.txt"), "2");
  assert.match(s.run("done", id, "r", "--result", "pass", "--note", "好").out, /文件变了/);
  assert.ok(s.run("done", id, "r", "--result", "cancelled").ok);
  const again = batch(s.run("start", s.plan([{ id: "r", role: "review", level: "single", subject: "s", goal: "审", materials: ["src"] }])).out);
  assert.ok(s.run("done", again, "r", "--result", "pass", "--note", "好").ok);
  assert.match(s.run("check", join(s.root, "plan.json")).out, /只审一轮/);
});

test("前面没做成，后面不会开始；教训下次能看到", () => {
  const s = sandbox();
  s.setup();
  const id = batch(s.run("start", s.plan([work("a", ["src"]), work("b", ["src"], { after: ["a"] })])).out);
  assert.match(s.run("done", id, "a", "--result", "failed", "--lesson", "先问清接口").out, /不会开始/);
  assert.match(s.run("done", id, "b", "--result", "pass", "--note", "x").out, /还没轮到/);
  assert.ok(s.run("done", id, "b", "--result", "cancelled").ok);
  assert.match(s.run("check", s.plan([work("c", ["src"])])).out, /先问清接口/);
});

test("试跑的例子能用，两个对话同时登记只有一个成功", async () => {
  const s = sandbox();
  s.setup();
  const first = s.run("start", join(ROOT, "examples/first-run.json"));
  assert.ok(first.ok, first.out);
  assert.equal(calls(first.out)[0].args.target.model, "gpt-6.1-terra");
  assert.ok(calls(first.out)[0].args.task.includes(`- ${join(ROOT, "models.json")}`));
  const { spawn } = await import("node:child_process");
  const file = s.plan([work("a", ["src"])]);
  const codes = await Promise.all([1, 2, 3].map(() => new Promise((done) => spawn(process.execPath, [BIN, "start", file], { env: s.env }).on("close", done))));
  assert.deepEqual(codes.sort(), [0, 1, 1]);
});

test("轮次按项目和名字分开数", () => {
  const run = (id, project, result) => ({ id, project, tasks: [{ id: "r", role: "review", subject: "s" }], parts: [{ task: "r", result }] });
  const runs = [run("1", "/p", "block"), run("2", "/p", "cancelled"), run("3", "/q", "pass")];
  assert.equal(roundsDone(runs, "/p", "s"), 1);
});

test("仓库里没有本机路径和账号", () => {
  const files = execFileSync(process.execPath, ["-e", "const fs=require('fs');const w=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.name.startsWith('.')?[]:e.isDirectory()?w(d+'/'+e.name):[d+'/'+e.name]);console.log(w('.').join('\\n'))"], { cwd: ROOT, encoding: "utf8" }).trim().split("\n");
  for (const f of files) if (!f.startsWith("./test/")) assert.doesNotMatch(readFileSync(join(ROOT, f), "utf8"), /\/Users\/[a-z]+\/|@gmail\.com|claude_001/, f);
});
