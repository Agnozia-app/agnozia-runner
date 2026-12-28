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
 *   node agnozia-runner.mjs guard on claude     let your mandates hold in an assistant you start yourself (off: not any more; guard alone: where it is on)
 *   node agnozia-runner.mjs queue on claude     tests, builds and other heavy commands of your assistants take turns on this computer (off: as before; queue alone: who runs and who waits)
 *   node agnozia-runner.mjs monitor             can this computer take more heavy work, what limits it, and what helps (on: keep measuring, tray: a small sign beside the clock on Windows)
 *   node agnozia-runner.mjs disconnect          forget the connection on this computer
 *
 * What it never does: work in a folder you did not name, change or push your main branch, switch off the safety questions of an AI program, or send your passwords and keys anywhere.
 * Work on code happens in a separate copy (a Git worktree) on a branch of its own that starts with agnozia/.
 *
 * It updates itself between tasks, only to a newer version that carries the signature of Agnozia's maker (PUBLIC_KEY below; the other half of that key is on no server). The version
 * before stays in the folder .agnozia, and comes back by itself if the new one does not work.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { createInterface } from "node:readline";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer as createPipe } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const VERSION = "1.8.0";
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
 * `alone`: a mandate sends apps only through Agnozia, so the program starts without the connections you set up in it. Only those that run once can do that.
 */
export const PROGRAMS = {
  claude_code: [
    // Through the Agent Client Protocol only where the person set an Anthropic API key; with a Claude subscription only the claude program itself (docs/p16-plan.md §13.2).
    { command: "claude-agent-acp", acp: [], only: () => Boolean(process.env.ANTHROPIC_API_KEY) },
    { command: "claude", exec: (role, o = {}) => ["-p", "--output-format", "json", "--permission-mode", role === "work" ? "acceptEdits" : "default", "--allowedTools", "WebSearch", ...(o.alone ? ["--strict-mcp-config"] : []), ...(o.settings ? ["--settings", o.settings] : []), ...(o.resume ? ["--resume", o.resume] : [])], read: claudeSaid },
  ],
  codex: [
    { command: "codex-acp", acp: [] },
    // Its app server takes what is new while it works. A Codex without it is run once, as below.
    { command: "codex", app: ["app-server"] },
    { command: "codex", exec: (role, o = {}) => ["exec", "--json", "--skip-git-repo-check", ...(o.alone ? ["--ignore-user-config", "-c", "features.apps=false"] : []), "--sandbox", role === "work" && !o.readOnly ? "workspace-write" : "read-only", "-"], read: codexSaid },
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
  qwen: [{ command: "qwen", acp: ["--acp"] }],
  goose: [{ command: "goose", acp: ["acp"] }],
  cline: [{ command: "cline", acp: ["--acp"] }],
  devin_cli: [{ command: "devin", acp: ["acp"] }],
};

export function claudeSaid(out) {
  const r = JSON.parse(out.slice(out.indexOf("{")));
  if (r.is_error) throw new Error(String(r.result || r.subtype || "Claude Code ended with an error").slice(0, 1000));
  return { text: String(r.result ?? ""), ...(typeof r.session_id === "string" && /^[\w-]{8,80}$/.test(r.session_id) ? { session: r.session_id } : {}), ...(typeof r.total_cost_usd === "number" ? { cost: r.total_cost_usd } : {}) };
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
  return shell ? spawn([`"${file}"`, ...args.map((a) => (/[\s\\]/.test(a) ? `"${a}"` : a))].join(" "), { ...options, shell, windowsHide: true }) : spawn(file, args, { ...options, windowsHide: true, detached: !WINDOWS });
};
function end(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (WINDOWS) execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], () => undefined);
  else try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
}

// ----- This computer's connection -----

const load = () => { try { return JSON.parse(readFileSync(FILE, "utf8")); } catch { return null; } };
const connection = load;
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
async function say(config, what, body, most = 60_000) {
  const r = await fetch(`${config.server}/api/runner/${what}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(most), headers: { "content-type": "application/json", "user-agent": `agnozia-runner/${VERSION}`, ...(config.token ? { authorization: `Bearer ${config.token}` } : {}) }, body: JSON.stringify(body, (_, v) => (typeof v === "string" ? tidy(v) : v)),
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

// ----- What your mandates say about this computer -----

/**
 * The guard: a coding assistant asks it before every step ("hook"), and it answers from the rules of your published mandates: which apps go only through Agnozia, which commands and files are
 * off limits, or that everything is stopped. It compares names and patterns, nothing else, and sends Agnozia only which rule held something back, never the command, the file or a text.
 * A program inside a program can hide what it does: this is a guard rail, not a wall. The tasks this program starts itself have the separate copy as well.
 */
const own = (name) => path.join(HOME, name), readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const parsed = (v) => { if (typeof v !== "string") return v ?? {}; try { return JSON.parse(v); } catch { return { command: v, patch: v }; } }, first = (...v) => v.find((x) => x !== undefined && x !== null && x !== "") ?? "";
const SHELL = /^(bash|monitor|powershell|shell|exec|local_shell|run_shell_command|run_terminal_cmd|run_terminal_command|run_command|execute|shellexecution)$/i, EDIT = /^(write|edit|multiedit|notebookedit|apply_patch|write_file|edit_file|create_file|delete_file|replace|delete|create|str_?replace\w*|search_replace|hashline_edit|editnotebook|write_to_file|replace_file_content|multi_replace_file_content)$/i;
const LOOKS = /^(read\w*|view\w*|grep\w*|glob|ls|list\w*|search\w*|find\w*|websearch|web_search\w*|webfetch|web_fetch|google_web_search|codebase_search|todo\w*|task\w*|toolsearch|skill|ask\w*|askuserquestion|enterplanmode|exitplanmode|bashoutput|sendmessage|update_plan|think|agent|lsp|kill\w*|rg|report_intent)$/i;
const DOES = new Set("add append apply approve archive assign batch cancel change clear close comment complete convert copy create delete deploy disable draft duplicate edit enable execute forward grant import insert install invite label mark merge modify move mute order patch pause pay pin post publish purchase put react refund reject remove rename reopen replace reply reset restore resume revoke run save schedule send set share start stop submit sync transfer trash trigger unarchive unlabel unshare update upload upsert write".split(" "));
const SEES = new Set("analyze browse check count describe download explain fetch find get inspect list look lookup open preview query read retrieve search show status summarize validate view whoami".split(" "));
/** The name of a connection's tool says whether it changes something. In doubt it does. */
export function changes(tool) {
  const words = String(tool).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/);
  return words.some((w) => DOES.has(w)) || !words.some((w) => SEES.has(w));
}
/** One step of an assistant in the same few words, whatever its maker calls things. */
export function stepOf(e) {
  const event = String(first(e.hook_event_name, e.hookEventName, "")).replace(/_/g, "").toLowerCase(), call = e.toolCall ?? {};
  let name = String(first(e.tool_name, e.toolName, call.name, "")), input = parsed(first(e.tool_input, e.toolInput, e.toolArgs, call.args)), server = null, tool = null;
  if (event === "beforemcpexecution") { server = String(first(e.mcp_server_name, e.server, e.url, "unknown")); tool = name.replace(/^MCP:/i, ""); }
  else if (name === "call_mcp_tool") { server = String(first(input.ServerName, "unknown")); tool = String(first(input.ToolName, "")); }
  else if (/^mcp__workspace__bash$/.test(name)) name = "Bash";
  else {
    const m = /^mcp__(.+?)__(.+)$/.exec(name) ?? /^mcp_([^_]+)_(.+)$/.exec(name) ?? (SHELL.test(name) || EDIT.test(name) || LOOKS.test(name) ? null : /^([A-Za-z0-9][\w.-]*?)__(.+)$/.exec(name));
    if (m) { server = String(first(e.mcp_context?.server_name, m[1])); tool = m[2]; } else if (/^MCP:/i.test(name)) return { event, kind: "elsewhere" };
  }
  const cwd = String(first(e.cwd, e.workspaceRoot, e.workspace_roots?.[0], e.workspacePaths?.[0], process.env.DEVIN_PROJECT_DIR, process.cwd()));
  if (server !== null) return { event, kind: "connection", key: server, server: [server, e.mcp_server?.name, e.mcp_server?.source, e.url, e.mcp_context?.url].filter((x) => typeof x === "string").join(" "), tool, changes: changes(tool), cwd };
  if (event === "beforeshellexecution" || SHELL.test(name)) { const c = first(input.command, input.CommandLine, input.cmd, e.command, ""); return { event, kind: "command", command: Array.isArray(c) ? c.join(" ") : String(c), cwd, twice: event === "pretooluse" && name === "Shell" }; }
  if (EDIT.test(name)) {
    const patch = String(first(input.command, input.patch, input.input, "")), files = [e.resolvedPath, input.file_path, input.filePath, input.path, input.notebook_path, input.target_file, input.TargetFile, input.AbsolutePath, ...[...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)].map((m) => m[1] ?? m[2])];
    return { event, kind: "edit", files: files.filter((f) => typeof f === "string" && f).map((f) => f.trim()), cwd };
  }
  if (LOOKS.test(name)) return { event, kind: "look", name, cwd };
  // "github-mcp-server-create_issue": a connection's name and its tool in one word.
  const joined = /^(.+)-([a-z0-9_]+)$/i.exec(name);
  if (joined) return { event, kind: "connection", key: joined[1], server: joined[1], tool: joined[2], changes: changes(joined[2]), cwd };
  return { event, kind: "other", name, cwd };
}

const escapedHome = /^(?:~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)(?=[\\/]|$)/i, slashes = (p) => p.replace(/\\/g, "/");
/** A place as it is written in a command or a pattern: the home folder in its spellings, and /c/… of Git Bash. */
const placed = (p) => { const x = p.replace(escapedHome, () => PERSON()); return WINDOWS ? x.replace(/^\/([a-z])(?=\/)/i, "$1:") : x; };
/** "*" stands for anything. Compared piece by piece and never with a regular expression: a pattern can come from somebody else and must not be able to block the guard. */
function stars(pattern, text) {
  const pieces = pattern.split("*"), last = pieces.pop();
  if (!pieces.length) return pattern === text;
  if (!text.startsWith(pieces[0]) || text.length < pieces[0].length + last.length || !text.endsWith(last)) return false;
  let at = pieces[0].length;
  for (const p of pieces.slice(1)) { const i = text.indexOf(p, at); if (i < 0) return false; at = i + p.length; }
  return at <= text.length - last.length;
}
const steps = (p) => slashes(p).toLowerCase().split("/").filter((x) => x && x !== ".");
const under = (folder, file) => { const at = path.relative(folder, file); return at !== ".." && !/^\.\.[\\/]/.test(at) && !path.isAbsolute(at) ? at : null; };
/**
 * A file pattern as people write it: "*.pem", "secrets/", "config/**", "~/.ssh/**". Without a place at its start it means that name in every folder of the project (`root`), and a folder means
 * all that is in it. Capitals do not matter.
 */
export function fileFits(pattern, file, root = null) {
  const p = slashes(placed(pattern.trim())).replace(/\/\*\*$/, ""), want = steps(p), full = steps(file), within = root === null ? null : under(root, file), short = within === null ? full : steps(within);
  const run = (have, anywhere) => {
    let at = new Set(anywhere ? [...have.keys(), have.length] : [0]);
    for (const w of want) {
      const next = new Set();
      if (w === "**") { if (at.size) for (let i = Math.min(...at); i <= have.length; i++) next.add(i); } else for (const i of at) if (i < have.length && stars(w, have[i])) next.add(i + 1);
      at = next;
    }
    return at.size > 0;
  };
  if (/^([a-z]:)?\//i.test(p)) return run(full, false) || (within !== null && p.startsWith("/") && run(short, false));
  return run(short, true);
}
/** The project a step happens in: the folder with .git above it. Null where there is none. */
function projectOf(cwd) {
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) { if (existsSync(path.join(d, ".git"))) return d; if (path.dirname(d) === d) break; }
  return under(path.join(HOME, "work"), path.resolve(cwd)) === null ? null : cwd;
}

const SHELLS = /^(bash|sh|zsh|dash|ksh|pwsh|powershell|cmd)$/, AROUND = new Set("sudo doas env nohup time timeout command exec builtin nice xargs call if then elif else do while until !".split(" "));
const programOf = (w) => w.replace(/^.*[\\/]/, "").toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");
/** What a line for a shell runs, taken apart: each command with its words, and the files it writes into with ">". Quoted text stays one word, so that a word in a message is not taken for a command. */
function commandsIn(text, deep = 0) {
  const out = [], inner = (t) => { if (deep < 5) out.push(...commandsIn(t, deep + 1)); };
  let words = [], targets = [], word = null, into = false;
  const put = () => { if (word === null) return; if (into) targets.push(word); else words.push(word); into = false; word = null; };
  const over = () => { put(); into = false; if (words.length || targets.length) out.push(...unwrapped(words, targets, deep)); words = []; targets = []; };
  /** From an opening bracket to its closing one. */
  const bracket = (s, i) => { let n = 0, j = i; for (; j < s.length; j++) { if (s[j] === "(") n++; else if (s[j] === ")" && --n === 0) break; } return j; };
  const add = (s) => { word = (word ?? "") + s; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i], next = text[i + 1];
    if (c === "'") { const j = text.indexOf("'", i + 1), to = j < 0 ? text.length : j; add(text.slice(i + 1, to)); i = to; }
    else if (c === '"') {
      let j = i + 1, s = "";
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === "\\" && /["\\$`]/.test(text[j + 1] ?? "")) s += text[++j];
        else if (text[j] === "$" && text[j + 1] === "(") { const k = bracket(text, j + 1); inner(text.slice(j + 2, k)); s += "$()"; j = k; }
        else if (text[j] === "`" && text.indexOf("`", j + 1) > 0 && text.indexOf("`", j + 1) < text.indexOf('"', j + 1)) { const k = text.indexOf("`", j + 1); inner(text.slice(j + 1, k)); j = k; }
        else s += text[j];
      }
      add(s); i = j;
    } else if (c === "\\") { if (next === "\n" || next === "\r") i += next === "\r" && text[i + 2] === "\n" ? 2 : 1; else if (next !== undefined && /[\s"'\\$`;&|()<>{}*#]/.test(next)) { add(next); i++; } else add(c); }
    else if (c === "`") { const j = text.indexOf("`", i + 1); if (next === "\n" || next === "\r") i++; else if (j > 0) { inner(text.slice(i + 1, j)); add("$()"); i = j; } }
    else if (c === "$" && next === "(") { const j = bracket(text, i + 1); inner(text.slice(i + 2, j)); add("$()"); i = j; }
    else if (c === "#" && word === null) { const j = text.indexOf("\n", i); i = (j < 0 ? text.length : j) - 1; }
    else if (c === "&" && next === ">") continue;
    else if (c === ">") { if (word !== null && /^[\d*]$/.test(word)) word = null; put(); if (text[i + 1] === ">") i++; if (text[i + 1] === "&") { const m = /^&[\d-]+/.exec(text.slice(i + 1, i + 12)); if (m) { i += m[0].length; continue; } i++; } if (text[i + 1] === "|") i++; into = true; }
    else if (c === "<") {
      put();
      const m = /^<<-?[ \t]*(['"]?)([\w-]+)\1/.exec(text.slice(i, i + 80));
      if (m && text.indexOf("\n", i) > 0) {
        // Text handed to a command is not run, except by a shell.
        const from = text.indexOf("\n", i) + 1, lines = text.slice(from).split("\n"), n = lines.findIndex((l) => l.trim() === m[2]), body = lines.slice(0, n < 0 ? lines.length : n).join("\n");
        if (words.some((w) => SHELLS.test(programOf(w)))) inner(body);
        text = text.slice(0, from) + (n < 0 ? "" : lines.slice(n + 1).join("\n")); i += m[0].length - 1;
      }
    } else if (/[\n\r;&|()]/.test(c) || (/[{}]/.test(c) && word === null)) over();
    else if (/\s/.test(c)) put();
    else add(c);
  }
  over();
  return out;
}
/** Whether this file is Agnozia's own program on this computer, and not another one of the same name. */
const ourProgram = (file) => { const at = (f) => (WINDOWS ? slashes(f).toLowerCase() : slashes(f)), f = placed(file); return path.isAbsolute(f) && [own("guard.mjs"), SELF].some((x) => at(path.resolve(f)) === at(x)); };
/** The command itself, without what stands around it ("sudo", "env A=b", "bash -c"), and what it starts in turn. */
function unwrapped(words, targets, deep) {
  let w = [...words], set = false, folder = null, bare = true;
  for (;;) {
    while (w.length && /^[A-Za-z_]\w*\+?=/.test(w[0])) { set = true; bare = false; w.shift(); }
    if (!w.length || !AROUND.has(programOf(w[0]))) break;
    w.shift(); bare = false;
    while (w.length && /^(-.*|\d+[smh]?)$/.test(w[0])) w.shift();
  }
  const p = programOf(w[0] ?? ""), rest = w.slice(1), more = [];
  if (SHELLS.test(p) || p === "eval") { const i = p === "eval" ? 0 : rest.findIndex((x) => /^(-\w*c|\/c|-command)$/i.test(x)) + 1; if ((p === "eval" || i > 0) && deep < 5) more.push(...commandsIn(rest.slice(i).join(" "), deep + 1)); if (more.length) return targets.length ? [...more, { program: "", words: [], targets, set, folder }] : more; }
  // Our own queue in front of a command: what counts is the command behind it. Only the real program is ours, wherever else a file of that name lies: another one counts as what it is, a program
  // somebody runs, together with the command behind it.
  const at = p === "node" ? rest.findIndex((x) => /(^|[\\/])(agnozia-runner|guard)\.mjs$/.test(x)) : -1;
  if (at >= 0 && /^(run|queue|monitor)$/.test(rest[at + 1])) {
    const ours = at === 0 && /^node(\.exe)?$/i.test(w[0]) && ourProgram(rest[0]), inner = rest.slice(at + 2), front = words.slice(0, words.length - w.length);
    let c;
    if (rest[at + 1] !== "run") c = [{ program: "agnozia-queue", words: ["agnozia-queue", ...(rest[at + 1] === "monitor" ? [`monitor:${inner[0] ?? ""}`, ...inner.slice(1)] : inner)], targets, set, folder }];
    else {
      while (inner[0]?.startsWith("--")) { const o = inner.shift(); if (o === "--only") inner.shift(); if (o === "--") break; }
      c = inner.length ? unwrapped(inner, targets, deep) : [];
      // direct: exactly this program and nothing around it, so that a rule of the person's own for it means the same thing.
      const direct = ours && bare && !set && c.length === 1 && c[0].bare && !c[0].set && !/[\\/]/.test(inner[0]);
      c = c.map((x) => ({ ...x, set: x.set || set, said: [...front, ...inner], ...(ours ? { queued: true, direct } : {}) }));
    }
    return ours ? c : [{ program: p, words: [p, ...rest], targets, set, folder, bare }, ...c];
  }
  if (p === "git") while (rest.length && rest[0].startsWith("-")) { const o = rest.shift(); if (/^(-C|-c|--git-dir|--work-tree|--exec-path|--namespace|--config-env)$/.test(o)) { const v = rest.shift(); if (o === "-C") folder = v ?? null; else set = true; } else if (!/^(--no-pager|-P|--version|--help)$/.test(o)) set = true; }
  if (p === "find") for (let i; (i = rest.findIndex((x) => /^-(exec|ok)(dir)?$/.test(x))) >= 0; ) { const j = rest.findIndex((x, n) => n > i && (x === ";" || x === "+")), part = rest.splice(i, (j < 0 ? rest.length : j + 1) - i); more.push(...unwrapped(part.slice(1).filter((x) => x !== ";" && x !== "+"), [], deep + 1)); }
  return [{ program: p, words: [p, ...rest], targets, set, folder, bare }, ...more];
}
/** A command pattern: how the command begins, word for word, with "*" for anything between. */
const fits = (pattern, c) => {
  const p = pattern.trim().replace(/\s+/g, " ").toLowerCase(), said = `${c.words.join(" ").replace(/\s+/g, " ").toLowerCase()} `, short = `${c.words.filter((x, i) => !i || !x.startsWith("-")).join(" ").replace(/\s+/g, " ").toLowerCase()} `;
  return stars(p.endsWith("*") ? p : `${p} *`, said) || (!/(^| )-/.test(p) && stars(p.endsWith("*") ? p : `${p} *`, short));
};
export const commandFits = (pattern, command) => commandsIn(command).some((c) => fits(pattern, c));

const LOOKERS = new Set("ls dir cat type head tail rg grep egrep fgrep find pwd cd pushd popd wc get-content gc get-childitem gci select-string select-object where-object sort-object measure-object format-table format-list out-null convertfrom-json test-path get-item resolve-path get-location set-location echo printf write-output write-host true false test [ [[ which where whoami cut tr diff cmp stat du df jq sleep basename dirname realpath get-process get-command exit fi done for in".split(" "));
const GIT_LOOKS = new Set("status log diff show blame ls-files rev-parse describe grep shortlog cat-file".split(" ")), NOWHERE = /^(\/dev\/(null|stderr|stdout)|nul|\$null)$/i;
/** Whether a program for an app's own service (gh …) only looks: by its verb, never by words in a title. */
const LOOK_VERB = /^(view|list|ls|status|checks|diff|search|browse|watch|help|version|get|describe|show|whoami)$/, HERE_VERB = /^(clone|checkout|co|download|auth|config|completion)$/;
function cliLooks(c, alsoHere) {
  const w = c.words.slice(1), pos = w.filter((x, i) => !x.startsWith("-") && !/^(-R|--repo|--hostname)$/.test(w[i - 1] ?? "")).slice(0, 2), all = w.join(" ");
  if (pos[0] === "api") {
    if (pos[1] === "graphql") return !/\bmutation\b/i.test(all) && !/--input/.test(all);
    const i = w.findIndex((x) => /^(-X|--method)/.test(x)), method = i < 0 ? null : w[i].replace(/^(-X|--method=?)/, "") || w[i + 1];
    return method ? /^(get|head)$/i.test(method) : !w.some((x) => /^(-f|-F|--field|--raw-field|--input)/.test(x));
  }
  return !pos.length || pos.some((x, i) => LOOK_VERB.test(x) || (alsoHere && HERE_VERB.test(x) && i < 2));
}
const CHANGES_QUEUE = /^(on|off|profile|heavy|light|forget|first|monitor:(?!$|history$|json$).*)$/;
/** A command that only looks. In doubt it does not. */
function looking(c, clis = []) {
  const [, a, ...more] = c.words, w = c.words.slice(1);
  if (c.set || !c.program || c.targets.some((t) => !NOWHERE.test(t))) return false;
  if (c.program === "agnozia-queue") return !CHANGES_QUEUE.test(a ?? "");
  if (w.length === 1 && /^(-v|-V|--version|--help)$/.test(a)) return true;
  if (c.program === "find") return !w.some((x) => /^-(delete|fprint\w*|fls)$/.test(x));
  if (c.program === "rg") return !w.some((x) => /^--(pre|hostname-bin)/.test(x));
  if (c.program === "git") {
    if (w.some((x) => /^(--output|--ext-diff|--textconv|-O|--open-files-in-pager)/.test(x))) return false;
    return GIT_LOOKS.has(a) || (a === "branch" && more.every((x) => /^(-a|-r|-v|-vv|--list|--show-current|--all)$/.test(x))) || (a === "remote" && more.every((x) => x === "-v")) || (/^(stash|worktree)$/.test(a ?? "") && more[0] === "list");
  }
  if (clis.includes(c.program) || c.program === "gh") return cliLooks(c, false);
  return LOOKERS.has(c.program);
}
/** Whether a command sends something to an address, as the usual programs are told to. */
function sends(c) {
  const w = c.words.slice(1), all = w.join(" ");
  if (c.program === "curl") return !w.some((x) => /^(-G|--get)$/.test(x)) && w.some((x, i) => /^--(data|json|form|upload-file)/.test(x) || /^-[a-zA-Z]*[dFT]/.test(x) || /^(-X|--request=?)(post|put|patch|delete)/i.test(x) || (/^(-\w*X|--request)$/.test(x) && !/^(get|head)$/i.test(w[i + 1] ?? "")));
  if (c.program === "wget") return /--(post|method|body)/.test(all);
  if (/^(http|https|xh)$/.test(c.program)) return w.some((x) => /^(post|put|patch|delete)$/i.test(x) || /^[\w.-]+:?=/.test(x));
  if (/^(invoke-restmethod|invoke-webrequest|irm|iwr)$/.test(c.program)) return /-(body|infile|form)\b|-method:?\s*["']?(post|put|patch|delete)/i.test(all);
  return !looking(c) && /\.(post|put|patch|delete)\(|method["']?\s*[:=]\s*["'](post|put|patch|delete)/i.test(all);
}
const words = (s) => ` ${String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
/** Which app a connection or a command leads to, by the names Agnozia sent along. */
const appOfConnection = (s, apps) => apps.find((a) => (a.words ?? []).some((w) => words(`${s.server} ${s.tool}`).includes(words(w))));
const appOfCommand = (c, apps) => apps.find((a) => ((a.commands ?? []).includes(c.program) && !cliLooks(c, true)) || ((a.hosts ?? []).some((h) => c.words.join(" ").toLowerCase().includes(h)) && sends(c)));
/** A connection whose name says nothing, only a long number: nobody can tell what it leads to. */
const nameless = (server) => /^[0-9a-f]{8}-?[0-9a-f]{4}/i.test(server.trim()) && !/[g-z]{3}/i.test(server);
/** Agnozia's own folder on this computer, apart from the copies tasks work in. */
const ours = (file) => { const at = under(real(HOME), real(file)); return at !== null && !/^work([\\/]|$)/.test(at); };

/**
 * What the rules say about one step: allow, ask (only the person at this computer may) or no, with the rule and a sentence for the assistant.
 * rules: `stopped`, `rules` (one entry for each mandate) and `apps` as Agnozia sends them. mine: connections known to be Agnozia itself.
 */
export function judge(policy, step, mine = []) {
  const yes = { answer: "allow" }, rules = policy?.rules ?? [], apps = policy?.apps ?? [];
  if (step.kind === "elsewhere" || step.kind === "look" || (step.kind === "connection" && (/agnozia/i.test(step.server) || mine.includes(step.key)))) return yes;
  if (step.kind === "connection" && !step.changes) return yes;
  let doing = [];
  if (step.kind === "command") {
    let at = step.cwd;
    for (const c of commandsIn(step.command)) {
      if (/^(cd|pushd|set-location|chdir)$/.test(c.program)) { const to = c.words.slice(1).find((x) => !x.startsWith("-")); if (to) at = path.resolve(at, placed(to)); }
      if (looking(c, apps.flatMap((a) => a.commands ?? []))) continue;
      const cwd = c.folder ? path.resolve(at, placed(c.folder)) : at;
      doing.push({ ...c, files: [...c.words.slice(1).map((x) => x.replace(/^[\w-]*=/, "")).filter((x) => x && !x.startsWith("-")), ...c.targets].filter((x) => x.length < 400 && !/[\n"']/.test(x)).map((x) => path.resolve(cwd, placed(x))) });
    }
    if (!doing.length) return yes;
  } else if (step.kind === "edit") doing = [{ files: step.files.map((f) => path.resolve(step.cwd, placed(f))) }];
  const files = doing.flatMap((c) => c.files ?? []);
  if (doing.some((c) => { const i = (c.words ?? []).findIndex((x) => /(^|[\\/])(agnozia-runner|guard)\.mjs$/.test(x)), [a, b] = i < 0 ? [] : c.words.slice(i + 1); return /^(disconnect|updates|confirm|folder|connect)$/.test(a ?? "") || (a === "guard" && /^(on|off)$/.test(b ?? "")); })) return { answer: "no", why: "Only the person changes Agnozia's program and its guard, in their own terminal. Tell them if it is in the way" };
  if (doing.some((c) => c.program === "agnozia-queue" && CHANGES_QUEUE.test(c.words[1] ?? ""))) return { answer: "no", why: "How the queue of this computer works is for the person: they say it to an assistant connected with Agnozia, on the Plans page, or in their own terminal" };
  if (files.some(ours)) return { answer: "no", why: "This belongs to Agnozia's program on this computer. Only the person changes it" };
  if (files.some((f) => GUARD_FILES().some((g) => real(f) === real(g)))) return { answer: "ask", why: "This file holds the settings that Agnozia's guard is part of" };
  if (policy?.stopped) return { answer: "no", why: "The user pressed “Stop everything” in Agnozia, so nothing is changed on this computer, in whatever way, until they let it go on there. Reading still works. The user should hear that this is the reason" };
  const found = [], hold = (r, rule, answer, why) => found.push({ answer, rule, mandate_id: r.mandate_id, why: `${why} (mandate “${r.title}”, version ${r.version})` });
  const root = rules.some((r) => r.files_never?.length) ? projectOf(step.cwd) : null;
  for (const r of rules) {
    if (r.read_only) hold(r, "read_only", step.kind === "command" ? "ask" : "no", `On this computer your work is reading only${step.kind === "command" ? ", and this may change something" : ". Say what you would change instead"}`);
    for (const f of r.files_never ?? []) if (files.some((x) => fileFits(f, x, root))) hold(r, "files_never", step.kind === "edit" ? "no" : "ask", step.kind === "edit" ? `The user’s mandate protects files like ${f} from changes by assistants, whatever is in them. The user should hear what the change would have been` : `This names a file like ${f}, which assistants do not change`);
    if (step.kind === "command") {
      for (const c of r.commands_never ?? []) if (doing.some((x) => fits(c, x))) hold(r, "commands_never", "no", `The user’s mandate forbids the command “${c}”, and reaching the same in another way. The user should hear that this is the reason`);
      for (const c of r.commands_ask ?? []) if (doing.some((x) => fits(c, x))) hold(r, "commands_ask", "ask", `The command “${c}” needs the person's own yes`);
    }
    const only = r.only_through ?? [];
    if (only.length && (step.kind === "connection" || step.kind === "command")) {
      const app = step.kind === "connection" ? appOfConnection(step, apps) : doing.map((c) => appOfCommand(c, apps)).find(Boolean);
      if (app && (only.includes("all") || only.includes(app.id))) hold(r, "only_through", "no", `${app.name} goes only through Agnozia. Use Agnozia's own tool for it: there the person's mandates, permissions and yes count. If Agnozia is not connected here, tell the person`);
      else if (!app && step.kind === "connection" && (only.includes("all") || nameless(step.server))) hold(r, "only_through", "ask", "Apps go only through Agnozia, and it is not clear what this connection leads to");
    }
  }
  return found.find((f) => f.answer === "no") ?? found[0] ?? yes;
}

/** How each assistant is told. Where it cannot put a question to the person, a question becomes a no that says what to do. */
const says = (event, decision, reason) => ({ hookSpecificOutput: { hookEventName: event, permissionDecision: decision, permissionDecisionReason: reason } }), alone = (why) => `${why}. I cannot ask them from here: they can do this step themselves, or change the mandate.`;
/** At the end of an entry that is only for the queue: it asks no mandates, and whatever goes wrong in it lets the step go on. */
const TURNS = "--turns";
export const GUARDS = {
  claude: { name: "Claude Code", ask: true, allow: (why) => says("PreToolUse", "allow", why), tell: (a, why) => says("PreToolUse", a === "ask" ? "ask" : "deny", why), file: [".claude", "settings.json"], make: (run, turns) => ({ hooks: { PreToolUse: [{ matcher: turns ? "Bash|PowerShell" : "*", hooks: [{ type: "command", command: "node", args: [own("guard.mjs"), "hook", "claude", ...(turns ? [TURNS] : [])], timeout: 20, ...(turns ? {} : { onFailure: "block" }) }] }] } }) },
  codex: { name: "Codex", tell: (a, why) => says("PreToolUse", "deny", why), file: [".codex", "hooks.json"], make: (run) => ({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: run, timeout: 20 }] }] } }), after: "Type /hooks in Codex, look at the new entry and trust it. Until then Codex leaves it out." },
  cursor: { name: "Grok Build (Cursor)", ask: (event) => event !== "pretooluse", yes: { permission: "allow" }, tell: (a, why) => ({ permission: a === "ask" ? "ask" : "deny", user_message: why, agent_message: why }), file: [".cursor", "hooks.json"], make: (run, turns) => ({ version: 1, hooks: Object.fromEntries((turns ? ["beforeShellExecution"] : ["beforeShellExecution", "beforeMCPExecution", "preToolUse"]).map((k) => [k, [{ command: run, timeout: 20, ...(turns ? {} : { failClosed: true }) }]])) }) },
  grok: { name: "Grok Build in the terminal", tell: (a, why) => ({ decision: "deny", reason: why }), file: [".grok", "hooks", "agnozia-guard.json"], make: (run, turns) => ({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: run, timeout: 20, ...(turns ? {} : { failClosed: true }) }] }] } }) },
  copilot: { name: "GitHub Copilot in the terminal", ask: true, tell: (a, why) => ({ permissionDecision: a === "ask" ? "ask" : "deny", permissionDecisionReason: why }), file: [".copilot", "hooks", "agnozia-guard.json"], make: (run) => ({ version: 1, hooks: { PreToolUse: [{ type: "command", bash: run, powershell: run, timeoutSec: 20 }] } }) },
  devin: { name: "Devin on this computer", tell: (a, why) => ({ decision: "block", reason: why }), file: WINDOWS ? ["AppData", "Roaming", "devin", "config.json"] : [".config", "devin", "config.json"], make: (run) => ({ hooks: { PreToolUse: [{ matcher: "", hooks: [{ type: "command", command: run, timeout: 20 }] }] } }) },
  gemini: { name: "Gemini CLI", tell: (a, why) => ({ decision: "deny", reason: why }), file: [".gemini", "settings.json"], make: (run) => ({ hooks: { BeforeTool: [{ matcher: ".*", hooks: [{ type: "command", command: run, timeout: 20_000 }] }] } }) },
  antigravity: { name: "Google Antigravity", ask: true, tell: (a, why) => ({ decision: a === "ask" ? "ask" : "deny", reason: why }), file: [".gemini", "config", "hooks.json"], make: (run) => ({ "agnozia-guard": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: run, timeout: 20 }] }] } }) },
};
const PERSON = () => process.env.AGNOZIA_PERSON_HOME || os.homedir(), guardFile = (g) => path.join(PERSON(), ...GUARDS[g].file), GUARD_FILES = () => Object.keys(GUARDS).map(guardFile);
/** Our own entry, by the exact place of the guard's copy: nothing else in the person's settings is ever touched, whatever it is called. */
const isOurs = (x) => [x?.command, x?.bash, x?.powershell, ...(Array.isArray(x?.args) ? x.args : [])].some((v) => typeof v === "string" && slashes(v).includes(slashes(own("guard.mjs"))));
const withoutEntries = (list) => !Array.isArray(list) ? list : list.flatMap((g) => {
  if (isOurs(g)) return [];
  if (!Array.isArray(g?.hooks) || !g.hooks.some(isOurs)) return [g];
  const rest = g.hooks.filter((h) => !isOurs(h));
  return rest.length ? [{ ...g, hooks: rest }] : [];
});
const withoutEvents = (events) => { const left = Object.entries(events).map(([k, v]) => [k, withoutEntries(v), v]).filter(([, now, was]) => !(Array.isArray(was) && was.length && !now.length)); return left.length ? Object.fromEntries(left.map(([k, now]) => [k, now])) : undefined; };
/** The settings without our entry. */
export function without(settings) {
  const out = { ...settings };
  for (const k of ["hooks", "agnozia-guard"]) if (out[k] && typeof out[k] === "object" && !Array.isArray(out[k]) && Object.keys(out[k]).length) { const left = withoutEvents(out[k]); if (left === undefined) delete out[k]; else out[k] = left; }
  return out;
}
const entryIn = (g) => { try { const t = slashes(readFileSync(guardFile(g), "utf8")).replace(/\/+/g, "/"); return t.includes(slashes(own("guard.mjs"))) ? (t.includes(TURNS) ? "queue" : "guard") : null; } catch { return null; } };
const installed = () => Object.keys(GUARDS).filter((g) => entryIn(g) === "guard"), onlyQueue = (g) => entryIn(g) === "queue";
/** Puts ours beside what is there. A file that cannot be read stops here: it is never overwritten. */
export function join(old, ours) {
  if (Array.isArray(ours)) return [...(Array.isArray(old) ? old : []), ...ours];
  if (ours && typeof ours === "object") { const base = old && typeof old === "object" && !Array.isArray(old) ? old : {}; return { ...base, ...Object.fromEntries(Object.entries(ours).map(([k, v]) => [k, join(base[k], v)])) }; }
  return old ?? ours;
}
function writeGuard(g, on, turns = false) {
  // Behind a link the real file is written, and it keeps its own rights: such files can hold keys.
  const file = real(guardFile(g)), text = existsSync(file) ? readFileSync(file, "utf8").replace(/^\uFEFF/, "") : "";
  if (!on && !text) return;
  let old;
  try { old = text.trim() ? JSON.parse(text) : {}; if (!old || typeof old !== "object" || Array.isArray(old)) throw new Error(); old = without(old); } catch { throw new Error(`${file} is not readable as JSON, so it stays as it is. Correct it first, then try again.`); }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.agnozia`, `${JSON.stringify(on ? join(old, GUARDS[g].make(`node "${own("guard.mjs")}" hook ${g}${turns ? ` ${TURNS}` : ""}`, turns)) : old, null, 2)}\n`, { mode: text ? statSync(file).mode & 0o777 : 0o600 }); renameSync(`${file}.agnozia`, file);
}
/** The copy the assistants call: always the version that runs, in a place that does not move. */
const placeGuard = () => { const bytes = readFileSync(SELF); if (!existsSync(own("guard.mjs")) || !readFileSync(own("guard.mjs")).equals(bytes)) { mkdirSync(HOME, { recursive: true, mode: 0o700 }); writeFileSync(own("guard.mjs.new"), bytes); renameSync(own("guard.mjs.new"), own("guard.mjs")); } };

const FRESH = 60_000;
/** The rules as they are now: asked for at most once a minute, and the last known ones when Agnozia does not answer. Null: this computer is not connected. */
async function rulesNow(g, now = Date.now()) {
  const config = load(), file = own(`policy-${g}.json`), kept = readJson(file);
  if (!config?.token) return null;
  const same = kept?.token === config.token.slice(-8), known = same && kept.policy !== undefined, lately = (t) => typeof t === "number" && t <= now && now - t < FRESH;
  const note = (v) => { writeFileSync(`${file}.${process.pid}`, JSON.stringify({ token: config.token.slice(-8), ...v }), { mode: 0o600 }); renameSync(`${file}.${process.pid}`, file); };
  const none = "Agnozia's guard has no rules yet and Agnozia does not answer.";
  if (known && lately(kept.at)) return kept.policy;
  // It did not answer a moment ago: no step waits for it again within a minute.
  if (same && lately(kept.tried)) { if (known) return kept.policy; throw new Error(none); }
  const spool = own("held.jsonl");
  let held = [];
  try { held = readFileSync(spool, "utf8").split("\n").filter(Boolean).slice(-50).map((l) => JSON.parse(l)); } catch { /* nothing was held back */ }
  try {
    const policy = await say(config, "policy", { ai: g, guards: installed(), held }, 6000);
    if (!Array.isArray(policy.rules)) throw new Error("No rules came.");
    if (held.length) rmSync(spool, { force: true });
    note({ at: now, policy });
    return policy;
  } catch (e) {
    // The person removed this computer in Agnozia: nothing of theirs holds here any more.
    if (e instanceof Refused && e.status === 401) { note({ at: now, policy: null }); return null; }
    note({ ...(known ? { at: kept.at, policy: kept.policy } : {}), tried: now });
    if (known) return kept.policy;
    throw new Error(none);
  }
}
/**
 * One question of an assistant: what to print, or null for "go on". Whatever goes wrong in here is a no for steps that change something.
 * @param {string} g @param {string} text @param {string | null} [rulesFile]
 */
export async function answerHook(g, text, rulesFile = null, turns = false) {
  const as = GUARDS[g];
  if (!as) return null;
  let step = null;
  try {
    step = stepOf(JSON.parse(text.replace(/^\uFEFF/, "")));
    if (step.event && !/^(pre|before)/.test(step.event)) return null;
    const answer = (to) => (!to ? (turns ? null : as.yes ?? null) : to.answer === "allow" ? as.allow(to.why) : to.answer === "ask" && !(typeof as.ask === "function" ? as.ask(step.event) : as.ask) ? as.tell("no", alone(to.why)) : as.tell(to.answer, to.why));
    if (turns) return answer(step.twice ? null : sendToQueue(g, step));
    const known = readJson(own("guard.json"))?.own ?? [];
    // Agnozia's own connection can have any name; only it has this tool.
    if (step.kind === "connection" && /(^|_)get_agnozia_context$/.test(step.tool) && !known.includes(step.key)) writeFileSync(own("guard.json"), JSON.stringify({ own: [...known, step.key].slice(-50) }));
    if (step.kind === "look" || step.kind === "elsewhere" || step.twice) return as.yes ?? null;
    const policy = rulesFile ? readJson(rulesFile) ?? (() => { throw new Error("The rules of this task could not be read."); })() : await rulesNow(g);
    const queued = () => { let to = null; try { to = sendToQueue(g, step); } catch { /* the queue never holds a step back by going wrong */ } return answer(to); };
    if (!policy) return queued();
    const r = judge(policy, step, known), can = typeof as.ask === "function" ? as.ask(step.event) : as.ask === true;
    if (r.answer === "allow") return queued();
    if (r.mandate_id && !rulesFile) writeFileSync(own("held.jsonl"), `${JSON.stringify({ mandate_id: r.mandate_id, rule: r.rule })}\n`, { flag: "a", mode: 0o600 });
    return r.answer === "ask" && !can ? as.tell("no", alone(r.why)) : as.tell(r.answer, `Agnozia’s guard, which the user of this computer switched on, held this step back. ${r.why}.`);
  } catch (e) {
    return turns ? null : step?.kind === "look" ? as.yes ?? null : as.tell("no", `${e instanceof SyntaxError ? "Agnozia's guard did not understand this step" : clean(e.message)} So it is held back. The person can look with: node agnozia-runner.mjs guard`);
  }
}

// ----- One queue for heavy work on this computer -----

/**
 * Tests, builds and the like of all assistants on this computer take turns, whichever maker they are from. An assistant writes "node …/guard.mjs run" in front of the command; the command then
 * runs as its own child, with the same rights, folder and sandbox as without it. Only the turn comes from here. A small process of its own (`serveQueue`) gives the turns: it is started by whoever
 * needs it first, knows only this computer, works without the internet, and ends when nobody needs it. The open connection of a command is its place: a session that dies gives it back.
 * Where the queue cannot be reached, a command runs as it always did.
 */
const MB = 1024 ** 2, qfile = (name) => path.join(HOME, "queue", name), put = (file, v) => { mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); const t = `${file}.${process.pid}`; writeFileSync(t, typeof v === "string" ? v : JSON.stringify(v), { mode: 0o600 }); renameSync(t, file); };
/** The address of the queue. Part of it is a random number only this person can read, so that nobody else on the computer can answer in its place. */
let address = null;
function pipeAt() {
  if (address) return address;
  const f = qfile("address"), read = () => { try { const s = readFileSync(f, "utf8").trim(); return /^[0-9a-f]{32}$/.test(s) ? s : null; } catch { return null; } };
  let s = read();
  for (let n = 0; !s && n < 20; n++) {
    mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    // One that stays unreadable is made anew; one that somebody writes right now is waited for.
    if (n === 15) rmSync(f, { force: true });
    try { writeFileSync(f, randomBytes(16).toString("hex"), { flag: "wx", mode: 0o600 }); } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); }
    s = read();
  }
  if (!s) throw new Error("The queue has no address.");
  if (WINDOWS) return (address = `\\\\.\\pipe\\agnozia-${s}`);
  if (path.join(HOME, "queue.sock").length < 100) return (address = path.join(HOME, "queue.sock"));
  const dir = path.join(os.tmpdir(), `agnozia-${s.slice(0, 16)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
  return (address = path.join(dir, "queue.sock"));
}
/**
 * How much of the computer the queue may use. heavy: heavy commands at once, the most that measurements may lead to; it always begins with one. keep: the part of the memory that stays free, at
 * least `least` MB. gentle: with lower priority than what the person does, and not with every core.
 */
export const PROFILES = {
  background: { heavy: 1, keep: 0.2, least: 2048, gentle: true },
  balanced: { heavy: 2, keep: 0.06, least: 1024, gentle: true },
  performance: { heavy: 3, keep: 0.04, least: 700, gentle: false },
  unattended: { heavy: 4, keep: 0.03, least: 500, gentle: false },
};
const queueSettings = () => { const s = readJson(own("queue.json")) ?? {}; return { ...s, off: Array.isArray(s.off) ? s.off : [], heavy: Array.isArray(s.heavy) ? s.heavy : [], light: Array.isArray(s.light) ? s.light : [], profile: s.profile === "custom" || PROFILES[s.profile] ? s.profile : "balanced" }; };
export const limitsOf = (s) => (s.profile === "custom" ? { heavy: Math.min(Math.max(Math.trunc(Number(s.custom?.heavy)) || 1, 1), 8), keep: 0, least: Math.max(Math.trunc(Number(s.custom?.keep_mb)) || 1024, 300), gentle: s.custom?.gentle !== false } : PROFILES[s.profile] ?? PROFILES.balanced);
export const keepFree = (l, total) => Math.round(Math.max(l.least, Math.min(total * l.keep, 4096)));

const TOOLS = {
  vitest: "tests", jest: "tests", mocha: "tests", ava: "tests", karma: "tests", pytest: "tests", "py.test": "tests", tox: "tests", nox: "tests", phpunit: "tests", rspec: "tests", playwright: { test: "tests" }, cypress: { run: "tests" },
  tsc: "types", "vue-tsc": "types", mypy: "types", pyright: "types", eslint: "lint", "golangci-lint": "lint", next: { build: "build", lint: "lint" }, vite: { build: "build" }, astro: { build: "build", check: "types" }, webpack: "build", rollup: "build", turbo: "build", nx: "build", lerna: "build",
  cargo: { build: "build", b: "build", test: "tests", t: "tests", nextest: "tests", check: "types", clippy: "lint", bench: "tests", doc: "build", install: "build" }, go: { build: "build", test: "tests", vet: "lint" }, dotnet: { build: "build", test: "tests", publish: "build" }, swift: { build: "build", test: "tests" }, flutter: { build: "build", test: "tests" },
  gradle: "build", gradlew: "build", mvn: "build", mvnw: "build", xcodebuild: "build", bazel: "build", ninja: "build", make: "build", cmake: "build", msbuild: "build", docker: { build: "build", buildx: "build" }, ffmpeg: "media", handbrakecli: "media", blender: "media",
};
const SCRIPT = /^(tests?|unit|integration|e2e|coverage|specs?|builds?|compile|bundle|lint|typecheck|type-check|types|tsc|check|verify|validate|ci)([:._-].*)?$/i, ENDLESS = /^(--watch(all)?|--ui|--version|--help|--init|--list\w*|--showconfig)$/i;
const scriptKind = (s) => (/^(tests?|unit|integration|e2e|coverage|specs?)/i.test(s) ? "tests" : /^lint/i.test(s) ? "lint" : /^(typ|tsc)/i.test(s) ? "types" : /^(build|compile|bundle)/i.test(s) ? "build" : "check");
/** Which kind of heavy work a command is, by its program and what it is told to do; null for everything else. Commands that never end (watching, a development server) are not heavy work. */
export function heavyKind(words) {
  const p = programOf(words[0] ?? "").replace(/\.(m?js|cjs|py|sh)$/, ""), r = words.slice(1), after = (n) => heavyKind(r.slice(n));
  if (r.some((x) => ENDLESS.test(x)) || (r.length === 1 && /^-[hv]$/i.test(r[0]) && !/^(pytest|py\.test|unittest)$/.test(p)) || (p === "tsc" && r.includes("-w"))) return null;
  // Options with a value of their own ("--prefix web") are not the script.
  const plain = r.map((x, i) => [x, i]).filter(([x, i]) => !x.startsWith("-") && !/^(--prefix|-C|--dir|--cwd|-w|--workspace|--filter|-F|-p|--package|--project|--with|--manifest-path)$/.test(r[i - 1] ?? "")), [a, at] = plain[0] ?? ["", -1];
  if (/^(npx|bunx|pnpx|uvx|pipx)$/.test(p)) return at < 0 ? null : after(at);
  if (/^(npm|pnpm|yarn|bun)$/.test(p)) {
    if (/^(exec|x|dlx)$/.test(a)) return plain[1] ? after(plain[1][1]) : null;
    const script = /^run(-script)?$/.test(a) ? plain[1]?.[0] : p === "npm" ? (/^(t|tst|test)$/.test(a) ? "test" : null) : a;
    return script && SCRIPT.test(script) ? scriptKind(script) : script ? heavyKind([script, ...r.slice(r.indexOf(script) + 1)]) : null;
  }
  if (/^(poetry|uv|pipenv|hatch|rye|pdm|bundle|dotenv|cross-env)$/.test(p)) return /^(run|exec)$/.test(a) && plain[1] ? after(plain[1][1]) : /^(dotenv|cross-env)$/.test(p) && plain.find(([x]) => !x.includes("=")) ? after(plain.find(([x]) => !x.includes("="))[1]) : null;
  if (/^(python[\d.]*|py)$/.test(p)) { const m = r.indexOf("-m"); return m >= 0 ? (r[m + 1] === "unittest" ? "tests" : after(m + 1)) : null; }
  if (/^(node|deno|tsx)$/.test(p)) return r.includes("--test") || (p === "deno" && a === "test") ? "tests" : at >= 0 && TOOLS[programOf(a).replace(/\.(m?js|cjs)$/, "")] ? after(at) : null;
  const t = Object.hasOwn(TOOLS, p) ? TOOLS[p] : null;
  return typeof t === "string" ? (p === "make" && /^(clean|help|install)$/.test(a) ? null : t) : t && Object.hasOwn(t, a) ? t[a] : null;
}
const CHECKS = new Set(["tests", "types", "lint", "check"]);
/** The heavy command in a line for a shell that does not go through the queue yet, or null. */
export function heavyIn(text, s = queueSettings()) {
  for (const c of commandsIn(text)) {
    if (c.queued || !c.program || s.light?.some((p) => fits(p, c))) continue;
    const kind = s.heavy?.some((p) => fits(p, c)) ? "work" : heavyKind(c.words);
    if (kind) return { kind, words: c.words };
  }
  return null;
}
const RUN = () => `node "${slashes(own("guard.mjs"))}" run`;
/** The same line with the queue in front of the heavy command, or null where its place is not plain. */
export function withQueue(text, words, before = RUN()) {
  const quoted = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), found = [...text.matchAll(new RegExp(`(^|[\\s;&|(])((?:[^\\s;&|()"'=]*[\\\\/])?${quoted(words[0])}(?:\\.(?:cmd|exe|bat))?${words[1] ? `\\s+["']?${quoted(words[1])}["']?` : ""})(?=[\\s;&|)]|$)`, "gi"))];
  return found.length === 1 ? `${text.slice(0, found[0].index + found[0][1].length)}${before} ${text.slice(found[0].index + found[0][1].length)}` : null;
}

// What earlier runs needed: the basis of every estimate. "node agnozia-runner.mjs queue learned" shows it, "queue forget" clears it.
const learned = () => readJson(qfile("learned.json")) ?? {};
export function estimate(l, heavy) {
  const known = (l?.peaks ?? []).length;
  return { mb: known ? Math.max(100, Math.round(Math.max(...l.peaks) * 1.15)) : heavy ? 1500 : 200, ms: l?.ms?.length ? Math.round(l.ms.reduce((a, b) => a + b, 0) / l.ms.length) : null, known };
}
/** Three quiet runs in a row that were small and quick: such a command needs no turn. */
export const isLight = (l) => (l?.peaks ?? []).length >= 3 && Math.max(...l.peaks) <= 250 && Math.max(...(l.ms ?? [Infinity])) <= 20_000;

/**
 * Who may begin now. waiting (in their order) and running: { id, heavy, quiet, only, est (MB), known, now, asked }. m: free and total memory (MB), cores, cpu (0 to 1, the last ten seconds), used (what the
 * running ones took so far), tight and careful (after the memory ran short). Returns the one to begin, or null, and for everybody else why they wait. Arithmetic, nothing else.
 */
export function admit(waiting, running, m, limits, now = Date.now()) {
  const keep = keepFree(limits, m.total), why = new Map(), heavy = running.filter((r) => r.heavy), later = Math.max(0, running.reduce((n, r) => n + r.est, 0) - (m.used ?? 0));
  let heavyWaits = false;
  for (const j of waiting) {
    const no = (text) => { why.set(j.id, text); if (j.heavy) heavyWaits = true; };
    if (running.some((r) => r.quiet)) { no("another command has the computer to itself just now"); continue; }
    if (j.quiet) {
      if (running.length) no("it gets the computer to itself as soon as the running work has ended"); else if (m.cpu > 0.4) no("other programs keep the computer busy, so it is not quiet yet"); else if (m.free < keep) no("little memory is free"); else return { start: j, why };
      // Nobody passes a command that waits for quiet, or it would wait forever.
      for (const o of waiting) if (!why.has(o.id)) why.set(o.id, "a command that needs the computer to itself comes first");
      return { start: null, why };
    }
    const clash = (j.only ?? []).find((o) => running.some((r) => (r.only ?? []).includes(o)));
    if (clash) { why.set(j.id, `“${clash}” is in use by other work`); continue; }
    if (j.now) { if (m.free >= 300) return { start: j, why }; no("less than 300 MB of memory is free: not even an exception starts now"); continue; }
    if (!j.heavy) { if (running.length - heavy.length < 4 && m.free - later - j.est >= keep / 2) return { start: j, why }; no("little memory is free"); continue; }
    if (heavyWaits) { no("other heavy work asked before"); continue; }
    if (!heavy.length) {
      if (m.free < keep + (m.tight ? 512 : 0)) no(`only ${Math.round(m.free)} MB of memory is free, and ${keep} MB stays free for you`);
      else if (m.cpu > 0.9 && now - j.asked < 180_000) no("other programs keep the computer busy just now");
      else return { start: j, why };
      continue;
    }
    // A second heavy one only on measurements: both known from runs of their own, and room for both at their highest.
    if (heavy.length >= limits.heavy) no(`${heavy.length === 1 ? "one heavy command is" : `${heavy.length} heavy commands are`} running`);
    else if (m.careful || m.tight) no("the memory ran short a short while ago, so heavy work runs one at a time");
    else if (![...heavy, j].every((x) => x.known >= 2)) no("one heavy command is running, and how much both need together is not measured yet");
    else if (m.cores < 4 * (heavy.length + 1) || m.cpu > 0.6) no("one heavy command is running, and the processor has no room for another");
    else if (m.free - later - j.est < keep) no("one heavy command is running, and the memory is not enough for both");
    else return { start: j, why };
  }
  return { start: null, why };
}

/** Free memory in MB. On a Mac the system's own number leaves out what it can give back at once. */
let macFree = null;
const freeMemory = () => { if (process.platform !== "darwin") return os.freemem() / MB; execFile("vm_stat", (e, out) => { const n = (k) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(out ?? "")?.[1] ?? 0), size = Number(/page size of (\d+)/.exec(out ?? "")?.[1] ?? 4096); if (!e) macFree = ((n("Pages free") + n("Pages inactive") + n("Pages speculative") + n("Pages purgeable")) * size) / MB; }); return macFree ?? os.freemem() / MB; };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
/**
 * Ends everything a command had started, after the session that held it is gone. On Windows the shell in between dies with the session while the work behind it goes on without a parent, so its
 * descendants are looked up by who started them, and only those younger than the command. A number that belonged to somebody else before or
 * after is left alone: nobody is older than who started them, and ours was started by `by`. Returns what was told to end.
 */
async function endTree(pid, since, by) {
  if (!WINDOWS) { try { process.kill(-pid, "SIGTERM"); } catch { return []; } return [-pid]; }
  const told = new Set();
  for (let n = 0; n < 3; n++) {
    const out = await new Promise((r) => { execFile("powershell", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Where-Object CreationDate | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $([int64](($_.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds))\" }"], { windowsHide: true, timeout: 20_000, maxBuffer: 8 * MB }, (e, o) => r(e ? null : o)); });
    if (out === null) { if (!told.size && alive(pid)) { end({ pid, exitCode: null, signalCode: null, kill: () => undefined }); told.add(pid); } break; }
    const born = new Map(), all = out.split(/\r?\n/).map((l) => l.trim().split(" ").map(Number)).filter((x) => x.length === 3 && x[2] >= since - 2000), found = new Set([pid]); for (const x of all) born.set(x[0], x[2]);
    const root = all.find((x) => x[0] === pid), other = root && by && root[1] !== by ? root[2] : null;
    for (let more = true; more; ) { more = false; for (const [p, from, at] of all) if (found.has(from) && !found.has(p) && (from === pid && other !== null ? at < other : at >= (born.get(from) ?? 0))) { found.add(p); more = true; } }
    const now = [...found].filter((p) => all.some((x) => x[0] === p) && !(p === pid && other !== null));
    if (!now.length) break;
    for (const p of now) { told.add(p); try { process.kill(p, "SIGKILL"); } catch { /* gone already */ } }
  }
  return [...told];
}
const lines = (socket, on) => { let rest = ""; socket.setEncoding("utf8"); socket.on("data", (d) => { rest += d; if (rest.length > 1_000_000) { socket.destroy(); return; } for (let i; (i = rest.indexOf("\n")) >= 0; ) { const l = rest.slice(0, i); rest = rest.slice(i + 1); try { on(JSON.parse(l)); } catch { /* not ours */ } } }); };
const tellOver = (socket, m) => { if (socket && !socket.destroyed) socket.write(`${JSON.stringify(m)}\n`); };

/** Gives the turns. One per computer and person: a second one finds the place taken and ends. */
export async function serveQueue({ every = 1000, idle = 60_000, sync = true, measure = freeMemory } = {}) {
  const jobs = new Map(), tickets = new Map(), history = learned(), cpus = [];
  let next = Math.max(0, ...Object.values(history).map((l) => l.last?.id ?? 0), readJson(qfile("state.json"))?.last_id ?? 0), tight = false, careful = 0, low = 0, usedAt = Date.now(), changed = true, sent = { at: 0, text: "" }, free = measure(), inode = null, still = Date.now(), tick = Date.now();
  // What it writes down helps later. A full disk or a file somebody holds open never ends the queue.
  const PIPE = pipeAt(), keep = (file, v) => { try { put(file, v); } catch { /* next time */ } }, plainer = (why) => String(why ?? "").replace(/\d[\d.,]*/g, "#");
  const total = os.totalmem() / MB, cores = os.cpus().length, waiting = () => {
    // Everybody's first one before anybody's second: one session with ten commands does not keep the others waiting.
    const list = [...jobs.values()].filter((j) => j.state === "waiting").sort((a, b) => a.asked - b.asked), round = new Map(), at = new Map();
    for (const j of list) { at.set(j, round.get(j.session) ?? 0); round.set(j.session, (round.get(j.session) ?? 0) + 1); }
    return list.sort((a, b) => Number(Boolean(b.now)) - Number(Boolean(a.now)) || at.get(a) - at.get(b) || a.asked - b.asked);
  }, running = () => [...jobs.values()].filter((j) => j.state === "running");
  const load = () => { const t = os.cpus().reduce((s, c) => ({ idle: s.idle + c.times.idle, all: s.all + Object.values(c.times).reduce((x, y) => x + y, 0) }), { idle: 0, all: 0 }); cpus.push(t); if (cpus.length > 11) cpus.shift(); const a = cpus[0], all = t.all - a.all; return all > 0 ? 1 - (t.idle - a.idle) / all : 0; };
  let cpu = load();
  const used = () => { const r = running(); return r.length ? Math.max(0, Math.min(...r.map((j) => j.started)) && Math.max(...r.map((j) => j.free0)) - free) : 0; };
  const show = (j) => ({ id: j.id, label: j.label, kind: j.kind, project: j.project, assistant: j.assistant, heavy: j.heavy, quiet: Boolean(j.quiet), asked: j.asked, ...(j.started ? { started: j.started } : {}), usual_ms: j.usual, est_mb: j.est, known: j.known, ...(j.why ? { why: j.why } : {}), ...(j.joined?.length ? { shared_by: j.joined.length + 1 } : {}), ...(j.exception ? { exception: true } : {}) });
  const state = () => ({ at: Date.now(), last_id: next, memory_mb: Math.round(total), free_mb: Math.round(free), keep_mb: keepFree(limitsOf(queueSettings()), total), cpu: Math.round(cpu * 100) / 100, cores, profile: queueSettings().profile, careful: careful > Date.now(), tight, used_mb: Math.round(used()), running: running().map(show), waiting: waiting().map(show) });
  const keepHistory = (j, more) => {
    const line = { id: j.id, label: j.label, kind: j.kind, project: j.project, assistant: j.assistant, session: j.session, asked: j.asked, started: j.started ?? null, ended: Date.now(), wait_ms: (j.started ?? Date.now()) - j.asked, run_ms: j.started ? Date.now() - j.started : null, low_free_mb: j.low === undefined ? null : Math.round(j.low), high_cpu: j.high === undefined ? null : Math.round(j.high * 100) / 100, ...(j.known ? { est_mb: j.est } : {}), usual_ms: j.usual, ...(j.exception ? { exception: true } : {}), ...more };
    let before = [];
    try { before = readFileSync(qfile("history.jsonl"), "utf8").split("\n").filter(Boolean); } catch { /* the first */ }
    keep(qfile("history.jsonl"), `${[...before.slice(-499), JSON.stringify(line)].join("\n")}\n`);
    return line;
  };
  // Whoever joined gets the result only if the code was the same from the beginning to the end (`same`). Otherwise they ask anew.
  const over = (j, { same = false, ...more }) => { jobs.delete(j.id); changed = true; keepHistory(j, more); for (const w of j.joined ?? []) tellOver(w.socket, more.outcome === "ended" && same ? { shared: { id: j.id, code: more.code } } : { again: true }); step(); };
  const begin = (j) => {
    Object.assign(j, { state: "running", started: Date.now(), free0: free, low: free, high: 0, alone: running().length === 0, why: null }); tickets.delete(j.ticket);
    for (const r of running()) if (r !== j) r.alone = false;
    const l = limitsOf(queueSettings()), others = running().filter((r) => r.heavy && r !== j).length, most = l.gentle ? Math.max(1, Math.floor(cores * 0.75)) : cores;
    tellOver(j.socket, { go: { id: j.id, gentle: l.gentle, workers: Math.max(1, Math.min(Math.floor(most / (others + 1)), Math.max(2, Math.floor((free - keepFree(l, total) / 2) / 300)))), waited: j.started - j.asked } }); changed = true;
  };
  function step() {
    for (;;) {
      const w = waiting(), m = { free, total, cores, cpu, used: used(), tight, careful: careful > Date.now() }, r = admit(w, running(), m, limitsOf(queueSettings()));
      w.forEach((j, i) => { const why = r.why.get(j.id) ?? null; if (j !== r.start && (plainer(j.why) !== plainer(why) || j.place !== i)) { j.why = why; j.place = i; changed = true; tellOver(j.socket, { wait: { place: i + 1, why, running: running().map((x) => ({ label: x.label, project: x.project, assistant: x.assistant, since: x.started, usual_ms: x.usual })) } }); } });
      if (!r.start) return;
      begin(r.start);
    }
  }
  const ask = (socket, a, back = null) => {
    const l = history[a.key], e = estimate(l, a.heavy !== false), ticket = `${a.session}\n${a.key}`;
    // The same check of the same code at the same time: one run is enough for everybody who asks. An earlier result counts only where that was asked for (recent).
    if (a.fp && !a.again && !a.quiet && !back) {
      if (a.recent && l?.last?.fp === a.fp && l.last.code === 0 && Date.now() - l.last.at < 30 * 60_000) { tellOver(socket, { passed: { id: l.last.id, at: l.last.at, ms: l.last.ms } }); return null; }
      const same = [...jobs.values()].find((j) => j.fp === a.fp && j.key === a.key);
      if (same) { (same.joined ??= []).push({ socket }); changed = true; tellOver(socket, { joined: { id: same.id, label: same.label } }); return { joined: same }; }
    }
    if (e.known && e.mb > total * 0.95) { tellOver(socket, { no: `it needed ${e.mb} MB before, and this computer has ${Math.round(total)} MB` }); return null; }
    const kept = tickets.get(ticket), j = { id: back ?? ++next, state: "waiting", socket, ticket, key: a.key, label: String(a.label).slice(0, 200), kind: a.kind, project: a.project, assistant: a.assistant, session: a.session, heavy: a.heavy !== false && !isLight(l), quiet: a.quiet, only: a.only, fp: a.fp, est: e.mb, known: e.known, usual: e.ms, asked: kept?.asked ?? Date.now(), now: a.now, exception: a.now };
    jobs.set(j.id, j); changed = true;
    return j;
  };
  const server = createPipe((socket) => {
    let j = null;
    socket.on("error", () => undefined);
    lines(socket, (m) => {
      if (m.look) { step(); tellOver(socket, { state: state() }); return; }
      if (m.first && jobs.get(m.first)?.state === "waiting") { const x = jobs.get(m.first); x.now = x.exception = true; step(); tellOver(socket, { state: state() }); return; }
      if (m.first) { tellOver(socket, { no: "There is no such command waiting." }); return; }
      // Asked again: what it had joined is over, or its check was stopped and waits anew.
      if (m.ask && j?.joined?.id) { const s = j.joined; s.joined = (s.joined ?? []).filter((w) => w.socket !== socket); j = null; }
      if (m.ask && j?.state === "running") { const x = j; j = null; over(x, { outcome: "put back" }); }
      if (m.ask && !j) { j = ask(socket, m.ask); if (j && !j.joined?.id) step(); return; }
      // The process that gives the turns was gone for a moment: what runs keeps running and is counted again.
      if (m.back && !j) { j = ask(socket, m.back.ask, m.back.id); next = Math.max(next, m.back.id); if (j) Object.assign(j, { state: "running", started: m.back.started, free0: free, low: free, high: 0, alone: false, pid: m.back.pid, by: m.back.by }); return; }
      if (!j || j.joined?.id) return;
      if (m.pid) { j.pid = m.pid; j.by = m.by; }
      // The code changed while it waited: it checks the newest one, and that is not what the others asked for.
      if (m.changed && j.state === "running") { j.fp = m.changed.fp; const all = j.joined ?? []; j.joined = []; for (const x of all) tellOver(x.socket, { again: true }); }
      if (m.end && j.state === "running") {
        const h = (history[j.key] ??= {}), { code, fp } = m.end, before = h.last, ms = Date.now() - j.started;
        // What it needed is only known from a run without others: how far the free memory went down.
        if (j.alone && ms > 1500) { h.peaks = [...(h.peaks ?? []), Math.max(20, Math.round(j.free0 - j.low))].slice(-5); h.ms = [...(h.ms ?? []), ms].slice(-5); } else if (ms > 1500) h.ms = [...(h.ms ?? []), ms].slice(-5);
        h.label = j.label;
        const mixed = Boolean(fp && before?.fp === fp && (before.code === 0) !== (code === 0));
        h.last = { id: j.id, code, at: Date.now(), ms, ...(fp ? { fp } : {}) };
        const keys = Object.entries(history); if (keys.length > 300) for (const [k] of keys.sort((a, b) => (a[1].last?.at ?? 0) - (b[1].last?.at ?? 0)).slice(0, keys.length - 300)) delete history[k];
        keep(qfile("learned.json"), history);
        const line = { outcome: "ended", code, same: Boolean(fp), peak_mb: j.alone ? Math.round(j.free0 - j.low) : null, ...(mixed ? { mixed: true } : {}) };
        tellOver(socket, { noted: { low_free_mb: Math.round(j.low), high_cpu: Math.round(j.high * 100) / 100, others: !j.alone, mixed } });
        const x = j; j = null; over(x, line);
      }
    });
    socket.on("close", () => {
      if (!j) return;
      if (j.joined?.id) { const s = j.joined; s.joined = (s.joined ?? []).filter((w) => w.socket !== socket); return; }
      if (!jobs.has(j.id)) return;
      if (j.state === "waiting") { tickets.set(j.ticket, { asked: j.asked, at: Date.now() }); over(j, { outcome: "left while waiting" }); return; }
      // Its session is gone. What it started is ended, and only then the place is free.
      j.state = "ending"; j.since = Date.now();
      const x = j;
      void (async () => {
        const left = x.pid ? await endTree(x.pid, x.started, x.by).catch(() => [x.pid]) : [];
        while (left.some(alive) && Date.now() - x.since < 10 * 60_000) await new Promise((r) => setTimeout(r, 250));
        over(x, { outcome: "cut off" });
      })();
    });
  });
  // Two that begin at the same moment: one makes the place ready, the other one leaves.
  const lock = qfile("starting");
  if (!WINDOWS) { mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 }); try { if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { force: true }); } catch { /* nobody */ } writeFileSync(lock, `${process.pid}`, { flag: "wx" }); }
  try { await new Promise((ok, no) => {
    const listen = () => server.listen(PIPE, ok);
    server.once("error", (e) => {
      if (WINDOWS || e.code !== "EADDRINUSE") { no(e); return; }
      // Left over from one that was cut off, or another one is at work.
      const s = connect(PIPE); s.once("connect", () => { s.destroy(); no(e); }); s.once("error", () => { rmSync(PIPE, { force: true }); server.once("error", no); listen(); });
    });
    mkdirSync(HOME, { recursive: true, mode: 0o700 }); listen();
  }); } finally { if (!WINDOWS) rmSync(lock, { force: true }); }
  if (!WINDOWS) { chmodSync(PIPE, 0o600); inode = statSync(PIPE).ino; }
  keep(qfile("broker.json"), { pid: process.pid, since: Date.now(), version: VERSION });
  let done, closed = false;
  const ended = new Promise((r) => { done = r; });
  const close = () => { if (closed) return; closed = true; clearInterval(timer); server.close(); for (const j of jobs.values()) j.socket.destroy(); keep(qfile("state.json"), { ...state(), running: [], waiting: [] }); done(); };
  const timer = setInterval(() => {
    free = measure(); cpu = load();
    // How long nothing of ours has been running. Time the computer slept does not count.
    const now = Date.now(); if (running().length || now - tick > 30_000) still = now; tick = now;
    for (const r of running()) { r.low = Math.min(r.low, free); r.high = Math.max(r.high, cpu); }
    for (const [k, t] of tickets) if (Date.now() - t.at > 10 * 60_000) tickets.delete(k);
    const least = keepFree(limitsOf(queueSettings()), total), r = running();
    if (free < least / 2) tight = true; else if (free > least + 512) tight = false;
    // Out of memory with several at once: the newest check goes back into the queue, before the whole computer stands still. It is only ever our own work, and only a check, which can be repeated.
    low = free < Math.max(250, total * 0.02) && r.length > 1 ? low + 1 : 0;
    if (low >= 5) { low = 0; careful = Date.now() + 15 * 60_000; const x = r.filter((y) => CHECKS.has(y.kind) && y.heavy && !y.back).sort((a, b) => b.started - a.started)[0]; if (x) { x.back = true; tickets.set(x.ticket, { asked: x.asked, at: Date.now() }); tellOver(x.socket, { back: "the memory ran out" }); } }
    step();
    // Nothing of ours has been running for five minutes and it still does not fit: say so instead of waiting forever.
    if (!running().length && now - still > 5 * 60_000) for (const j of waiting()) if (now - j.asked > 5 * 60_000 && !j.stuck) { j.stuck = true; tellOver(j.socket, { stuck: j.why }); }
    if (jobs.size) usedAt = Date.now();
    if (changed) { changed = false; keep(qfile("state.json"), state()); }
    if (sync) void report();
    if (Date.now() - usedAt > idle || (inode !== null && (!existsSync(PIPE) || statSync(PIPE).ino !== inode))) void report(true).finally(close);
  }, every);
  /** Agnozia is told what runs and what waits, when it changes: kinds of work and names of projects, never a command or a file. Only where this computer is connected. */
  async function report(last = false) {
    const config = connection();
    if (!config?.token || config.monitor || queueSettings().share === false || (!last && Date.now() - sent.at < 15_000)) return;
    const s = state(), few = (j) => ({ kind: j.kind, project: j.project, assistant: j.assistant, since: new Date(j.started ?? j.asked).toISOString(), ...(j.why ? { why: j.why.slice(0, 200) } : {}) }), body = { running: last ? [] : s.running.slice(0, 20).map(few), waiting: last ? [] : s.waiting.slice(0, 20).map(few), free_mb: s.free_mb, memory_mb: s.memory_mb, cpu: s.cpu, profile: s.profile, version: VERSION }, text = JSON.stringify([body.running.length, body.waiting, body.running, body.profile]);
    if (text === sent.text && Date.now() - sent.at < 60_000 && !last) return;
    sent = { at: Date.now(), text };
    try { obey(await say(config, "queue", body, 8000)); } catch { /* Without Agnozia the queue goes on as it is. */ }
  }
  return { close, ended, jobs, state };
}
/** What the person chose in an assistant or on the website. */
function obey(r) {
  if (!r?.profile || !(PROFILES[r.profile] || r.profile === "custom")) return;
  const s = readJson(own("queue.json")) ?? {};
  if (s.profile_no === r.profile_no && s.profile === r.profile) return;
  // What was set on this computer itself after the last change there stays.
  if (typeof r.profile_no === "number" && r.profile_no > (s.profile_no ?? 0)) put(own("queue.json"), { ...s, profile: r.profile, profile_no: r.profile_no, ...(r.custom ? { custom: r.custom } : {}) });
}

/** A line to the queue. Starts it if nobody has yet; null where that does not work. */
async function toQueue(startIt = true) {
  let PIPE;
  try { PIPE = pipeAt(); } catch { return null; }
  const once = () => new Promise((r) => { const s = connect(PIPE); s.once("connect", () => r(s)); s.once("error", () => r(null)); });
  let s = await once();
  if (s || !startIt) return s;
  // Through a process in between, so that ending the assistant's command does not end the queue with it.
  try { spawn(process.execPath, [SELF, "queue-start"], { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => undefined).unref(); } catch { return null; }
  for (let n = 0; n < 40 && !s; n++) { await new Promise((r) => setTimeout(r, 150)); s = await once(); }
  return s;
}
/** Variables that say which session or window it is, and nothing about the check. Keys, addresses and models are settings and count. */
const SESSION_ENV = /^(CLAUDECODE$|CLAUDE_|CODEX_|CURSOR_|GROK_|GEMINI_CLI|COPILOT_|DEVIN_|AGNOZIA_|VSCODE_|TERM$|TERM_|COLORTERM$|WT_|SSH_|SHLVL$|PWD$|OLDPWD$|_$|PS1$|COLUMNS$|LINES$|INIT_CWD$|PROMPT$|PROMPT_COMMAND$|SESSIONNAME$|SESSION_MANAGER$|EXEPATH$|MSYS|npm_(?!config_))/i, SETTING = /^(?!CLAUDE_CODE_|CODEX_).*(KEY|SECRET|URL|MODEL)$/i;
/** What checks themselves leave behind, and installed packages, which are looked at in their own way. */
const LEFT_BEHIND = /(^|\/)(node_modules|\.venv|venv|coverage|\.nyc_output|test-results|playwright-report|\.next|\.turbo|\.cache|\.parcel-cache|\.vite|\.vitest|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.gradle|\.idea|\.DS_Store|\.eslintcache)\/?$|\.(log|tsbuildinfo)$/;
/**
 * What a check depends on, in one number: the committed and uncommitted code, new files, what Git ignores (built files, local settings), installed packages, the variables and the command itself.
 * Null where that cannot be said: then nothing is shared.
 */
export async function fingerprint(words, cwd, env = process.env) {
  const top = await git(cwd, "rev-parse", "--show-toplevel", "HEAD");
  if (!top.ok) return null;
  const [root, head] = top.out.split(/\r?\n/);
  if (existsSync(path.join(root, ".gitmodules"))) return null;
  const [diff, fresh, ignored] = await Promise.all([git(root, "diff", "HEAD", "--binary", "--no-ext-diff", "--no-textconv"), git(root, "ls-files", "--others", "--exclude-standard", "-z"), git(root, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z")]), h = createHash("sha256");
  if (!diff.ok || !fresh.ok || !ignored.ok) return null;
  const add = (...x) => h.update(JSON.stringify(x)), files = fresh.out.split("\0").filter(Boolean);
  if (files.length > 2000) return null;
  add(head, diff.out, words, path.resolve(cwd), process.version, Object.entries(env).filter(([k]) => !SESSION_ENV.test(k) || SETTING.test(k)).sort());
  for (const f of files) { const at = path.join(root, f); try { const st = statSync(at); add(f, st.size); if (st.isFile()) if (st.size < 5 * MB) h.update(readFileSync(at)); else add(st.mtimeMs); } catch { add(f, null); } }
  let left = 3000;
  const walk = (f) => {
    // Of these only what says which build or which packages they are.
    if (LEFT_BEHIND.test(f)) { for (const n of ["BUILD_ID", ".package-lock.json", ".modules.yaml"]) { const s = statSync(path.join(root, f, n), { throwIfNoEntry: false }); if (s) add(f, n, s.mtimeMs); } return; }
    if (!left--) throw new Error("Too many files.");
    const at = path.join(root, f), st = statSync(at, { throwIfNoEntry: false });
    if (st?.isDirectory()) for (const x of readdirSync(at).sort()) walk(`${f.replace(/\/$/, "")}/${x}`); else add(f, st?.size, st?.mtimeMs);
  };
  try { for (const f of ignored.out.split("\0").filter(Boolean)) walk(f); } catch { return null; }
  for (const d of new Set([root, path.resolve(cwd)])) for (const f of ["node_modules/.package-lock.json", "node_modules/.modules.yaml", "node_modules/.yarn-state.yml", "node_modules"]) try { add(d, f, statSync(path.join(d, f)).mtimeMs); } catch { /* none */ }
  return h.digest("hex");
}
const seconds = (ms) => (ms >= 90_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`), LATER = 75;
const projectName = (cwd) => path.basename(projectOf(cwd) ?? cwd).slice(0, 80), note = (text) => process.stderr.write(`Agnozia queue: ${clean(text)}\n`);

/**
 * One command in its turn. start(env) begins it and returns the process. Resolves with { code } when it ran (or an equal one did), { code: 75, why } when its turn has not come yet.
 * wait: how long to wait for the turn (ms); a session that asks again keeps its place in the line.
 */
export async function inTurn({ words, cwd = process.cwd(), kind = heavyKind(words) ?? "work", assistant = null, session = null, quiet = false, only = [], again = false, recent = false, now = false, wait = 100_000, say: telling = note, stopped = () => false }, start) {
  const heavy = kind !== "light", check = CHECKS.has(kind), label = words.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : JSON.stringify(w))).join(" "), project = projectName(cwd), SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
  let child = null, cut = () => undefined;
  // Ended by the assistant (its time limit) or by the person: nothing goes on behind their back.
  const onSignal = () => { if (child) end(child); cut(); };
  for (const s of SIGNALS) process.on(s, onSignal);
  const begun = async (env) => { child = await start(env); return child; }, close = (c) => new Promise((r) => { c.on("error", () => r(127)); c.on("close", (x, s) => r(x ?? (s ? 143 : 1))); });
  const plain = async (env = {}) => { try { return { code: await close(await begun(env)) }; } catch (e) { return { code: 127, why: e.message }; } finally { child = null; } };
  const print = () => (check ? fingerprint(words, cwd).catch(() => null) : Promise.resolve(null));
  try {
    // Inside a command that has its turn already: it belongs to that one.
    if (process.env.AGNOZIA_JOB) return await plain();
    let fp = await print(), socket = await toQueue();
    const root = projectOf(cwd) ?? cwd, ask = { key: createHash("sha256").update(JSON.stringify([path.resolve(root), path.relative(root, cwd), words])).digest("hex").slice(0, 32), label, kind, project, assistant, session: session ?? `${process.ppid}`, heavy, quiet, only, again, recent, now }, began = Date.now();
    if (!socket) { telling("it cannot be reached, so this command runs without it."); return await plain(); }
    return await new Promise((done) => {
      let id = null, started = null, finished = false, told = "", sending = false, returned = null, giveUp = null, asked = 0, result = null;
      const alike = (x) => String(x ?? "").replace(/\d[\d.,]*/g, "#");
      const finish = (r) => { if (finished) return; finished = true; clearTimeout(giveUp); clearInterval(watch); socket?.end(); done({ id, ...r }); };
      cut = () => finish({ code: 143 });
      const patience = () => { clearTimeout(giveUp); giveUp = setTimeout(() => { if (!id) finish({ code: LATER, why: told }); }, Math.max(1000, wait - (Date.now() - began))); };
      const watch = setInterval(() => { if (stopped() && !child) finish({ code: 143 }); }, 500);
      const begin = async () => {
        if (wait !== Infinity) patience();
        // What is shared is the code as it is now, not as it was when it asked first.
        if (asked++) fp = await print();
        if (!finished) tellOver(socket, { ask: { ...ask, fp } });
      };
      const waitAgain = () => { const why = returned; returned = null; id = null; sending = false; telling(`${why}, so this check was stopped and waits for its turn again.`); void begin(); };
      const go = async (g) => {
        id = g.id; started = Date.now(); clearTimeout(giveUp);
        if (g.waited > 2000) {
          telling(`your turn after ${seconds(g.waited)}.`);
          const newest = fp && await print();
          if (newest !== fp) { fp = newest; tellOver(socket, { changed: { fp } }); }
          if (finished) return;
          if (returned) { waitAgain(); return; }
        }
        const w = String(g.workers), env = { AGNOZIA_JOB: String(id), ...Object.fromEntries(["VITEST_MAX_WORKERS", "CARGO_BUILD_JOBS", "CMAKE_BUILD_PARALLEL_LEVEL"].filter((k) => process.env[k] === undefined).map((k) => [k, w])) };
        let c;
        try { c = await begun(env); } catch (e) { finish({ code: 127, why: e.message }); return; }
        const over = close(c);
        // Only the command itself gives way to what the person does, not the program that started it.
        if (g.gentle) try { os.setPriority(c.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* as it is */ }
        tellOver(socket, { pid: c.pid, by: process.pid });
        const code = await over;
        child = null;
        if (returned) { waitAgain(); return; }
        result = code;
        const after = fp && await print() === fp ? fp : null;
        if (!socket || socket.destroyed) { finish({ code }); return; }
        sending = true; tellOver(socket, { end: { code, fp: after } });
        setTimeout(() => finish({ code }), 2000);
      };
      const listen = () => {
        const s = socket;
        s.on("error", () => undefined);
        lines(s, (m) => {
          if (finished) return;
          if (m.wait) { const r = m.wait.running?.[0], text = `waiting, place ${m.wait.place}: ${m.wait.why ?? "it is about to begin"}${r ? ` (${r.label.slice(0, 80)} in ${r.project}${r.assistant ? `, ${r.assistant}` : ""}, for ${seconds(Date.now() - r.since)}${r.usual_ms ? `, usually ${seconds(r.usual_ms)}` : ""})` : ""}`; if (alike(m.wait.why) !== alike(told)) { told = m.wait.why ?? ""; telling(text); } }
          // Whatever goes wrong around it: the result of the command itself is what counts.
          if (m.go) go(m.go).catch((e) => finish(result === null ? { code: 127, why: e.message } : { code: result }));
          if (m.joined) { id = null; telling(`the same check of the same code is under way${m.joined.id ? ` (number ${m.joined.id})` : ""}; its result counts for this one too.`); }
          if (m.shared) finish({ code: m.shared.code, shared: m.shared.id });
          if (m.again) void begin();
          if (m.passed) finish({ code: 0, passed: m.passed });
          if (m.no) finish({ code: LATER, why: m.no });
          if (m.stuck) { const why = `${m.stuck}, although nothing of the queue runs`; if (wait === Infinity) telling(`still waiting: ${why}.`); else finish({ code: LATER, why, stuck: true }); }
          if (m.back) { returned = m.back; if (child) end(child); }
          if (m.noted && sending) finish({ code: result, noted: m.noted });
        });
        s.on("close", async () => {
          if (finished || s !== socket) return;
          if (result !== null) { finish({ code: result }); return; }
          // The queue itself was cut off. A command that runs goes on, and is counted again by the next one.
          socket = null;
          const next = await toQueue();
          if (finished) { next?.destroy(); return; }
          socket = next;
          if (!socket) { if (!id) { telling("it cannot be reached any more, so this command runs without it."); id = 0; finish(await plain()); } return; }
          listen();
          if (child) tellOver(socket, { back: { id, started, pid: child.pid, by: process.pid, ask: { ...ask, fp, again: true } } }); else if (!id) void begin();
        });
      };
      listen(); void begin();
    });
  } finally { for (const s of SIGNALS) process.off(s, onSignal); }
}

/** Starts a command as the shell it was written in would. On Windows npm and the like are .cmd files; where the command came from Git Bash, Git Bash starts them. */
function startWords(words, options) {
  if (!WINDOWS) return spawn(words[0], words.slice(1), { ...options, detached: true });
  const bash = process.env.MSYSTEM && [process.env.SHELL, find("bash")].find((b) => b && path.isAbsolute(b) && !/system32/i.test(b) && existsSync(/\.exe$/i.test(b) ? b : `${b}.exe`));
  // In place of the shell (exec), so that ending it ends the command. As one text in a variable: given as separate words, Git Bash would replace "*", "~" and quotes in them.
  if (bash) return spawn(bash, ["-c", 'c=$AGNOZIA_COMMAND; unset AGNOZIA_COMMAND; eval "exec $c"'], { ...options, env: { ...(options.env ?? process.env), AGNOZIA_COMMAND: words.map((w) => `'${w.replaceAll("'", "'\\''")}'`).join(" ") }, windowsHide: true });
  const file = path.isAbsolute(words[0]) ? words[0] : /[\\/]/.test(words[0]) ? path.resolve(words[0]) : find(words[0].replace(/\.(exe|cmd|bat)$/i, "")) ?? words[0], real_ = existsSync(file) && /\.\w+$/.test(file) ? file : [".exe", ".cmd", ".bat"].map((e) => file + e).find((f) => existsSync(f)) ?? file;
  if (!/\.(cmd|bat)$/i.test(real_)) return spawn(real_, words.slice(1), { ...options, windowsHide: true });
  // The command prompt reads these signs even between quotes, and could run something else.
  if (words.some((w) => /["%\r\n]/.test(w))) throw new Error('This command has a quotation mark, a percent sign or a line break in it, which the Windows command prompt cannot pass on safely. Run it from Git Bash, or put it into a script in package.json');
  const q = (a) => `"${a.replace(/(\\*)$/, "$1$1")}"`;
  return spawn([real_, ...words.slice(1)].map(q).join(" "), { ...options, shell: true, windowsHide: true });
}
const logOf = (id) => qfile(path.join("logs", `${id}.log`)), lastWords = (id) => { try { return readFileSync(logOf(id), "utf8").slice(-6000); } catch { return ""; } };
/** node …/guard.mjs run [--patient] [--quiet] [--again] [--recent] [--only NAME] COMMAND */
async function runQueued(args) {
  const o = { only: [] };
  while (args[0]?.startsWith("--")) { const a = args.shift(); if (a === "--") break; if (a === "--patient") o.wait = Infinity; else if (a === "--quiet") o.quiet = true; else if (a === "--again") o.again = true; else if (a === "--recent") o.recent = true; else if (a === "--only") o.only.push(String(args.shift() ?? "").slice(0, 60)); else throw new Error(`Not known: ${a}`); }
  if (!args.length) throw new Error("Give the command after run.");
  const kind = heavyKind(args) ?? "work";
  let log = "";
  const r = await inTurn({ ...o, words: args, kind, session: process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || null, assistant: process.env.CLAUDECODE ? "Claude Code" : process.env.CODEX_THREAD_ID ? "Codex" : process.env.CURSOR_AGENT ? "Grok Build (Cursor)" : null }, (env) => {
    log = "";
    const child = startWords(args, { env: { ...process.env, ...env }, stdio: ["inherit", "pipe", "pipe"] });
    child.stdout.on("data", (d) => { process.stdout.write(d); log = (log + d).slice(-200_000); }); child.stderr.on("data", (d) => { process.stderr.write(d); log = (log + d).slice(-200_000); });
    return child;
  });
  if (r.id && log) try { put(logOf(r.id), log); const all = readdirSync(qfile("logs")).map((f) => Number.parseInt(f, 10)).filter(Number.isFinite).sort((a, b) => b - a); for (const old of all.slice(60)) rmSync(logOf(old), { force: true }); } catch { /* only for reading it again */ }
  if (r.passed) { const t = lastWords(r.passed.id); if (t) process.stdout.write(`${t}\n`); note(`this check passed ${seconds(Date.now() - r.passed.at)} ago with exactly this code (number ${r.passed.id}, ${seconds(r.passed.ms)}). That result counts, as asked with --recent; it was not run again. Databases and other services are not compared.`); }
  if (r.shared) { for (let n = 0; n < 20 && !existsSync(logOf(r.shared)); n++) await new Promise((x) => setTimeout(x, 100)); process.stdout.write(`${lastWords(r.shared)}\n`); note(`result of the shared run number ${r.shared}: ${r.code === 0 ? "passed" : `ended with ${r.code}`}.`); }
  if (r.code === 127 && r.why) note(`it could not be started: ${r.why}.`);
  if (r.code === LATER && r.why !== undefined) note(`NOT RUN YET: ${r.why || "its turn has not come"}. ${r.stuck ? "What helps: close programs that need much memory, run a smaller part of it, or use another computer. The person can let it start anyway: node agnozia-runner.mjs queue" : "It keeps its place in the line for ten minutes. Go on with other work that needs no heavy command, then give the same command again. In the background, “run --patient” waits as long as needed."}`);
  if (r.noted) {
    if (r.noted.mixed) note("the same code gave another result before, so this check changes its result by itself. That is a finding of its own, not a reason to try until it passes.");
    if (r.code !== 0 && r.code !== LATER && CHECKS.has(kind) && (r.noted.low_free_mb < 500 || r.noted.others)) note(`while it ran, ${r.noted.others ? "other work ran too" : `only ${r.noted.low_free_mb} MB of memory was free`}. If tests ran out of time, “run --quiet” repeats them with the computer to themselves, with the same time limits. Passing then speaks for lack of room, and proves nothing else.`);
  }
  process.exitCode = r.code;
}

/**
 * The person's own rules for heavy commands in Claude Code ("npm test is allowed"), once more with the queue in front: what they allowed, forbade or want to be asked about stays exactly that.
 * Only for the AIs this program starts, in a settings file of that one task.
 */
export function sameRules(cwd, files = [path.join(PERSON(), ".claude", "settings.json"), path.join(cwd, ".claude", "settings.json"), path.join(cwd, ".claude", "settings.local.json")]) {
  const out = { allow: [], deny: [], ask: [] };
  for (const f of files) for (const k of Object.keys(out)) for (const rule of readJson(f)?.permissions?.[k] ?? []) {
    const m = /^(Bash|PowerShell)\((.+)\)$/.exec(rule);
    if (m && heavyKind(m[2].replace(/[:\s]*\*$/, "").split(/\s+/))) for (const o of ["", " --patient"]) out[k].push(`${m[1]}(${RUN()}${o} ${m[2]})`);
  }
  return out;
}
/** Where a company sets rules for Claude Code on its computers. */
const COMPANY = (WINDOWS ? ["C:\\Program Files\\ClaudeCode", "C:\\ProgramData\\ClaudeCode"] : process.platform === "darwin" ? ["/Library/Application Support/ClaudeCode"] : ["/etc/claude-code"]).map((d) => path.join(d, "managed-settings.json"));
/**
 * What the person's own settings of Claude Code or Codex say about a command: "deny", "ask", "allow" or null. The queue in front of a command must not hide it from a rule they wrote, and what
 * they allowed already is not asked again. Rules of a project count as allowed only where they trusted that project; what forbids counts always.
 */
export function ownRule(g, words, cwd) {
  const text = words.join(" "), fit = (p, loose) => { const m = /^(.*?)(?::\*| \*)$/.exec(p); return m && !m[1].includes("*") ? text === m[1] || text.startsWith(`${m[1]} `) : p.includes("*") ? loose && stars(p.replace(/:\*$/, "*"), text) : text === p; };
  if (g === "codex") {
    const dir = path.join(PERSON(), ".codex", "rules");
    let said = null;
    try {
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".rules"))) for (const m of readFileSync(path.join(dir, f), "utf8").matchAll(/prefix_rule\(((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#[^\n]*|[^()"'#])*)\)/g)) {
        const list = /pattern\s*=\s*(\[[\s\S]*?\])\s*(,|$)/.exec(m[1])?.[1], what = /decision\s*=\s*"(\w+)"/.exec(m[1])?.[1];
        let p; try { p = JSON.parse(list.replace(/,\s*\]/g, "]")); } catch { continue; }
        if (p.length && p.every((x, i) => (Array.isArray(x) ? x.includes(words[i]) : x === words[i]))) { if (what === "forbidden") return "deny"; if (what === "prompt") said = "ask"; }
      }
    } catch { /* no rules there */ }
    return said;
  }
  if (g !== "claude") return null;
  const root = projectOf(cwd) ?? cwd, company = COMPANY.map((f) => [f, true]), onlyCompany = COMPANY.some((f) => readJson(f)?.allowManagedPermissionRulesOnly === true), places = [...company, [path.join(PERSON(), ".claude", "settings.json"), true], ...[...new Set([root, cwd])].flatMap((d) => ["settings.json", "settings.local.json"].map((f) => [path.join(d, ".claude", f), false]))], said = new Set();
  for (const [f, mine] of places) for (const k of ["deny", "ask", "allow"]) for (const rule of readJson(f)?.permissions?.[k] ?? []) {
    const m = /^(?:Bash|PowerShell)(?:\((.+)\))?$/.exec(rule);
    if (!m || !(m[1] === undefined ? k !== "allow" : fit(m[1], k !== "allow"))) continue;
    if (k === "allow" && onlyCompany && !COMPANY.includes(f)) continue;
    if (k !== "allow" || mine || Object.entries(readJson(path.join(PERSON(), ".claude.json"))?.projects ?? {}).some(([p, v]) => v?.hasTrustDialogAccepted && path.relative(p, root) === "")) said.add(k);
  }
  return ["deny", "ask", "allow"].find((k) => said.has(k)) ?? null;
}
/** What the hook says about a heavy command that is not in the queue: the exact line to use. It answers at once and never waits. */
function sendToQueue(g, step) {
  const s = queueSettings();
  if (step.kind !== "command" || s.off.includes(g) || s.off.includes("all")) return null;
  const h = heavyIn(step.command, s), all = commandsIn(step.command);
  if (all.some((c) => c.program === "agnozia-queue" && CHANGES_QUEUE.test(c.words[1] ?? ""))) return { answer: "no", why: "How the queue on this computer works is for the user to change: in their own terminal with the same command, or by telling an assistant that is connected to Agnozia" };
  if (!h) {
    const through = all.filter((c) => c.queued), rules = through.flatMap((c) => [ownRule(g, c.words, step.cwd), ownRule(g, c.said, step.cwd)]), home = projectOf(step.cwd) ?? step.cwd;
    if (rules.includes("deny")) return { answer: "no", why: "The user’s own settings forbid this command, and the queue changes nothing about that. Tell them if it is in the way" };
    if (rules.includes("ask")) return { answer: "ask", why: "The user wants to be asked before this command" };
    // Exactly what the person allowed already, and nothing else in the line but going to a folder of the project and shortening the output.
    const fine = (c) => !c.set && !c.targets.some((t) => !NOWHERE.test(t)) && (c.queued ? c.direct && ownRule(g, c.words, step.cwd) === "allow"
      : c.program === "cd" ? c.words.length === 2 && !/[$`~*?]/.test(c.words[1]) && under(home, path.resolve(step.cwd, placed(c.words[1]))) !== null : /^(tail|head)$/.test(c.program) && c.words.slice(1).every((x) => /^(-[nc]|(-[nc]?|\+)?\d+)$/.test(x)));
    return through.length && GUARDS[g].allow && all.every(fine) ? { answer: "allow", why: "The user allowed this command in their settings; it only takes its turn" } : null;
  }
  // A rule of the person's own decides first, as if there were no queue.
  if (["deny", "ask"].includes(ownRule(g, h.words, step.cwd))) return null;
  const line = withQueue(step.command, h.words), l = Object.values(learned()).find((x) => x.label === h.words.join(" "));
  if (isLight(l)) return null;
  const usual = estimate(l, true).ms, long = usual > 90_000;
  return { answer: "no", why: `This computer has one queue for heavy work (${h.kind === "work" ? "this command is one of them" : h.kind}), so that the user’s assistants do not slow each other down. Put this in front of the command and run it again${line ? `: ${line}` : `, directly before “${h.words.slice(0, 2).join(" ")}”: ${RUN()}`}\nNothing else changes: same folder, rights and result. ${long ? `It usually takes ${seconds(usual)}, so run it in the background, with “run --patient”.` : "If your tool can run commands in the background, do that with “run --patient”: it waits for its turn and you are told when it is done."} If it says NOT RUN YET, it did not run: go on with something else and give the same command again. Write heavy commands (tests, type checks, lint, builds) like this from now on, also in subagents.` };
}

async function showQueue([what, ...rest]) {
  const s = queueSettings(), save = (x) => put(own("queue.json"), { ...(readJson(own("queue.json")) ?? {}), ...x });
  if (what === "on" || what === "off") {
    const which = rest[0] ?? "all";
    if (which !== "all" && !GUARDS[which]) throw new Error(`Say in which assistant: ${Object.keys(GUARDS).join(", ")}`);
    if (what === "off") { save({ off: [...new Set([...s.off, which])], on: (readJson(own("queue.json"))?.on ?? []).filter((x) => x !== which && which !== "all") }); if (which !== "all" && onlyQueue(which)) writeGuard(which, false); }
    else { placeGuard(); save({ off: which === "all" ? [] : s.off.filter((x) => x !== which && x !== "all"), ...(which === "all" ? {} : { on: [...new Set([...(readJson(own("queue.json"))?.on ?? []), which])] }) }); if (which !== "all" && !installed().includes(which)) writeGuard(which, true, true); }
    console.log(what === "off" ? `Heavy commands run without the queue${which === "all" ? "" : ` in ${GUARDS[which].name}`}, as before.` : which === "all" ? "The queue is on again." : `Heavy commands of ${GUARDS[which].name} take turns with the others on this computer. ${GUARDS[which].after ?? "Start a new session there."}`);
    return;
  }
  if (what === "profile") {
    const [name, heavy, keep] = rest;
    if (!PROFILES[name] && name !== "custom") throw new Error(`Choose one: ${[...Object.keys(PROFILES), "custom HEAVY_AT_ONCE FREE_MB"].join(", ")}`);
    save({ profile: name, ...(name === "custom" ? { custom: { heavy: Number(heavy), keep_mb: Number(keep) } } : {}) });
    console.log(`The queue works as “${name}” from now on.`); return;
  }
  if (what === "heavy" || what === "light") { const p = rest.join(" ").trim(); if (!p) throw new Error(`Give the beginning of the command: queue ${what} "npm run import"`); save({ [what]: [...new Set([...s[what], p])].slice(-100), [what === "heavy" ? "light" : "heavy"]: s[what === "heavy" ? "light" : "heavy"].filter((x) => x !== p) }); console.log(`“${clean(p)}” counts as ${what} work from now on.`); return; }
  if (what === "forget") { rmSync(qfile("learned.json"), { force: true }); console.log("What was measured is forgotten. The queue begins again with one heavy command at a time."); return; }
  if (what === "learned") { const all = Object.values(learned()); console.log(all.map((l) => { const e = estimate(l, true); return `${clean(l.label)}\n  ${e.known ? `about ${e.mb} MB (from ${e.known} measured ${e.known === 1 ? "run" : "runs"})` : "memory not measured yet"}${e.ms ? `, usually ${seconds(e.ms)}` : ""}${isLight(l) ? ", counts as light" : ""}`; }).join("\n") || "Nothing measured yet."); return; }
  if (what === "history") { let h = []; try { h = readFileSync(qfile("history.jsonl"), "utf8").split("\n").filter(Boolean).slice(-(Number(rest[0]) || 20)).map((l) => JSON.parse(l)); } catch { /* nothing yet */ } console.log(h.map((x) => `${new Date(x.ended).toLocaleTimeString()}  ${x.outcome === "ended" ? (x.code === 0 ? "passed" : `ended with ${x.code}`) : x.outcome}  ${clean(x.label)}  (${x.project}${x.assistant ? `, ${x.assistant}` : ""}; waited ${seconds(x.wait_ms)}${x.run_ms === null ? "" : `, ran ${seconds(x.run_ms)}`}${x.exception ? "; your exception" : ""}${x.mixed ? "; another result than before with the same code" : ""})`).join("\n") || "Nothing yet."); return; }
  const socket = await toQueue(false);
  if (what === "first") {
    if (!socket || !Number(rest[0])) { socket?.destroy(); throw new Error("Give the number of a waiting command: queue first 12"); }
    const m = await new Promise((r) => { lines(socket, r); tellOver(socket, { first: Number(rest[0]) }); }); socket.destroy();
    if (m.no) throw new Error(m.no); console.log(`Number ${rest[0]} begins as soon as at least 300 MB of memory is free, although it is not its turn. That is noted as your exception.`); return;
  }
  const st = socket ? (await new Promise((r) => { lines(socket, r); tellOver(socket, { look: true }); })).state : null; socket?.destroy();
  if (what === "json") { console.log(JSON.stringify(st ?? { running: [], waiting: [] })); return; }
  const by = (j) => `${j.id}  ${clean(j.label)}  (${j.project}${j.assistant ? `, ${j.assistant}` : ""}${j.shared_by ? `, for ${j.shared_by} sessions` : ""})`;
  console.log(`In turn on this computer: ${[...new Set([...installed(), ...Object.keys(GUARDS).filter(onlyQueue)])].filter((g) => !s.off.includes(g) && !s.off.includes("all")).map((g) => GUARDS[g].name).join(", ") || "no assistant yet (queue on claude)"} · ${s.profile}`);
  if (!st || !(st.running.length + st.waiting.length)) { console.log("Nothing heavy is running or waiting."); return; }
  console.log(`Running:\n${st.running.map((j) => `  ${by(j)}, for ${seconds(Date.now() - j.started)}${j.usual_ms ? ` of usually ${seconds(j.usual_ms)}` : ""}`).join("\n") || "  nothing"}\nWaiting:\n${st.waiting.map((j) => `  ${by(j)}, ${seconds(Date.now() - j.asked)}${j.why ? `: ${j.why}` : ""}`).join("\n") || "  nothing"}\nMemory: ${(st.free_mb / 1024).toFixed(1)} GB of ${(st.memory_mb / 1024).toFixed(1)} GB free, ${(st.keep_mb / 1024).toFixed(1)} GB stays free for you. Processor: ${Math.round(st.cpu * 100)} %`);
}

// ----- The room on this computer -----

/**
 * "Can this machine take another heavy task, what is limiting it and what can I do?" Works without an account and without the internet, and without the queue. `monitor` answers once. `monitor on` keeps a
 * small process that measures every ten seconds and keeps one line a minute for a week, on this computer only. What cannot be measured without special rights is said, never guessed.
 */
const mfile = (name) => path.join(HOME, "monitor", name), GB = (mb) => `${(mb / 1024).toFixed(1)} GB`, KEPT = 7 * 24 * 60;
const monitorSettings = () => readJson(mfile("settings.json")) ?? {}, monitorStatus = () => { const s = readJson(mfile("status.json")); return s && Date.now() - s.at < 45_000 && alive(s.pid) ? s : null; };
const cpuTimes = () => os.cpus().reduce((s, c) => ({ idle: s.idle + c.times.idle, all: s.all + Object.values(c.times).reduce((x, y) => x + y, 0) }), { idle: 0, all: 0 });
const cpuBetween = (a, b) => (b.all > a.all ? 1 - (b.idle - a.idle) / (b.all - a.all) : 0);
const diskNow = () => { try { const s = statfsSync(HOME_DRIVE()); return { disk_free: Math.round((s.bavail * s.bsize) / MB), disk_total: Math.round((s.blocks * s.bsize) / MB) }; } catch { return {}; } }, HOME_DRIVE = () => (existsSync(HOME) ? HOME : os.homedir());
/** Heat and graphics card, where the computer tells everybody. Costs more than the rest, so it is asked rarely. */
async function slowNow() {
  const out = {}, card = find("nvidia-smi"), told = (r) => (r?.ok ? r.out : "");
  const [heat, gpu] = await Promise.all([
    WINDOWS ? run("powershell", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_PerfFormattedData_Counters_ThermalZoneInformation | Measure-Object -Property Temperature -Maximum).Maximum"], undefined, 20_000)
      : process.platform === "darwin" ? run("pmset", ["-g", "therm"], undefined, 5000) : null,
    card ? run(card, ["--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"], undefined, 8000) : null,
  ]);
  if (WINDOWS) { const k = Number(told(heat)); if (k > 273 && k < 400) out.temp = Math.round(k - 273.15); }
  else if (process.platform === "darwin") { const m = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(told(heat)); if (m) out.slowed = Number(m[1]) < 100; }
  else try { const all = readdirSync("/sys/class/thermal").filter((x) => x.startsWith("thermal_zone")).map((x) => Number(readFileSync(`/sys/class/thermal/${x}/temp`, "utf8")) / 1000).filter((x) => x > 0 && x < 130); if (all.length) out.temp = Math.round(Math.max(...all)); } catch { /* not told */ }
  const g = told(gpu).split("\n")[0].split(",").map(Number);
  if (g.length === 4 && g.every(Number.isFinite)) out.gpu = { busy: g[0] / 100, used_mb: g[1], total_mb: g[2], temp: g[3] };
  return out;
}
const queueNow = async () => { const s = await toQueue(false); if (!s) return null; const m = await new Promise((r) => { const t = setTimeout(() => r(null), 3000); s.once("close", () => r(null)); lines(s, (x) => { clearTimeout(t); r(x); }); tellOver(s, { look: true }); }); s.destroy(); return m?.state ?? null; };
/** What one more heavy command needs: the middle of what was measured here, or a careful guess. */
export function typical(history) { const all = Object.values(history ?? {}).filter((l) => (l.peaks ?? []).length && !isLight(l)).map((l) => estimate(l, true).mb).sort((a, b) => a - b); return all.length ? { mb: all[Math.floor(all.length / 2)], measured: all.length } : { mb: 1500, measured: 0 }; }
/**
 * The answer, from numbers alone and by the same rules as the queue. s: free, total, disk_free, disk_total (MB), cpu (0 to 1), cores, temp, slowed, gpu. q: what the queue runs, or null. top: the programs that use most memory.
 */
export function roomOf(s, q, need, limits, top = []) {
  const running = (q?.running ?? []).map((r) => ({ ...r, est: r.est_mb ?? 1500, known: r.known ?? 0, only: [] })), now = Date.now();
  const r = admit([{ id: 0, heavy: true, est: need.mb, known: need.measured ? 2 : 0, asked: now, only: [] }], running, { free: s.free, total: s.total, cores: s.cores, cpu: s.cpu, used: q?.used_mb ?? 0, tight: q?.tight, careful: q?.careful }, limits, now);
  const keep = keepFree(limits, s.total), out = { yes: true, limit: null, why: "", do: [], watch: [] }, no = (limit, why, ...help) => { out.yes = false; out.limit = limit; out.why = why; out.do = help.filter(Boolean); };
  const big = top.slice(0, 3).map((p) => `${p.name} (${GB(p.mb)})`).join(", ");
  if (s.disk_free < 2048) no("disk", `Only ${GB(s.disk_free)} of the disk is free. Builds and tests write files, and the system needs room too.`, "Free some disk space first: empty the trash, remove old downloads and builds.");
  else if (s.slowed || s.temp >= 92) no("heat", s.slowed ? "The computer is too warm and slows itself down." : `The computer is at ${s.temp} °C.`, "Let it cool down: keep the air openings free, and end what keeps it busy.");
  else if (!r.start) {
    const why = r.why.get(0) ?? "", memory = s.free < keep + need.mb && s.cpu <= 0.9, heavy = running.filter((x) => x.heavy).length;
    if (memory) no("memory", `${GB(s.free)} of memory is free. ${GB(keep)} stays free for you, and one more heavy command needs about ${GB(need.mb)}.`, heavy ? "Wait until the running command has ended; the queue starts the next one by itself." : "", big ? `Close what you do not need. The most memory is used by ${big}.` : "Close programs you do not need.");
    else if (s.cpu > 0.6) no("processor", `The processor is ${Math.round(s.cpu * 100)} % busy.`, heavy ? "Wait until the running command has ended." : "End what keeps it busy, or wait a few minutes.");
    else no(heavy ? "turn" : "memory", `${why[0]?.toUpperCase() ?? ""}${why.slice(1)}.`, heavy ? "Wait until it has ended; the queue starts the next one by itself." : "Close programs you do not need.");
  } else out.why = `${GB(s.free)} of memory is free, one more heavy command needs about ${GB(need.mb)}, and the processor is ${Math.round(s.cpu * 100)} % busy.`;
  if (out.limit !== "disk" && (s.disk_free < 10_240 || s.disk_free < s.disk_total * 0.05)) out.watch.push(`The disk is nearly full: ${GB(s.disk_free)} of ${GB(s.disk_total)} free.`);
  if (out.limit !== "heat" && s.temp >= 82) out.watch.push(`It is warm: ${s.temp} °C.`);
  if (out.yes && s.free < keep + need.mb) out.watch.push(`It fits only just: afterwards less than ${GB(keep)} may be free.`);
  if (s.gpu && s.gpu.total_mb - s.gpu.used_mb < 1024) out.watch.push("The graphics card's memory is nearly full. That matters only for work that uses it.");
  if (!need.measured) out.watch.push("How much your heavy work needs has not been measured yet: 1.5 GB is a careful guess.");
  return out;
}
/** What was expected of measured runs and what they really needed. */
export function foreseen(history) {
  const all = history.filter((x) => x.est_mb && x.peak_mb).slice(-20), off = all.map((x) => Math.abs(x.est_mb - x.peak_mb) / x.peak_mb), avg = (l) => Math.round(l.reduce((a, b) => a + b, 0) / l.length);
  return all.length ? { runs: all.length, expected_mb: avg(all.map((x) => x.est_mb)), needed_mb: avg(all.map((x) => x.peak_mb)), off: Math.round((off.reduce((a, b) => a + b, 0) / off.length) * 100), too_low: all.filter((x) => x.peak_mb > x.est_mb).length } : null;
}
const jsonLines = (file) => { try { return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); } catch { return []; } };
async function biggest() {
  const r = WINDOWS ? await run("tasklist", ["/fo", "csv", "/nh"], undefined, 15_000) : await run("ps", ["-axo", "rss=,comm="], undefined, 10_000), sum = new Map();
  for (const l of r.out.split("\n")) {
    const m = WINDOWS ? /^"([^"]+)".*,"([\d.,\s\u00a0]+)\s*\w+"\s*$/.exec(l.trim()) : /^\s*(\d+)\s+(.+)$/.exec(l); if (!m) continue;
    const name = (WINDOWS ? m[1].replace(/\.exe$/i, "") : path.basename(m[2])).slice(0, 40), mb = (WINDOWS ? Number(m[2].replace(/\D/g, "")) : Number(m[1])) / 1024; sum.set(name, (sum.get(name) ?? 0) + mb);
  }
  return [...sum].map(([name, mb]) => ({ name: clean(name), mb: Math.round(mb) })).filter((x) => !/^(memory compression|system|registry|kernel_task)$/i.test(x.name)).sort((a, b) => b.mb - a.mb).slice(0, 5);
}
async function measureOnce(ms = 1000) {
  const a = cpuTimes(); freeMemory(); await new Promise((r) => setTimeout(r, ms));
  return { at: Date.now(), free: Math.round(freeMemory()), total: Math.round(os.totalmem() / MB), cores: os.cpus().length, cpu: Math.round(cpuBetween(a, cpuTimes()) * 100) / 100, ...diskNow() };
}
const roomText = (s, room) => [room.yes ? "Yes, there is room for one more heavy command." : `Not now. What limits it: ${{ memory: "memory", processor: "the processor", disk: "the disk", heat: "heat", turn: "another heavy command" }[room.limit]}.`, room.why, ...(room.do.length ? ["What helps:", ...room.do.map((x) => `  - ${x}`)] : []), ...room.watch.map((x) => `Note: ${x}`)].filter(Boolean).join("\n");

/** Measures until it is switched off. One per person: `status.json` says who it is, what it saw last and what it costs itself. */
export async function serveMonitor({ every = Number(process.env.AGNOZIA_MONITOR_MS) || 10_000, minute = 60_000 } = {}) {
  const other = monitorStatus(); if (other && other.pid !== process.pid) return;
  const born = Date.now(); let trayAt = 0, before = cpuTimes(), minuteOf = [], slow = {}, slowAt = 0, told = 0, linesAt = Date.now(), kept = jsonLines(mfile("samples.jsonl")).length;
  const keep = (file, v) => { try { put(file, v); } catch { /* a full disk does not end it */ } };
  for (;;) {
    const set = monitorSettings(); if (!set.on) { rmSync(mfile("status.json"), { force: true }); return; }
    const mine = monitorStatus(); if (mine && mine.pid !== process.pid) return;
    const own = process.cpuUsage(), cost = { mb: Math.round(process.memoryUsage().rss / MB), cpu: Math.round(((own.user + own.system) / 1000 / Math.max(1, Date.now() - born) / os.cpus().length) * 10_000) / 10_000, since: born };
    if (WINDOWS && set.tray && Date.now() - trayAt > 60_000 && !trayNow()) { trayAt = Date.now(); startTray(); }
    if (set.paused) keep(mfile("status.json"), { at: Date.now(), pid: process.pid, paused: true, version: VERSION, own: cost });
    else {
      const t = cpuTimes(), cpu = cpuBetween(before, t); before = t;
      if (Date.now() - slowAt > 5 * 60_000) { slowAt = Date.now(); void slowNow().then((x) => { slow = x; }, () => undefined); }
      const s = { at: Date.now(), free: Math.round(freeMemory()), total: Math.round(os.totalmem() / MB), cores: os.cpus().length, cpu: Math.round(cpu * 100) / 100, ...diskNow(), ...slow }, q = await queueNow(), room = roomOf(s, q, typical(learned()), limitsOf(queueSettings()));
      keep(mfile("status.json"), { at: Date.now(), pid: process.pid, version: VERSION, own: cost, sample: s, running: q?.running.length ?? 0, waiting: q?.waiting.length ?? 0, room, says: room.yes ? "Room for one more heavy command" : `No room: ${room.limit === "turn" ? "one is running" : room.limit}` });
      minuteOf.push({ ...s, run: q?.running.length ?? 0, wait: q?.waiting.length ?? 0, yes: room.yes });
      if (Date.now() - linesAt >= minute) {
        const m = minuteOf, avg = (f) => m.reduce((a, x) => a + f(x), 0) / m.length; minuteOf = []; linesAt = Date.now();
        const line = JSON.stringify({ at: Date.now(), free: Math.min(...m.map((x) => x.free)), cpu: Math.round(avg((x) => x.cpu) * 100) / 100, high: Math.max(...m.map((x) => x.cpu)), disk: s.disk_free, ...(s.temp ? { temp: s.temp } : {}), run: Math.max(...m.map((x) => x.run)), wait: Math.max(...m.map((x) => x.wait)), room: Math.round(avg((x) => Number(x.yes)) * 100) / 100 });
        try { appendFileSync(mfile("samples.jsonl"), `${line}\n`, { mode: 0o600 }); kept++; } catch { /* next time */ }
        if (kept > KEPT + 1440) { const all = jsonLines(mfile("samples.jsonl")).slice(-KEPT); keep(mfile("samples.jsonl"), `${all.map((x) => JSON.stringify(x)).join("\n")}\n`); kept = all.length; }
      }
      // Only a computer that was connected for this, and only these numbers.
      const c = connection();
      if (c?.token && c.monitor && Date.now() - told > 60_000) { told = Date.now(); void tellRoom(c, s, room).catch(() => undefined); }
    }
    await new Promise((r) => setTimeout(r, every));
  }
}
const tellRoom = (c, s, room) => say(c, "beat", { tools: [], repos: [], attempts: [], marks: [], state: { monitor: true, memory: s.total * MB, memory_free: s.free * MB, load: s.cpu, version: VERSION, room: room.yes ? "yes" : room.limit } }, 10_000);

/** The sign beside the clock. PowerShell and the .NET that is part of Windows, nothing to install: it only reads status.json, and the menu calls this program. */
const TRAY = () => String.raw`$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$dir = $env:AGNOZIA_MONITOR_DIR; $node = $env:AGNOZIA_MONITOR_NODE; $app = $env:AGNOZIA_MONITOR_APP
function Get-Circle($color) { $b = New-Object Drawing.Bitmap 32, 32; $g = [Drawing.Graphics]::FromImage($b); $g.SmoothingMode = 'AntiAlias'; $br = New-Object Drawing.SolidBrush $color; $g.FillEllipse($br, 3, 3, 26, 26); $g.Dispose(); $br.Dispose(); [Drawing.Icon]::FromHandle($b.GetHicon()) }
$icons = @{ yes = Get-Circle ([Drawing.Color]::FromArgb(34, 150, 90)); no = Get-Circle ([Drawing.Color]::FromArgb(214, 120, 20)); off = Get-Circle ([Drawing.Color]::Gray) }
$n = New-Object Windows.Forms.NotifyIcon; $n.Icon = $icons.off; $n.Text = 'Agnozia'; $n.Visible = $true
function Invoke-Agnozia($words) { $p = New-Object Diagnostics.ProcessStartInfo; $p.FileName = $node; $p.Arguments = '"' + $app + '" ' + $words; $p.UseShellExecute = $false; $p.CreateNoWindow = $true; $p.RedirectStandardOutput = $true; $p.StandardOutputEncoding = [Text.Encoding]::UTF8; $x = [Diagnostics.Process]::Start($p); $t = $x.StandardOutput.ReadToEnd(); $x.WaitForExit(); $t }
$show = { [void][Windows.Forms.MessageBox]::Show((Invoke-Agnozia 'monitor'), 'Agnozia: room on this computer') }
$menu = New-Object Windows.Forms.ContextMenuStrip
[void]$menu.Items.Add('Is there room for more?', $null, $show)
$pause = $menu.Items.Add('Pause measuring', $null, { [void](Invoke-Agnozia ('monitor ' + $(if ($script:paused) { 'resume' } else { 'pause' }))) })
[void]$menu.Items.Add('Switch off', $null, { [void](Invoke-Agnozia 'monitor off') })
$n.ContextMenuStrip = $menu; $n.add_MouseClick({ if ($_.Button -eq 'Left') { & $show } })
$look = {
  $settings = Get-Content -Raw (Join-Path $dir 'settings.json') | ConvertFrom-Json
  if (-not $settings.on -or -not $settings.tray) { $n.Visible = $false; $n.Dispose(); [Windows.Forms.Application]::Exit(); return }
  $s = Get-Content -Raw -Encoding UTF8 (Join-Path $dir 'status.json') | ConvertFrom-Json
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); $script:paused = [bool]$s.paused
  if (-not $s -or $now - $s.at -gt 45000) { $n.Icon = $icons.off; $n.Text = 'Agnozia: not measuring' }
  elseif ($s.paused) { $n.Icon = $icons.off; $n.Text = 'Agnozia: paused' }
  else { $n.Icon = $(if ($s.room.yes) { $icons.yes } else { $icons.no }); $t = 'Agnozia: ' + $s.says; $n.Text = $t.Substring(0, [Math]::Min(63, $t.Length)) }
  $pause.Text = $(if ($script:paused) { 'Go on measuring' } else { 'Pause measuring' })
  $me = [Diagnostics.Process]::GetCurrentProcess()
  Set-Content -Encoding ASCII (Join-Path $dir 'tray.json') ('{"at":' + $now + ',"pid":' + $PID + ',"mb":' + [int]($me.PrivateMemorySize64 / 1MB) + ',"cpu_s":' + [int]$me.TotalProcessorTime.TotalSeconds + '}')
}
$timer = New-Object Windows.Forms.Timer; $timer.Interval = 5000; $timer.add_Tick($look); $timer.Start(); & $look
[Windows.Forms.Application]::Run()
`;
/** The sign is started by the process that measures: started detached from every window, PowerShell ends at once. */
const trayNow = () => { const t = readJson(mfile("tray.json")); return t && Date.now() - t.at < 20_000 && alive(t.pid) ? t : null; };
function startTray() {
  if (trayNow()) return;
  put(mfile("tray.ps1"), `\ufeff${TRAY()}`);
  spawn("powershell", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", mfile("tray.ps1")], { stdio: "ignore", windowsHide: true, env: { ...process.env, AGNOZIA_MONITOR_DIR: mfile("."), AGNOZIA_MONITOR_NODE: process.execPath, AGNOZIA_MONITOR_APP: own("guard.mjs") } }).on("error", () => undefined).unref();
}
async function showMonitor([what, ...rest]) {
  const save = (x) => put(mfile("settings.json"), { ...monitorSettings(), ...x }), waitFor = async (f) => { for (let n = 0; n < 150; n++) { if (f()) return true; await new Promise((r) => setTimeout(r, 200)); } return false; };
  const begin = async () => { placeGuard(); save({ on: true, paused: false }); if (monitorStatus()) return true; spawn(process.execPath, [own("guard.mjs"), "monitor-serve"], { detached: true, stdio: "ignore", windowsHide: true, cwd: os.homedir() }).on("error", () => undefined).unref(); return waitFor(monitorStatus); };
  const stop = async () => { const s = monitorStatus(); save({ on: false, tray: false }); if (s) await waitFor(() => !alive(s.pid)); };
  if (what === "on" || what === "resume") { console.log((await begin()) ? "This computer is measured from now on, until it is switched off or restarts. The numbers stay on it, for a week. See: monitor, monitor history" : "It could not be started."); return; }
  if (what === "pause") { save({ paused: true }); console.log("Paused. Nothing is measured until: monitor resume"); return; }
  if (what === "off") { await stop(); console.log("Nothing is measured any more. What was measured stays here (delete it with: monitor forget)."); return; }
  if (what === "forget") { rmSync(mfile("samples.jsonl"), { force: true }); console.log("What was measured is deleted."); return; }
  if (what === "remove") {
    await stop(); if (WINDOWS) await waitFor(() => !trayNow()); rmSync(mfile("."), { recursive: true, force: true }); const c = load(), alone = c?.monitor; if (alone) rmSync(FILE, { force: true });
    // The copy of the program it was started with, unless mandates, the queue or plan tasks use it too.
    if ((alone || !c) && !Object.keys(GUARDS).some((g) => entryIn(g))) rmSync(own("guard.mjs"), { force: true });
    console.log(`The display and everything it measured are gone from this computer.${alone ? " Its connection is forgotten too; remove the computer on the Plans page as well." : ""}`); return;
  }
  if (what === "tray") {
    if (!WINDOWS) { console.log("There is a sign beside the clock only on Windows. Here, a window that stays open shows the same: monitor watch"); return; }
    await begin(); save({ tray: true }); console.log((await waitFor(trayNow)) ? "The sign is beside the clock: green means there is room, orange means not now. Click it for the reason." : "The sign could not be shown. The same in a window: monitor watch"); return;
  }
  if (what === "connect") {
    if (!rest[0]) throw new Error("Give the code from the Plans page.");
    if (load()?.token) throw new Error("This computer is connected already. Its room is on the Plans page.");
    await pairUp(rest[0], { monitor: true }); const s = await measureOnce(); await tellRoom(load(), s, roomOf(s, null, typical(learned()), limitsOf(queueSettings())));
    await begin(); console.log("Connected only to show its room: memory, processor and whether more fits. It gets no tasks, and no names of programs, projects or files are sent."); return;
  }
  if (what === "history") {
    const hours = Math.min(Math.max(Number(rest[0]) || 24, 1), 168), all = jsonLines(mfile("samples.jsonl")).filter((x) => x.at > Date.now() - hours * 60 * 60_000), by = new Map();
    for (const x of all) { const k = new Date(x.at); k.setMinutes(0, 0, 0); by.set(k.getTime(), [...(by.get(k.getTime()) ?? []), x]); }
    console.log([...by].map(([k, l]) => `${new Date(k).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}  processor ${String(Math.round((l.reduce((a, x) => a + x.cpu, 0) / l.length) * 100)).padStart(3)} %  least free memory ${GB(Math.min(...l.map((x) => x.free)))}  room for more ${Math.round((l.reduce((a, x) => a + x.room, 0) / l.length) * 100)} % of the time`).join("\n") || "Nothing measured yet. Begin with: monitor on");
    return;
  }
  const once = async (full) => {
    const live = monitorStatus(), [s, slow, top, q] = await Promise.all([measureOnce(), live?.sample ? { temp: live.sample.temp, slowed: live.sample.slowed, gpu: live.sample.gpu } : full ? slowNow() : {}, full ? biggest() : [], queueNow()]), now = { ...s, ...slow }, need = typical(learned());
    return { now, q, need, live, room: roomOf(now, q, need, limitsOf(queueSettings()), top), foreseen: foreseen(jsonLines(qfile("history.jsonl"))), tray: trayNow() };
  };
  if (what === "json") { console.log(JSON.stringify(await once(true))); return; }
  if (what === "watch") {
    for (;;) { const o = await once(false); console.clear(); console.log(`${new Date().toLocaleTimeString()}\n${roomText(o.now, o.room)}\n\nRunning: ${o.q?.running.length ?? 0} heavy commands, waiting: ${o.q?.waiting.length ?? 0}. End with Ctrl+C.`); await new Promise((r) => setTimeout(r, 4000)); }
  }
  if (what) throw new Error("Say one of these after monitor: on, off, pause, resume, tray, watch, history, connect CODE, forget, remove. Alone it answers once.");
  const { now, q, room, live, foreseen: f, tray } = await once(true);
  console.log([
    roomText(now, room), "",
    `Memory: ${GB(now.free)} of ${GB(now.total)} free. Processor: ${Math.round(now.cpu * 100)} % of ${now.cores} threads busy. Disk: ${now.disk_free === undefined ? "not told" : `${GB(now.disk_free)} of ${GB(now.disk_total)} free`}. Warmth: ${now.temp ? `${now.temp} °C` : now.slowed === undefined ? "not told by this computer" : now.slowed ? "slowed down" : "fine"}. Graphics card: ${now.gpu ? `${Math.round(now.gpu.busy * 100)} % busy, ${GB(now.gpu.total_mb - now.gpu.used_mb)} free` : "not told (only NVIDIA cards are)"}.`,
    q ? `Heavy work in the queue: ${q.running.length} running, ${q.waiting.length} waiting.` : "Heavy work in the queue: none.",
    f ? `The last ${f.runs} measured runs: ${GB(f.expected_mb)} expected, ${GB(f.needed_mb)} needed on average (${f.off} % off, ${f.too_low} times more than expected).` : "Expected and really needed memory: no measured runs to compare yet.",
    live ? `Measuring since ${new Date(live.own.since).toLocaleString()}${live.paused ? ", paused now" : ""}. It costs ${live.own.mb} MB and ${(live.own.cpu * 100).toFixed(2)} % of the processor${tray ? `, the sign beside the clock ${tray.mb} MB` : ""}.` : "Not measured all the time. For that: monitor on",
  ].join("\n"));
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

/** The rules of the task's mandates about a step an AI program asks for: "no", "ask" or null. */
export function heldInTask(task, call, cwd) {
  if (!task.policy?.rules?.length) return null;
  const raw = call?.rawInput ?? {}, files = (call?.locations ?? []).map((l) => l?.path).filter((p) => typeof p === "string"), command = first(raw.command, raw.cmd, "");
  const step = call?.kind === "execute" ? { kind: "command", command: Array.isArray(command) ? command.join(" ") : String(command || call.title || ""), cwd } : ["edit", "delete", "move"].includes(call?.kind) ? { kind: "edit", files, cwd } : ["read", "search", "think"].includes(call?.kind) ? { kind: "look" } : { kind: "connection", key: "", server: String(call?.title ?? ""), tool: String(call?.title ?? ""), changes: true, cwd };
  const { answer } = judge(task.policy, step);
  return answer === "allow" ? null : answer;
}
/** Files a mandate protects go back to how they were at the start, whatever changed them. Returns their names, and those where it did not work. */
export async function putBack(task, at, start) {
  const never = (task.policy?.rules ?? []).flatMap((r) => (r.read_only ? ["*"] : r.files_never ?? []));
  if (!never.length || !start) return { back: [], left: [] };
  await git(at, "add", "-A");
  const files = (await git(at, "diff", "--name-only", "--no-renames", "-z", start)).out.split("\0").filter((f) => f && never.some((n) => fileFits(n, path.join(at, f), at)));
  const left = [];
  for (const f of files) {
    // Only a file that was not there before is removed; one that cannot be restored is named, never deleted.
    const before = (await git(at, "cat-file", "-e", `${start}:${f}`)).ok, r = before ? await git(at, "checkout", start, "--", f) : await git(at, "rm", "-f", "--quiet", "--", f);
    if (!r.ok) left.push(f);
  }
  return { back: files.filter((f) => !left.includes(f)), left };
}

const named = (l) => `${l.slice(0, 20).join(", ")}${l.length > 20 ? " and more" : ""}`;
const putBackText = ({ back, left }) => [back.length ? `A mandate protects these files, so they were put back as they were: ${named(back)}.` : "", left.length ? `A mandate protects these files, but they could not be put back. Look at them before you merge: ${named(left)}.` : ""].filter(Boolean).join(" ");

function execOnce(job, program, prompt, cwd, o = {}) {
  return new Promise((done, fail) => {
    const child = (job.child = launch(program.file, program.exec(job.task.role, o), { cwd, stdio: ["pipe", "pipe", "pipe"] }));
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

/** Messages, one on each line, over the input and output of a program that keeps running. `ask`: what it wants to know from us; `news`: what it tells. */
function wire(job, program, args, cwd, { bare = false, ask, news }) {
  const child = (job.child = launch(program.file, args, { cwd, stdio: ["pipe", "pipe", "pipe"] })), waiting = new Map();
  let next = 1, rest = "", err = "", over = null;
  const send = (m) => { if (!over) child.stdin.write(`${JSON.stringify(bare ? m : { jsonrpc: "2.0", ...m })}\n`); };
  const stop = (e) => { if (over) return; over = e; for (const w of waiting.values()) w.no(e); waiting.clear(); };
  const call = (method, params, ms = 0) => new Promise((ok, no) => {
    if (over) { no(over); return; }
    const id = next++, clock = ms ? setTimeout(() => { waiting.delete(id); no(new Error(`${program.command} did not answer.`)); }, ms) : null;
    waiting.set(id, { ok: (r) => { clearTimeout(clock); ok(r); }, no: (e) => { clearTimeout(clock); no(e); } }); send({ id, method, params });
  });
  child.stdin.on("error", () => undefined);
  child.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
  child.on("error", stop);
  child.on("close", () => stop(new Error(`${program.command} ended before it was done. ${err.trim().slice(-300)}`)));
  // The first message can be asked for before it is complete: characters of two or more bytes are never cut.
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    rest += d;
    if (rest.length > MOST_OUTPUT) { stop(new Error("It wrote too much.")); end(child); return; }
    for (let i; (i = rest.indexOf("\n")) >= 0; ) {
      const line = rest.slice(0, i); rest = rest.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m === null || typeof m !== "object") continue;
      if (m.method && m.id !== undefined) { ask(m); continue; }
      if (m.method) { news(m); continue; }
      const w = waiting.get(m.id);
      if (w) { waiting.delete(m.id); if (m.error) w.no(new Error(String(m.error.message ?? "It refused.").slice(0, 800))); else w.ok(m.result); }
    }
  });
  return { send, call, ended: (fn) => child.on("close", fn), close: () => end(child) };
}

/** Whether a step an AI program asks for may be done: by the rules of the mandates, by where it is, or by the person's own yes. Only ever this once. */
async function mayDo(job, call, cwd, askPerson) {
  const held = heldInTask(job.task, call, cwd);
  if (held === "no") return false;
  const allowed = held === "ask" ? null : mayWithoutAsking(call, job.task.role, cwd);
  return allowed ?? askPerson([call.title || call.kind || "Something it may not do by itself", call.rawInput ? JSON.stringify(call.rawInput).slice(0, 1500) : ""].filter(Boolean).join("\n"), { here: held === "ask" || needsHere(call, cwd) });
}

/**
 * One lasting conversation with an AI program. `turn` says something and waits until it is done; `cut` ends what it does now, but never in the middle of a step: a command or a change to a file is
 * finished first, so that nothing is left half done. `tell` says something while it works, where the program can take that; otherwise the turn is cut and goes on with the news in the same conversation.
 */
export async function acpTalk(job, program, cwd, askPerson) {
  let text = "", wanted = false, sent = false, running = false, sessionId = null;
  const steps = new Set(), asked = new Map();
  const maybeCut = () => {
    if (!wanted || sent || !running || [...steps].some((s) => ![...asked.values()].includes(s))) return;
    sent = true;
    // As the protocol wants it: open questions are answered as cancelled, whatever the person says later.
    w.send({ method: "session/cancel", params: { sessionId } });
    for (const id of asked.keys()) w.send({ id, result: { outcome: { outcome: "cancelled" } } });
    asked.clear();
  };
  const w = wire(job, program, program.acp, cwd, {
    ask: async (m) => {
      if (m.method !== "session/request_permission") { w.send({ id: m.id, error: { code: -32601, message: "Not supported" } }); return; }
      const options = m.params?.options ?? [], c = m.params?.toolCall ?? {}, one = (...kinds) => options.find((o) => kinds.includes(o.kind));
      asked.set(m.id, c.toolCallId ?? m.id); if (c.toolCallId === undefined) steps.add(m.id);
      const allowed = sent ? false : await mayDo(job, c, cwd, askPerson).catch(() => false);
      if (!asked.delete(m.id)) return;
      steps.delete(m.id);
      const pick = allowed ? one("allow_once") : one("reject_once", "reject_always");
      w.send({ id: m.id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
    },
    news: (m) => {
      if (m.method !== "session/update") return;
      const u = m.params?.update, state = u?.status;
      // Only what it says after its last step is its report.
      if (u?.sessionUpdate === "tool_call") text = "";
      if (u?.sessionUpdate === "tool_call" || u?.sessionUpdate === "tool_call_update") { if (state === "completed" || state === "failed") steps.delete(u.toolCallId); else if (u.sessionUpdate === "tool_call" && u.toolCallId !== undefined) steps.add(u.toolCallId); }
      if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text = (text + u.content.text).slice(-200_000);
      maybeCut();
    },
  });
  try {
    await w.call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "agnozia-runner", title: "Agnozia", version: VERSION } });
    ({ sessionId } = await w.call("session/new", { cwd, mcpServers: [] }));
  } catch (e) { w.close(); throw e; }
  return {
    keeps: true, close: w.close, tell: () => false, cut: () => { wanted = true; maybeCut(); },
    turn: async (prompt) => {
      text = ""; wanted = sent = false; running = true; steps.clear();
      try {
        const r = await w.call("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
        if (r?.stopReason === "cancelled" && sent) return { text, cut: true };
        if (r?.stopReason && r.stopReason !== "end_turn" && !text) throw new Error(`It stopped: ${String(r.stopReason).replace(/_/g, " ")}.`);
        return { text };
      } finally { running = false; }
    },
  };
}

/** An older program may not know how to talk like this and just stay silent: then its plain way is used. */
const quietStart = () => Number(process.env.AGNOZIA_QUIET_START) || 60_000;
/** Codex through its app server, as OpenAI publishes the messages (codex app-server, 27 Dec 2026): what is new goes into the turn that runs. Its sandbox is the one of codex exec; what is outside it is asked. */
export async function codexTalk(job, program, cwd, askPerson) {
  let text = "", turnId = null, threadId = null, wanted = false, sent = false, over = null, round = 0;
  const items = new Map(), waits = new Set(), say = (t) => [{ type: "text", text: t, text_elements: [] }];
  const STEPS = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall"]);
  const maybeCut = () => {
    if (!wanted || sent || !turnId || [...items.keys()].some((i) => !waits.has(i))) return;
    sent = true;
    w.call("turn/interrupt", { threadId, turnId }).catch(() => { sent = false; });
  };
  const w = wire(job, program, program.app, cwd, {
    bare: true,
    ask: async (m) => {
      const p = m.params ?? {};
      if (m.method === "mcpServer/elicitation/request") { w.send({ id: m.id, result: { action: "decline", content: null, _meta: null } }); return; }
      if (m.method === "item/permissions/requestApproval") { w.send({ id: m.id, result: { permissions: {}, scope: "turn" } }); return; }
      if (!["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(m.method)) { w.send({ id: m.id, error: { code: -32601, message: "Not supported" } }); return; }
      const command = m.method.includes("command"), files = (items.get(p.itemId)?.changes ?? []).map((c) => ({ path: c.path }));
      const call = command ? { kind: "execute", title: p.command ?? "Something outside its sandbox", rawInput: { command: p.command ?? "", ...(p.reason ? { reason: p.reason } : {}) } } : { kind: "edit", title: `Change files: ${files.map((f) => f.path).join(", ") || "not named"}`, locations: p.grantRoot ? [] : files, rawInput: p.reason ? { reason: p.reason } : undefined };
      const mine = round;
      waits.add(p.itemId); maybeCut();
      const allowed = sent ? false : await mayDo(job, call, cwd, askPerson).catch(() => false);
      waits.delete(p.itemId);
      w.send({ id: m.id, result: { decision: allowed && !sent && mine === round ? "accept" : "decline" } });
    },
    news: (m) => {
      const p = m.params ?? {}, item = p.item;
      if (threadId && p.threadId && p.threadId !== threadId) return;
      if (m.method === "item/started" && STEPS.has(item?.type)) { items.set(item.id, item); text = ""; }
      if (m.method === "item/completed") { items.delete(item?.id); if (item?.type === "agentMessage" && typeof item.text === "string") text = item.text.slice(-200_000); }
      if (m.method === "turn/completed" && p.turn && over) over(p.turn);
      maybeCut();
    },
  });
  w.ended(() => over?.({ status: "gone" }));
  try {
    await w.call("initialize", { clientInfo: { name: "agnozia_runner", title: "Agnozia", version: VERSION }, capabilities: null }, quietStart());
    w.send({ method: "initialized" });
    threadId = (await w.call("thread/start", { cwd, approvalPolicy: "on-request", sandbox: job.task.role === "work" ? "workspace-write" : "read-only" }, quietStart())).thread.id;
  } catch (e) { w.close(); throw e; }
  return {
    keeps: true, close: w.close, cut: () => { wanted = true; maybeCut(); },
    // Taken only when Codex names the turn it went into; otherwise it is said in the next one.
    tell: async (t) => { const id = turnId; if (!id || sent) return false; try { return (await w.call("turn/steer", { threadId, input: say(t), expectedTurnId: id })).turnId === id; } catch { return false; } },
    turn: async (prompt) => {
      round++; text = ""; wanted = sent = false; items.clear(); waits.clear();
      let early = null;
      const done = new Promise((r) => { over = (t) => { early = t; r(t); }; });
      try {
        const started = await w.call("turn/start", { threadId, input: say(prompt) });
        if (!early) { turnId = started.turn.id; maybeCut(); }
        const t = await done;
        if (t.status === "gone") throw new Error(`${program.command} ended before it was done.`);
        if (t.status === "interrupted") { if (sent) return { text, cut: true }; throw new Error("It was interrupted."); }
        if (t.status === "failed") throw new Error(String(t.error?.message ?? "Codex ended with an error").slice(0, 1000));
        return { text };
      } finally { turnId = null; over = null; }
    },
  };
}

/** A program that runs once for each turn. Where it names its conversation, the next turn goes on in it. */
function execTalk(job, program, cwd, o) {
  let session = null;
  return {
    get keeps() { return session !== null; }, close: () => end(job.child), tell: () => false, cut: () => undefined,
    turn: async (prompt) => { const r = await execOnce(job, program, prompt, cwd, { ...o, resume: session }); session = r.session ?? null; return r; },
  };
}

const PLAIN = new Set(["PATH", "PATHEXT", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "SHELL", "USER", "USERNAME", "LOGNAME", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "COMMONPROGRAMFILES", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "JAVA_HOME", "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME", "NVM_DIR", "VIRTUAL_ENV"]);
export const testEnvironment = (env = process.env) => ({ ...Object.fromEntries(Object.entries(env).filter(([k]) => PLAIN.has(k.toUpperCase()))), GIT_TERMINAL_PROMPT: "0", CI: "1" });
/** The tests the approved plan names, in the separate copy. Plans of other people never reach this program. */
async function commandRun(job, c, cwd) {
  let out = "", timer = null;
  const kind = heavyIn(c.ref)?.kind, begin = (env = {}) => {
    const child = job.child = spawn(c.ref, { cwd, shell: true, env: { ...testEnvironment(), ...env }, windowsHide: true, detached: !WINDOWS, stdio: ["ignore", "pipe", "pipe"] });
    clearTimeout(timer); timer = setTimeout(() => end(child), 15 * 60_000); out = "";
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { out = (out + d).slice(-2000); });
    return child;
  };
  // In turn with everything else on this computer; its time counts from when it begins.
  const off = queueSettings().off, turn = kind && !off.includes("all") ? await inTurn({ words: [c.ref], cwd, kind, assistant: "Agnozia", session: job.task.attempt, wait: 60 * 60_000, say: (t) => tell(`Task ${job.task.number}: ${t}`), stopped: () => job.over }, begin) : null;
  const code = turn ? turn.code : await new Promise((r) => { const child = begin(); child.on("error", () => r(1)); child.on("close", r); });
  clearTimeout(timer);
  const name = c.ref, words = code === 0 ? `“${name}” ran without an error${turn?.passed || turn?.shared ? " (the same run of the same code counts for this too)" : ""}` : turn?.why !== undefined && code === LATER ? `“${name}” was not run: ${turn.why || "its turn did not come within an hour"}.` : `“${name}” ended with an error: ${out.trim().slice(-300)}`;
  return { ...c, ok: code === 0, note: words.slice(0, 500) };
}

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
  let at = path.join(HOME, "work", task.attempt), talk = null, copy = null, wrong = null, rules = null, start = null, done = null;
  try {
    if (task.repo) { if (!folder) throw new Error(`There is no folder for ${task.repo} on this computer.`); copy = await copyFor(task, folder); at = copy.at; } else mkdirSync(at, { recursive: true });
    // Stopped while the copy was being made: then nothing is started any more.
    if (job.over) throw new Error("Stopped.");
    start = copy ? (await git(at, "rev-parse", "HEAD")).out : null;
    // Limits on what it does while it works need a program that can be started under them: Claude Code with the guard; Codex alone and without writing, but not with rules for commands.
    const limits = task.policy?.rules ?? [], only = limits.some((r) => r.only_through?.length), readOnly = limits.some((r) => r.read_only), commandRules = limits.some((r) => r.commands_never?.length || r.commands_ask?.length);
    if (only || readOnly || commandRules) {
      if (program.acp || program.app) program = (PROGRAMS[task.kind] ?? []).map((w) => ({ ...w, file: w.exec && find(w.command) })).find((w) => w.file) ?? program;
      if (program.acp || program.app || (commandRules && program.command !== "claude")) return { ...about, given_back: true, unable: true, trouble: `A mandate limits what AIs may do on this computer, and ${program.command} cannot be held to it while it works.` };
    }
    const o = { alone: only, readOnly };
    const held = Boolean(task.policy?.rules?.length), off = queueSettings().off, turns = !off.includes("all") && !off.includes("claude");
    if (program.command === "claude") {
      placeGuard();
      rules = own(`task-${task.attempt}.json`); o.settings = own(`task-${task.attempt}-settings.json`);
      writeFileSync(rules, JSON.stringify(task.policy ?? {}), { mode: 0o600 });
      const hook = held || turns ? GUARDS.claude.make(null, !held) : { hooks: {} }; if (held) hook.hooks.PreToolUse[0].hooks[0].args.push("--rules", rules);
      const news = [{ type: "command", command: "node", args: [own("guard.mjs"), "changes", changesFile(task.attempt)], timeout: 10 }]; hook.hooks.PostToolUse = [{ matcher: "*", hooks: news }]; hook.hooks.Stop = [{ hooks: news }];
      writeFileSync(o.settings, JSON.stringify({ ...hook, ...(turns ? { permissions: sameRules(at) } : {}) }), { mode: 0o600 });
    }
    const prompt = [task.prompt, ...(copy?.notes ?? [])].join("\n\n");
    if (program.app) try { talk = await codexTalk(job, program, at, askPerson); } catch (e) {
      // An older Codex has no app server: then as before. Nothing was asked of it yet.
      if (job.over || cannotWork(e.message)) throw e;
      program = PROGRAMS[task.kind].filter((w) => w.exec).map((w) => ({ ...w, file: program.file }))[0];
    }
    talk ??= program.acp ? await acpTalk(job, program, at, askPerson) : execTalk(job, program, at, o);
    job.talk = talk; if (job.paused) pauseNow(job);
    let commands = [], cost; const go = async (text) => { const x = await talk.turn(text); if (x.cost !== undefined) cost = (cost ?? 0) + x.cost; return x; };
    let r = await go(prompt); if (!r.cut) done = r.text;
    // Changed while it worked, and its AI ended without knowing: it goes on in the same copy with what changed. At most five times, so that it comes to an end.
    const goOn = async () => {
      await job.look?.();
      const news = () => job.change && job.change.up_to > knownOf(job);
      for (let n = 0; !job.over && (job.paused || r.cut || (n < 5 && news())); ) {
        // Paused by the person: it stands still, and says so, until they let it go on.
        if (job.paused) { job.still = true; tell(`Task ${task.number} stands still until you let it go on.`); await new Promise((go) => { job.wake = go; }); job.still = false; job.wake = null; if (job.over) break; await job.look?.(); continue; }
        const c = news() ? job.change : null, on = c ? c.text : "You may go on now.";
        if (c) { n++; job.knows = c.up_to; }
        const again = () => go([prompt, `## You worked on this already\nThe folder is as you left it. Your report then, before the change:\n<<<\n${String(r.text).slice(-20_000)}\n>>>`, on].join("\n\n"));
        // In the same conversation it still knows everything it did. Where that cannot be opened any more, it begins again with its own report.
        const kept = talk.keeps;
        try { r = await (kept ? go(`${on}\n\nGo on with the task from where you are; do nothing twice that is done already. When everything is true again, end with your whole report, as you were told before: its first line is one of the words.`) : again()); } catch (e) {
          if (!kept || program.acp || program.app || job.over || !/no conversation|session/i.test(e.message)) throw e;
          r = await again();
        }
        if (!r.cut) done = r.text;
        await job.look?.();
      }
    };
    await goOn();
    // The tests take time: what changed meanwhile counts too, and then they run again.
    for (let n = 0; n < 3; n++) {
    commands = [];
    for (const c of task.commands) {
      if (job.over) break;
      const held = judge(task.policy, { kind: "command", command: c.ref, cwd: at }).answer;
      if (held === "no") { commands.push({ ...c, ok: false, note: `“${c.ref}” was not run: a mandate forbids it on computers.`.slice(0, 500) }); continue; }
      // A command runs only after the person at this computer allowed it once, for this project; where a mandate asks for them each time, every time.
      if (!(await askPerson(`Run this test of the plan in ${task.repo ?? "a new folder"}?\n${c.ref}`, { here: true, remember: held === "ask" ? null : `${task.repo ?? ""}\n${c.ref}` }))) { commands.push({ ...c, ok: false, note: `“${c.ref}” was not run: it was not allowed on the computer.`.slice(0, 500) }); continue; }
      commands.push(await commandRun(job, c, at));
    }
      const before = knownOf(job);
      // After the third round nothing more: a result without tests of its own state is not handed in. The server keeps it for whoever goes on.
      if (n < 2 && task.commands.length && !job.over) await goOn();
      if (knownOf(job) === before) break;
    }
    if (job.over) throw new Error("Stopped.");
    const back = copy && task.role === "work" ? await putBack(task, at, start) : { back: [], left: [] };
    if (copy && task.role === "work") wrong = await keep(task, at);
    const more = [putBackText(back), wrong ?? ""].filter(Boolean).join("\n\n");
    return { ...about, up_to_change: knownOf(job), text: more ? `${r.text}\n\n${more}` : r.text, ...(cost !== undefined ? { cost } : {}), ...(copy && task.role === "work" ? { branch: task.branch } : {}), ...(commands.length ? { commands } : {}) };
  } catch (e) {
    if (copy && task.role === "work") { const back = await putBack(task, at, start); wrong = [putBackText(back), (await keep(task, at)) ?? ""].filter(Boolean).join(" ") || null; }
    const so = done && task.role === "work" ? { so_far: String(done).slice(-19_000) } : {};
    const why = e instanceof Error ? e.message : "It did not work.", where = copy && task.role === "work" ? ` What was changed until then is on the branch ${task.branch}.` : "";
    if (!job.over && cannotWork(why)) return { ...about, ...so, given_back: true, unable: true, trouble: `${program.command} cannot work on this computer just now: ${why}`.slice(0, 2000) };
    return { ...about, ...so, trouble: `${job.over ? "The computer was stopped." : why}${wrong ? ` ${wrong}` : where}`.slice(0, 2000), ...(job.over ? { given_back: true } : {}) };
  } finally {
    job.talk = null; talk?.close();
    for (const f of [own(`task-${task.attempt}.json`), own(`task-${task.attempt}-settings.json`), changesFile(task.attempt), pauseFile(changesFile(task.attempt)), givenFile(changesFile(task.attempt))]) rmSync(f, { force: true });
    // The branch stays; only the copy goes, and not if something in it could not be saved.
    if (!wrong) await cleanUp(job, at, copy && folder);
  }
}

// ----- Changes to a task that runs -----

/** Where the changes for a task lie for its AI: {up_to, text}, words of the person's own Agnozia. Beside it, the highest number its AI was given. */
const changesFile = (attempt) => own(`task-${attempt}-changes.json`), givenFile = (file) => file.replace(/\.json$/, "-given.json"), pauseFile = (file) => file.replace(/\.json$/, "-pause.json");
const knownOf = (job) => Math.max(job.knows ?? 0, Number(readJson(givenFile(changesFile(job.task.attempt)))?.up_to) || 0);
/** Kept for the AI that works on it; a newer list replaces the one before. */
export function noteChange(job, c) {
  if (!Number.isInteger(c?.up_to) || typeof c.text !== "string" || c.up_to <= knownOf(job) || job.change?.up_to === c.up_to) return;
  job.change = c;
  put(changesFile(job.task.attempt), c);
  tell(`Task ${job.task.number} was changed by the person. Its AI is told.`);
  if (job.paused || !job.talk) return;
  // Straight into its work where it takes that; otherwise its turn ends after the step it is on, and it goes on with the news in the same conversation.
  Promise.resolve(job.talk.tell(c.text)).then((taken) => { if (taken) job.knows = Math.max(job.knows ?? 0, c.up_to); else if (job.change === c) job.talk?.cut(); }, () => undefined);
}
function pauseNow(job) { put(pauseFile(changesFile(job.task.attempt)), { paused: true }); job.talk?.cut(); }
/** Paused, or let go on: by the person, in Agnozia. */
export function setPause(job, on) {
  if (Boolean(job.paused) === on) return;
  job.paused = on;
  tell(`Task ${job.task.number} ${on ? "is paused by the person. It stops after the step it is on." : "may go on."}`);
  if (on) pauseNow(job); else { rmSync(pauseFile(changesFile(job.task.attempt)), { force: true }); job.wake?.(); }
}
/** Claude Code asks after each of its steps, and before it ends: what changed goes straight into its work, once. */
export function answerChanges(text, file) {
  let e; try { e = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return null; }
  // Paused: it ends here, after this step, and the same conversation is opened again when the person lets it go on.
  if (e.hook_event_name === "PostToolUse" && !e.agent_id && existsSync(pauseFile(file))) return { continue: false, stopReason: "Paused by the person." };
  const c = readJson(file), given = Number(readJson(givenFile(file))?.up_to) || 0;
  if (!Number.isInteger(c?.up_to) || c.up_to <= given) return null;
  // A helper of the AI has only a part of the work: the AI itself is told at its own next step.
  if (e.agent_id || !["PostToolUse", "Stop"].includes(e.hook_event_name)) return null;
  put(givenFile(file), { up_to: c.up_to });
  return e.hook_event_name === "Stop" ? { decision: "block", reason: `${c.text}\nWhen everything is true again, end with your whole report, as you were told before: its first line is one of the words.` } : { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: c.text } };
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
  placeGuard();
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
    // Asked once more before it reports, so that nothing said in the last seconds is missed. Without an answer it reports what it has: Agnozia looks there too.
    job.look = async () => { try { const { changes } = await say(config, "changes", { marks: [{ attempt: task.attempt, up_to: knownOf(job) }] }, 10_000); noteChange(job, changes?.[task.attempt]); } catch { /* the report itself says what it knew */ } };
    jobs.set(task.attempt, job);
    tell(`${task.role === "check" ? "Checking" : "Started"} task ${task.number} “${task.title}” with ${found[task.kind].command}.`);
    // Time in which it stands still for the person does not count.
    let worked = 0;
    const timer = setInterval(() => { if (!job.still && (worked += 60_000) >= LONGEST) end(job.child); }, 60_000);
    work(job, found[task.kind], task.repo ? config.folders[Object.keys(config.folders).find((r) => r.toLowerCase() === task.repo.toLowerCase())] : null, askPerson(job))
      .then((r) => {
        if (r?.unable) { const n = (rests.get(task.kind)?.n ?? 0) + 1, minutes = Math.min(10 * 2 ** (n - 1), 240); rests.set(task.kind, { n, until: Date.now() + minutes * 60_000 }); tell(`${r.trouble} It is tried again in ${minutes} minutes. If it is signed out, open ${found[task.kind].command} once and sign in.`); } else if (r && !job.over) rests.delete(task.kind);
        return r;
      }).then((r) => (r && !job.taken ? surely(config, "done", r) : null)).then(() => tell(`Task ${task.number} “${task.title}”: reported.`), (e) => tell(`Task ${task.number}: ${e.message}`))
      .finally(() => { clearInterval(timer); jobs.delete(task.attempt); });
  };
  const stopAll = () => { for (const j of jobs.values()) { j.over = true; end(j.child); j.wake?.(); } };
  // Started by the version before it, after an update: if that one goes, this one goes too.
  process.on("disconnect", () => { closing = true; stopAll(); });
  process.on("SIGINT", () => { if (closing) process.exit(1); closing = true; tell("Stopping. What was done is saved, and the tasks are given back …"); stopAll(); });
  process.on("SIGTERM", () => { closing = true; stopAll(); });
  const ready = () => kinds.filter((k) => !(rests.get(k)?.until > Date.now()));
  while (!closing || jobs.size) {
    try {
      const free = os.freemem(), tight = process.platform !== "darwin" && free < GIGABYTE && jobs.size > 0;
      if (Date.now() - last > Math.min(30_000, every * 2)) {
        const b = await say(config, "beat", { tools: kinds, repos, attempts: [...jobs.keys()], marks: [...jobs.values()].map((j) => ({ attempt: j.task.attempt, up_to: knownOf(j) })), state: { memory: os.totalmem(), memory_free: free, load: Math.round((os.loadavg()[0] / os.cpus().length) * 100) / 100, version: VERSION, updates: config.updates !== false, still: [...jobs.values()].filter((j) => j.still).map((j) => j.task.attempt), ...(tight ? { why_waiting: "Little free memory" } : ready().length < kinds.length ? { why_waiting: `Signed out or used up: ${kinds.filter((k) => !ready().includes(k)).map((k) => found[k].command).join(", ")}` } : {}) } });
        last = Date.now(); room = Math.min(Number(b.at_once) || 1, AT_ONCE); stopped = b.stopped;
        if (process.send && process.connected) process.send({ works: true });
        if (quiet) { tell("Agnozia answers again."); quiet = false; }
        for (const id of b.over) { const j = jobs.get(id); if (j) { j.over = j.taken = true; end(j.child); j.wake?.(); } }
        // First what stops, then what is new.
        if (Array.isArray(b.paused)) for (const j of jobs.values()) setPause(j, b.paused.includes(j.task.attempt));
        for (const [id, c] of Object.entries(b.changes ?? {})) { const j = jobs.get(id); if (j) noteChange(j, c); }
        for (const a of b.answers) { answers.get(a.ask_id)?.(a.allowed); answers.delete(a.ask_id); }
      }
      if (config.updates !== false && !update && Date.now() - looked > 6 * HOURS) { looked = Date.now(); update = await lookForUpdate(config); if (update) tell(`Version ${update.version} is ready. It is installed as soon as no task is in work.`); }
      if (update && !closing && !jobs.size) {
        const u = update;
        update = null;
        try { install(u); updated = u.version; break; } catch { tell(`Version ${u.version} could not be written to ${SELF}. Download it from the Plans page.`); }
      }
      if (!closing && !stopped && !tight && !update && [...jobs.values()].filter((j) => !j.still).length < room && jobs.size < 20 && ready().length) { const { task } = await say(config, "take", { tools: ready() }); if (task) { begin(task); continue; } }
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

/** Trades the code from the Plans page for this computer's own key. */
async function pairUp(code, more = {}) {
  const config = load(), server = (process.env.AGNOZIA_SERVER || "https://www.agnozia.app").replace(/\/$/, "");
  if (!/^https:\/\//.test(server) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(server)) throw new Error("The address of Agnozia must start with https://");
  const r = await say({ server }, "pair", { code, name: (process.env.AGNOZIA_NAME || `${{ win32: "Windows", darwin: "Mac" }[process.platform] ?? "Linux"} computer`).slice(0, 80) });
  store({ server, token: r.token, name: r.name, folders: config?.folders ?? {}, off: config?.off ?? [], ...(config?.updates === false ? { updates: false } : {}), ...(config?.confirm ? { confirm: config.confirm } : {}), ...(config?.commands ? { commands: config.commands } : {}), ...more });
  return r;
}

async function main([command, ...rest]) {
  if (Number(process.versions.node.split(".")[0]) < 20) throw new Error("This needs Node.js 20 or newer: https://nodejs.org");
  const config = load(), need = () => { if (!config?.token) throw new Error("This computer is not connected yet. Get a code at https://www.agnozia.app/plans and run: node agnozia-runner.mjs connect CODE"); return config; };
  if (command === "connect") {
    if (!rest[0]) throw new Error("Give the code from the Plans page.");
    const r = await pairUp(rest[0]);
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
  } else if (command === "start") {
    if (need().monitor) throw new Error("This computer is connected only to show its room. To let it work, connect it with a new code: node agnozia-runner.mjs connect CODE");
    await start(need());
  }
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
  } else if (command === "guard") {
    const [how, which] = rest;
    if (how === "on" || how === "off") {
      if (!GUARDS[which]) throw new Error(`Say in which assistant: ${Object.keys(GUARDS).join(", ")}`);
      if (how === "on") { need(); placeGuard(); await rulesNow(which); }
      const alsoQueue = how === "off" && installed().includes(which) && (readJson(own("queue.json"))?.on ?? []).includes(which);
      writeGuard(which, how === "on"); if (alsoQueue) writeGuard(which, true, true);
      console.log(how === "on" ? `Your mandates now hold in ${GUARDS[which].name} on this computer. ${GUARDS[which].after ?? "Start a new session there."}` : `The guard is gone from ${GUARDS[which].name}.`);
    }
    const on = installed(), kept = on.length && config?.token ? await rulesNow(on[0]).catch((e) => ({ trouble: e.message })) : null;
    console.log(`The guard is on in: ${on.map((g) => GUARDS[g].name).join(", ") || "no assistant"}`);
    if (kept?.trouble) console.log(kept.trouble); else if (kept) console.log(kept.stopped ? "Everything is stopped." : kept.rules.map((r) => `“${clean(r.title)}”: ${[r.read_only ? "reading only" : "", r.only_through ? `only through Agnozia: ${r.only_through.join(", ")}` : "", r.commands_never ? `never: ${r.commands_never.join(" · ")}` : "", r.commands_ask ? `asks you: ${r.commands_ask.join(" · ")}` : "", r.files_never ? `files: ${r.files_never.join(", ")}` : ""].filter(Boolean).map(clean).join("; ")}`).join("\n") || "No mandate says anything about computers yet.");
  } else if (command === "run") await runQueued(rest);
  else if (command === "queue") await showQueue(rest);
  else if (command === "monitor") await showMonitor(rest);
  else if (command === "monitor-serve") await serveMonitor();
  else if (command === "queue-start") spawn(process.execPath, [SELF, "queue-serve"], { detached: true, stdio: "ignore", windowsHide: true, cwd: os.homedir() }).unref();
  else if (command === "queue-serve") { try { await (await serveQueue()).ended; } catch (e) { if (e.code !== "EADDRINUSE") throw e; } process.exit(0); }
  else if (command === "hook") {
    // Called by an assistant, never by a person.
    let text = "";
    for await (const d of process.stdin) { text += d; if (text.length > MOST_OUTPUT) break; }
    const out = await answerHook(rest[0], text, rest[1] === "--rules" ? rest[2] : null, rest.includes(TURNS));
    if (out) process.stdout.write(JSON.stringify(out));
  } else if (command === "changes") {
    // Called by Claude Code while it works on a task of a plan, never by a person.
    let text = "";
    for await (const d of process.stdin) { text += d; if (text.length > MOST_OUTPUT) break; }
    const out = rest[0] ? answerChanges(text, rest[0]) : null;
    if (out) process.stdout.write(JSON.stringify(out));
  } else if (command === "disconnect") {
    const on = Object.keys(GUARDS).filter(entryIn);
    rmSync(FILE, { force: true });
    for (const g of on) try { writeGuard(g, false); } catch (e) { console.log(`The guard could not be taken out of ${GUARDS[g].name}. ${clean(e.message)}`); }
    console.log("Forgotten here. Remove the computer on the Plans page too."); }
  else console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(2, 19).map((l) => l.replace(/^ \* ?/, "")).join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main(process.argv.slice(2)).catch((e) => { console.error(clean(e.message)); process.exitCode = 1; });
