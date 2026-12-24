import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { addBlock, assign, available, buildRoster, dropBlock, fingerprint, hasSecret, looksRisky, mergeModels, normalize, overlap, parseQuota, readLimits, remaining, rounds, swapFile } from "../bin/legion.mjs";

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
  const env = { ...process.env, HOME: home, USERPROFILE: home, AI_LEGION_HOME: join(home, ".ai-legion"), PATH: join(root, "空") };
  delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME;
  writeFileSync(join(root, "caps.json"), JSON.stringify(caps));
  const run = (...args) => { const r = spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" }); return { ok: r.status === 0, out: r.stdout + r.stderr }; };
  const plan = (tasks, name = "plan.json", goal = "目标") => { const f = join(root, name); writeFileSync(f, JSON.stringify({ goal, project, tasks })); return f; };
  const enough = () => { const now = Date.now(); mkdirSync(env.AI_LEGION_HOME, { recursive: true }); writeFileSync(join(env.AI_LEGION_HOME, "quota.json"), JSON.stringify(Object.fromEntries(caps.providers.map((p) => [p.providerInstanceId, { left: "ok", at: now }])))); };
  const setup = () => {
    const code = run("setup", "--caps", join(root, "caps.json")).out.match(/--write (\w+)/)[1];
    enough();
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

const LEFT = (m) => ({ left: (e) => remaining(e, null, m) });

test("只有一家公司：双审停下来，没有放行的办法", () => {
  const roster = buildRoster(models, { providers: [claude] });
  const make = (more) => normalize({ goal: "g", project: ROOT, tasks: [{ id: "r", role: "review", level: "double", subject: "s", goal: "审", materials: ["README.md"], ...more }] }, models);
  assert.throws(() => assign(make({}), roster, models), /只接了一家/);
  assert.throws(() => make({ sameVendorOk: "就用一家吧" }), /不认识的字段/);
});

test("额度：不够就换备选并说明，点名的不换", () => {
  const roster = buildRoster(models, all);
  const make = (more = {}) => normalize({ goal: "g", project: ROOT, tasks: [{ id: "a", role: "backend", goal: "看", done: "好", ...more }] }, models);
  const swapped = assign(make(), roster, models, LEFT({ codex: 5, claudeAgent: 60 }));
  assert.equal(swapped.parts[0].who.family, "sonnet");
  assert.match(swapped.notes.join(), /改用/);
  assert.throws(() => assign(make({ model: "sol" }), roster, models, LEFT({ codex: 5 })), /点名/);
  assert.equal(assign(make({ priority: "urgent" }), roster, models, LEFT({ codex: 5 })).parts[0].who.family, "sol");
  assert.throws(() => assign(make({ model: "grok" }), roster, models), /没有/);
  assert.throws(() => parseQuota("codex=400"), /看不懂/);
  assert.throws(() => parseQuota("codx=40", ["codex"]), /没有叫/);
  assert.deepEqual(parseQuota("codex=40%,claudeAgent=ok"), { codex: 40, claudeAgent: "ok" });
});

test("额度不知道就不派；用户说过的只管几小时；后面几步放出来之前再查一次", () => {
  const s = sandbox();
  s.setup();
  const quota = join(s.home, ".ai-legion/quota.json");
  unlinkSync(quota);
  const file = s.plan([work("a", ["src"]), { id: "r", role: "review", of: ["a"], level: "single", subject: "s", goal: "审" }]);
  assert.match(s.run("check", file).out, /还差一步.*codex=剩余百分比/);
  assert.match(s.run("start", file).out, /还不能派/);
  assert.match(s.run("status").out, /没有在进行/);
  const begun = s.run("start", file, "--quota", "codex=40");
  assert.ok(begun.ok, begun.out);
  const id = batch(begun.out);
  writeFileSync(quota, JSON.stringify({ codex: { left: 40, at: Date.now() - 6 * 3600000 } }));
  const held = s.run("done", id, "a", "--result", "pass", "--note", "好");
  assert.ok(held.ok && /不知道 codex 还剩多少额度/.test(held.out) && !held.out.includes("delegate_task 的"), held.out);
  assert.match(s.run("next", id, "--quota", "codex=3").out, /只剩 3%/);
  assert.deepEqual(calls(s.run("next", id, "--quota", "codex=ok").out).map((c) => c.part), ["r"]);
  assert.match(s.run("next", id).out, /没有可以开始/);
});

test("额度读数：取最紧的一条，过期的和别的模型的不算", () => {
  const sol = { instance: "codex", driver: "codex", name: "Codex", model: "gpt-6.2-sol", only: true };
  const w = (remainingPercent, more = {}) => ({ remainingPercent, ...more });
  const limits = { accounts: [{ driver: "codex", limits: { windows: [w(40), w(20), w(1, { resetsAt: "2000-01-01T00:00:00Z" }), w(0, { modelIds: ["别的"] })] } }] };
  assert.equal(remaining(sol, limits), 20);
  assert.equal(remaining({ ...sol, driver: "x" }, limits), null);
  assert.equal(remaining(sol, { accounts: [{ driver: "codex", limits: { windows: [w(40), w(null)] } }] }), null);
  const part = (n) => ({ accounts: [{ driver: "codex", limits: { windows: [w(n), w(null)] } }] });
  assert.equal(remaining(sol, part(2), {}, { codex: "ok" }), 2);
  assert.equal(remaining(sol, part(40), {}, { codex: 30 }), 30);
  assert.equal(remaining(sol, null, {}, { codex: "ok" }), "ok");
  assert.equal(remaining(sol, { accounts: [limits.accounts[0], limits.accounts[0]] }), null);
  // 登录了两个账号，用量里只有一个：对不上名字就是不知道
  assert.equal(remaining({ ...sol, only: false }, limits), null);
  assert.equal(remaining({ ...sol, only: false, named: true }, { accounts: [{ ...limits.accounts[0], displayName: "Codex" }] }), 20);
  // 两个账号同名，名字也认不准
  const twins = available(models, { providers: [codex, { ...codex, providerInstanceId: "codex_2" }] }).sol;
  assert.ok(twins.length === 2 && twins.every((e) => remaining(e, { accounts: [{ ...limits.accounts[0], displayName: "codex" }] }) === null));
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
  assert.ok(overlap("/a/B", "/a/b"));
  // 目录里面的软链接指向别处，或指向还没建的文件
  mkdirSync(join(project, "box"));
  symlinkSync("../src/a.txt", join(project, "box/a"));
  assert.throws(() => make(work("a", ["box"]), work("b", ["src/a.txt"])), /同时改/);
  symlinkSync("later/x.txt", join(project, "soon"));
  assert.throws(() => make(work("a", ["soon"]), work("b", ["later"])), /同时改/);
  mkdirSync(join(project, "web/node_modules/@me"), { recursive: true });
  symlinkSync("../../../src", join(project, "web/node_modules/@me/shared"));
  assert.throws(() => make(work("a", ["web"]), work("b", ["src/a.txt"])), /同时改/);
  linkSync(join(project, "src/a.txt"), join(project, "twin.txt"));
  assert.throws(() => make(work("a", ["twin.txt"]), work("b", ["src"])), /硬链接/);
  // 依赖目录里：指回源码的单个文件算；都指向同一份装好的依赖不算
  mkdirSync(join(project, "shared"));
  writeFileSync(join(project, "shared/format.js"), "x");
  mkdirSync(join(project, "app/node_modules/.bin"), { recursive: true });
  symlinkSync("../../../shared/format.js", join(project, "app/node_modules/.bin/format"));
  assert.throws(() => make(work("a", ["app"]), work("b", ["shared/format.js"])), /同时改/);
  mkdirSync(join(project, "node_modules/.pnpm/x"), { recursive: true });
  for (const d of ["k1", "k2"]) { mkdirSync(join(project, d, "node_modules"), { recursive: true }); symlinkSync("../../node_modules/.pnpm/x", join(project, d, "node_modules/x")); }
  assert.ok(make(work("a", ["k1"]), work("b", ["k2"])));
  // 两边的 .venv 指向同一个解释器，不算撞车
  for (const d of ["p1", "p2"]) { mkdirSync(join(project, d, ".venv/bin"), { recursive: true }); symlinkSync(process.execPath, join(project, d, ".venv/bin/python")); }
  assert.ok(make(work("a", ["p1"]), work("b", ["p2"])));
  assert.throws(() => make(work("a", ["src"], { isolated: true })), /不认识的字段/);
  assert.throws(() => make(work("a", ["src"], { materials: ["没有.md"] })), /不存在/);
  assert.ok(make(work("a", ["new.md"]), work("b", ["src"], { materials: ["new.md"], after: ["a"] })));
});

test("计划：高风险必须双审，审查不能改文件，密钥不能写进去", () => {
  const { project } = sandbox();
  const make = (...tasks) => normalize({ goal: "g", project, tasks }, models);
  const pay = work("pay", ["src"], { goal: "接上收款" });
  assert.ok(looksRisky(pay));
  assert.throws(() => make(pay), /double/);
  assert.throws(() => make({ ...pay, risk: "high", goal: "改文字" }), /double/);
  assert.throws(() => make({ ...pay, risk: "normal" }), /riskWhy/);
  assert.ok(make({ ...pay, risk: "normal", riskWhy: "只改按钮上的字" }));
  assert.throws(() => make(work("a", [], { risk: "high" })), /double/);
  for (const goal of ["给客户发邮件", "send external email", "Fix the login page"]) assert.throws(() => make(work("a", ["src"], { goal })), /double/, goal);
  const review = { id: "r", role: "review", of: ["pay"], level: "double", subject: "收款", goal: "审" };
  assert.ok(make(pay, review));
  assert.throws(() => make(pay, { ...review, level: "single" }), /double/);
  assert.throws(() => make(pay, { ...review, writes: ["src"] }), /只看不改/);
  assert.throws(() => make(pay, { ...review, model: "sol" }), /点名/);
  assert.throws(() => make(work("a", [], { goal: "用 ghp_" + "a".repeat(36) })), /密钥/);
  assert.throws(() => make({ id: "p", role: "public", goal: "查", done: "好", materials: ["a.md"] }), /公开网址/);
  assert.throws(() => make(work("a", [], { rol: 1 })), /不认识的字段/);
  assert.throws(() => normalize({ goal: "用 sk_live_" + "a1".repeat(12), project, tasks: [work("a", [])] }, models), /goal 里像是有密钥/);
  assert.ok(hasSecret("密码是 abc12345") && !hasSecret("token: string") && !hasSecret("重置密码的页面"));
  const twice = (id, subject) => ({ id, role: "review", level: "double", subject, goal: "审", materials: ["src"] });
  assert.throws(() => make(twice("a", "收款"), twice("b", " 收 款 ")), /只能审一轮/);
  assert.throws(() => make({ ...twice("a", "页面"), level: "single", risk: "high" }), /level 要填 double/);
  assert.throws(() => make({ ...twice("a", "退款"), level: "single" }), /level 要填 double/);
  assert.ok(make({ ...twice("a", "退款页"), level: "single", risk: "normal", riskWhy: "只审错别字" }));
  assert.throws(() => make(work("a", []), { ...review, of: ["a"] }), /没有可以核对的文件/);
});

test("公开调研：任务单不带项目位置、总目标和内部结果", () => {
  const s = sandbox();
  s.setup();
  const look = { id: "p", role: "public", goal: "大家怎么说", done: "附链接", materials: ["https://example.com/a"] };
  const { task } = calls(s.run("start", s.plan([look], "p.json", "机密项目")).out)[0].args;
  assert.ok(!task.includes(s.project) && !task.includes("机密项目"));
  const make = (...tasks) => normalize({ goal: "g", project: s.project, tasks }, models);
  assert.throws(() => make(work("a", []), { ...look, after: ["a"] }), /不能接在/);
  for (const goal of ["看 /Users/me/x", "看 D:/work/x", "看 C:\\work", "看 \\\\nas\\x", "看 http://devbox:8080/x", "看 ~/x", "看 localhost:3000"]) assert.throws(() => make({ ...look, goal }), /本机路径/, goal);
  for (const url of ["http://192.168.1.2/x", "http://devbox:8080", "https://a:b@example.com", "https://x.corp/", "https://example.com/s?q=file%3A%2F%2F%2FUsers%2Fme%2Fa.pdf", "https://example.com/s?q=%252FUsers%252Fme%252Fa", "https://example.com/s?legacy=%E9&q=file%3A%2F%2F%2FUsers%2Fme%2Fa", "https://example.com/?u=http%3A%2F%2Fdevbox%3A1", "http://[::1]/", "https://2130706433/"]) assert.throws(() => make({ ...look, materials: [url] }), /内网/, url);
  assert.ok(make({ ...look, goal: "看 https://example.com/home/a 和 D：怎么说", materials: ["https://news.example.co.uk/a?b=1"] }));
});

const B = "<!-- ai-legion:begin 由 ai-legion 写入，用 legion uninstall 撤掉 -->", E = "<!-- ai-legion:end -->";
const block = (x) => `${B}\n## AI 军团：派活规矩\n${x}\n${E}`;

test("规则文件：加上再撤掉，原来的字节一个不变", () => {
  for (const text of ["", "\n", "# 我的\n", "# 我的", "# 我的  \n\n\n", "一\r\n二\r\n", "\uFEFF一\r\n二", "  \n"]) {
    const one = addBlock(text, block("一"));
    const two = addBlock(one.after, block("二"), one.rec);
    assert.ok(two.after.includes("二") || text.includes("二"));
    assert.equal(dropBlock(one.after, block("一"), one.rec), text, JSON.stringify(text));
    assert.equal(dropBlock(two.after, block("二"), two.rec), text, JSON.stringify(text));
    if (text.includes("\r\n")) assert.doesNotMatch(two.after, /[^\r]\n/);
  }
  const crlf = addBlock("一\n", block("一"));
  assert.equal(dropBlock(crlf.after.replaceAll("\n", "\r\n"), block("一"), crlf.rec), "一\r\n");
  const mixed = addBlock("一\n", block("一")), later = addBlock(`${mixed.after}后来\r\n`, block("二"), mixed.rec);
  assert.equal(dropBlock(later.after, block("二"), later.rec), "一\n后来\r\n");
  const { after, rec } = addBlock("# 我的", block("一"));
  assert.equal(dropBlock(`${after}后来写的\n`, block("一"), rec), "# 我的\n后来写的\n");
  assert.equal(dropBlock(`前面加的\n${after}`, block("一"), rec), "前面加的\n# 我的");
});

test("规则文件：标记坏了、段里被人改过，都停下来", () => {
  const { after, rec } = addBlock("# 我的\n", block("一"));
  for (const bad of [after.replace(E, ""), after.replace(B, "").replace(E, ""), after.replace(B, `x${B}`), after + after]) {
    assert.throws(() => addBlock(bad, block("二"), rec), /标记被改过/);
    assert.throws(() => dropBlock(bad, block("一"), rec), /标记被改过/);
  }
  const mine = after.replace("一\n", "一\n我补的一条\n");
  assert.throws(() => addBlock(mine, block("二"), rec), /内容被改过/);
  assert.throws(() => dropBlock(mine, block("一"), rec), /内容被改过/);
});

test("换文件：写之前别人刚保存过，就不动它", () => {
  const { root } = sandbox();
  const f = join(root, "x.md");
  writeFileSync(f, "新的");
  assert.throws(() => swapFile(f, Buffer.from("旧的"), "我的"), /刚刚被/);
  assert.throws(() => swapFile(f, null, "我的"), /刚刚被/);
  assert.throws(() => swapFile(f, Buffer.from("旧的"), null), /刚刚被/);
  assert.equal(readFileSync(f, "utf8"), "新的");
  const inode = lstatSync(f).ino;
  swapFile(f, Buffer.from("新的"), "我的");
  assert.equal(readFileSync(f, "utf8"), "我的");
  assert.equal(lstatSync(f).ino, inode);
  swapFile(f, Buffer.from("我的"), "短");
  assert.equal(readFileSync(f, "utf8"), "短");
  assert.deepEqual(readdirSync(root).filter((n) => n.includes("ai-legion")), []);
});

test("配置：认不准的规则文件不碰，新建的撤掉时删掉，自选的也记得", () => {
  const s = sandbox();
  const claudeFile = join(s.home, ".claude/CLAUDE.md"), look = () => s.run("setup", "--caps", join(s.root, "caps.json")).out;
  for (const raw of [Buffer.from([0xb9, 0xe6, 0xd4, 0xf2]), Buffer.from("\uFEFF规则", "utf16le")]) {
    writeFileSync(claudeFile, raw);
    assert.match(look(), /UTF-8|不是文字/);
    assert.ok(readFileSync(claudeFile).equals(raw));
  }
  rmSync(claudeFile);
  symlinkSync(join(s.root, "没挂上/规则.md"), claudeFile);
  assert.match(look(), /软链接/);
  assert.ok(lstatSync(claudeFile).isSymbolicLink());
  rmSync(claudeFile);
  writeFileSync(join(s.root, "h.md"), "x");
  linkSync(join(s.root, "h.md"), claudeFile);
  assert.match(look(), /硬链接/);
  rmSync(claudeFile);
  const own = join(s.root, "自选.md");
  writeFileSync(own, "自己的  ");
  const args = ["setup", "--caps", join(s.root, "caps.json"), "--file", own];
  assert.ok(s.run(...args, "--write", s.run(...args).out.match(/--write (\w+)/)[1]).ok);
  assert.ok(existsSync(claudeFile) && readFileSync(own, "utf8").includes(B));
  // 有一个文件坏了，要说清是哪个
  const good = readFileSync(own);
  writeFileSync(own, good.toString().replace(E, ""));
  assert.match(s.run("uninstall").out, /自选\.md 里/);
  writeFileSync(own, good);
  writeFileSync(join(s.home, ".codex/AGENTS.md"), readFileSync(join(s.home, ".codex/AGENTS.md"), "utf8") + "我后来写的\n");
  const off = s.run("uninstall");
  assert.ok(s.run("uninstall", "--write", off.out.match(/--write (\w+)/)[1]).ok);
  assert.equal(readFileSync(own, "utf8"), "自己的  ");
  assert.ok(!existsSync(claudeFile));
  assert.equal(readFileSync(join(s.home, ".codex/AGENTS.md"), "utf8"), "我后来写的\n");
  assert.match(s.run("uninstall").out, /没有 ai-legion/);
});

test("配置：有一个文件写不进去，前面写好的都退回", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const s = sandbox();
  writeFileSync(join(s.home, ".claude/CLAUDE.md"), "# 我的");
  mkdirSync(join(s.home, ".gemini"), { mode: 0o500 });
  assert.match(s.setup().out, /这次什么都没改/);
  assert.equal(readFileSync(join(s.home, ".claude/CLAUDE.md"), "utf8"), "# 我的");
  assert.ok(!existsSync(join(s.home, ".codex/AGENTS.md")) && !existsSync(join(s.home, ".ai-legion/roster.json")));
  assert.equal(readFileSync(join(s.home, ".ai-legion/installed.json"), "utf8").trim(), "{}");
});

test("只接了 Grok：配置时就停下说明", () => {
  const s = sandbox({ providers: [provider("grok", "acpRegistry", ["grok-4.7"], "effort")] });
  assert.match(s.run("setup", "--caps", join(s.root, "caps.json")).out, /至少要在 T3 Code 里接通/);
});

test("模型档案：自己的调整写在外面；日期不当版本号；没有强度就不带", () => {
  const mine = mergeModels(models, { roles: { writing: { from: ["sonnet"] } } });
  assert.deepEqual(mine.roles.writing.from, ["sonnet"]);
  assert.equal(mine.roles.writing.use, models.roles.writing.use);
  assert.throws(() => mergeModels(models, { roles: { writing: { from: ["没有"] } } }), /不认识的模型/);
  assert.equal(available(models, { providers: [provider("c", "claudeAgent", ["claude-opus-4-20250514", "claude-opus-4-6"], "effort")] }).opus[0].model, "claude-opus-4-6");
  const bare = structuredClone(all);
  for (const p of bare.providers) for (const m of p.models) m.options = [{ id: "effort", values: ["auto"] }];
  const s = sandbox(bare);
  s.setup();
  writeFileSync(join(s.home, ".ai-legion/models.json"), JSON.stringify({ roles: { backend: { from: ["opus"] } } }));
  assert.ok(s.setup().ok);
  const [c] = calls(s.run("start", s.plan([work("a", ["src"])])).out);
  assert.equal(c.args.target.model, "claude-opus-5-6");
  assert.ok(!("options" in c.args.target));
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
  assert.ok(text.startsWith("# 改过了\n") && text.includes(`${ROOT.replaceAll("\\", "/")}/bin/legion.mjs`) && !text.includes("{{"));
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
    assert.match(s.run("done", id, "chk.a", "--result", "pass", "--note", "x").out, /还没轮到/);
    assert.ok(s.run("sent", id, "pay", "t1").ok);
    assert.match(s.run("sent", id, "pay", "t2").out, /派了两次/);
    const next = calls(s.run("done", id, "pay", "--result", "pass", "--note", "改好了").out);
    assert.deepEqual(next.map((c) => c.part), ["chk.a", "chk.b"]);
    assert.match(next[0].args.task, new RegExp(`第 ${round} 轮审查`));
    assert.match(next[0].args.task, /只看不改/);
    assert.match(next[0].args.task, /改好了/);
    assert.notEqual(next[0].args.target.providerInstanceId, next[1].args.target.providerInstanceId);
    assert.ok(s.run("done", id, "chk.a", "--result", "pass", "--note", "没问题").ok);
    last = s.run("done", id, "chk.b", "--result", "block", "--note", "一处").out;
    assert.match(last, /第 \d 轮：没放行[^]*不能告诉用户已经做好/);
    assert.equal(new Set([calls(begun.out)[0], ...next].map((c) => c.args.clientRequestId)).size, 3);
  }
  assert.match(s.run("start", file).out, /最多三轮/);
  assert.match(s.run("status").out, /没有在进行/);
  assert.match(s.run("report").out, /没放行 3/);
});

test("上一轮没收完，不能再送审同一件事；编号像也不会记混", () => {
  const s = sandbox();
  s.setup();
  const file = s.plan([work("r-a", []), { id: "r", role: "review", level: "double", subject: "收款", goal: "审", materials: ["src"] }]);
  const begun = s.run("start", file);
  assert.deepEqual(calls(begun.out).map((c) => c.part), ["r-a", "r.a", "r.b"]);
  assert.match(s.run("start", file).out, /还没登记完/);
});

test("审查看的是软链接，指向的内容变了也算变", () => {
  const { project } = sandbox();
  symlinkSync("src", join(project, "link"));
  const before = fingerprint([join(project, "link")]);
  writeFileSync(join(project, "src/a.txt"), "2");
  assert.notEqual(fingerprint([join(project, "link")]), before);
  symlinkSync("..", join(project, "src/loop"));
  assert.ok(fingerprint([project]));
});

test("两家审同一版：额度都够才一起派；审过以后文件又变，后面的不开始", () => {
  const s = sandbox();
  s.setup();
  const quota = join(s.home, ".ai-legion/quota.json"), ok = { left: "ok", at: Date.now() };
  const id = batch(s.run("start", s.plan([work("pay", ["src"], { risk: "high" }), { id: "chk", role: "review", of: ["pay"], level: "double", subject: "收款", goal: "审" },
    work("doc", ["doc.md"], { after: ["chk"] })])).out);
  writeFileSync(quota, JSON.stringify({ codex: ok }));
  const held = s.run("done", id, "pay", "--result", "pass", "--note", "好").out;
  assert.match(held, /chk\.a、chk\.b 轮到了，但不知道 claudeAgent/);
  assert.deepEqual(calls(s.run("next", id, "--quota", "claudeAgent=ok").out).map((c) => c.part), ["chk.a", "chk.b"]);
  assert.ok(s.run("done", id, "chk.a", "--result", "pass", "--note", "好").ok);
  writeFileSync(quota, JSON.stringify({ claudeAgent: ok }));
  assert.match(s.run("done", id, "chk.b", "--result", "pass", "--note", "好").out, /两家都放行[^]*doc 轮到了，但不知道 codex/);
  writeFileSync(join(s.project, "src/a.txt"), "偷偷改了");
  assert.match(s.run("next", id, "--quota", "codex=ok").out, /审过以后，文件又变了/);
  writeFileSync(join(s.project, "src/a.txt"), "1");
  assert.deepEqual(calls(s.run("next", id).out).map((c) => c.part), ["doc"]);
});

test("审过以后，别的批次改了文件，还在等的后几步不会用旧结论", () => {
  const s = sandbox();
  s.setup();
  const review = { id: "chk", role: "review", of: ["pay"], level: "double", subject: "收款", goal: "审" };
  const id = batch(s.run("start", s.plan([work("pay", ["src"], { risk: "high" }), review, work("doc", ["doc.md"], { after: ["chk"] }), work("last", ["z.md"], { after: ["chk", "doc"] })])).out);
  const pass = (key) => s.run("done", id, key, "--result", "pass", "--note", "好").out;
  pass("pay"); pass("chk.a"); pass("chk.b");
  writeFileSync(join(s.project, "src/a.txt"), "别处改的");
  assert.match(pass("doc"), /last? ?轮到了，但chk 审过以后/);
});

test("审查放行后，同一批里别的活又改了文件，收尾时要说出来", () => {
  const s = sandbox();
  s.setup();
  const id = batch(s.run("start", s.plan([work("a", ["src"]), work("z", ["src"], { after: ["a"] }), { id: "r", role: "review", of: ["a"], level: "single", subject: "s", goal: "审" }])).out);
  const pass = (key) => s.run("done", id, key, "--result", "pass", "--note", "好").out;
  pass("a"); pass("r");
  writeFileSync(join(s.project, "src/a.txt"), "2");
  assert.match(pass("z"), /r 审过以后文件又变了/);
});

test("换到子目录开项目，轮次接着数", () => {
  const s = sandbox();
  s.setup();
  mkdirSync(join(s.project, ".git"));
  const tasks = [{ id: "r", role: "review", level: "single", subject: "s", goal: "审", materials: [join(s.project, "src/a.txt")] }];
  assert.ok(s.run("start", s.plan(tasks)).ok);
  const sub = join(s.root, "sub.json");
  writeFileSync(sub, JSON.stringify({ goal: "g", project: join(s.project, "src"), tasks }));
  assert.match(s.run("start", sub).out, /还没登记完/);
});

test("排队时目录换成了指到项目外的软链接，不派", () => {
  const s = sandbox();
  s.setup();
  const id = batch(s.run("start", s.plan([work("a", ["src"]), work("b", ["conf/x.json"], { after: ["a"] })])).out);
  mkdirSync(join(s.root, "外面"));
  symlinkSync(join(s.root, "外面"), join(s.project, "conf"));
  assert.match(s.run("done", id, "a", "--result", "pass", "--note", "好").out, /指到项目外面/);
});

test("排队时账号换了，用现在的账号对额度", () => {
  const s = sandbox();
  s.setup();
  const id = batch(s.run("start", s.plan([work("a", ["src"]), work("b", ["b.md"], { after: ["a"] })])).out);
  const file = join(s.home, ".ai-legion/roster.json"), table = JSON.parse(readFileSync(file, "utf8"));
  delete table.found.sol;
  writeFileSync(file, JSON.stringify(table));
  assert.match(s.run("done", id, "a", "--result", "pass", "--note", "好").out, /b 轮到了，但gpt-6\.2-sol（codex） 已经不在分工表里/);
});

test("要审的文件一个都不存在，审查不开始", () => {
  const s = sandbox();
  s.setup();
  const id = batch(s.run("start", s.plan([work("a", ["new.md"]), { id: "r", role: "review", of: ["a"], level: "single", subject: "s", goal: "审" }])).out);
  assert.match(s.run("done", id, "a", "--result", "pass", "--note", "好").out, /一个都不存在/);
});

test("登记以后才冒出来的软链接，给参数之前也会再查", () => {
  const s = sandbox();
  s.setup();
  mkdirSync(join(s.project, "links"));
  const id = batch(s.run("start", s.plan([work("a", ["src"]), work("b", ["links"]), work("c", ["links"], { after: ["b"] })])).out);
  symlinkSync("../src", join(s.project, "links/x"));
  assert.match(s.run("done", id, "b", "--result", "pass", "--note", "好").out, /c 轮到了，但它要改的 .* 正由 a 占用/);
  assert.deepEqual(calls(s.run("done", id, "a", "--result", "pass", "--note", "好").out).map((c) => c.part), ["c"]);
});

test("Windows 某些版本按路径查到的磁盘编号是 0，照样能写入和撤掉", () => {
  const s = sandbox(), f = join(s.home, ".claude/CLAUDE.md"), preload = join(s.root, "dev0.mjs");
  writeFileSync(f, "# 我的\r\n");
  writeFileSync(preload, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; const o = fs.statSync; fs.statSync = (...a) => { const r = o(...a); if (r) r.dev = typeof r.dev === "bigint" ? 0n : 0; return r; }; syncBuiltinESMExports();`);
  s.env.NODE_OPTIONS = `--import=${JSON.stringify(new URL(`file://${preload}`).href)}`;
  assert.match(s.setup().out, /已写入/);
  const off = s.run("uninstall").out.match(/--write (\w+)/)[1];
  assert.match(s.run("uninstall", "--write", off).out, /已写入/);
  assert.equal(readFileSync(f, "utf8"), "# 我的\r\n");
});

test("上次写到一半断了，先停下来让人核对", () => {
  const s = sandbox();
  assert.ok(s.setup().ok);
  const half = join(s.home, ".ai-legion/写到一半.json");
  assert.ok(!existsSync(half));
  writeFileSync(half, JSON.stringify({ backup: "/备份", files: ["/规则"] }));
  assert.match(s.run("uninstall").out, /中途断了/);
  assert.match(s.run("setup", "--caps", join(s.root, "caps.json")).out, /中途断了/);
});

test("撤掉：没写过的文件没有权限读，也不耽误", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const s = sandbox({ providers: [claude] });
  s.setup();
  const other = join(s.home, ".codex/AGENTS.md");
  mkdirSync(dirname(other));
  writeFileSync(other, "别人的");
  chmodSync(other, 0);
  const off = s.run("uninstall");
  assert.match(off.out, /跳过了[^]*读不了/);
  assert.ok(s.run("uninstall", "--write", off.out.match(/--write (\w+)/)[1]).ok);
  assert.ok(!existsSync(join(s.home, ".claude/CLAUDE.md")));
});

test("撤掉：没写过的文件读不了，只提示，不耽误别的；残留的旧段认得出来", () => {
  const s = sandbox();
  s.setup();
  const gemini = join(s.home, ".gemini/GEMINI.md"), codexFile = join(s.home, ".codex/AGENTS.md"), rec = join(s.home, ".ai-legion/installed.json");
  // 富文本回存：注释没了，标题样式也变了
  const good = readFileSync(codexFile, "utf8");
  writeFileSync(codexFile, good.replace(B, "").replace(E, "").replace("## AI 军团", "AI 军团"));
  assert.match(s.run("uninstall").out, /AGENTS\.md 里.*标记被改过/);
  writeFileSync(codexFile, good);
  const data = JSON.parse(readFileSync(rec, "utf8"));
  delete data[gemini];
  writeFileSync(rec, JSON.stringify(data));
  writeFileSync(gemini, Buffer.from("\uFEFF规则", "utf16le"));
  const off = s.run("uninstall");
  assert.match(off.out, /跳过了[^]*GEMINI\.md/);
  assert.ok(s.run("uninstall", "--write", off.out.match(/--write (\w+)/)[1]).ok);
  assert.ok(!existsSync(codexFile));
  assert.ok(readFileSync(gemini).equals(Buffer.from("\uFEFF规则", "utf16le")));
});

test("登记时的说明里有密钥，不收", () => {
  const s = sandbox();
  s.setup();
  const id = batch(s.run("start", s.plan([work("a", ["src"])])).out);
  assert.match(s.run("done", id, "a", "--result", "pass", "--note", "密钥是 ghp_" + "a".repeat(36)).out, /像是有密钥/);
  assert.match(s.run("status").out, /在做|没有记 taskId/);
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

test("轮次按项目和名字分开数，没登记完的单独算", () => {
  const run = (id, project, result) => ({ id, project, tasks: [{ id: "r", role: "review", subject: "S  x" }], parts: [{ task: "r", result }] });
  const runs = [run("1", "/p", "block"), run("2", "/p", "cancelled"), run("3", "/q", "pass"), run("4", "/p")];
  assert.deepEqual(rounds(runs, "/P", " s x"), { done: 1, open: "4" });
});

test("仓库里没有本机路径和账号", () => {
  const files = execFileSync(process.execPath, ["-e", "const fs=require('fs');const w=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.name.startsWith('.')?[]:e.isDirectory()?w(d+'/'+e.name):[d+'/'+e.name]);console.log(w('.').join('\\n'))"], { cwd: ROOT, encoding: "utf8" }).trim().split("\n");
  for (const f of files) if (!f.startsWith("./test/")) assert.doesNotMatch(readFileSync(join(ROOT, f), "utf8"), /\/Users\/[a-z]+\/|@gmail\.com|claude_001/, f);
});
