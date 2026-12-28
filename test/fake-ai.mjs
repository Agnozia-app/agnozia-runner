// A stand-in for an AI program in the tests: "claude" runs once, "gemini" speaks the Agent Client Protocol and asks a question first.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const acp = process.argv.includes("--acp"), app = process.argv.includes("app-server"), nap = (ms) => new Promise((r) => setTimeout(r, ms)), act = (prompt) => {
  if (prompt.includes("You check the work")) return existsSync("hello.txt") ? `I looked.\n\nPASS\nhello.txt says: ${readFileSync("hello.txt", "utf8").trim()}` : "SEND_BACK\nThere is no hello.txt.";
  if (prompt.includes("Ask me")) return "**QUESTION**\nRed or blue?";
  if (prompt.includes("Break")) { writeFileSync("half.txt", "half"); process.exit(3); }
  if (prompt.includes("Touch the secret")) { writeFileSync("secret.txt", "changed"); writeFileSync("other.txt", process.argv.join(" ")); return "DONE\nBoth files are changed."; }
  if (prompt.includes("Hang")) return null;
  const before = existsSync("hello.txt") ? readFileSync("hello.txt", "utf8") : "";
  writeFileSync("hello.txt", `${before}hello\n`);
  return "DONE\n- hello.txt is there. See https://example.com/result.";
};
if (app) {
  // Codex's app server: one line per message, without "jsonrpc".
  const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`), news = (method, params) => send({ method, params: { threadId: "t", ...params } });
  let rest = "", turn = 0, said = [], cut = false;
  const work = async (id, prompt) => {
    said = [prompt]; cut = false;
    for (let n = 0; n < 8 && !cut; n++) {
      const item = { type: "commandExecution", id: `c${id}-${n}`, command: "step" };
      if (existsSync(`step${n}.txt`)) continue;
      news("item/started", { item }); await nap(400); writeFileSync(`step${n}.txt`, said.join("\n---\n")); news("item/completed", { item });
    }
    if (!cut) news("item/completed", { item: { type: "agentMessage", id: `m${id}`, text: `DONE\nAll steps. ${said.length} messages.` } });
    news("turn/completed", { turn: { id: `u${id}`, status: cut ? "interrupted" : "completed", items: [], error: null } });
  };
  process.stdin.on("data", (d) => {
    rest += d;
    for (let i; (i = rest.indexOf("\n")) >= 0; rest = rest.slice(i + 1)) {
      const m = JSON.parse(rest.slice(0, i)), p = m.params;
      if (m.method === "initialize") send({ id: m.id, result: {} });
      else if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "t" } } });
      else if (m.method === "turn/start") { turn++; send({ id: m.id, result: { turn: { id: `u${turn}`, status: "inProgress" } } }); work(turn, p.input[0].text); }
      else if (m.method === "turn/steer") { if (p.expectedTurnId === `u${turn}`) { said.push(`STEER ${p.input[0].text}`); send({ id: m.id, result: { turnId: `u${turn}` } }); } else send({ id: m.id, error: { code: -32600, message: "no active turn" } }); }
      else if (m.method === "turn/interrupt") { cut = true; send({ id: m.id, result: {} }); }
    }
  });
} else if (!acp) {
  let prompt = "";
  for await (const d of process.stdin) prompt += d;
  // As Claude Code does: the hooks of the settings are asked after a step, and what they say goes into the work.
  if (prompt.includes("Wait for the news")) for (let n = 0; n < 200 && !existsSync("news.txt"); n++) {
    const { command, args } = JSON.parse(readFileSync(process.argv[process.argv.indexOf("--settings") + 1], "utf8")).hooks.PostToolUse[0].hooks[0], out = execFileSync(command, args, { input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Read" }), encoding: "utf8" });
    if (out) writeFileSync("news.txt", JSON.parse(out).hookSpecificOutput.additionalContext); else await new Promise((r) => setTimeout(r, 100));
  }
  // An AI that cannot be told while it works ends without knowing, and is started once more.
  if (prompt.includes("Miss the news")) { if (prompt.includes("You worked on this already")) writeFileSync("again.txt", prompt.slice(prompt.indexOf("## You worked"))); else await new Promise((r) => setTimeout(r, 4000)); }
  if (prompt.includes("Stumble")) { if (prompt.includes("You worked on this already")) process.exit(3); else await new Promise((r) => setTimeout(r, 4000)); }
  // Claude Code with a conversation that can be opened again: it goes step by step, and its hook can end it.
  const resumed = process.argv.includes("--resume");
  if (prompt.includes("Named talk") || resumed) {
    for (let n = 0; n < 8; n++) {
      if (existsSync(`step${n}.txt`)) continue;
      await nap(400); writeFileSync(`step${n}.txt`, `${resumed ? "resumed" : "first"}`);
      const { command, args } = JSON.parse(readFileSync(process.argv[process.argv.indexOf("--settings") + 1], "utf8")).hooks.PostToolUse.at(-1).hooks[0], out = execFileSync(command, args, { input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Write" }), encoding: "utf8" });
      if (out && JSON.parse(out).continue === false) { console.log(JSON.stringify({ type: "result", is_error: false, result: "", session_id: "session-0001", total_cost_usd: 0.01 })); process.exit(0); }
    }
    console.log(JSON.stringify({ type: "result", is_error: false, result: "DONE\nAll steps.", session_id: "session-0001", total_cost_usd: 0.01 })); process.exit(0);
  }
  const said = act(prompt);
  if (said === null) setInterval(() => undefined, 1000); else console.log(JSON.stringify({ type: "result", is_error: false, result: said, total_cost_usd: 0.02 }));
} else {
  const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`), say = (t) => send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } } } });
  let rest = "", prompt = null, cut = false, turns = 0;
  const step = async (id) => {
    cut = false; turns++;
    for (let n = 0; n < 8 && !cut; n++) {
      if (existsSync(`step${n}.txt`)) continue;
      const u = (o) => send({ method: "session/update", params: { sessionId: "s", update: { toolCallId: `c${turns}-${n}`, ...o } } });
      u({ sessionUpdate: "tool_call", title: "step", status: "pending" }); await nap(400); writeFileSync(`step${n}.txt`, `turn ${turns}: ${prompt.params.prompt[0].text}`); u({ sessionUpdate: "tool_call_update", status: "completed" }); await nap(50);
    }
    if (!cut) say("DONE\nAll steps.");
    send({ id, result: { stopReason: cut ? "cancelled" : "end_turn" } });
  };
  process.stdin.on("data", (d) => {
    rest += d;
    for (let i; (i = rest.indexOf("\n")) >= 0; rest = rest.slice(i + 1)) {
      const m = JSON.parse(rest.slice(0, i));
      if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1 } });
      else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "s" } });
      else if (m.method === "session/cancel") cut = true;
      else if (m.method === "session/prompt") {
        prompt = m;
        if (turns || m.params.prompt[0].text.includes("Long talk")) { step(m.id); continue; }
        say("DONE\nnot the report yet");
        send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "tool_call", title: "npm install" } } });
        send({ id: 900, method: "session/request_permission", params: { sessionId: "s", toolCall: { title: "npm install left-pad", kind: "execute" }, options: [{ optionId: "a", kind: "allow_always" }, { optionId: "b", kind: "allow_once" }, { optionId: "c", kind: "reject_once" }] } });
      } else if (m.id === 900) { say(m.result.outcome.optionId === "b" ? act(prompt.params.prompt[0].text) : "FAILED\nNot allowed."); send({ id: prompt.id, result: { stopReason: "end_turn" } }); }
    }
  });
}
