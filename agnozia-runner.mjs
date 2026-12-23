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
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const VERSION = "1.4.1";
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
    { command: "claude", exec: (role, o = {}) => ["-p", "--output-format", "json", "--permission-mode", role === "work" ? "acceptEdits" : "default", "--allowedTools", "WebSearch", ...(o.alone ? ["--strict-mcp-config"] : []), ...(o.settings ? ["--settings", o.settings] : [])], read: claudeSaid },
  ],
  codex: [
    { command: "codex-acp", acp: [] },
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
  return shell ? spawn([`"${file}"`, ...args.map((a) => (/[\s\\]/.test(a) ? `"${a}"` : a))].join(" "), { ...options, shell, windowsHide: true }) : spawn(file, args, { ...options, windowsHide: true, detached: !WINDOWS });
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
/** The command itself, without what stands around it ("sudo", "env A=b", "bash -c"), and what it starts in turn. */
function unwrapped(words, targets, deep) {
  let w = [...words], set = false, folder = null;
  for (;;) {
    while (w.length && /^[A-Za-z_]\w*\+?=/.test(w[0])) { set = true; w.shift(); }
    if (!w.length || !AROUND.has(programOf(w[0]))) break;
    w.shift();
    while (w.length && /^(-.*|\d+[smh]?)$/.test(w[0])) w.shift();
  }
  const p = programOf(w[0] ?? ""), rest = w.slice(1), more = [];
  if (SHELLS.test(p) || p === "eval") { const i = p === "eval" ? 0 : rest.findIndex((x) => /^(-\w*c|\/c|-command)$/i.test(x)) + 1; if ((p === "eval" || i > 0) && deep < 5) more.push(...commandsIn(rest.slice(i).join(" "), deep + 1)); if (more.length) return targets.length ? [...more, { program: "", words: [], targets, set, folder }] : more; }
  if (p === "git") while (rest.length && rest[0].startsWith("-")) { const o = rest.shift(); if (/^(-C|-c|--git-dir|--work-tree|--exec-path|--namespace|--config-env)$/.test(o)) { const v = rest.shift(); if (o === "-C") folder = v ?? null; else set = true; } else if (!/^(--no-pager|-P|--version|--help)$/.test(o)) set = true; }
  if (p === "find") for (let i; (i = rest.findIndex((x) => /^-(exec|ok)(dir)?$/.test(x))) >= 0; ) { const j = rest.findIndex((x, n) => n > i && (x === ";" || x === "+")), part = rest.splice(i, (j < 0 ? rest.length : j + 1) - i); more.push(...unwrapped(part.slice(1).filter((x) => x !== ";" && x !== "+"), [], deep + 1)); }
  return [{ program: p, words: [p, ...rest], targets, set, folder }, ...more];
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
/** A command that only looks. In doubt it does not. */
function looking(c, clis = []) {
  const [, a, ...more] = c.words, w = c.words.slice(1);
  if (c.set || !c.program || c.targets.some((t) => !NOWHERE.test(t))) return false;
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
export const GUARDS = {
  claude: { name: "Claude Code", ask: true, tell: (a, why) => says("PreToolUse", a === "ask" ? "ask" : "deny", why), file: [".claude", "settings.json"], make: () => ({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "node", args: [own("guard.mjs"), "hook", "claude"], timeout: 20, onFailure: "block" }] }] } }) },
  codex: { name: "Codex", tell: (a, why) => says("PreToolUse", "deny", why), file: [".codex", "hooks.json"], make: (run) => ({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: run, timeout: 20 }] }] } }), after: "Type /hooks in Codex, look at the new entry and trust it. Until then Codex leaves it out." },
  cursor: { name: "Grok Build (Cursor)", ask: (event) => event !== "pretooluse", yes: { permission: "allow" }, tell: (a, why) => ({ permission: a === "ask" ? "ask" : "deny", user_message: why, agent_message: why }), file: [".cursor", "hooks.json"], make: (run) => ({ version: 1, hooks: Object.fromEntries(["beforeShellExecution", "beforeMCPExecution", "preToolUse"].map((k) => [k, [{ command: run, timeout: 20, failClosed: true }]])) }) },
  grok: { name: "Grok Build in the terminal", tell: (a, why) => ({ decision: "deny", reason: why }), file: [".grok", "hooks", "agnozia-guard.json"], make: (run) => ({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: run, timeout: 20, failClosed: true }] }] } }) },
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
const installed = () => Object.keys(GUARDS).filter((g) => { try { return slashes(readFileSync(guardFile(g), "utf8")).replace(/\/+/g, "/").includes(slashes(own("guard.mjs"))); } catch { return false; } });
/** Puts ours beside what is there. A file that cannot be read stops here: it is never overwritten. */
export function join(old, ours) {
  if (Array.isArray(ours)) return [...(Array.isArray(old) ? old : []), ...ours];
  if (ours && typeof ours === "object") { const base = old && typeof old === "object" && !Array.isArray(old) ? old : {}; return { ...base, ...Object.fromEntries(Object.entries(ours).map(([k, v]) => [k, join(base[k], v)])) }; }
  return old ?? ours;
}
function writeGuard(g, on) {
  // Behind a link the real file is written, and it keeps its own rights: such files can hold keys.
  const file = real(guardFile(g)), text = existsSync(file) ? readFileSync(file, "utf8").replace(/^\uFEFF/, "") : "";
  if (!on && !text) return;
  let old;
  try { old = text.trim() ? JSON.parse(text) : {}; if (!old || typeof old !== "object" || Array.isArray(old)) throw new Error(); old = without(old); } catch { throw new Error(`${file} is not readable as JSON, so it stays as it is. Correct it first, then try again.`); }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.agnozia`, `${JSON.stringify(on ? join(old, GUARDS[g].make(`node "${own("guard.mjs")}" hook ${g}`)) : old, null, 2)}\n`, { mode: text ? statSync(file).mode & 0o777 : 0o600 }); renameSync(`${file}.agnozia`, file);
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
export async function answerHook(g, text, rulesFile = null) {
  const as = GUARDS[g];
  if (!as) return null;
  let step = null;
  try {
    step = stepOf(JSON.parse(text.replace(/^\uFEFF/, "")));
    if (step.event && !/^(pre|before)/.test(step.event)) return null;
    const known = readJson(own("guard.json"))?.own ?? [];
    // Agnozia's own connection can have any name; only it has this tool.
    if (step.kind === "connection" && /(^|_)get_agnozia_context$/.test(step.tool) && !known.includes(step.key)) writeFileSync(own("guard.json"), JSON.stringify({ own: [...known, step.key].slice(-50) }));
    if (step.kind === "look" || step.kind === "elsewhere" || step.twice) return as.yes ?? null;
    const policy = rulesFile ? readJson(rulesFile) ?? (() => { throw new Error("The rules of this task could not be read."); })() : await rulesNow(g);
    if (!policy) return as.yes ?? null;
    const r = judge(policy, step, known), can = typeof as.ask === "function" ? as.ask(step.event) : as.ask === true;
    if (r.answer === "allow") return as.yes ?? null;
    if (r.mandate_id && !rulesFile) writeFileSync(own("held.jsonl"), `${JSON.stringify({ mandate_id: r.mandate_id, rule: r.rule })}\n`, { flag: "a", mode: 0o600 });
    return r.answer === "ask" && !can ? as.tell("no", alone(r.why)) : as.tell(r.answer, `Agnozia’s guard, which the user of this computer switched on, held this step back. ${r.why}.`);
  } catch (e) {
    return step?.kind === "look" ? as.yes ?? null : as.tell("no", `${e instanceof SyntaxError ? "Agnozia's guard did not understand this step" : clean(e.message)} So it is held back. The person can look with: node agnozia-runner.mjs guard`);
  }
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
      const held = heldInTask(job.task, c, cwd);
      let allowed = held === "no" ? false : mayWithoutAsking(c, job.task.role, cwd);
      if (held === "ask") allowed = null;
      if (allowed === null) allowed = await askPerson([c.title || c.kind || "Something it may not do by itself", c.rawInput ? JSON.stringify(c.rawInput).slice(0, 1500) : ""].filter(Boolean).join("\n"), { here: held === "ask" || needsHere(c, cwd) });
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
  let at = path.join(HOME, "work", task.attempt), copy = null, wrong = null, rules = null, start = null;
  try {
    if (task.repo) { if (!folder) throw new Error(`There is no folder for ${task.repo} on this computer.`); copy = await copyFor(task, folder); at = copy.at; } else mkdirSync(at, { recursive: true });
    // Stopped while the copy was being made: then nothing is started any more.
    if (job.over) throw new Error("Stopped.");
    start = copy ? (await git(at, "rev-parse", "HEAD")).out : null;
    // Limits on what it does while it works need a program that can be started under them: Claude Code with the guard; Codex alone and without writing, but not with rules for commands.
    const limits = task.policy?.rules ?? [], only = limits.some((r) => r.only_through?.length), readOnly = limits.some((r) => r.read_only), commandRules = limits.some((r) => r.commands_never?.length || r.commands_ask?.length);
    if (only || readOnly || commandRules) {
      if (program.acp) program = (PROGRAMS[task.kind] ?? []).map((w) => ({ ...w, file: w.exec && find(w.command) })).find((w) => w.file) ?? program;
      if (program.acp || (commandRules && program.command !== "claude")) return { ...about, given_back: true, unable: true, trouble: `A mandate limits what AIs may do on this computer, and ${program.command} cannot be held to it while it works.` };
    }
    const o = { alone: only, readOnly };
    if (program.command === "claude" && task.policy?.rules?.length) {
      placeGuard();
      rules = own(`task-${task.attempt}.json`); o.settings = own(`task-${task.attempt}-settings.json`);
      writeFileSync(rules, JSON.stringify(task.policy), { mode: 0o600 });
      const hook = GUARDS.claude.make(); hook.hooks.PreToolUse[0].hooks[0].args.push("--rules", rules);
      writeFileSync(o.settings, JSON.stringify(hook), { mode: 0o600 });
    }
    const prompt = [task.prompt, ...(copy?.notes ?? [])].join("\n\n");
    const r = program.acp ? await acpOnce(job, program, prompt, at, askPerson) : await execOnce(job, program, prompt, at, o);
    const commands = [];
    for (const c of task.commands) {
      if (job.over) break;
      const held = judge(task.policy, { kind: "command", command: c.ref, cwd: at }).answer;
      if (held === "no") { commands.push({ ...c, ok: false, note: `“${c.ref}” was not run: a mandate forbids it on computers.`.slice(0, 500) }); continue; }
      // A command runs only after the person at this computer allowed it once, for this project; where a mandate asks for them each time, every time.
      if (!(await askPerson(`Run this test of the plan in ${task.repo ?? "a new folder"}?\n${c.ref}`, { here: true, remember: held === "ask" ? null : `${task.repo ?? ""}\n${c.ref}` }))) { commands.push({ ...c, ok: false, note: `“${c.ref}” was not run: it was not allowed on the computer.`.slice(0, 500) }); continue; }
      commands.push(await commandRun(job, c, at));
    }
    if (job.over) throw new Error("Stopped.");
    const back = copy && task.role === "work" ? await putBack(task, at, start) : { back: [], left: [] };
    if (copy && task.role === "work") wrong = await keep(task, at);
    const more = [putBackText(back), wrong ?? ""].filter(Boolean).join("\n\n");
    return { ...about, text: more ? `${r.text}\n\n${more}` : r.text, ...(r.cost !== undefined ? { cost: r.cost } : {}), ...(copy && task.role === "work" ? { branch: task.branch } : {}), ...(commands.length ? { commands } : {}) };
  } catch (e) {
    if (copy && task.role === "work") { const back = await putBack(task, at, start); wrong = [putBackText(back), (await keep(task, at)) ?? ""].filter(Boolean).join(" ") || null; }
    const why = e instanceof Error ? e.message : "It did not work.", where = copy && task.role === "work" ? ` What was changed until then is on the branch ${task.branch}.` : "";
    if (!job.over && cannotWork(why)) return { ...about, given_back: true, unable: true, trouble: `${program.command} cannot work on this computer just now: ${why}`.slice(0, 2000) };
    return { ...about, trouble: `${job.over ? "The computer was stopped." : why}${wrong ? ` ${wrong}` : where}`.slice(0, 2000), ...(job.over ? { given_back: true } : {}) };
  } finally {
    if (rules) for (const f of [rules, own(`task-${task.attempt}-settings.json`)]) rmSync(f, { force: true });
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
  if (installed().length) placeGuard();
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
  } else if (command === "guard") {
    const [how, which] = rest;
    if (how === "on" || how === "off") {
      if (!GUARDS[which]) throw new Error(`Say in which assistant: ${Object.keys(GUARDS).join(", ")}`);
      if (how === "on") { need(); placeGuard(); await rulesNow(which); }
      writeGuard(which, how === "on");
      console.log(how === "on" ? `Your mandates now hold in ${GUARDS[which].name} on this computer. ${GUARDS[which].after ?? "Start a new session there."}` : `The guard is gone from ${GUARDS[which].name}.`);
    }
    const on = installed(), kept = on.length && config?.token ? await rulesNow(on[0]).catch((e) => ({ trouble: e.message })) : null;
    console.log(`The guard is on in: ${on.map((g) => GUARDS[g].name).join(", ") || "no assistant"}`);
    if (kept?.trouble) console.log(kept.trouble); else if (kept) console.log(kept.stopped ? "Everything is stopped." : kept.rules.map((r) => `“${clean(r.title)}”: ${[r.read_only ? "reading only" : "", r.only_through ? `only through Agnozia: ${r.only_through.join(", ")}` : "", r.commands_never ? `never: ${r.commands_never.join(" · ")}` : "", r.commands_ask ? `asks you: ${r.commands_ask.join(" · ")}` : "", r.files_never ? `files: ${r.files_never.join(", ")}` : ""].filter(Boolean).map(clean).join("; ")}`).join("\n") || "No mandate says anything about computers yet.");
  } else if (command === "hook") {
    // Called by an assistant, never by a person.
    let text = "";
    for await (const d of process.stdin) { text += d; if (text.length > MOST_OUTPUT) break; }
    const out = await answerHook(rest[0], text, rest[1] === "--rules" ? rest[2] : null);
    if (out) process.stdout.write(JSON.stringify(out));
  } else if (command === "disconnect") {
    const on = installed();
    rmSync(FILE, { force: true });
    for (const g of on) try { writeGuard(g, false); } catch (e) { console.log(`The guard could not be taken out of ${GUARDS[g].name}. ${clean(e.message)}`); }
    console.log("Forgotten here. Remove the computer on the Plans page too."); }
  else console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(2, 17).map((l) => l.replace(/^ \* ?/, "")).join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main(process.argv.slice(2)).catch((e) => { console.error(clean(e.message)); process.exitCode = 1; });
