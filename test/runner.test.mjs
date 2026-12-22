// Tests of the program with stand-ins only: no network, no secrets. Run with `npm test` (node --test).
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const dir = mkdtempSync(path.join(os.tmpdir(), "agnozia-runner-test-"));
process.env.AGNOZIA_HOME = path.join(dir, "home");
const r = await import("../agnozia-runner.mjs");

test("reads what Claude Code and Codex answer", () => {
  assert.equal(r.claudeSaid('noise {"type":"result","is_error":false,"result":"DONE","total_cost_usd":0.02}').text, "DONE");
  const codex = ['{"type":"item.completed","item":{"type":"agent_message","text":"DONE"}}'].join("\n");
  assert.equal(r.codexSaid(codex).text, "DONE");
});

test("takes only tasks with a plain id and branches of its own", () => {
  assert.equal(r.taskProblem({ attempt: "3f1c2a9e-1b2c-4d5e-8f90-0123456789ab", repo: "acme/web", branch: "agnozia/3f1c2a9e-2", after: ["agnozia/3f1c2a9e-1"] }), null);
  assert.equal(r.taskProblem({ attempt: "3f1c2a9e", repo: null }), null);
  for (const attempt of ["../..", "", "a/b", "..\\x", null, "x".repeat(65)]) assert.ok(r.taskProblem({ attempt, repo: null }), String(attempt));
  for (const branch of ["main", "master", "agnozia/../main", "agnozia/x.lock", "agnozia/.hidden", "-agnozia/x", "agnozia/", "refs/heads/agnozia/x"]) assert.ok(r.taskProblem({ attempt: "a1", repo: "acme/web", branch, after: [] }), branch);
  assert.ok(r.taskProblem({ attempt: "a1", repo: "acme/web", branch: "agnozia/ok-1", after: ["develop"] }));
});

test("asks before anything but reading and changing ordinary files in its own copy", () => {
  const cwd = path.join(dir, "copy");
  mkdirSync(path.join(cwd, "src"), { recursive: true });
  const call = (kind, ...paths) => ({ kind, locations: paths.map((p) => ({ path: p })) });
  assert.equal(r.mayWithoutAsking(call("read", "src/a.ts"), "work", cwd), true);
  assert.equal(r.mayWithoutAsking(call("edit", "src/a.ts"), "work", cwd), true);
  // A checker never changes files: refused without a question.
  assert.equal(r.mayWithoutAsking(call("edit", "src/a.ts"), "check", cwd), false);
  for (const p of [".git/config", ".GIT/config", ".github/workflows/x.yml", ".claude/settings.json", ".husky/pre-commit", "src/.env", "../outside.txt", path.join(os.homedir(), ".ssh", "authorized_keys")]) {
    assert.equal(r.mayWithoutAsking(call("edit", p), "work", cwd), null, p);
  }
  assert.equal(r.mayWithoutAsking(call("execute", "src/a.ts"), "work", cwd), null);
  assert.equal(r.mayWithoutAsking(call("edit"), "work", cwd), null);
  // A link inside the copy that points outside it counts as outside.
  try {
    symlinkSync(dir, path.join(cwd, "src", "out"), "junction");
    assert.equal(r.mayWithoutAsking(call("edit", "src/out/x.txt"), "work", cwd), null);
  } catch (e) { if (e.code !== "EPERM") throw e; }
});

test("knows when an AI is signed out or used up", () => {
  assert.equal(r.cannotWork("You've hit your session limit · resets 7pm"), true);
  assert.equal(r.cannotWork("The tests failed"), false);
});

test("names projects without anything from the address but owner and name", () => {
  assert.equal(r.repoName("git@github.com:acme/web.git", "/x/web"), "acme/web");
  assert.equal(r.repoName("", path.join("x", "my web")), "local/my-web");
});

test("installs only a newer version that the key signed", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519"), key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const bytes = Buffer.from("export const VERSION = \"9.0.0\";\n"), sha256 = createHash("sha256").update(bytes).digest("hex");
  const signed = (version, hash = sha256, k = privateKey) => ({ version, sha256: hash, signature: sign(null, Buffer.from(`agnozia-runner ${version} ${hash}`), k).toString("base64") });
  assert.equal(r.signedUpdate(signed("9.0.0"), bytes, "1.0.0", key), true);
  assert.equal(r.signedUpdate(signed("9.0.0"), Buffer.from("other"), "1.0.0", key), false);
  assert.equal(r.signedUpdate(signed("0.9.0"), bytes, "1.0.0", key), false);
  assert.equal(r.signedUpdate(signed("9.0.0", sha256, generateKeyPairSync("ed25519").privateKey), bytes, "1.0.0", key), false);
  assert.equal(r.isNewer("1.10.0", "1.9.9"), true);
});

test("starts Claude through the Agent Client Protocol only with an API key", () => {
  const acp = r.PROGRAMS.claude_code.find((w) => w.acp);
  const before = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  assert.equal(acp.only(), false);
  process.env.ANTHROPIC_API_KEY = "test";
  assert.equal(acp.only(), true);
  if (before === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = before;
});

test("tests of a plan run with a short list of variables, without keys and tokens", () => {
  const env = r.testEnvironment({ PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "k", GITHUB_TOKEN: "t", DB_PASSWORD: "p", AWS_REGION: "x", JAVA_HOME: "/j", MY_SETTING: "s" });
  assert.deepEqual(Object.keys(env).sort(), ["CI", "GIT_TERMINAL_PROMPT", "HOME", "JAVA_HOME", "PATH"]);
});

test("names no folder of the computer to Agnozia", () => {
  assert.equal(r.tidy("failed in /srv/me/work/x.js"), "failed in …/x.js");
  assert.equal(r.tidy("D:\\work\\p\\a.ts:3"), "…/a.ts:3");
  assert.equal(r.tidy("see https://www.agnozia.app/plans"), "see https://www.agnozia.app/plans");
});

test("commands and anything outside the copy need a yes on the computer", () => {
  const cwd = path.join(dir, "copy");
  mkdirSync(cwd, { recursive: true });
  assert.equal(r.needsHere({ kind: "edit", locations: [{ path: path.join(cwd, "a.ts") }] }, cwd), false);
  assert.equal(r.needsHere({ kind: "execute", locations: [{ path: path.join(cwd, "a.ts") }] }, cwd), true);
  assert.equal(r.needsHere({ kind: "edit", locations: [{ path: path.join(dir, "elsewhere.ts") }] }, cwd), true);
  assert.equal(r.needsHere({ kind: "other" }, cwd), true);
});

test("does not believe answers that are too long", async () => {
  assert.deepEqual(await r.within(new Response("{\"a\":1}"), 100), { a: 1 });
  await assert.rejects(r.within(new Response("x".repeat(200)), 100), /too long/);
});
