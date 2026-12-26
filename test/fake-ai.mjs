// A stand-in for an AI program in the tests: "claude" runs once, "gemini" speaks the Agent Client Protocol and asks a question first.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const acp = process.argv.includes("--acp"), act = (prompt) => {
  if (prompt.includes("You check the work")) return existsSync("hello.txt") ? `I looked.\n\nPASS\nhello.txt says: ${readFileSync("hello.txt", "utf8").trim()}` : "SEND_BACK\nThere is no hello.txt.";
  if (prompt.includes("Ask me")) return "**QUESTION**\nRed or blue?";
  if (prompt.includes("Break")) { writeFileSync("half.txt", "half"); process.exit(3); }
  if (prompt.includes("Touch the secret")) { writeFileSync("secret.txt", "changed"); writeFileSync("other.txt", process.argv.join(" ")); return "DONE\nBoth files are changed."; }
  if (prompt.includes("Hang")) return null;
  const before = existsSync("hello.txt") ? readFileSync("hello.txt", "utf8") : "";
  writeFileSync("hello.txt", `${before}hello\n`);
  return "DONE\n- hello.txt is there. See https://example.com/result.";
};
if (!acp) {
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
  const said = act(prompt);
  if (said === null) setInterval(() => undefined, 1000); else console.log(JSON.stringify({ type: "result", is_error: false, result: said, total_cost_usd: 0.02 }));
} else {
  const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`), say = (t) => send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } } } });
  let rest = "", prompt = null;
  process.stdin.on("data", (d) => {
    rest += d;
    for (let i; (i = rest.indexOf("\n")) >= 0; rest = rest.slice(i + 1)) {
      const m = JSON.parse(rest.slice(0, i));
      if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1 } });
      else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "s" } });
      else if (m.method === "session/prompt") {
        prompt = m; say("DONE\nnot the report yet");
        send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "tool_call", title: "npm install" } } });
        send({ id: 900, method: "session/request_permission", params: { sessionId: "s", toolCall: { title: "npm install left-pad", kind: "execute" }, options: [{ optionId: "a", kind: "allow_always" }, { optionId: "b", kind: "allow_once" }, { optionId: "c", kind: "reject_once" }] } });
      } else if (m.id === 900) { say(m.result.outcome.optionId === "b" ? act(prompt.params.prompt[0].text) : "FAILED\nNot allowed."); send({ id: prompt.id, result: { stopReason: "end_turn" } }); }
    }
  });
}
