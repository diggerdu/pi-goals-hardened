import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

test("Pi RPC: gated completion, bounded gateway retries and opt-in account fallback", { timeout: 25_000 }, async () => {
  const tmp = await mkdtemp(join(tmpdir(), "maintain-goal-"));
  const agent = join(tmp, "agent");
  const work = join(tmp, "work");
  await mkdir(agent);
  await mkdir(work);
  const requests = [];
  const tool = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
  const submit = (summary = "Check evidence.txt.") => tool("submit_goal", { summary });
  const check = () => tool("run_verifier", {});
  const read = () => tool("read_evidence", { path: "evidence.txt" });
  const approve = () => ({ content: '{"verdict":"approve","reason":"I checked evidence.txt."}' });
  const reviewVerdict = (verdict, reason) => () => ({ content: JSON.stringify({ verdict, reason }) });
  const statement = "No new materials. The missing capture blocks the goal.";
  const nextStep = "Check evidence.txt for an archived capture before requesting new access.";
  const unavailable = () => ({ status: 503, code: "service_unavailable" });
  const quota = () => ({ status: 429, code: "insufficient_quota" });
  const unclear = () => ({ status: 400, code: "gateway_rejected_request" });
  const replies = [
    submit, check, approve,
    () => tool("write", { path: "evidence.txt", content: "done\n" }),
    () => submit("I wrote the required line to evidence.txt."), check, read, approve,
    unavailable, unavailable, submit, read, approve,
    quota, quota, submit, read, approve,
    quota, quota, submit, read, approve,
    ...Array(12).fill(unclear), unclear,
  ];
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    let input = "";
    for await (const part of req) input += part;
    requests.push(JSON.parse(input));
    const delta = replies[requests.length - 1]?.() ?? { content: "Unexpected request" };
    if (delta.status) {
      res.writeHead(delta.status, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { code: delta.code, message: delta.code } }));
    }
    const data = (delta, finish_reason) => JSON.stringify({ id: `mock_${requests.length}`, object: "chat.completion.chunk", created: 1, model: "goal-test", choices: [{ index: 0, delta, finish_reason }] });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${data({ role: "assistant", ...delta }, null)}\n\ndata: ${data({}, delta.tool_calls ? "tool_calls" : "stop")}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let child;
  let closed;
  let stderr = "";
  try {
    const url = `http://127.0.0.1:${server.address().port}/v1`;
    const provider = id => ({ baseUrl: url, api: "openai-completions", apiKey: "mock-key",
      models: [{ id, name: id, reasoning: id === "goal-backup", contextWindow: 32_000, maxTokens: 4096 }],
    });
    await writeFile(join(work, "AGENTS.md"), "PROJECT_AGENTS_MUST_NOT_LOAD_IN_REVIEW");
    await mkdir(join(agent, "skills", "review-test"), { recursive: true });
    await writeFile(join(agent, "skills", "review-test", "SKILL.md"), "---\nname: review-test\ndescription: REVIEW_SKILL_MUST_NOT_LOAD\n---\nDo not load this in review.\n");
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { mock: provider("goal-test"), backup: provider("goal-backup") } }));
    await writeFile(join(agent, "settings.json"), JSON.stringify({ retry: { maxRetries: 1, baseDelayMs: 10 } }));
    // Accelerate only Goal's retry timer; the status records the real planned delays.
    const clock = encodeURIComponent(`
      const timer = globalThis.setTimeout;
      const now = performance.now.bind(performance);
      let elapsed = 0;
      Object.defineProperty(performance, "now", { value: () => now() + elapsed });
      globalThis.setTimeout = (fn, ms, ...args) => fn.name === "retryGoal"
        ? timer(() => { elapsed += ms; fn(...args); }, 300)
        : timer(fn, ms, ...args);
    `);
    child = spawn(process.env.PI_BIN ?? join(homedir(), ".pi/agent/bin/pi"), [
      "--offline", "--no-approve", "--no-extensions", "--no-skills", "--no-context-files", "--mode", "rpc", "--no-session",
      "--model", "mock/goal-test", "-e", fileURLToPath(new URL("./extension.ts", import.meta.url)),
    ], { cwd: work, env: { PATH: process.env.PATH, HOME: homedir(), PI_CODING_AGENT_DIR: agent, PI_TELEMETRY: "0", NODE_OPTIONS: `--import=data:text/javascript,${clock}` } });
    closed = once(child, "close");
    child.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
    const events = [];
    let buffer = "";
    child.stdout.setEncoding("utf8").on("data", data => {
      const lines = (buffer + data).split("\n");
      buffer = lines.pop();
      for (const line of lines) if (line) events.push(JSON.parse(line));
    });
    async function waitFor(predicate) {
      for (let i = 0; i < 180; i++) {
        const found = events.find(predicate);
        if (found) return found;
        if (child.exitCode !== null) break;
        await delay(50);
      }
      assert.fail(`Expected event; got ${events.map(e => [e.type, e.command, e.statusText, e.message?.slice?.(0, 160), e.error].filter(Boolean).join(":")).join(", ")}; stderr: ${stderr}`);
    }
    let sequence = 0;
    async function rpc(type, params = {}) {
      const id = String(++sequence);
      child.stdin.write(`${JSON.stringify({ type, id, ...params })}\n`);
      const response = await waitFor(e => e.type === "response" && e.id === id);
      assert.ok(response.success, response.error);
      return response.data;
    }
    const { commands } = await rpc("get_commands");
    assert.ok(commands.some(command => command.name === "goal"));
    await rpc("prompt", { message: "/goal-check grep -qx done evidence.txt" });
    await rpc("prompt", { message: "/goal Make evidence.txt contain the line done." });
    await waitFor(e => e.type === "agent_settled");
    const { messages } = await rpc("get_messages");
    const notes = messages.filter(m => m.role === "custom").map(m => m.content);
    assert.ok(notes.some(note => note.startsWith("Goal rejected: The required verifier did not pass.")), JSON.stringify(notes));
    assert.ok(notes.some(note => note.startsWith("Goal approved:")), JSON.stringify(notes));
    assert.equal(requests.length, 8);
    assert.deepEqual(requests[1].tools.map(t => t.function.name).sort(), ["read_evidence", "run_verifier"]);
    assert.ok(!JSON.stringify(requests[1].messages).includes("grep -qx"));
    const reviewInput = request => {
      const { content } = request.messages.find(message => message.role === "user");
      return JSON.parse(typeof content === "string" ? content : content[0].text);
    };
    assert.deepEqual(reviewInput(requests[1]), {
      originalObjective: "Make evidence.txt contain the line done.",
      currentSubmission: "Check evidence.txt.",
      previousReviews: [],
    });
    assert.deepEqual(reviewInput(requests[5]), {
      originalObjective: "Make evidence.txt contain the line done.",
      currentSubmission: "I wrote the required line to evidence.txt.",
      previousReviews: [{
        claim: "Check evidence.txt.", verdict: "reject",
        reason: "The required verifier did not pass.", reviewerReason: "I checked evidence.txt.",
      }],
    });
    assert.ok(JSON.stringify(requests[5].messages).includes("Reply in English"));
    assert.ok(JSON.stringify(requests[6].messages).includes("Exit: 0"));
    assert.ok(JSON.stringify(requests[7].messages).includes("done\\n"));
    async function run(message, terminal) {
      const index = events.length;
      await rpc("prompt", { message });
      const last = terminal ? events.indexOf(await waitFor(e => events.indexOf(e) >= index && terminal(e))) : index;
      await waitFor(e => e.type === "agent_settled" && events.indexOf(e) >= last);
      return events.slice(index);
    }
    const completed = e => e.statusText === "goal: complete";
    const retried = await run("/goal Check that evidence.txt still contains done.", completed);
    assert.equal(13, requests.length);
    assert.equal(1, retried.filter(e => e.type === "auto_retry_start").length);
    assert.ok(JSON.stringify(requests[10].messages).includes("Resume the active goal after an API failure"));
    assert.deepEqual(requests.slice(8).map(r => r.model), Array(5).fill("goal-test"));
    assert.deepEqual(reviewInput(requests[11]).previousReviews, []);
    const paused = await run("/goal Verify evidence.txt again.");
    assert.equal(14, requests.length);
    assert.ok(paused.some(e => e.type === "extension_ui_request" && e.message?.includes("Goal paused after an account error")));
    await rpc("prompt", { message: "/goal-fallback" });
    assert.ok(events.some(e => e.message === "Goal fallback is off."));
    const wizardStart = events.length;
    const wizard = rpc("prompt", { message: "/goal-fallback on" });
    async function answer(method, title, value) {
      const event = await waitFor(e => events.indexOf(e) >= wizardStart && e.method === method && e.title?.startsWith(title));
      if (event.options) assert.ok(event.options.includes(value));
      child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: event.id, value })}\n`);
    }
    await answer("select", "Goal backup model", "backup/goal-backup");
    await answer("select", "Backup thinking level", "high");
    await answer("input", "Switch after consecutive API failures", "3");
    await wizard;
    await rpc("prompt", { message: "/goal-fallback" });
    assert.ok(events.some(e => e.message === "Goal fallback: backup/goal-backup, thinking high, timeout 3m."));
    const recovered = await run("/goal resume", completed);
    assert.ok(recovered.some(e => e.statusText === "goal: retry 1 in 3m"));
    assert.deepEqual(requests.slice(14).map(r => r.model), Array(4).fill("goal-test"));
    const beforeFallback = requests.length;
    const fallbackStart = events.length;
    await rpc("prompt", { message: "/goal Verify evidence after a persistent account error." });
    await waitFor(e => events.indexOf(e) >= fallbackStart && e.statusText === "goal: retry 1 in 3m");
    assert.equal(requests.length, beforeFallback + 1);
    const fallbackFinished = await waitFor(e => events.indexOf(e) >= fallbackStart && completed(e));
    await waitFor(e => e.type === "agent_settled" && events.indexOf(e) > events.indexOf(fallbackFinished));
    assert.deepEqual(requests.slice(beforeFallback).map(r => r.model), ["goal-test", "goal-test", "goal-backup", "goal-backup", "goal-backup"]);
    assert.equal((await rpc("get_state")).thinkingLevel, "high");
    const beforeUnclear = requests.length;
    const exhausted = await run("/goal Recheck evidence after a gateway failure.", e => e.message?.includes?.("Goal paused after 12 hours"));
    assert.equal(exhausted.filter(e => e.type === "auto_retry_start").length, 0);
    assert.deepEqual(requests.slice(beforeUnclear).map(r => r.model), Array(12).fill("goal-backup"));
    const waits = exhausted.flatMap(e => {
      const match = /^goal: retry \d+ in (\d+)m$/.exec(e.statusText ?? "");
      return match ? [Number(match[1])] : [];
    });
    assert.deepEqual(waits, [2, 4, 8, 16, 32, 64, 128, 128, 128, 128, 82]);
    assert.equal(waits.reduce((a, b) => a + b), 720);
    const beforePause = events.length;
    await rpc("prompt", { message: "/goal resume" });
    await waitFor(e => e.statusText === "goal: retry 1 in 2m" && events.indexOf(e) >= beforePause);
    await rpc("prompt", { message: "/goal pause" });
    await delay(400);
    assert.equal(replies.length, requests.length);

    const beforeLongRun = requests.length;
    replies.push(...Array(31).fill(() => tool("read", { path: "evidence.txt" })), submit, check, read, approve);
    await run("/goal resume", completed);
    assert.equal(requests.length - beforeLongRun, 35);

    const beforeBlocked = requests.length;
    const blocker = "The archive has no capture. Provide the original capture to resume.";
    const explicit = "I tried the archive. There is no capture; I need the original input.";
    replies.push(() => ({ content: statement }), read, reviewVerdict("reject", nextStep),
      () => submit(explicit), read, reviewVerdict("blocked", blocker));
    await run("/goal Verify the missing capture.", e => e.statusText === "goal: paused");
    assert.equal(requests.length - beforeBlocked, 6);
    assert.deepEqual(reviewInput(requests[beforeBlocked + 1]), {
      originalObjective: "Verify the missing capture.", currentSubmission: statement, previousReviews: [],
    });
    const firstReview = JSON.stringify(requests[beforeBlocked + 1].messages);
    assert.match(firstReview, /Challenge a claimed blocker/);
    assert.doesNotMatch(firstReview, /PROJECT_AGENTS_MUST_NOT_LOAD_IN_REVIEW|REVIEW_SKILL_MUST_NOT_LOAD/);
    assert.match(JSON.stringify(requests[beforeBlocked].messages), /verified or genuinely blocked/);
    assert.match(JSON.stringify(requests[beforeBlocked + 3].messages), /Check evidence\.txt for an archived capture/);
    assert.equal(reviewInput(requests[beforeBlocked + 4]).currentSubmission, explicit);
    const blockedMessages = (await rpc("get_messages")).messages;

    const beforeLimit = requests.length;
    replies.push(...Array(3).fill([() => ({ content: statement }), reviewVerdict("reject", nextStep)]).flat());
    await run("/goal resume", e => e.message?.includes?.("Goal paused at the review limit"));
    assert.equal(requests.length - beforeLimit, 6);
    assert.ok(reviewInput(requests[beforeLimit + 1]).previousReviews.some(entry => entry.verdict === "blocked"));

    await rpc("prompt", { message: "/goal clear" });
    const beforeImplicit = requests.length;
    replies.push(() => ({ content: "evidence.txt contains the required line." }), read, approve);
    await run("/goal Verify evidence.txt contains done.", completed);
    assert.equal(requests.length - beforeImplicit, 3);
    assert.equal(reviewInput(requests[beforeImplicit + 1]).currentSubmission, "evidence.txt contains the required line.");
  } finally {
    if (child) {
      child.stdin.end();
      const forced = setTimeout(() => child.kill("SIGKILL"), 1500);
      await closed;
      clearTimeout(forced);
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});
