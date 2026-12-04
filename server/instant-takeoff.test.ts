import assert from "node:assert/strict";
import { test } from "node:test";
import { allowUpload, clientIp, readyEmails, watchAndNotify, quoteLink, takeoffCsv } from "./instant-takeoff";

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

test("office email carries the standard's label, partial reasons, checks, questions and a CSV of every row", () => {
  const q = {
    label: "GEMINI — INDEPENDENT FIRST-PASS BID TAKEOFF — NOT FOR FABRICATION",
    priced: { total: 100, openLines: 1, pricedLines: 1, rows: [{ status: "priced", unitPrice: 7.8, amount: 78 }, { status: "not_priced" }] },
    lines: [{ kind: "stock_rebar", elementId: "SOG-1", description: "Slab, \"long\" way", size: 4, lengthFt: 20, pieces: 10, netLF: 180, inputStatus: "DERIVED", category: "calculated", note: "a,b" },
            { kind: "unpriced", description: "Concrete", quantity: 42, unit: "CY", note: "ids 32, 34" }],
    reconciliation: { partial: true, title: "PARTIAL QUANTIFIED BUDGET — EXCLUDES LISTED UNRESOLVED SCOPE", partialReasons: ["1 line(s) are not priced."],
      checks: [{ line: 0, issue: "short" }], bySize: [{ size: 4, unitLbFt: 0.668, straightLb: 133.6, fabricatedLb: 0, totalLb: 133.6, tons: 0.067 }],
      byCategory: { calculatedLb: 133.6, allowanceLb: 0, wasteLb: 0 }, totalLb: 133.6, totalTons: 0.067 },
    report: { topQuestions: ["Corner bars 2 or 4?"], coverage: [{ sheet: "S1", status: "COMPLETE" }], documentRegister: [{}] }, notes: [],
  };
  const { customer, office } = readyEmails(tok, c, q);
  assert.match(customer.html, /PARTIAL QUANTIFIED BUDGET/);
  assert.match(office.subject, /PARTIAL/);
  for (const re of [/NOT FOR FABRICATION/, /1 line\(s\) are not priced/, /Row 1: short/, /Corner bars 2 or 4\?/, /133\.6 lb/, /1 of 1 sheets complete/]) assert.match(office.html, re);
  const csv = takeoffCsv(q).split("\r\n");
  assert.match(csv[0], /^Element_ID,Building_Area_Level,Element_Type/);
  assert.equal(csv[1].split(",")[0], "SOG-1");
  assert.match(csv[1], /"Slab, ""long"" way"/);
  assert.match(csv[2], /Concrete/);
  assert.equal((office as any).attachments[0].contentType, "text/csv");
});
