// Instant Takeoff: forwards website plan uploads to the shared CoreBuild plan-takeoff engine (Gemini reads the plans,
// CoreBuild prices them at live QBO prices), emails the customer a link to an editable quote, and copies the office.
// Off unless INSTANT_TAKEOFF=true; when off, /api/bids keeps the existing PDF takeoff path unchanged.
import type { Express, Request, Response } from "express";
import express from "express";
import fs from "fs";
import type { Transporter } from "nodemailer";

const COREBUILD = () => (process.env.COREBUILD_URL || "https://corebuild-platform-production.up.railway.app").replace(/\/$/, "");
const PUBLIC_URL = () => (process.env.ESTIMATOR_PUBLIC_URL || "https://estimatingbot-production.up.railway.app").replace(/\/$/, "");
const COMPANY_ID = () => process.env.COREBUILD_COMPANY_ID || "1";
const OFFICE = "Office@RebarConcreteProducts.com";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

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
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(t => now - t < windowMs)) hits.delete(k);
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

export function readyEmails(token: string, c: Customer, q: any) {
  const p = q.priced ?? {};
  const open = Number(p.openLines ?? 0);
  const link = quoteLink(token);
  const customer = {
    to: c.customerEmail,
    subject: `Your Rebar Estimate — ${c.projectName || "Your project"}`,
    html: shell(`
      <p>Hi ${esc(c.customerName)},</p>
      <p>Your instant estimate for <strong>${esc(c.projectName || "your project")}</strong> is ready: <strong>${money(Number(p.total ?? 0))}</strong> including tax for the priced items.</p>
      ${open ? `<p>${open} item${open === 1 ? "" : "s"} could not be counted or matched from the plans. They are listed with our notes and are not included in the total. You can enter quantities and update the quote yourself.</p>` : ""}
      <p><a href="${link}" style="display:inline-block;background:#C8D400;color:#000;padding:12px 20px;font-weight:bold;text-decoration:none;">View and edit your estimate</a></p>
      <p style="font-size:12px;color:#666;">This private link works for 60 days. Prices are live and may change.</p>`),
  };
  const office = {
    to: OFFICE,
    subject: `[Instant Takeoff] ${c.projectName || "Web plans"} — ${c.customerName} — ${money(Number(p.total ?? 0))}${open ? ` (${open} open)` : ""}`,
    html: `<h3>Instant Takeoff ready</h3>
      <p>${esc(c.customerName)} · ${esc(c.customerEmail)} · ${esc(c.customerPhone)}</p>
      <p>Priced lines: ${Number(p.pricedLines ?? 0)} · Open lines: ${open} · Total ${money(Number(p.total ?? 0))}</p>
      <p><a href="${link}">Open the customer's quote</a> (same view the customer sees).</p>
      ${(q.notes ?? []).length ? `<p><strong>Bot notes</strong></p><ul>${q.notes.map((n: string) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}`,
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
    await transporter.sendMail({ from: `"RCP Website Bot" <${process.env.GMAIL_USER || OFFICE}>`, ...office });
    return "ready";
  }
  // Failed or timed out: never leave the customer hanging; office follows up manually.
  await transporter.sendMail({ from, to: c.customerEmail, subject: `We received your plans — ${c.projectName || "Your project"}`,
    html: shell(`<p>Hi ${esc(c.customerName)},</p><p>We received your plans. Our estimating team will review them and send your estimate shortly.</p>`) });
  await transporter.sendMail({ from: `"RCP Website Bot" <${process.env.GMAIL_USER || OFFICE}>`, to: OFFICE,
    subject: `[Instant Takeoff FAILED] ${c.projectName || "Web plans"} — ${c.customerName}`,
    html: `<p>The automatic takeoff did not finish (${esc(q?.state ?? "timed out")}). Please run a manual takeoff.</p>
      <p>${esc(c.customerName)} · ${esc(c.customerEmail)} · ${esc(c.customerPhone)} · ${esc(c.projectName)}</p>
      ${q ? `<p><a href="${quoteLink(token)}">Quote link</a></p>` : ""}` });
  return q?.state ?? "timeout";
}

/** Browser-facing quote endpoints. The token travels in the Authorization header, never in a server URL. */
export function registerInstantTakeoffRoutes(app: Express) {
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
}
