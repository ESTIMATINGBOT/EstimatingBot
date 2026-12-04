import assert from "node:assert/strict";
import { test } from "node:test";
import { allowUpload, clientIp, readyEmails, watchAndNotify, quoteLink } from "./instant-takeoff";

const c = { customerName: "Ana <b>", customerEmail: "ana@example.com", customerPhone: "555", projectName: "Shop slab" };
const tok = "A".repeat(43);

test("per-IP upload limit", () => {
  for (let i = 0; i < 6; i++) assert.equal(allowUpload("1.1.1.1", 1000), true);
  assert.equal(allowUpload("1.1.1.1", 1000), false);
  assert.equal(allowUpload("2.2.2.2", 1000), true);
  assert.equal(allowUpload("1.1.1.1", 1000 + 10 * 60_000 + 1), true);
});

test("client IP uses the proxy-appended last hop, not a spoofed first hop", () => {
  assert.equal(clientIp({ headers: { "x-forwarded-for": "6.6.6.6, 9.9.9.9" }, socket: {} } as any), "9.9.9.9");
});

test("ready emails: link, total, open-line notice, disclaimer, escaped input", () => {
  const { customer, office } = readyEmails(tok, c, { priced: { total: 2567.42, openLines: 2, pricedLines: 5 }, notes: ["<script>"] });
  assert.match(customer.html, new RegExp(quoteLink(tok).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")));
  assert.match(customer.html, /\$2,567\.42/);
  assert.match(customer.html, /2 items could not be counted/);
  assert.match(customer.html, /PRELIMINARY ESTIMATE/);
  assert.match(customer.html, /Ana &lt;b&gt;/);
  assert.match(office.subject, /\(2 open\)/);
  assert.doesNotMatch(office.html, /<script>/);
});

test("watcher emails customer + office when ready, and falls back to manual follow-up on failure", async () => {
  const sent: any[] = [];
  const transporter = { sendMail: async (m: any) => { sent.push(m); return {}; } } as any;
  let calls = 0;
  const ready = async () => ({ status: 200, body: ++calls < 3 ? { state: "working" } : { state: "ready", priced: { total: 10, openLines: 0 }, notes: [] } });
  assert.equal(await watchAndNotify(tok, c, transporter, { intervalMs: 1, maxMs: 1000, fetcher: ready }), "ready");
  assert.deepEqual(sent.map(m => m.to), ["ana@example.com", "Office@RebarConcreteProducts.com"]);
  sent.length = 0;
  assert.equal(await watchAndNotify(tok, c, transporter, { intervalMs: 1, maxMs: 1000, fetcher: async () => ({ status: 200, body: { state: "failed" } }) }), "failed");
  assert.match(sent[0].subject, /We received your plans/);
  assert.match(sent[1].subject, /FAILED/);
});
