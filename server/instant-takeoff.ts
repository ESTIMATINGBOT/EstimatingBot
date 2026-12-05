// Instant Takeoff: forwards website plan uploads to the shared CoreBuild plan-takeoff engine (the plan reader counts,
// CoreBuild prices at live QBO prices), emails the customer a link to an editable quote, and copies the office.
// Customers can answer the estimator's questions and upload missing sheets; the plans are then re-read as a new version.
// Everything customers and staff see is presented as Rebar Concrete Products' own estimating work.
// Off unless INSTANT_TAKEOFF=true; when off, /api/bids keeps the existing PDF takeoff path unchanged.
import type { Express, Request, Response } from "express";
import express from "express";
import fs from "fs";
import os from "os";
import multer from "multer";
import type { Transporter } from "nodemailer";

const COREBUILD = () => (process.env.COREBUILD_URL || "https://corebuild-platform-production.up.railway.app").replace(/\/$/, "");
const PUBLIC_URL = () => (process.env.ESTIMATOR_PUBLIC_URL || "https://estimatingbot-production.up.railway.app").replace(/\/$/, "");
const COMPANY_ID = () => process.env.COREBUILD_COMPANY_ID || "1";
const OFFICE = "Office@RebarConcreteProducts.com";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const OFFICE_FROM = () => `"Rebar Concrete Products Estimating" <${process.env.GMAIL_USER || OFFICE}>`;
const LABEL = "REBAR CONCRETE PRODUCTS — INDEPENDENT FIRST-PASS BID TAKEOFF — NOT FOR FABRICATION";
const questionText = (x: any) => typeof x === "string" ? x : String(x?.question ?? "");

export const instantTakeoffEnabled = () => process.env.INSTANT_TAKEOFF === "true";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const quoteLink = (token: string) => `${PUBLIC_URL()}/#/quote/${token}`;

// Railway appends the real client address as the LAST X-Forwarded-For entry; earlier entries can be spoofed.
export function clientIp(req: Request): string {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",").map(s => s.trim()).filter(Boolean);
  return xff[xff.length - 1] || req.socket?.remoteAddress || "unknown";
}

// Per-IP limit here, because CoreBuild sees every upload as coming from this one server.
const hits = new Map<string, number[]>();
export function allowUpload(ip: string, now = Date.now(), max = 6, windowMs = 10 * 60_000): boolean {
  const recent = (hits.get(ip) ?? []).filter(t => now - t < windowMs);
  if (recent.length >= max) { hits.set(ip, recent); return false; }
  recent.push(now); hits.set(ip, recent);
  if (hits.size > 5000) for (const [k, v] of Array.from(hits)) if (!v.some((t: number) => now - t < windowMs)) hits.delete(k);
  return true;
}

type Customer = { customerName: string; customerEmail: string; customerPhone: string; projectName: string };

function partnerHeaders(): Record<string, string> {
  const key = process.env.PLAN_TAKEOFF_PARTNER_KEY;
  return key ? { "x-plan-takeoff-key": key } : {};
}

/** Send uploaded PDFs to CoreBuild. Returns the private quote token. */
export async function startInstantTakeoff(files: Express.Multer.File[], c: Customer): Promise<string> {
  const form = new FormData();
  form.set("companyId", COMPANY_ID());
  form.set("customerName", c.customerName);
  form.set("customerEmail", c.customerEmail);
  form.set("customerPhone", c.customerPhone);
  form.set("projectName", c.projectName);
  form.set("source", "website");
  for (const f of files) form.append("plans", new Blob([await fs.promises.readFile(f.path)], { type: "application/pdf" }), f.originalname);
  const r = await fetch(`${COREBUILD()}/api/plan-takeoff`, { method: "POST", body: form, headers: partnerHeaders() });
  const body: any = await r.json().catch(() => ({}));
  if (r.status !== 202 || typeof body.token !== "string" || !TOKEN.test(body.token)) {
    throw new Error(body.error || `Plan takeoff is unavailable (${r.status})`);
  }
  return body.token;
}

async function fetchQuote(token: string): Promise<{ status: number; body: any }> {
  const r = await fetch(`${COREBUILD()}/api/plan-takeoff/quote`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: r.status, body: await r.json().catch(() => null) };
}

const shell = (inner: string) => `
  <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
    <div style="background: #000; padding: 16px; text-align: center;">
      <span style="color: #C8D400; font-size: 22px; font-weight: bold;">REBAR</span>
      <span style="color: #fff; font-size: 18px;"> CONCRETE PRODUCTS</span>
    </div>
    <div style="padding: 24px; background: #fff; border: 1px solid #eee;">${inner}
      <p style="background: #f9f9f9; padding: 12px; border-left: 4px solid #C8D400; font-size: 13px; color: #555;">
        <strong>PRELIMINARY ESTIMATE</strong> — For bidding purposes only. Final quantities are subject to a full engineering takeoff upon contract award.
      </p>
      <p style="color: #333; line-height: 1.8;">469-631-7730 · <a href="mailto:${OFFICE}">${OFFICE}</a> · Monday–Friday, 6:00 AM – 3:00 PM CST</p>
      <p style="color: #666; font-size: 12px; border-top: 1px solid #eee; padding-top: 12px;">2112 N Custer Rd, McKinney, TX 75071</p>
    </div>
  </div>`;

const csvCell = (v: unknown) => { const t = v == null ? "" : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
/** RCP line-item table (estimating standard section 7) as CSV, from the stored takeoff rows. */
export function takeoffCsv(q: any): string {
  const head = ["Element_ID", "Building_Area_Level", "Element_Type", "Source_Sheet_Detail_Revision", "Input_Status", "Category", "Occurrences",
    "Pieces_Per_Occurrence", "Project_Total_Pieces", "Bar_Size", "Grade", "Length_Per_Piece_ft", "Net_LF", "Calculated_Lap_Hook_Anchorage_LF",
    "Allowance_LF", "Total_lb", "Kind", "Price_Status", "Unit_Price", "Amount", "Assumptions_Questions"];
  const rows = (q.lines ?? []).map((l: any, i: number) => {
    const r = q.priced?.rows?.[i] ?? {};
    const len = l.kind === "stock_rebar" ? l.lengthFt : l.kind === "fabricated_rebar" ? Math.round(l.developedInches / 12 * 1000) / 1000 : null;
    const pcs = l.kind === "stock_rebar" || l.kind === "fabricated_rebar" ? l.pieces : l.quantity;
    return [l.elementId, l.area, l.description, l.source, l.inputStatus, l.category, l.occurrences, l.piecesPerOccurrence, pcs,
      l.size ? `#${l.size}` : null, l.grade, len, l.netLF, l.lapHookLF, l.allowanceLF, l.totalLb, l.kind, r.status, r.unitPrice, r.amount, l.note];
  });
  return [head, ...rows].map(r => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

const list = (title: string, items: string[] | undefined) => items?.length
  ? `<p><strong>${esc(title)}</strong></p><ol>${items.map(x => `<li>${esc(x)}</li>`).join("")}</ol>` : "";

export function readyEmails(token: string, c: Customer, q: any) {
  const p = q.priced ?? {};
  const open = Number(p.openLines ?? 0);
  const rec = q.reconciliation ?? null, rep = q.report ?? {};
  const partial = rec ? !!rec.partial : true;
  const title = rec?.title || "PARTIAL QUANTIFIED BUDGET — EXCLUDES LISTED UNRESOLVED SCOPE";
  const link = quoteLink(token);
  const customer = {
    to: c.customerEmail,
    subject: `Your Rebar Estimate — ${c.projectName || "Your project"}`,
    html: shell(`
      <p>Hi ${esc(c.customerName)},</p>
      ${partial ? `<p style="font-weight:bold;color:#8a5a00;">${esc(title)}</p>` : ""}
      <p>Your instant estimate for <strong>${esc(c.projectName || "your project")}</strong> is ready: <strong>${money(Number(p.total ?? 0))}</strong> including tax for the priced items.</p>
      ${open ? `<p>${open} item${open === 1 ? "" : "s"} could not be counted or matched from the plans. They are listed with our notes and are not included in the total. You can enter quantities and update the quote yourself.</p>` : ""}
      <p><a href="${link}" style="display:inline-block;background:#C8D400;color:#000;padding:12px 20px;font-weight:bold;text-decoration:none;">View and edit your estimate</a></p>
      <p style="font-size:12px;color:#666;">This private link works for 60 days. Prices are live and may change.</p>`),
  };
  const office = {
    to: OFFICE,
    subject: `[Instant Takeoff] ${c.projectName || "Web plans"} — ${c.customerName} — ${money(Number(p.total ?? 0))}${partial ? " — PARTIAL" : ""}${open ? ` (${open} open)` : ""}`,
    html: `<p style="font-weight:bold;">${esc(q.label || LABEL)}</p>
      <h3 style="margin:4px 0;">${esc(title)}</h3>
      <p>${esc(c.customerName)} · ${esc(c.customerEmail)} · ${esc(c.customerPhone)}</p>
      <p>Priced lines: ${Number(p.pricedLines ?? 0)} · Open lines: ${open} · Total ${money(Number(p.total ?? 0))}</p>
      ${rec ? `<p>Steel (recomputed from the rows): <strong>${Number(rec.totalLb).toLocaleString("en-US")} lb · ${rec.totalTons} tons</strong>
        (calculated ${Number(rec.byCategory?.calculatedLb ?? 0).toLocaleString("en-US")} · allowance ${Number(rec.byCategory?.allowanceLb ?? 0).toLocaleString("en-US")} · waste ${Number(rec.byCategory?.wasteLb ?? 0).toLocaleString("en-US")} lb)</p>
      <table style="border-collapse:collapse;font-size:13px;" cellpadding="4" border="1">
        <tr><th>Size</th><th>lb/ft</th><th>Straight lb</th><th>Fabricated lb</th><th>Total lb</th><th>Tons</th></tr>
        ${(rec.bySize ?? []).map((x: any) => `<tr><td>#${x.size}</td><td>${x.unitLbFt}</td><td>${x.straightLb}</td><td>${x.fabricatedLb}</td><td>${x.totalLb}</td><td>${x.tons}</td></tr>`).join("")}
      </table>` : ""}
      ${list("Why this is partial", rec?.partialReasons)}
      ${list("Arithmetic checks that failed (review these rows)", (rec?.checks ?? []).map((x: any) => `Row ${x.line + 1}: ${x.issue}`))}
      ${list("Customer answers on file", (q.answers ?? []).map((a: any) => `${a.question} — ${a.answer}`))}
      ${list("Top unresolved questions", (rep.topQuestions ?? []).map(questionText))}
      ${list("Largest allowances", (rep.largestAllowances ?? []).map((x: any) => `${x.item}: ${x.lb} lb — ${x.basis}`))}
      ${list("Incomplete packages", rep.incompletePackages)}
      ${list("Check before a firm quote", rep.firmQuoteChecks)}
      ${list("Conflicts", rep.conflicts)}
      ${list("Referenced sheets not supplied", rep.missingReferences)}
      ${list("Listed separately from rebar weight", (rep.separateItems ?? []).map((x: any) => `${x.item}${x.quantity ? ` — ${x.quantity}` : ""}${x.note ? ` (${x.note})` : ""}`))}
      <p>Coverage: ${(rep.coverage ?? []).filter((x: any) => x.status === "COMPLETE").length} of ${(rep.coverage ?? []).length} sheets complete · ${(rep.documentRegister ?? []).length} pages registered.</p>
      <p><a href="${link}">Open the customer's quote</a> (same view the customer sees). The full line-item table is attached as CSV.</p>
      ${list("Estimating notes", q.notes)}`,
    attachments: [{ filename: `RCP_Takeoff_${(c.projectName || "web_plans").replace(/[^a-zA-Z0-9]+/g, "_").slice(0, 60)}.csv`, content: takeoffCsv(q), contentType: "text/csv" }],
  };
  return { customer, office };
}

/** Poll CoreBuild until the takeoff finishes, then email the customer and office. */
export async function watchAndNotify(token: string, c: Customer, transporter: Transporter,
  opts: { intervalMs?: number; maxMs?: number; fetcher?: typeof fetchQuote } = {}) {
  const { intervalMs = 15_000, maxMs = 45 * 60_000, fetcher = fetchQuote } = opts;
  const from = `"Rebar Concrete Products" <${process.env.GMAIL_USER || OFFICE}>`;
  const started = Date.now();
  let q: any = null;
  while (Date.now() - started < maxMs) {
    await new Promise(r => setTimeout(r, intervalMs));
    const res = await fetcher(token).catch(() => null);
    if (res?.status === 200 && res.body?.state && res.body.state !== "working") { q = res.body; break; }
  }
  if (q?.state === "ready") {
    const { customer, office } = readyEmails(token, c, q);
    await transporter.sendMail({ from, ...customer });
    await transporter.sendMail({ from: OFFICE_FROM(), ...office });
    return "ready";
  }
  // Failed or timed out: never leave the customer hanging; office follows up manually.
  await transporter.sendMail({ from, to: c.customerEmail, subject: `We received your plans — ${c.projectName || "Your project"}`,
    html: shell(`<p>Hi ${esc(c.customerName)},</p><p>We received your plans. Our estimating team will review them and send your estimate shortly.</p>`) });
  await transporter.sendMail({ from: OFFICE_FROM(), to: OFFICE,
    subject: `[Instant Takeoff FAILED] ${c.projectName || "Web plans"} — ${c.customerName}`,
    html: `<p>The automatic takeoff did not finish (${esc(q?.state ?? "timed out")}). Please run a manual takeoff.</p>
      <p>${esc(c.customerName)} · ${esc(c.customerEmail)} · ${esc(c.customerPhone)} · ${esc(c.projectName)}</p>
      ${q ? `<p><a href="${quoteLink(token)}">Quote link</a></p>` : ""}` });
  return q?.state ?? "timeout";
}

type Answer = { question: string; answer: string };

/** After a customer sends answers or sheets: wait for the re-read, then email the customer and office. */
export async function watchUpdate(token: string, fromRevision: number, sent: { answers: Answer[]; files: string[]; comment: string },
  transporter: Transporter, opts: { intervalMs?: number; maxMs?: number; fetcher?: typeof fetchQuote; before?: any } = {}) {
  const { intervalMs = 15_000, maxMs = 45 * 60_000, fetcher = fetchQuote, before } = opts;
  const started = Date.now();
  let q: any = null;
  while (Date.now() - started < maxMs) {
    await new Promise(r => setTimeout(r, intervalMs));
    const res = await fetcher(token).catch(() => null);
    if (res?.status === 200 && res.body?.state && res.body.state !== "working") { q = res.body; break; }
  }
  const c: Customer = { customerName: q?.customerName ?? before?.customerName ?? "", customerEmail: q?.customerEmail ?? before?.customerEmail ?? "",
    customerPhone: q?.customerPhone ?? before?.customerPhone ?? "", projectName: q?.projectName ?? before?.projectName ?? "" };
  const what = `${list("Customer answers", sent.answers.map(a => `${a.question} — ${a.answer}`))}
    ${sent.files.length ? list("Sheets uploaded", sent.files) : ""}${sent.comment ? `<p><strong>Customer comment:</strong> ${esc(sent.comment)}</p>` : ""}`;
  if (q?.state === "ready" && q.revision > fromRevision) {
    const { customer, office } = readyEmails(token, c, q);
    const was = Number(before?.priced?.total ?? NaN), now = Number(q.priced?.total ?? 0);
    const changes = (q.changeLog ?? []).filter((e: any) => e.revision === q.revision).map((e: any) =>
      `${e.elementId ? `${e.elementId} · ` : ""}${e.description}: ${e.fromQty ?? "—"} → ${e.toQty ?? "—"}${e.fromAmount != null || e.toAmount != null ? ` (${e.fromAmount == null ? "—" : money(e.fromAmount)} → ${e.toAmount == null ? "—" : money(e.toAmount)})` : ""} — ${e.reason}`);
    if (c.customerEmail) await transporter.sendMail({ from: `"Rebar Concrete Products" <${process.env.GMAIL_USER || OFFICE}>`, ...customer,
      subject: `Your updated rebar estimate — ${c.projectName || "Your project"}`,
      html: customer.html.replace("Your instant estimate for", "We updated your estimate with your answers. Your estimate for") });
    await transporter.sendMail({ from: OFFICE_FROM(), ...office,
      subject: `[Instant Takeoff UPDATED v${q.revision}] ${c.projectName || "Web plans"} — ${c.customerName}${Number.isFinite(was) ? ` — ${money(was)} → ${money(now)}` : ` — ${money(now)}`}`,
      html: `<h3>Customer sent answers — estimate re-read as version ${q.revision}</h3>${what}${list("What changed", changes)}<hr/>${office.html}` });
    return "updated";
  }
  // Failed or timed out: the previous version stays; the office finishes it with the customer's answers.
  if (c.customerEmail) await transporter.sendMail({ from: `"Rebar Concrete Products" <${process.env.GMAIL_USER || OFFICE}>`, to: c.customerEmail,
    subject: `We received your answers — ${c.projectName || "Your project"}`,
    html: shell(`<p>Hi ${esc(c.customerName)},</p><p>Thanks — we received your answers. Our estimating team will update your estimate and send it to you shortly.</p>`) });
  await transporter.sendMail({ from: OFFICE_FROM(), to: OFFICE,
    subject: `[Instant Takeoff UPDATE NEEDS REVIEW] ${c.projectName || "Web plans"} — ${c.customerName}`,
    html: `<p>The customer sent answers, but the estimate could not be updated automatically (${esc(q?.state ?? "timed out")}). Please update it manually.</p>
      <p>${esc(c.customerName)} · ${esc(c.customerEmail)} · ${esc(c.customerPhone)}</p>${what}<p><a href="${quoteLink(token)}">Open the customer's quote</a></p>` });
  return q ? "needs_review" : "timeout";
}

/** Browser-facing quote endpoints. The token travels in the Authorization header, never in a server URL. */
export function registerInstantTakeoffRoutes(app: Express, transporter?: () => Transporter) {
  const answerUpload = multer({ dest: os.tmpdir(), limits: { fileSize: 100 * 1024 * 1024, files: 10, fields: 10, fieldSize: 40_000 } });
  const tokenOf = (req: Request) => {
    const t = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    return TOKEN.test(t) ? t : null;
  };
  const relay = async (res: Response, r: globalThis.Response) => {
    res.set("Cache-Control", "no-store");
    const text = await r.text();
    res.status(r.status).type("application/json").send(text || "{}");
  };
  app.get("/api/instant-takeoff/quote", async (req, res) => {
    const t = tokenOf(req); if (!t) return res.sendStatus(404);
    try { await relay(res, await fetch(`${COREBUILD()}/api/plan-takeoff/quote`, { headers: { Authorization: `Bearer ${t}` } })); }
    catch { res.status(503).json({ error: "Estimate service is unavailable. Please try again shortly." }); }
  });
  app.post("/api/instant-takeoff/quote", express.json({ limit: "200kb" }), async (req, res) => {
    const t = tokenOf(req); if (!t) return res.sendStatus(404);
    try {
      await relay(res, await fetch(`${COREBUILD()}/api/plan-takeoff/quote`, {
        method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" }, body: JSON.stringify(req.body ?? {}) }));
    } catch { res.status(503).json({ error: "Estimate service is unavailable. Please try again shortly." }); }
  });
  app.post("/api/instant-takeoff/quote/answers", answerUpload.array("plans", 10), async (req, res) => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const cleanup = () => files.forEach(f => fs.promises.unlink(f.path).catch(() => {}));
    res.set("Cache-Control", "no-store");
    const t = tokenOf(req); if (!t) { cleanup(); return res.sendStatus(404); }
    if (!allowUpload(clientIp(req))) { cleanup(); return res.status(429).json({ error: "Too many updates. Please try again in a few minutes." }); }
    let answers: Answer[] = [];
    try { answers = JSON.parse(String(req.body?.answers ?? "[]")); } catch { cleanup(); return res.status(400).json({ error: "Answers could not be read." }); }
    const comment = String(req.body?.comment ?? "").slice(0, 4000);
    try {
      const before = (await fetchQuote(t)).body;
      const form = new FormData();
      form.set("revision", String(req.body?.revision ?? ""));
      form.set("answers", JSON.stringify(answers));
      if (comment) form.set("comment", comment);
      for (const f of files) form.append("plans", new Blob([await fs.promises.readFile(f.path)], { type: "application/pdf" }), f.originalname);
      const r = await fetch(`${COREBUILD()}/api/plan-takeoff/quote/answers`, { method: "POST", body: form, headers: { Authorization: `Bearer ${t}`, ...partnerHeaders() } });
      const text = await r.text();
      res.status(r.status).type("application/json").send(text || "{}");
      if (r.status === 202 && transporter) watchUpdate(t, Number(before?.revision ?? 0), { answers, files: files.map(f => f.originalname), comment }, transporter(), { before })
        .then(s => console.log(`[INSTANT] update ${before?.projectName || "web plans"}: ${s}`)).catch(e => console.error("[INSTANT] update notify failed:", e?.message));
    } catch { if (!res.headersSent) res.status(503).json({ error: "Estimate service is unavailable. Please try again shortly." }); }
    finally { cleanup(); }
  });
}
