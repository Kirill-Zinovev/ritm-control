import assert from "node:assert/strict";
import test from "node:test";
import { forwardStaffBitrixRequest } from "../runtime/staff-runtime.mjs";

const webhook = "https://kaleidoskop.bitrix24.ru/rest/42/fixturekey/";
const post = (url, contentType = "application/json") => new Request(url, {
  method: "POST",
  headers: { "content-type": contentType, cookie: "preview=fixture", authorization: "Bearer fixture" },
  body: JSON.stringify({ fixture: true }),
});

test("the local gateway forwards only approved Main Bitrix webhook calls and strips session headers", async () => {
  const methods = ["imbot.chat.user.list", "imbot.message.add", "imbot.v2.File.upload",
    "imbot.v2.Chat.Message.update", "user.get"];
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push(url);
    assert.equal(init.redirect, "error");
    assert.equal(init.method, "POST");
    assert.deepEqual(init.headers, { "content-type": "application/json" });
    assert.deepEqual(JSON.parse(new TextDecoder().decode(init.body)), { fixture: true });
    return Response.json({ result: 1 }, { headers: { "set-cookie": "only-provider=fixture" } });
  };
  for (const method of methods) {
    const response = await forwardStaffBitrixRequest("main", post(webhook + method), fetcher);
    assert.equal(response.status, 200);
    assert.equal(response.headers.has("set-cookie"), false);
    assert.deepEqual(await response.json(), { result: 1 });
  }
  const allowedUrl = webhook + "imbot.message.add";
  for (const [app, request] of [
    ["assembly", post(allowedUrl)],
    ["printing", post(allowedUrl)],
    ["main", new Request(allowedUrl)],
    ["main", post(allowedUrl, "text/plain")],
    ["main", post(allowedUrl.replace("https:", "http:"))],
    ["main", post(allowedUrl.replace(".bitrix24.ru", ".bitrix24.ru.invalid"))],
    ["main", post(allowedUrl.replace(".bitrix24.ru", ".bitrix24.ru:8443"))],
    ["main", post(allowedUrl + "?extra=1")],
    ["main", post(webhook + "imbot.v2.Bot.update")],
  ]) {
    assert.equal(await forwardStaffBitrixRequest(app, request, fetcher), null);
  }
  assert.deepEqual(calls, methods.map(method => webhook + method));
});

test("the local gateway does not surface a failed or redirected webhook URL", async () => {
  for (const fetcher of [
    async () => { throw Error(webhook); },
    async () => Response.redirect(webhook),
  ]) {
    const response = await forwardStaffBitrixRequest("main", post(webhook + "imbot.chat.user.list"), fetcher);
    assert.equal(response.status, 502);
    assert.equal(response.headers.has("location"), false);
    assert.equal(await response.text(), "");
  }
});
