// The draft tools, called through MCP against a fake Beeper that applies changes late, like the real one.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ENTRY, fakeHome } from "./helpers.mjs";
import { clearDraft, setDraft } from "../dist/drafts.js";

const FULL_ID = "!abc:beeper.local";
let draft, patches, others, http, client;

before(async () => {
  http = createServer(async (req, res) => {
    const reply = (code, body) => res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    const id = decodeURIComponent(new URL(req.url, "http://x").pathname.replace("/v1/chats/", ""));
    if (id !== "42" && id !== FULL_ID) {
      if (req.url.startsWith("/v1/")) others.push(`${req.method} ${req.url}`);
      return reply(404, { message: "not found" });
    }
    if (req.method === "PATCH") {
      let body = "";
      for await (const c of req) body += c;
      const next = JSON.parse(body).draft;
      patches.push(next);
      if (next && draft) return reply(400, { message: "draft is not empty" });
      // The real one stores the text as light HTML.
      setTimeout(() => (draft = next && { ...next, text: `<p>${next.text}</p>` }), 400);
      return reply(200, {});
    }
    if (req.method !== "GET") others.push(`${req.method} ${req.url}`);
    reply(200, { id: FULL_ID, localChatID: "42", title: "Note to self", network: "Beeper", draft });
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: { ...fakeHome().env, BEEPER_URL: `http://127.0.0.1:${http.address().port}` },
  }));
});
after(async () => {
  await client?.close();
  http?.close();
});
beforeEach(() => ((draft = null), (patches = []), (others = [])));

const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: { chatID: "42", ...args } });
  return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
};

test("set_draft waits until the draft shows, and sends nothing", async () => {
  const r = await call("set_draft", { text: "Hello **you**" });
  assert.equal(r.draft?.text, "Hello **you**", JSON.stringify(r));
  assert.equal(r.chatID, "42");
  assert.deepEqual(patches, [{ text: "Hello **you**" }]);
  assert.deepEqual(others, []); // no POST to /messages, nothing but the chat itself
});

test("set_draft leaves an existing draft alone unless replace is set", async () => {
  draft = { text: "mine" };
  const refused = await call("set_draft", { text: "new" });
  assert.match(refused.error, /already has a draft, left unchanged: "mine"/);
  assert.deepEqual(patches, []);

  const r = await call("set_draft", { text: "new", replace: true });
  assert.equal(r.draft?.text, "new", JSON.stringify(r));
  assert.equal(r.replaced.text, "mine");
  assert.deepEqual(patches, [null, { text: "new" }]); // cleared first: Beeper refuses otherwise
});

test("an attachment-only draft counts as a draft", async () => {
  draft = { text: "", attachments: { a1: { fileName: "a.pdf" } } };
  assert.deepEqual((await call("get_draft")).draft, { text: "", attachments: 1 });
  assert.match((await call("set_draft", { text: "new" })).error, /1 attachment/);
});

test("draft text is returned without Beeper's HTML, and an empty paragraph is no draft", async () => {
  draft = { text: '<p>Hi <a id="@x:beeper.local" href="https://matrix.to/#/@x:beeper.local" class="mention" onclick="return false">@Ana</a><br>see &amp; reply</p>' };
  assert.equal((await call("get_draft")).draft.text, "Hi @Ana\nsee & reply");
  draft = { text: "<p></p>" };
  assert.equal((await call("get_draft")).draft, null);
});

test("get_draft and clear_draft", async () => {
  assert.equal((await call("get_draft")).draft, null);
  assert.equal((await call("clear_draft")).status, "no draft");
  assert.deepEqual(patches, []);
  draft = { text: "old" };
  const r = await call("clear_draft");
  assert.equal(r.status, "draft removed");
  assert.equal(r.removed.text, "old");
  assert.equal(draft, null);
});

test("empty text is refused, and an unknown chat is an error", async () => {
  assert.match((await call("set_draft", { text: "  " })).error, /use clear_draft/);
  assert.match((await call("get_draft", { chatID: "nope" })).error, /404/);
});

test("a change that never lands is reported, with the text it removed", async () => {
  const chat = (d) => ({ id: FULL_ID, draft: d });
  const stuck = async (_path, init) => (init ? {} : chat({ text: "old" }));
  await assert.rejects(clearDraft(stuck, "42", 50), /still shows its draft/);

  let current = { text: "old" };
  const dropsNew = async (_path, init) => (init ? ((current = null), {}) : chat(current));
  await assert.rejects(setDraft(dropsNew, "42", "new", true, 50), /shows no draft.*its text was: "old"/s);
});
