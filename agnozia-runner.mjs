#!/usr/bin/env node
/**
 * The Agnozia program for your computer: it takes tasks of your approved Agnozia plans and gives them to the AI programs that are installed here, with your own sign-ins.
 * One file, no other packages. Needs Node.js 20 or newer, and Git for tasks about code. https://www.agnozia.app/plans
 *
 *   node agnozia-runner.mjs connect CODE        connect this computer (the code is on the Plans page)
 *   node agnozia-runner.mjs folder PATH         let it work on the project in this folder (again with --remove to take it back)
 *   node agnozia-runner.mjs start               work, until you press Ctrl+C
 *   node agnozia-runner.mjs status              what is connected and which AIs were found
 *   node agnozia-runner.mjs updates off         do not update itself (on: again)
 *   node agnozia-runner.mjs confirm here        answer the questions of your AIs in this window, not in Agnozia (agnozia: again)
 *   node agnozia-runner.mjs disconnect          forget the connection on this computer
 *
 * What it never does: work in a folder you did not name, change or push your main branch, switch off the safety questions of an AI program, or send your passwords and keys anywhere.
 * Work on code happens in a separate copy (a Git worktree) on a branch of its own that starts with agnozia/.
 *
 * It updates itself between tasks, only to a newer version that carries the signature of Agnozia's maker (PUBLIC_KEY below; the other half of that key is on no server). The version
 * before stays in the folder .agnozia, and comes back by itself if the new one does not work.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { createInterface } from "node:readline";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const VERSION = "1.3.0";
const PUBLIC_KEY = "MCowBQYDK2VwAyEAS+I/RbQ6tpPGFlxRSBO6onrnPFTJHuSazhlG53RoqdM=";
const WINDOWS = process.platform === "win32", HOME = process.env.AGNOZIA_HOME || path.join(os.homedir(), ".agnozia"), FILE = path.join(HOME, "runner.json");
const LONGEST = 3 * 60 * 60_000, MOST_OUTPUT = 20_000_000, GIGABYTE = 1024 ** 3;
/** At most this many tasks at once on this computer, whatever Agnozia asks for (AGNOZIA_AT_ONCE changes it, 1 to 20). */
const AT_ONCE = Math.min(Math.max(Math.trunc(Number(process.env.AGNOZIA_AT_ONCE)) || 4, 1), 20);
/** Writes no terminal control characters, so that text from elsewhere cannot hide or fake what you see. */
const clean = (text) => String(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ");

// ----- The AI programs -----

/**
 * How each one is started, as its maker documents it. `acp`: it speaks the Agent Client Protocol, so its questions reach you in Agnozia. `exec`: it runs once and ends; what its own
 * settings do not allow, it leaves out. None is ever started in a mode that skips its safety questions. The first one found counts.
 */
export const PROGRAMS = {
  claude_code: [
    // Through the Agent Client Protocol only where the person set an Anthropic API key; with a Claude subscription only the claude program itself (docs/p16-plan.md §13.2).
    { command: "claude-agent-acp", acp: [], only: () => Boolean(process.env.ANTHROPIC_API_KEY) },
    { command: "claude", exec: (role) => ["-p", "--output-format", "json", "--permission-mode", role === "work" ? "acceptEdits" : "default", "--allowedTools", "WebSearch"], read: claudeSaid },
  ],
  codex: [
    { command: "codex-acp", acp: [] },
    { command: "codex", exec: (role) => ["exec", "--json", "--skip-git-repo-check", "--sandbox", role === "work" ? "workspace-write" : "read-only", "-"], read: codexSaid },
  ],
  gemini_cli: [{ command: "gemini", acp: ["--acp"] }],
  copilot_cli: [{ command: "copilot", acp: ["--acp", "--stdio"] }],
  grok_cli: [{ command: "grok", acp: ["agent", "stdio"] }],
  antigravity: [{ command: "agy", acp: ["acp"] }],
  opencode: [{ command: "opencode", acp: ["acp"] }],
  kiro: [{ command: "kiro-cli", acp: ["acp"] }],
  kimi: [{ command: "kimi", acp: ["acp"] }],
  vibe: [{ command: "vibe-acp", acp: [] }],
  qoder: [{ command: "qoder", acp: ["--acp"] }],
  junie: [{ command: "junie", acp: ["--acp", "true"] }],
  auggie: [{ command: "auggie", acp: ["--acp"] }],
};

export function claudeSaid(out) {
  const r = JSON.parse(out.slice(out.indexOf("{")));
  if (r.is_error) throw new Error(String(r.result || r.subtype || "Claude Code ended with an error").slice(0, 1000));
  return { text: String(r.result ?? ""), ...(typeof r.total_cost_usd === "number" ? { cost: r.total_cost_usd } : {}) };
}
export function codexSaid(out) {
  let text = "", wrong = "";
  for (const line of out.split("\n")) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "item.completed" && e.item?.type === "agent_message") text = e.item.text ?? text;
    if (e.type === "turn.failed" || e.type === "error") wrong = e.error?.message ?? e.message ?? "Codex ended with an error";
  }
  if (!text && wrong) throw new Error(String(wrong).slice(0, 1000));
  return { text };
}

/** Where a program is, without starting it. On Windows most of them are .cmd files, which only start through the shell; their arguments are the fixed ones above, never a text. */
function find(command) {
  const endings = WINDOWS ? [".exe", ".cmd", ".bat"] : [""];
  // Only absolute folders: a relative one would be looked up again inside the project, where anybody's file could stand.
  for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter((d) => d && path.isAbsolute(d))) for (const e of endings) { const f = path.join(dir, command + e); if (existsSync(f)) return f; }
  return null;
}
function programs(off = []) {
  const found = {};
  for (const [kind, ways] of Object.entries(PROGRAMS)) for (const w of ways) { const file = !off.includes(kind) && !found[kind] && (!w.only || w.only()) && find(w.command); if (file) found[kind] = { ...w, file }; }
  return found;
}
const launch = (file, args, options) => {
  const shell = WINDOWS && /\.(cmd|bat)$/i.test(file);
  return shell ? spawn([`"${file}"`, ...args].join(" "), { ...options, shell, windowsHide: true }) : spawn(file, args, { ...options, windowsHide: true, detached: !WINDOWS });
};
function end(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (WINDOWS) execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], () => undefined);
  else try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
}

// ----- This computer's connection -----

const load = () => { try { return JSON.parse(readFileSync(FILE, "utf8")); } catch { return null; } };
const store = (c) => { mkdirSync(HOME, { recursive: true, mode: 0o700 }); writeFileSync(FILE, JSON.stringify(c, null, 2), { mode: 0o600 }); if (!WINDOWS) chmodSync(FILE, 0o600); };
const MOST_ANSWER = 1_000_000;
/** An answer of Agnozia, read only up to a size: a server that sends more is not believed. */
export async function within(r, most) {
  let text = "", got = 0;
  if (r.body) for await (const part of r.body) { got += part.length; if (got > most) { await r.body.cancel?.().catch(() => undefined); throw new Error("Agnozia's answer was too long."); } text += Buffer.from(part).toString("utf8"); }
  try { return JSON.parse(text || "{}"); } catch { return {}; }
}
/** What is sent to Agnozia names no folder of this computer: the folders of a path are left out, its last part stays. Web addresses stay as they are. */
const FOLDERS = /(?:\b[A-Za-z]:[\\/]|(?<![\w.~:/\\-])[\\/](?=[^\s/\\]))(?:[^\s"'`<>|\\/:*?]+[\\/])+/g;
export const tidy = (text) => String(text).replace(FOLDERS, "…/");
class Refused extends Error { constructor(status, message) { super(message); this.status = status; } }
async function say(config, what, body) {
  const r = await fetch(`${config.server}/api/runner/${what}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000), headers: { "content-type": "application/json", "user-agent": `agnozia-runner/${VERSION}`, ...(config.token ? { authorization: `Bearer ${config.token}` } : {}) }, body: JSON.stringify(body, (_, v) => (typeof v === "string" ? tidy(v) : v)),
  });
  const a = await within(r, MOST_ANSWER);
  if (!r.ok) throw new Refused(r.status, a.error || `Agnozia answered with ${r.status}.`);
  return a;
}
/** A report must arrive: the same again after silence. Answers that say no are final. */
async function surely(config, what, body) {
  for (let wait = 2000; ; wait = Math.min(wait * 2, 60_000)) {
    try { return await say(config, what, body); } catch (e) {
      if (e instanceof Refused && e.status < 500 && e.status !== 429) throw e;
      if (wait >= 60_000) throw e;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

// ----- Git: a separate copy for every task -----

const run = (file, args, cwd, ms = 120_000) => new Promise((done) => execFile(file, args, { cwd, timeout: ms, maxBuffer: MOST_OUTPUT, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (e, out, err) => done({ ok: !e, out: String(out).trim(), err: String(err).trim() })));
/** Git never runs a program of the project itself here: no hooks, no file monitor. */
const git = (cwd, ...args) => run("git", ["-c", `core.hooksPath=${path.join(HOME, "no-hooks")}`, "-c", "core.fsmonitor=false", ...args], cwd);
/** owner/name of a project: from its address at GitHub or another host, otherwise local/ and the folder's name. */
export function repoName(address, folder) {
  const m = /[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(address ?? "");
  return m && /:\/\/|@/.test(address) ? `${m[1]}/${m[2]}` : `local/${path.basename(folder).replace(/[^A-Za-z0-9_.-]+/g, "-")}`;
}
async function copyFor(task, folder) {
  const at = path.join(HOME, "work", task.attempt), has = async (b) => (await git(folder, "rev-parse", "--verify", "--quiet", `refs/heads/${b}`)).ok;
  mkdirSync(path.dirname(at), { recursive: true });
  await git(folder, "worktree", "prune");
  await git(folder, "fetch", "--quiet", "origin");
  const head = await git(folder, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"), base = head.ok && head.out ? head.out : "HEAD", again = await has(task.branch), notes = [];
  // A copy of this branch that was left over from a run that was cut off.
  const left = (await git(folder, "worktree", "list", "--porcelain")).out.split(/\r?\n\r?\n/).find((x) => x.includes(`branch refs/heads/${task.branch}`) && x.replace(/\\/g, "/").includes("/.agnozia/work/"));
  if (left) await git(folder, "worktree", "remove", "--force", /^worktree (.+)$/m.exec(left)[1].trim());
  const made = task.role === "check" ? await git(folder, "worktree", "add", "--detach", at, again ? task.branch : base) : again ? await git(folder, "worktree", "add", at, task.branch) : await git(folder, "worktree", "add", "-b", task.branch, at, base);
  if (!made.ok) throw new Error(`Git could not make a separate copy of the project: ${made.err.slice(0, 500)}`);
  if (task.role === "work") for (const b of task.after) {
    if (!(await has(b)) || (await git(at, "merge-base", "--is-ancestor", b, "HEAD")).ok) continue;
    if (!(await git(at, "merge", "--no-edit", b)).ok) { await git(at, "merge", "--abort"); notes.push(`The work of an earlier task is on the branch ${b} and could not be joined by itself. Bring in what you need from it.`); }
  }
  if (task.role === "check" && !again) notes.push("There is no branch of this task on this computer: you see the project as it is on its main branch. Look at the links of the result.");
  return { at, notes };
}
/** What was changed becomes a commit of its own. Returns what went wrong, if anything. */
async function keep(task, at) {
  const changed = await git(at, "status", "--porcelain");
  if (!changed.out) return null;
  await git(at, "add", "-A");
  const c = await git(at, "commit", "--no-verify", "-m", `${task.title}\n\nTask ${task.number} of the Agnozia plan “${task.plan}”.`);
  return c.ok ? null : `The changes could not be committed (${(c.err || c.out).slice(0, 300)}). They are in ${at}.`;
}

// ----- One task -----

/** A branch of Agnozia's own: agnozia/…, nothing else, so that no other branch is ever changed. */
export const ownBranch = (b) => typeof b === "string" && /^agnozia\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(b) && b.length <= 200 && !/\.\.|\.lock(\/|$)|(^|\/)\.|\.$/.test(b);
/** What is wrong with a task as it came in, before anything is made for it. */
export function taskProblem(task) {
  if (typeof task?.attempt !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(task.attempt)) return "The task came without a proper number of its own.";
  if (task.repo && (!ownBranch(task.branch) || !Array.isArray(task.after) || !task.after.every(ownBranch))) return "The task names a branch that is not one of Agnozia's own (agnozia/…), so it is not done.";
  return null;
}
/** Not a failure of the task: this AI program cannot work at all just now, because it is signed out or its plan is used up. */
export const cannotWork = (why) => /failed to authenticate|not (logged|signed) in|(please|must|need to) (log|sign) ?in|\/login|session expired|invalid api key|unauthori[sz]ed|authentication (required|failed|error)|(usage|rate|session|weekly) limit|quota|credit balance/i.test(why);
/** The path as it really is on the disk: links followed for the part that exists already. */
function real(file) {
  let at = path.resolve(file), rest = [];
  while (!existsSync(at) && path.dirname(at) !== at) { rest.unshift(path.basename(at)); at = path.dirname(at); }
  try { return path.join(realpathSync(at), ...rest); } catch { return path.resolve(file); }
}
const inside = (file, dir) => { const r = path.relative(real(dir), real(path.resolve(dir, file))); return r !== "" && !r.startsWith("..") && !path.isAbsolute(r); };
/** What an AI program may do without a question to you: read, and change files inside its own separate copy. Everything else is asked. */
export function mayWithoutAsking(call, role, cwd) {
  const places = (call?.locations ?? []).map((l) => l?.path).filter((p) => typeof p === "string");
  // Hidden files and folders (.git, .github, .claude, .husky, .vscode …) hold settings and hooks that can run programs: those are always asked.
  if (!places.length || !places.every((p) => inside(p, cwd) && !path.relative(real(cwd), real(path.resolve(cwd, p))).split(/[\\/]/).some((x) => x.startsWith(".")))) return null;
  return call.kind === "read" || call.kind === "search" ? true : call.kind === "edit" ? role === "work" : null;
}

/** Whether only the person at this computer may allow it: every command, and everything not plainly inside the separate copy. An answer from the server is never enough for these. */
export function needsHere(call, cwd) {
  const places = (call?.locations ?? []).map((l) => l?.path).filter((p) => typeof p === "string");
  return call?.kind === "execute" || !places.length || !places.every((p) => inside(p, cwd));
}

function execOnce(job, program, prompt, cwd) {
  return new Promise((done, fail) => {
    const child = (job.child = launch(program.file, program.exec(job.task.role), { cwd, stdio: ["pipe", "pipe", "pipe"] }));
    let out = "", err = "";
    child.stdout.on("data", (d) => { if (out.length < MOST_OUTPUT) out += d; });
    child.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    child.on("error", fail);
    child.on("close", (code) => {
      try { done(program.read(out)); } catch (e) { fail(new Error(out.trim() && e instanceof Error && !(e instanceof SyntaxError) ? e.message : `${program.command} ended without a result${code ? ` (${code})` : ""}. ${err.trim().slice(-300)}`)); }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(prompt);
  });
}

/** A short client of the Agent Client Protocol: one session, one prompt, and the questions of the AI program on the way. */
export function acpOnce(job, program, prompt, cwd, askPerson) {
  return new Promise((done, fail) => {
    const child = (job.child = launch(program.file, program.acp, { cwd, stdio: ["pipe", "pipe", "pipe"] })), waiting = new Map();
    let next = 1, rest = "", err = "", text = "", over = false;
    const finish = (fn, v) => { if (over) return; over = true; end(child); fn(v); };
    const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
    const call = (method, params) => new Promise((ok, no) => { const id = next++; waiting.set(id, { ok, no }); send({ id, method, params }); });
    const answer = async (m) => {
      if (m.method !== "session/request_permission") { send({ id: m.id, error: { code: -32601, message: "Not supported" } }); return; }
      const options = m.params?.options ?? [], c = m.params?.toolCall ?? {}, one = (...kinds) => options.find((o) => kinds.includes(o.kind));
      let allowed = mayWithoutAsking(c, job.task.role, cwd);
      if (allowed === null) allowed = await askPerson([c.title || c.kind || "Something it may not do by itself", c.rawInput ? JSON.stringify(c.rawInput).slice(0, 1500) : ""].filter(Boolean).join("\n"), { here: needsHere(c, cwd) });
      // Only ever this once.
      const pick = allowed ? one("allow_once") : one("reject_once", "reject_always");
      send({ id: m.id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
    };
    child.stdin.on("error", () => undefined);
    child.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    child.on("error", (e) => finish(fail, e));
    child.on("close", () => finish(fail, new Error(`${program.command} ended before it was done. ${err.trim().slice(-300)}`)));
    child.stdout.on("data", (d) => {
      rest += d;
      if (rest.length > MOST_OUTPUT) { finish(fail, new Error("It wrote too much.")); return; }
      for (let i; (i = rest.indexOf("\n")) >= 0; ) {
        const line = rest.slice(0, i); rest = rest.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.method && m.id !== undefined) { answer(m).catch(() => send({ id: m.id, result: { outcome: { outcome: "cancelled" } } })); continue; }
        if (m.method === "session/update") {
          const u = m.params?.update;
          // Only what it says after its last step is its report.
          if (u?.sessionUpdate === "tool_call") text = "";
          if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text = (text + u.content.text).slice(-200_000);
          continue;
        }
        const w = waiting.get(m.id);
        if (w) { waiting.delete(m.id); if (m.error) w.no(new Error(String(m.error.message ?? "It refused.").slice(0, 800))); else w.ok(m.result); }
      }
    });
    (async () => {
      await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "agnozia-runner", title: "Agnozia", version: VERSION } });
      const { sessionId } = await call("session/new", { cwd, mcpServers: [] });
      const r = await call("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
      if (r?.stopReason && r.stopReason !== "end_turn" && !text) throw new Error(`It stopped: ${String(r.stopReason).replace(/_/g, " ")}.`);
      finish(done, { text });
    })().catch((e) => finish(fail, e));
  });
}

/** The environment for the tests of a plan: only these variables, so no key, token, password or sign-in of yours reaches them. */
const PLAIN = new Set(["PATH", "PATHEXT", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "SHELL", "USER", "USERNAME", "LOGNAME", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "COMMONPROGRAMFILES", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "JAVA_HOME", "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME", "NVM_DIR", "VIRTUAL_ENV"]);
export const testEnvironment = (env = process.env) => ({ ...Object.fromEntries(Object.entries(env).filter(([k]) => PLAIN.has(k.toUpperCase()))), GIT_TERMINAL_PROMPT: "0", CI: "1" });
/** The tests the approved plan names, in the separate copy. Plans of other people never reach this program. */
const commandRun = (job, c, cwd) => new Promise((done) => {
  const child = job.child = spawn(c.ref, { cwd, shell: true, env: testEnvironment(), windowsHide: true, detached: !WINDOWS, stdio: ["ignore", "pipe", "pipe"] }), timer = setTimeout(() => end(child), 15 * 60_000);
  let out = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { out = (out + d).slice(-2000); });
  const over = (code) => { clearTimeout(timer); done({ ...c, ok: code === 0, note: code === 0 ? `“${c.ref}” ran without an error`.slice(0, 500) : `“${c.ref}” ended with an error: ${out.trim().slice(-300)}`.slice(0, 500) }); };
  child.on("error", () => over(1)); child.on("close", over);
});

/** Removes a copy. The AI program may hold it for a moment after its last word; whatever happens here, the result of the task is never lost over it. */
async function cleanUp(job, at, folder) {
  // Only a copy of this program's own, directly in its work folder.
  if (path.dirname(path.resolve(at)) !== path.resolve(HOME, "work")) return;
  for (let n = 0; n < 40 && job.child && job.child.exitCode === null && job.child.signalCode === null; n++) await new Promise((r) => setTimeout(r, 250));
  for (let n = 0; n < 5; n++) {
    try { if (folder) await git(folder, "worktree", "remove", "--force", at); rmSync(at, { recursive: true, force: true }); if (folder) await git(folder, "worktree", "prune"); return; } catch { await new Promise((r) => setTimeout(r, 500 * (n + 1))); }
  }
  tell(`This copy could not be removed and can be deleted: ${at}`);
}

export async function work(job, program, folder, askPerson) {
  const { task } = job, about = { attempt: task.attempt, role: task.role }, problem = taskProblem(task);
  if (problem) return { ...about, trouble: problem };
  let at = path.join(HOME, "work", task.attempt), copy = null, wrong = null;
  try {
    if (task.repo) { if (!folder) throw new Error(`There is no folder for ${task.repo} on this computer.`); copy = await copyFor(task, folder); at = copy.at; } else mkdirSync(at, { recursive: true });
    // Stopped while the copy was being made: then nothing is started any more.
    if (job.over) throw new Error("Stopped.");
    const prompt = [task.prompt, ...(copy?.notes ?? [])].join("\n\n");
    const r = program.acp ? await acpOnce(job, program, prompt, at, askPerson) : await execOnce(job, program, prompt, at);
    const commands = [];
    for (const c of task.commands) {
      if (job.over) break;
      // A command runs only after the person at this computer allowed it once, for this project.
      if (!(await askPerson(`Run this test of the plan in ${task.repo ?? "a new folder"}?\n${c.ref}`, { here: true, remember: `${task.repo ?? ""}\n${c.ref}` }))) { commands.push({ ...c, ok: false, note: `“${c.ref}” was not run: it was not allowed on the computer.`.slice(0, 500) }); continue; }
      commands.push(await commandRun(job, c, at));
    }
    if (job.over) throw new Error("Stopped.");
    if (copy && task.role === "work") wrong = await keep(task, at);
    return { ...about, text: wrong ? `${r.text}\n\n${wrong}` : r.text, ...(r.cost !== undefined ? { cost: r.cost } : {}), ...(copy && task.role === "work" ? { branch: task.branch } : {}), ...(commands.length ? { commands } : {}) };
  } catch (e) {
    if (copy && task.role === "work") wrong = await keep(task, at);
    const why = e instanceof Error ? e.message : "It did not work.", where = copy && task.role === "work" ? ` What was changed until then is on the branch ${task.branch}.` : "";
    if (!job.over && cannotWork(why)) return { ...about, given_back: true, unable: true, trouble: `${program.command} cannot work on this computer just now: ${why}`.slice(0, 2000) };
    return { ...about, trouble: `${job.over ? "The computer was stopped." : why}${wrong ? ` ${wrong}` : where}`.slice(0, 2000), ...(job.over ? { given_back: true } : {}) };
  } finally {
    // The branch stays; only the copy goes, and not if something in it could not be saved.
    if (!wrong) await cleanUp(job, at, copy && folder);
  }
}

// ----- Updating itself -----

const SELF = fileURLToPath(import.meta.url), BEFORE = path.join(HOME, "agnozia-runner-before.mjs"), AGAIN = 75, HOURS = 60 * 60_000;
export const isNewer = (a, b) => { const [x, y] = [a, b].map((v) => v.split(".").map(Number)); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
/** Whether these bytes are the newer version the maker signed. Version and content are signed together, so neither an old version nor another text can be passed off as it. */
/** Whether these bytes are exactly a version the maker signed, newer or not. */
export function signedCopy(m, bytes, key = PUBLIC_KEY) {
  if (!/^\d+\.\d+\.\d+$/.test(m?.version ?? "") || typeof m.signature !== "string") return false;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return sha256 === m.sha256 && verify(null, Buffer.from(`agnozia-runner ${m.version} ${sha256}`), createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }), Buffer.from(m.signature, "base64"));
}
export function signedUpdate(m, bytes, current = VERSION, key = PUBLIC_KEY) {
  if (!/^\d+\.\d+\.\d+$/.test(m?.version ?? "") || !isNewer(m.version, current) || typeof m.signature !== "string") return false;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return sha256 === m.sha256 && verify(null, Buffer.from(`agnozia-runner ${m.version} ${sha256}`), createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }), Buffer.from(m.signature, "base64"));
}
async function lookForUpdate(config) {
  const get = async (f, most) => {
    const r = await fetch(`${config.server}/runner/${f}`, { redirect: "error", signal: AbortSignal.timeout(60_000) }), b = r.ok ? Buffer.from(await r.arrayBuffer()) : null;
    return b && b.length <= most ? b : null;
  };
  try {
    const m = JSON.parse((await get("latest.json", 10_000))?.toString() ?? "null");
    if (!m || !/^\d+\.\d+\.\d+$/.test(m.version ?? "") || !isNewer(m.version, VERSION) || (config.skip?.version === m.version && config.skip.until > Date.now())) return null;
    const bytes = await get("agnozia-runner.mjs", 2_000_000);
    if (bytes && signedUpdate(m, bytes)) return { version: m.version, bytes, m };
    tell(`Version ${m.version} is offered, but it does not carry the right signature. It is not installed. Please tell us at ${config.server}/support.`);
  } catch { /* No answer: it looks again later. */ }
  return null;
}
/** Puts the new version in place of this file, and this one aside. */
function install(u) {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const kept = readFileSync(SELF), now = path.join(HOME, "installed.json"), signed = existsSync(now) ? JSON.parse(readFileSync(now, "utf8")) : null;
  writeFileSync(BEFORE, kept); writeFileSync(`${BEFORE}.sha256`, createHash("sha256").update(kept).digest("hex"));
  // The signature of the version put aside, if it came as an update: checked again before it ever comes back.
  if (signed && signedCopy(signed, kept)) writeFileSync(`${BEFORE}.json`, JSON.stringify(signed)); else rmSync(`${BEFORE}.json`, { force: true });
  writeFileSync(now, JSON.stringify(u.m));
  const next = `${SELF}.new`;
  writeFileSync(next, u.bytes); renameSync(next, SELF);
}
/** Runs the version that is in the file now, and goes back to the one before if a new one does not get an answer from Agnozia within three minutes. */
async function runUpdated(version) {
  const most = Number(process.env.AGNOZIA_TRIAL_MS) || 3 * 60_000;
  for (const s of ["SIGINT", "SIGTERM"]) { process.removeAllListeners(s); process.on(s, () => undefined); }
  for (let trial = version; ; ) {
    let works = !trial, after = null, child;
    const code = await new Promise((done) => {
      child = spawn(process.execPath, [SELF, "start"], { stdio: ["inherit", "inherit", "inherit", "ipc"], windowsHide: true });
      const timer = setTimeout(() => { if (!works) end(child); }, most), stop = () => { try { child.kill("SIGTERM"); } catch { /* gone */ } };
      process.on("SIGTERM", stop);
      child.on("message", (m) => { if (m?.works) { works = true; clearTimeout(timer); } if (typeof m?.installed === "string") after = m.installed; });
      child.on("error", () => done(1)); child.on("exit", (c) => { clearTimeout(timer); process.off("SIGTERM", stop); done(c ?? 1); });
    });
    if (works && code === AGAIN && after) { trial = after; continue; }
    if (works || code === 0) return code;
    const kept = existsSync(BEFORE) ? readFileSync(BEFORE) : null, sum = existsSync(`${BEFORE}.sha256`) ? readFileSync(`${BEFORE}.sha256`, "utf8").trim() : "";
    // Signed versions are checked by their signature; the version first downloaded by hand only by the checksum written when it was put aside.
    const sig = existsSync(`${BEFORE}.json`) ? JSON.parse(readFileSync(`${BEFORE}.json`, "utf8")) : null;
    if (!kept || (sig ? !signedCopy(sig, kept) : createHash("sha256").update(kept).digest("hex") !== sum)) { tell(`Version ${trial} did not work here, and the version before was changed since it was put aside, so it is not used. Download the program again from the Plans page.`); return 1; }
    writeFileSync(SELF, kept);
    tell(`Version ${trial} did not work here. The version before is back.`);
    const c = load(); if (c) store({ ...c, skip: { version: trial, until: Date.now() + 24 * HOURS } });
    trial = null;
  }
}

// ----- Working -----

const now = () => new Date().toLocaleTimeString();
const tell = (text) => console.log(`${now()}  ${text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ")}`);

async function start(config) {
  const jobs = new Map(), answers = new Map(), rests = new Map(), every = Number(process.env.AGNOZIA_EVERY_MS) || 15_000;
  let closing = false, room = 1, stopped = false, last = 0, quiet = false, looked = 0, update = null, updated = null;
  const found = programs(config.off), kinds = Object.keys(found), repos = Object.keys(config.folders ?? {});
  if (!kinds.length) throw new Error("No AI program was found here. Install one, for example Claude Code or Codex, sign in to it once, and start this again.");
  tell(`Connected as “${clean(config.name)}”. AIs found: ${kinds.map((k) => found[k].command).join(", ")}. Projects: ${repos.join(", ") || "none yet (add one with: folder PATH)"}.`);
  tell("Waiting for tasks of your approved plans. Press Ctrl+C to stop.");
  // AGNOZIA_STDIN=1: answers come from what is written into this program on this computer (for scripts and tests), never from the server.
  const typing = Boolean(process.stdin.isTTY) || process.env.AGNOZIA_STDIN === "1";
  if (!typing) tell("This window takes no typing: commands and changes outside a task's copy are refused until it is started in a terminal.");
  let line = Promise.resolve();
  const allowedOnce = new Set(config.commands ?? []);
  const askPerson = (job) => async (text, { here = false, remember = null } = {}) => {
    const key = remember && createHash("sha256").update(remember).digest("hex");
    if (key && allowedOnce.has(key)) return true;
    if (here || config.confirm === "here") {
      if (!typing) { tell(`Task ${job.task.number} needs your yes on this computer, and this window takes no typing. Refused.`); return false; }
      // One question at a time in this window.
      const turn = line.then(() => new Promise((r) => { const rl = createInterface({ input: process.stdin, output: process.stdout }); tell(`Task ${job.task.number} asks:\n${text}`); rl.question(key ? "Allow this command for this project? (yes/no) " : "Allow this once? (yes/no) ", (a) => { rl.close(); process.stdin.pause(); process.stdin.unref?.(); r(/^y(es)?$/i.test(a.trim())); }); }));
      line = turn.catch(() => false);
      const yes = await turn;
      if (yes && key) { allowedOnce.add(key); const c = load(); if (c) store({ ...c, commands: [...allowedOnce].slice(-500) }); }
      return yes;
    }
    const { ask_id: id } = await surely(config, "ask", { attempt: job.task.attempt, text: text.slice(0, 2000) });
    tell(`Task ${job.task.number} asks you something. The answer buttons are in Agnozia.`);
    return new Promise((r) => answers.set(id, r));
  };
  const begin = (task) => {
    const job = { task, over: false, child: null };
    jobs.set(task.attempt, job);
    tell(`${task.role === "check" ? "Checking" : "Started"} task ${task.number} “${task.title}” with ${found[task.kind].command}.`);
    const timer = setTimeout(() => end(job.child), LONGEST);
    work(job, found[task.kind], task.repo ? config.folders[Object.keys(config.folders).find((r) => r.toLowerCase() === task.repo.toLowerCase())] : null, askPerson(job))
      .then((r) => {
        if (r?.unable) { const n = (rests.get(task.kind)?.n ?? 0) + 1, minutes = Math.min(10 * 2 ** (n - 1), 240); rests.set(task.kind, { n, until: Date.now() + minutes * 60_000 }); tell(`${r.trouble} It is tried again in ${minutes} minutes. If it is signed out, open ${found[task.kind].command} once and sign in.`); } else if (r && !job.over) rests.delete(task.kind);
        return r;
      }).then((r) => (r && !job.taken ? surely(config, "done", r) : null)).then(() => tell(`Task ${task.number} “${task.title}”: reported.`), (e) => tell(`Task ${task.number}: ${e.message}`))
      .finally(() => { clearTimeout(timer); jobs.delete(task.attempt); });
  };
  const stopAll = () => { for (const j of jobs.values()) { j.over = true; end(j.child); } };
  // Started by the version before it, after an update: if that one goes, this one goes too.
  process.on("disconnect", () => { closing = true; stopAll(); });
  process.on("SIGINT", () => { if (closing) process.exit(1); closing = true; tell("Stopping. What was done is saved, and the tasks are given back …"); stopAll(); });
  process.on("SIGTERM", () => { closing = true; stopAll(); });
  const ready = () => kinds.filter((k) => !(rests.get(k)?.until > Date.now()));
  while (!closing || jobs.size) {
    try {
      const free = os.freemem(), tight = process.platform !== "darwin" && free < GIGABYTE && jobs.size > 0;
      if (Date.now() - last > Math.min(30_000, every * 2)) {
        const b = await say(config, "beat", { tools: kinds, repos, attempts: [...jobs.keys()], state: { memory: os.totalmem(), memory_free: free, load: Math.round((os.loadavg()[0] / os.cpus().length) * 100) / 100, version: VERSION, updates: config.updates !== false, ...(tight ? { why_waiting: "Little free memory" } : ready().length < kinds.length ? { why_waiting: `Signed out or used up: ${kinds.filter((k) => !ready().includes(k)).map((k) => found[k].command).join(", ")}` } : {}) } });
        last = Date.now(); room = Math.min(Number(b.at_once) || 1, AT_ONCE); stopped = b.stopped;
        if (process.send && process.connected) process.send({ works: true });
        if (quiet) { tell("Agnozia answers again."); quiet = false; }
        for (const id of b.over) { const j = jobs.get(id); if (j) { j.over = j.taken = true; end(j.child); } }
        for (const a of b.answers) { answers.get(a.ask_id)?.(a.allowed); answers.delete(a.ask_id); }
      }
      if (config.updates !== false && !update && Date.now() - looked > 6 * HOURS) { looked = Date.now(); update = await lookForUpdate(config); if (update) tell(`Version ${update.version} is ready. It is installed as soon as no task is in work.`); }
      if (update && !closing && !jobs.size) {
        const u = update;
        update = null;
        try { install(u); updated = u.version; break; } catch { tell(`Version ${u.version} could not be written to ${SELF}. Download it from the Plans page.`); }
      }
      if (!closing && !stopped && !tight && !update && jobs.size < room && ready().length) { const { task } = await say(config, "take", { tools: ready() }); if (task) { begin(task); continue; } }
    } catch (e) {
      if (e instanceof Refused && e.status === 401) { stopAll(); throw new Error("This computer is not connected any more. Connect it again with a new code from the Plans page."); }
      if (!quiet) { tell(`No answer from Agnozia: ${e.message} Trying again.`); quiet = true; }
    }
    await new Promise((r) => setTimeout(r, closing ? 300 : every));
  }
  if (!updated) return;
  tell(`Going on with version ${updated}.`);
  // The process that looks after the versions is the first one; a later one hands over to it and ends.
  if (process.send && process.connected) { await new Promise((r) => process.send({ installed: updated }, r)); process.exit(AGAIN); }
  process.exit(await runUpdated(updated));
}

async function main([command, ...rest]) {
  if (Number(process.versions.node.split(".")[0]) < 20) throw new Error("This needs Node.js 20 or newer: https://nodejs.org");
  const config = load(), need = () => { if (!config?.token) throw new Error("This computer is not connected yet. Get a code at https://www.agnozia.app/plans and run: node agnozia-runner.mjs connect CODE"); return config; };
  if (command === "connect") {
    if (!rest[0]) throw new Error("Give the code from the Plans page.");
    const server = (process.env.AGNOZIA_SERVER || "https://www.agnozia.app").replace(/\/$/, "");
    if (!/^https:\/\//.test(server) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(server)) throw new Error("The address of Agnozia must start with https://");
    const r = await say({ server }, "pair", { code: rest[0], name: (process.env.AGNOZIA_NAME || `${{ win32: "Windows", darwin: "Mac" }[process.platform] ?? "Linux"} computer`).slice(0, 80) });
    store({ server, token: r.token, name: r.name, folders: config?.folders ?? {}, off: config?.off ?? [], ...(config?.updates === false ? { updates: false } : {}), ...(config?.confirm ? { confirm: config.confirm } : {}), ...(config?.commands ? { commands: config.commands } : {}) });
    console.log(`Connected as “${clean(r.name)}”. Next:\n  node agnozia-runner.mjs folder PATH   for each project your AIs may work on\n  node agnozia-runner.mjs start`);
  } else if (command === "folder") {
    const c = need(), dir = rest.find((x) => x !== "--remove");
    if (dir && rest.includes("--remove")) { const at = path.resolve(dir); c.folders = Object.fromEntries(Object.entries(c.folders).filter(([, p]) => path.relative(p, at) !== "")); store(c); }
    else if (dir) {
      const top = existsSync(dir) ? await git(path.resolve(dir), "rev-parse", "--show-toplevel") : { ok: false };
      if (!top.ok) throw new Error("This folder is not a Git project. Git is what keeps the work of your AIs apart from yours.");
      const at = realpathSync(top.out), name = repoName((await git(at, "remote", "get-url", "origin")).out, at);
      c.folders = { ...c.folders, [name]: at }; store(c);
    }
    console.log(Object.entries(c.folders).map(([n, p]) => `${n}  ${p}`).join("\n") || "No folder yet.");
    if (dir) console.log("If the program is running, start it again so that it knows.");
  } else if (command === "start") await start(need());
  else if (command === "status") {
    const found = programs(config?.off);
    console.log(`${config?.token ? `Connected as “${clean(config.name)}” with ${config.server}` : "Not connected"}\nAIs found: ${Object.values(found).map((f) => f.command).join(", ") || "none"}\nProjects:\n${Object.entries(config?.folders ?? {}).map(([n, p]) => `  ${n}  ${p}`).join("\n") || "  none"}`);
  } else if (command === "updates") {
    const c = need();
    if (rest[0] === "on" || rest[0] === "off") { c.updates = rest[0] === "on"; delete c.skip; store(c); }
    console.log(`This is version ${VERSION}. ${c.updates === false ? "It does not update itself." : "It updates itself between tasks."}${rest[0] ? " If the program is running, start it again so that it knows." : ""}`);
  } else if (command === "confirm") {
    const c = need();
    if (rest[0] === "here" || rest[0] === "agnozia") { c.confirm = rest[0]; store(c); }
    console.log(`${c.confirm === "here" ? "Questions of your AIs are asked in this window." : "Questions of your AIs are asked in Agnozia, with buttons."}${rest[0] ? " If the program is running, start it again so that it knows." : ""}`);
  } else if (command === "disconnect") { rmSync(FILE, { force: true }); console.log("Forgotten here. Remove the computer on the Plans page too."); }
  else console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(2, 16).map((l) => l.replace(/^ \* ?/, "")).join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main(process.argv.slice(2)).catch((e) => { console.error(clean(e.message)); process.exitCode = 1; });
