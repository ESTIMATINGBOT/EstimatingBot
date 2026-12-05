// Instant Takeoff: forwards website plan uploads to the shared CoreBuild plan-takeoff engine (the plan reader counts,
// CoreBuild prices at live QBO prices), emails the customer a link to an editable quote, and copies the office.
// Customers can answer the estimator's questions and upload missing sheets; the plans are then re-read as a new version.
// Everything customers and staff see is presented as Rebar Concrete Products' own estimating work.
// Off unless INSTANT_TAKEOFF=true; when off, /api/bids keeps the existing PDF takeoff path unchanged.
import type { Express, Request, Response } from "express";
import express from "express";
import fs from "fs";
import dns from "node:dns/promises";
import net from "node:net";
import os from "os";
import multer from "multer";
import type { Transporter } from "nodemailer";

const COREBUILD = () => (process.env.COREBUILD_URL || "https://corebuild-platform-production.up.railway.app").replace(/\/$/, "");
const PUBLIC_URL = () => (process.env.ESTIMATOR_PUBLIC_URL || "https://estimatingbot-production.up.railway.app").replace(/\/$/, "");
const COMPANY_ID = () => process.env.COREBUILD_COMPANY_ID || "1";
const OFFICE = "Office@RebarConcreteProducts.com";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const OFFICE_FROM = () => `"Rebar Concrete Products Estimating" <${process.env.GMAIL_USER || OFFICE}>`;
const LABEL = "RCP BID-STAGE TAKEOFF — NOT FOR FABRICATION";
const questionText = (x: any) => typeof x === "string" ? x : [x?.package && x.package !== "other" ? `[Pkg ${x.package}]` : "",
  x?.needs === "screenshot" ? "SCREENSHOT:" : x?.needs === "sheet" ? "UPLOAD SHEET:" : "", String(x?.question ?? ""),
  x?.instructions ? `— ${x.instructions}` : "", x?.impactLb ? `(≈ ${Math.round(x.impactLb).toLocaleString("en-US")} lb)` : ""].filter(Boolean).join(" ");
const PKG_LABEL: Record<string, string> = { "1A": "1A Building Foundation & Slab", "1B": "1B Masonry (CMU)", "2": "2 Sitework", other: "Other" };

export const instantTakeoffEnabled = () => process.env.INSTANT_TAKEOFF === "true";

export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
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

export const INSTANT_MAX_FILES = 20;
export const INSTANT_MAX_BYTES = 400 * 1024 * 1024;

/** Share link -> direct download URL. Google Drive's usercontent host with confirm=t skips the large-file scan page. */
export function directPlanUrl(raw: string): string {
  const u = raw.trim();
  const drive = u.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#]*&)?id=)([\w-]{10,})/);
  if (drive) return `https://drive.usercontent.google.com/download?id=${drive[1]}&export=download&confirm=t`;
  if (/^https?:\/\/([\w-]+\.)?dropbox\.com\//i.test(u)) {
    const url = new URL(u); url.searchParams.delete("dl"); url.searchParams.set("dl", "1"); return url.toString();
  }
  if (/^https?:\/\/(1drv\.ms|onedrive\.live\.com)\//i.test(u)) return `https://api.onedrive.com/v1.0/shares/u!${Buffer.from(u).toString("base64url")}/root/content`;
  return u;
}

export class PlanLinkError extends Error {}

/** True for loopback, private, link-local, CGNAT, multicast and other non-public addresses (IPv4 and IPv6). */
export function isPrivateIp(ip: string): boolean {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (net.isIPv4(v4)) {
    const [a, b] = v4.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  const x = ip.toLowerCase();
  return x === "::" || x === "::1" || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith("ff") || x.startsWith("64:ff9b:") || !net.isIPv6(x);
}

async function assertPublicUrl(url: URL, lookup: (h: string) => Promise<Array<{ address: string }>> = h => dns.lookup(h, { all: true, verbatim: true })) {
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new PlanLinkError("That link isn't a public web address.");
  if (url.port && !["80", "443"].includes(url.port)) throw new PlanLinkError("That link isn't a public web address.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (/(^|\.)(localhost|internal|local)$/i.test(host)) throw new PlanLinkError("That link isn't a public web address.");
  const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host).catch(() => { throw new PlanLinkError("We couldn't find that website. Please check the link."); });
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw new PlanLinkError("That link isn't a public web address.");
}

/** Download a plan link to disk. Only real PDFs are accepted; sharing pages and folders are refused with a clear message. */
export async function downloadPlanLink(raw: string, dest: string, maxBytes = INSTANT_MAX_BYTES, timeoutMs = 240_000): Promise<{ name: string; size: number }> {
  let url: URL;
  try { url = new URL(directPlanUrl(raw)); } catch { throw new PlanLinkError("That link isn't a valid web address."); }
  // Follow redirects by hand so every hop is checked against private / internal addresses.
  let r: globalThis.Response | null = null;
  const deadline = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop <= 5; hop++) {
    await assertPublicUrl(url);
    r = await fetch(url, { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0 (RCP Estimating)" }, signal: deadline })
      .catch(() => { throw new PlanLinkError("We couldn't reach that link. Please check it and try again, or upload the PDF."); });
    const loc = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
    if (!loc) break;
    await r.body?.cancel().catch(() => {});
    try { url = new URL(loc, url); } catch { throw new PlanLinkError("That link redirects somewhere we can't open."); }
    if (hop === 5) throw new PlanLinkError("That link redirects too many times. Please upload the PDF instead.");
  }
  if (!r) throw new PlanLinkError("We couldn't reach that link.");
  if (!r.ok || !r.body) throw new PlanLinkError(`That link didn't share a file (error ${r.status}). Make sure sharing is set to "Anyone with the link", or upload the PDF.`);
  const len = Number(r.headers.get("content-length") || 0);
  if (len > maxBytes) throw new PlanLinkError("That plan set is over 400 MB. Please share just the structural and foundation sheets.");
  const out = fs.createWriteStream(dest);
  let size = 0, head = Buffer.alloc(0);
  try {
    for await (const chunk of r.body as any as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (head.length < 5) head = Buffer.concat([head, Buffer.from(chunk)]).subarray(0, 5);
      if (head.length >= 5 && head.toString() !== "%PDF-") throw new PlanLinkError("That link opens a web page or folder, not a PDF. Please share a link to the PDF file itself, or upload it.");
      if (size > maxBytes) throw new PlanLinkError("That plan set is over 400 MB. Please share just the structural and foundation sheets.");
      if (!out.write(chunk)) await new Promise<void>(res => out.once("drain", () => res()));
    }
    await new Promise<void>((res, rej) => out.end((e?: Error | null) => e ? rej(e) : res()));
  } catch (e) {
    out.destroy(); await fs.promises.unlink(dest).catch(() => {});
    if (e instanceof PlanLinkError) throw e;
    throw new PlanLinkError("The download from that link didn't finish. Please try again, or upload the PDF.");
  }
  if (head.toString() !== "%PDF-") { await fs.promises.unlink(dest).catch(() => {}); throw new PlanLinkError("That link didn't open a PDF. Please share a link to the PDF file itself, or upload it."); }
  const cd = r.headers.get("content-disposition") || "";
  const fromHeader = cd.match(/filename\*=UTF-8''([^;]+)/i)?.[1] || cd.match(/filename="?([^";]+)"?/i)?.[1];
  const fromPath = decodeURIComponent(url.pathname.split("/").pop() || "");
  let name = (fromHeader ? decodeURIComponent(fromHeader) : /\.pdf$/i.test(fromPath) ? fromPath : "plans.pdf").slice(0, 160);
  if (!/\.pdf$/i.test(name)) name += ".pdf";
  return { name, size };
}

/** Send uploaded PDFs to CoreBuild. Returns the private quote token. */
export async function startInstantTakeoff(files: Array<{ path: string; originalname: string }>, c: Customer): Promise<string> {
  const form = new FormData();
  form.set("companyId", COMPANY_ID());
  form.set("customerName", c.customerName);
  form.set("customerEmail", c.customerEmail);
  form.set("customerPhone", c.customerPhone);
  form.set("projectName", c.projectName);
  form.set("source", "website");
  // openAsBlob streams from disk, so large sets aren't held in memory.
  for (const f of files) form.append("plans", await fs.openAsBlob(f.path, { type: "application/pdf" }), f.originalname);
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
  const head = ["Package", "Element_ID", "Category", "Description", "Occurrences", "Qty_Per_Occ", "Total_Qty", "Bar_Size", "Bend_Type", "Length_ft",
    "Total_LF", "Unit_lb_ft", "Total_lb", "Status", "Source_Note", "Price_Status", "Unit_Price", "Amount"];
  const unitLb: Record<number, number> = { 3: 0.376, 4: 0.668, 5: 1.043, 6: 1.502, 7: 2.044, 8: 2.67, 9: 3.4, 10: 4.303, 11: 5.313 };
  const rows = (q.lines ?? []).map((l: any, i: number) => {
    const r = q.priced?.rows?.[i] ?? {};
    const bar = l.kind === "stock_rebar" || l.kind === "fabricated_rebar";
    const len = l.kind === "stock_rebar" ? l.lengthFt : l.kind === "fabricated_rebar" ? Math.round(l.developedInches / 12 * 1000) / 1000 : null;
    const pcs = bar ? l.pieces : l.quantity;
    const lf = bar && pcs != null && len != null ? Math.round(pcs * len * 10) / 10 : null;
    const lb = lf != null && unitLb[l.size] ? Math.round(lf * unitLb[l.size]) : l.totalLb ?? null;
    const status = l.category === "allowance" ? "Allowance" : l.inputStatus === "UNRESOLVED" ? "RFI" : l.inputStatus ?? "";
    return [PKG_LABEL[l.package] ?? "", l.elementId, l.area ? `${l.area} ${l.category ?? ""}`.trim() : l.category, l.description, l.occurrences, l.piecesPerOccurrence, pcs,
      l.size ? `#${l.size}` : null, l.bendType, len, lf, bar ? unitLb[l.size] : null, lb, status, [l.source, l.note].filter(Boolean).join(" — "), r.status, r.unitPrice, r.amount];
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
      ${rec?.byPackage?.length ? `<table style="border-collapse:collapse;font-size:13px;margin-top:8px;" cellpadding="4" border="1">
        <tr><th>Package</th><th>LB</th><th>HB</th><th>STK</th><th>STR</th><th>Total lb</th><th>Tons</th></tr>
        ${rec.byPackage.map((x: any) => `<tr><td>${esc(PKG_LABEL[x.package] ?? x.package)}</td><td>${x.LB}</td><td>${x.HB}</td><td>${x.STK}</td><td>${x.STR}</td><td>${x.totalLb}</td><td>${x.tons}</td></tr>`).join("")}
      </table>` : ""}
      ${list("Customer checklist (ranked by weight impact)", (rep.topQuestions ?? []).map(questionText))}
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
  const answerUpload = multer({ dest: os.tmpdir(), limits: { fileSize: 100 * 1024 * 1024, files: 20, fields: 10, fieldSize: 64_000 } });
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
  app.post("/api/instant-takeoff/quote/answers", answerUpload.array("plans", 20), async (req, res) => {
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
      // openAsBlob streams from disk, so large sets aren't held in memory.
      for (const f of files) form.append("plans", await fs.openAsBlob(f.path, { type: /^image\/(png|jpeg)$/.test(f.mimetype) ? f.mimetype : "application/pdf" }), f.originalname);
      const r = await fetch(`${COREBUILD()}/api/plan-takeoff/quote/answers`, { method: "POST", body: form, headers: { Authorization: `Bearer ${t}`, ...partnerHeaders() } });
      const text = await r.text();
      res.status(r.status).type("application/json").send(text || "{}");
      if (r.status === 202 && transporter) watchUpdate(t, Number(before?.revision ?? 0), { answers, files: files.map(f => f.originalname), comment }, transporter(), { before })
        .then(s => console.log(`[INSTANT] update ${before?.projectName || "web plans"}: ${s}`)).catch(e => console.error("[INSTANT] update notify failed:", e?.message));
    } catch { if (!res.headersSent) res.status(503).json({ error: "Estimate service is unavailable. Please try again shortly." }); }
    finally { cleanup(); }
  });
}
