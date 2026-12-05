import assert from "node:assert/strict";
import { test } from "node:test";
import { allowUpload, clientIp, readyEmails, watchAndNotify, watchUpdate, quoteLink, takeoffCsv } from "./instant-takeoff";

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
    report: { topQuestions: ["Corner bars 2 or 4?", { question: "Dowel schedule unreadable", needs: "screenshot", package: "1A", instructions: "Zoom in on S3.1 dowel schedule", impactLb: 4200 }], coverage: [{ sheet: "S1", status: "COMPLETE" }], documentRegister: [{}] }, notes: [],
  };
  const { customer, office } = readyEmails(tok, c, q);
  assert.match(customer.html, /PARTIAL QUANTIFIED BUDGET/);
  assert.match(office.subject, /PARTIAL/);
  for (const re of [/NOT FOR FABRICATION/, /1 line\(s\) are not priced/, /Row 1: short/, /Corner bars 2 or 4\?/, /\[Pkg 1A\] SCREENSHOT: Dowel schedule unreadable — Zoom in on S3.1 dowel schedule \(≈ 4,200 lb\)/, /133\.6 lb/, /1 of 1 sheets complete/]) assert.match(office.html, re);
  const csv = takeoffCsv(q).split("\r\n");
  assert.match(csv[0], /^Package,Element_ID,Category,Description,Occurrences,Qty_Per_Occ,Total_Qty,Bar_Size,Bend_Type,Length_ft,Total_LF,Unit_lb_ft,Total_lb,Status,Source_Note/);
  assert.equal(csv[1].split(",")[1], "SOG-1");
  assert.match(csv[1], /,10,#4,,20,200,0\.668,134,DERIVED,/);
  assert.match(csv[1], /"Slab, ""long"" way"/);
  assert.match(csv[2], /Concrete/);
  assert.equal((office as any).attachments[0].contentType, "text/csv");
});

test("answer re-run: customer and office get the update with answers and row changes; no vendor names", async () => {
  const sent: any[] = [];
  const transporter = { sendMail: async (m: any) => { sent.push(m); return {}; } } as any;
  const before = { revision: 1, customerName: "Ana", customerEmail: "ana@example.com", customerPhone: "555", projectName: "Shop slab", priced: { total: 100 } };
  const after = { ...before, state: "ready", revision: 2, priced: { total: 130, openLines: 0, pricedLines: 3 }, notes: [],
    report: { topQuestions: [{ question: "Lap length?", options: ["30 in"] }] },
    changeLog: [{ revision: 2, elementId: "CORNER", description: "Corner bars", fromQty: 8, toQty: 16, fromAmount: 29.6, toAmount: 59.2, reason: "Re-read with 1 customer answer" }] };
  let n = 0;
  const fetcher = async () => ({ status: 200, body: ++n < 2 ? { ...before, state: "working" } : after });
  assert.equal(await watchUpdate(tok, 1, { answers: [{ question: "Corners?", answer: "4 per corner" }], files: ["S2.1.pdf"], comment: "" }, transporter,
    { intervalMs: 1, maxMs: 1000, fetcher, before }), "updated");
  assert.deepEqual(sent.map(m => m.to), ["ana@example.com", "Office@RebarConcreteProducts.com"]);
  assert.match(sent[0].subject, /updated rebar estimate/);
  assert.match(sent[1].subject, /UPDATED v2.*\$100\.00 → \$130\.00/);
  assert.match(sent[1].html, /4 per corner/);
  assert.match(sent[1].html, /S2\.1\.pdf/);
  assert.match(sent[1].html, /CORNER · Corner bars: 8 → 16/);
  assert.match(sent[1].html, /Lap length\?/);
  for (const m of sent) { assert.doesNotMatch(m.html + m.subject + m.from, /gemini|google|website bot/i); }
  sent.length = 0;
  const failed = async () => ({ status: 200, body: { ...before, state: "ready", revision: 1, updateFailed: true } });
  assert.equal(await watchUpdate(tok, 1, { answers: [{ question: "Q", answer: "A" }], files: [], comment: "call me" }, transporter, { intervalMs: 1, maxMs: 1000, fetcher: failed, before }), "needs_review");
  assert.match(sent[0].subject, /We received your answers/);
  assert.match(sent[1].subject, /NEEDS REVIEW/);
  assert.match(sent[1].html, /call me/);
});

test("plan share links become direct PDF downloads; private addresses are refused", async () => {
  const { directPlanUrl, downloadPlanLink, PlanLinkError } = await import("./instant-takeoff");
  assert.equal(directPlanUrl("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing"), "https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download&confirm=t");
  assert.equal(directPlanUrl("https://drive.google.com/open?id=1AbCdEfGhIjKlMnOp"), "https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download&confirm=t");
  assert.equal(directPlanUrl("https://www.dropbox.com/scl/fi/abc/Plans.pdf?rlkey=xyz&dl=0"), "https://www.dropbox.com/scl/fi/abc/Plans.pdf?rlkey=xyz&dl=1");
  assert.equal(directPlanUrl("https://example.com/plans.pdf"), "https://example.com/plans.pdf");
  const { isPrivateIp } = await import("./instant-takeoff");
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd12::1", "fe80::1", "::ffff:10.0.0.1"]) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ["8.8.8.8", "142.250.80.46", "2607:f8b0:4004:800::200e"]) assert.equal(isPrivateIp(ip), false, ip);
  for (const u of ["http://127.0.0.1/x.pdf", "http://localhost/x.pdf", "http://10.0.0.5/x.pdf", "http://[::1]/x.pdf", "http://169.254.169.254/latest", "http://db.railway.internal/x", "https://example.com:8443/x.pdf", "ftp://example.com/x.pdf", "not a url"])
    await assert.rejects(downloadPlanLink(u, "/tmp/never.pdf"), PlanLinkError);
});
