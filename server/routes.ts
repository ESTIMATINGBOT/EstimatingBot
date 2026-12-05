import express from "express";
import type { Express } from "express";
import type { Server } from "http";
import multer from "multer";
import path from "path";
import fs from "fs";
import os from "os";
import https from "https";
import http from "http";
import { spawn, execSync } from "child_process";
import nodemailer from "nodemailer";
import { storage } from "./storage";
import { allowUpload, clientIp, downloadPlanLink, esc, INSTANT_MAX_BYTES, INSTANT_MAX_FILES, instantTakeoffEnabled, PlanLinkError, registerInstantTakeoffRoutes, startInstantTakeoff, watchAndNotify } from "./instant-takeoff";

// ── EMAIL CONFIG ────────────────────────────────────────────────────────────
// Uses Gmail SMTP via env vars: GMAIL_USER, GMAIL_APP_PASSWORD
function getTransporter() {
  return nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: process.env.GMAIL_USER || "Office@RebarConcreteProducts.com",
      pass: process.env.GMAIL_APP_PASSWORD || "",
    },
  });
}

// ── URL DOWNLOADER ──────────────────────────────────────────────────────────
function normalizeUrl(url: string): string {
  // Google Drive: convert share URL to direct download
  const gdrive = url.match(/drive\.google\.com\/file\/d\/([^/]+)/);
  if (gdrive) {
    return `https://drive.google.com/uc?export=download&id=${gdrive[1]}`;
  }
  // Dropbox: force direct download
  if (url.includes('dropbox.com')) {
    return url.replace(/[?&]dl=0/, '').replace(/[?&]dl=1/, '') +
      (url.includes('?') ? '&dl=1' : '?dl=1');
  }
  return url;
}

function downloadPdf(url: string, destPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const normalized = normalizeUrl(url);
    const protocol = normalized.startsWith('https') ? https : http;

    const doRequest = (requestUrl: string, redirectCount = 0) => {
      if (redirectCount > 5) return reject(new Error('Too many redirects'));
      protocol.get(requestUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
        // Follow redirects
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const redirectUrl = res.headers.location;
          const redirectProtocol = redirectUrl.startsWith('https') ? https : http;
          redirectProtocol.get(redirectUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res2) => {
            if (res2.statusCode !== 200) return reject(new Error(`Download failed: HTTP ${res2.statusCode}`));
            const file = fs.createWriteStream(destPath);
            res2.pipe(file);
            file.on('finish', () => file.close(() => resolve()));
            file.on('error', reject);
          }).on('error', reject);
          return;
        }
        if (res.statusCode !== 200) return reject(new Error(`Download failed: HTTP ${res.statusCode}`));
        const file = fs.createWriteStream(destPath);
        res.pipe(file);
        file.on('finish', () => file.close(() => resolve()));
        file.on('error', reject);
      }).on('error', reject);
    };

    doRequest(normalized);
  });
}

// ── MULTER (file upload) ─────────────────────────────────────────────────────
const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 200 * 1024 * 1024 }, // 200MB — large plan sets can exceed 100MB
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === "application/pdf") {
      cb(null, true);
    } else {
      cb(new Error("Only PDF files are accepted"));
    }
  },
});

// ── PYTHON RUNNER ─────────────────────────────────────────────────────────────
function runTakeoff(
  inputPdf: string,
  outputPdf: string,
  customerName: string,
  projectName: string,
  bidDate: string,
  env: NodeJS.ProcessEnv
): Promise<{ success: boolean; pdfPath?: string; projectName?: string; grandTotal?: number; warning?: string; error?: string }> {
  return new Promise((resolve) => {
    const scriptPath = path.join(__dirname, "takeoff_runner.py");
    const args = [scriptPath, inputPdf, outputPdf, customerName, projectName, bidDate];
    // Resolve python3 path — on Railway/Nix the binary may not be on PATH directly
    let python3Bin = "python3";
    try {
      python3Bin = execSync("which python3 || which python", { encoding: "utf8" }).trim().split("\n")[0] || "python3";
    } catch {
      python3Bin = "/usr/bin/python3";
    }
    const proc = spawn(python3Bin, args, {
      env: { ...process.env, ...env },
      timeout: 1_200_000,  // 20 min — large plan sets: render all pages at 75 DPI + up to 20 Claude batches + second passes
    });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (d) => (stdout += d.toString()));
    proc.stderr.on("data", (d) => (stderr += d.toString()));

    proc.on("close", (code) => {
      try {
        const result = JSON.parse(stdout.trim());
        resolve(result);
      } catch {
        resolve({
          success: false,
          error: `Script failed (exit ${code}): ${stderr.slice(0, 500)}`,
        });
      }
    });

    proc.on("error", (err) => {
      resolve({ success: false, error: err.message });
    });
  });
}

// ── EMAIL DELIVERY ────────────────────────────────────────────────────────────
async function sendBidEmails(
  pdfPath: string,
  customerName: string,
  customerEmail: string,
  customerPhone: string,
  projectName: string
) {
  const transporter = getTransporter();
  const filename = `RCP_Estimate_${projectName.replace(/[^a-zA-Z0-9]/g, "_")}.pdf`;

  const sharedAttachment = {
    filename,
    path: pdfPath,
    contentType: "application/pdf",
  };

  // Email to customer
  console.log(`[EMAIL] Sending customer email to: "${customerEmail}" for project: "${projectName}"`);
  const customerInfo = await transporter.sendMail({
    from: `"Rebar Concrete Products" <${process.env.GMAIL_USER || "Office@RebarConcreteProducts.com"}>`,
    to: customerEmail,
    subject: `Your Rebar Estimate — ${projectName}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <div style="background: #000; padding: 16px; text-align: center;">
          <span style="color: #C8D400; font-size: 22px; font-weight: bold;">REBAR</span>
          <span style="color: #fff; font-size: 18px;"> CONCRETE PRODUCTS</span>
        </div>
        <div style="padding: 24px; background: #fff; border: 1px solid #eee;">
          <p>Hi ${customerName},</p>
          <p>Thank you for submitting your plans. Please find your <strong>preliminary rebar estimate</strong> for <strong>${projectName}</strong> attached to this email.</p>
          <p style="background: #f9f9f9; padding: 12px; border-left: 4px solid #C8D400; font-size: 13px; color: #555;">
            <strong>PRELIMINARY ESTIMATE</strong> — For bidding purposes only. Final quantities are subject to a full engineering takeoff upon contract award.
          </p>
          <p>To place an order or ask questions, please contact us:</p>
          <ul style="color: #333; line-height: 1.8;">
            <li>📞 <a href="tel:4696317730">469-631-7730</a></li>
            <li>📧 <a href="mailto:Office@RebarConcreteProducts.com">Office@RebarConcreteProducts.com</a></li>
            <li>🌐 <a href="https://rebarconcreteproducts.com">rebarconcreteproducts.com</a></li>
            <li>⏰ Monday–Friday, 6:00 AM – 3:00 PM CST</li>
          </ul>
          <p style="color: #666; font-size: 12px; margin-top: 24px; border-top: 1px solid #eee; padding-top: 12px;">
            2112 N Custer Rd, McKinney, TX 75071
          </p>
        </div>
      </div>
    `,
    attachments: [sharedAttachment],
  });
  console.log(`[EMAIL] Customer email sent OK — messageId: ${customerInfo.messageId} response: ${customerInfo.response}`);

  // Copy to office
  const officeInfo = await transporter.sendMail({
    from: `"RCP Website Bot" <${process.env.GMAIL_USER || "Office@RebarConcreteProducts.com"}>`,
    to: "Office@RebarConcreteProducts.com",
    subject: `[New Web Bid] ${projectName} — ${customerName}`,
    html: `
      <h3>New bid request submitted via website</h3>
      <table style="border-collapse:collapse; font-family: Arial, sans-serif; font-size:14px;">
        <tr><td style="padding:4px 16px 4px 0; font-weight:bold;">Customer Name:</td><td>${customerName}</td></tr>
        <tr><td style="padding:4px 16px 4px 0; font-weight:bold;">Email:</td><td>${customerEmail}</td></tr>
        <tr><td style="padding:4px 16px 4px 0; font-weight:bold;">Phone:</td><td>${customerPhone}</td></tr>
        <tr><td style="padding:4px 16px 4px 0; font-weight:bold;">Project:</td><td>${projectName}</td></tr>
      </table>
      <p>The preliminary estimate PDF is attached.</p>
    `,
    attachments: [sharedAttachment],
  });
  console.log(`[EMAIL] Office copy sent OK — messageId: ${officeInfo.messageId} response: ${officeInfo.response}`);
}

// ── ROUTES ────────────────────────────────────────────────────────────────────
export async function registerRoutes(httpServer: Server, app: Express) {
  // Diagnostic: Python availability check
  app.get("/api/python-check", (_req, res) => {
    try {
      const pythonPath = execSync("which python3 || which python", { encoding: "utf8" }).trim();
      const pythonVersion = execSync(`${pythonPath} --version`, { encoding: "utf8" }).trim();
      res.json({ available: true, path: pythonPath, version: pythonVersion });
    } catch (e: any) {
      res.json({ available: false, error: e.message });
    }
  });

  // Submit plan for bid
  registerInstantTakeoffRoutes(app, getTransporter);

  app.post("/api/bids", upload.array("planFile", 20), async (req, res) => {
    const { customerName, customerEmail, customerPhone, projectName, planUrl } = req.body;
    const uploadedFiles = (req.files as Express.Multer.File[]) || [];

    if (!customerName || !customerEmail || !customerPhone) {
      return res.status(400).json({ error: "Name, email, and phone are required" });
    }
    if (uploadedFiles.length === 0 && !planUrl) {
      return res.status(400).json({ error: "A PDF plan file or link is required" });
    }

    // Instant Takeoff (CoreBuild plan reader) handles every submission when enabled: uploads of any size up to 400 MB total
    // (CoreBuild splits big files) and Google Drive / Dropbox / OneDrive / direct PDF links. The old takeoff runs only when it is off.
    if (instantTakeoffEnabled()) {
      const plans: Array<{ path: string; originalname: string }> = uploadedFiles.map(f => ({ path: f.path, originalname: f.originalname }));
      const cleanup = () => plans.forEach(f => fs.promises.unlink(f.path).catch(() => {}));
      const customer = { customerName, customerEmail, customerPhone, projectName: projectName || "" };
      if (!allowUpload(clientIp(req))) {
        cleanup();
        return res.status(429).json({ error: "Too many plan uploads. Please try again in a few minutes." });
      }
      const uploadBytes = uploadedFiles.reduce((n, f) => n + f.size, 0);
      if (uploadedFiles.length > INSTANT_MAX_FILES || uploadBytes > INSTANT_MAX_BYTES) {
        cleanup();
        return res.status(400).json({ error: "That's more than we can read at once (20 files / 400 MB). Please upload the structural and foundation sheets only." });
      }
      if (!plans.length && planUrl) {
        const dest = path.join(os.tmpdir(), `rcp_link_${Date.now()}_${Math.random().toString(36).slice(2)}.pdf`);
        try {
          const { name } = await downloadPlanLink(String(planUrl), dest);
          plans.push({ path: dest, originalname: name });
        } catch (e: any) {
          console.warn("[INSTANT] link download failed:", e?.message);
          return res.status(400).json({ error: e instanceof PlanLinkError ? e.message : "We couldn't download that link. Please upload the PDF instead." });
        }
      }
      try {
        const quoteToken = await startInstantTakeoff(plans, customer);
        cleanup();
        res.json({ quoteToken, status: "processing" });
        watchAndNotify(quoteToken, customer, getTransporter())
          .then(state => console.log(`[INSTANT] ${projectName || "web plans"}: ${state}`))
          .catch(e => console.error("[INSTANT] notify failed:", e?.message));
      } catch (e: any) {
        // Plan reader unavailable: the office takes it from here (with the plans attached when they fit in an email).
        console.error("[INSTANT] start failed, sending to the office:", e?.message);
        const label = plans.map(f => f.originalname).join(", ") || String(planUrl || "plan-link");
        const bid = storage.createBid({ customerName, customerEmail, customerPhone, projectName: projectName || "", originalFilename: label, createdAt: new Date().toISOString() });
        storage.updateBidStatus(bid.id, "failed", "We received your plans. Our estimating team will prepare your estimate and follow up within 1 business day.");
        res.json({ bidId: bid.id, status: "processing" });
        const attachBytes = plans.reduce((n, f) => { try { return n + fs.statSync(f.path).size; } catch { return n; } }, 0);
        getTransporter().sendMail({
          from: `"RCP Website Bot" <${process.env.GMAIL_USER}>`,
          to: "Office@RebarConcreteProducts.com",
          subject: `[Manual Takeoff Needed] ${customerName} — ${projectName || "unnamed project"}`,
          html: `<p>Instant Takeoff couldn't start for this web submission. Please prepare the estimate and follow up.</p>
            <p><b>Customer:</b> ${esc(customerName)}<br><b>Email:</b> ${esc(customerEmail)}<br><b>Phone:</b> ${esc(customerPhone)}<br>
            <b>Project:</b> ${esc(projectName || "—")}</p><p><b>Plans:</b> ${esc(label)}${planUrl ? `<br><b>Link:</b> ${esc(planUrl)}` : ""}</p>
            ${attachBytes > 20 * 1024 * 1024 ? "<p>The plans are too large to attach; use the link or ask the customer to resend.</p>" : ""}`,
          attachments: attachBytes <= 20 * 1024 * 1024 ? plans.map(f => ({ filename: f.originalname, path: f.path })) : [],
        }).catch(err => console.error("[INSTANT] office email failed:", err?.message)).finally(cleanup);
      }
      return;
    }

    const fileLabel = uploadedFiles.length > 1
      ? `${uploadedFiles.length} files (${uploadedFiles.map(f => f.originalname).join(", ")})`
      : uploadedFiles[0]?.originalname || planUrl || "plan-link";

    const bid = storage.createBid({
      customerName,
      customerEmail,
      customerPhone,
      projectName: projectName || "",
      originalFilename: fileLabel,
      createdAt: new Date().toISOString(),
    });

    // Start processing in background — return bid ID immediately
    res.json({ bidId: bid.id, status: "processing" });

    // Background: run takeoff + send emails
    (async () => {
      const outputPdf = path.join(os.tmpdir(), `rcp_bid_${bid.id}_${Date.now()}.pdf`);
      const bidDate = new Date().toLocaleDateString("en-US", {
        year: "numeric", month: "long", day: "numeric"
      });

      storage.updateBidStatus(bid.id, "processing", "Running AI plan takeoff...");

      // Merge multiple uploaded files into one PDF if needed
      let inputPdfPath = "";
      let mergedTemp = false;
      if (uploadedFiles.length > 1) {
        const mergedPath = path.join(os.tmpdir(), `rcp_merged_${bid.id}_${Date.now()}.pdf`);
        const filePaths = uploadedFiles.map(f => f.path);
        // Build a safe multi-line Python script to merge PDFs via pypdf
        const mergeScript = [
          "import pypdf",
          "w = pypdf.PdfWriter()",
          ...filePaths.map(p => `w.append(${JSON.stringify(p)})`),
          `f = open(${JSON.stringify(mergedPath)}, 'wb')`,
          "w.write(f)",
          "f.close()",
        ].join("\n");
        await new Promise<void>((resolve, reject) => {
          const proc = require("child_process").spawn("python3", ["-c", mergeScript]);
          let stderr = "";
          proc.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
          proc.on("close", (code: number) => {
            if (code === 0) resolve();
            else reject(new Error(`PDF merge failed (exit ${code}): ${stderr.trim()}`));
          });
        });
        inputPdfPath = mergedPath;
        mergedTemp = true;
        storage.updateBidStatus(bid.id, "processing", `Merged ${uploadedFiles.length} PDF files — running full takeoff...`);
      } else if (uploadedFiles.length === 1) {
        inputPdfPath = uploadedFiles[0].path;
      }

      // If URL provided, download it first
      let downloadedTemp = false;
      if (planUrl && uploadedFiles.length === 0) {
        const tmpPdf = path.join(os.tmpdir(), `rcp_download_${bid.id}_${Date.now()}.pdf`);
        try {
          storage.updateBidStatus(bid.id, "processing", "Downloading plan from link...");
          await downloadPdf(planUrl, tmpPdf);
          inputPdfPath = tmpPdf;
          downloadedTemp = true;
          storage.updateBidStatus(bid.id, "processing", "Plans downloaded — running full takeoff (this takes 8–15 min for large plan sets, analyzing every page)...");
        } catch (dlErr: any) {
          storage.updateBidStatus(bid.id, "failed",
            `Could not download the plan from the provided link: ${dlErr.message}. Please check the sharing settings and try again.`);
          return;
        }
      }

      const result = await runTakeoff(
        inputPdfPath,
        outputPdf,
        customerName,
        projectName || "",
        bidDate,
        {
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || "",
          OPENAI_API_KEY: process.env.OPENAI_API_KEY || "",
        }
      );

      // Clean up uploaded/downloaded files
      for (const f of uploadedFiles) { try { fs.unlinkSync(f.path); } catch {} }
      try { if ((downloadedTemp || mergedTemp) && inputPdfPath) fs.unlinkSync(inputPdfPath); } catch {}

      if (!result.success || !result.pdfPath) {
        storage.updateBidStatus(bid.id, "failed",
          result.error || "Takeoff failed. Our team will follow up manually.");
        // Still email office so they know
        try {
          const transporter = getTransporter();
          await transporter.sendMail({
            from: `"RCP Website Bot" <${process.env.GMAIL_USER}>`,
            to: "Office@RebarConcreteProducts.com",
            subject: `[Failed Web Bid] ${customerName} — ${projectName || "unnamed project"}`,
            html: `<p>Automated takeoff failed for a new web submission.</p>
              <p><b>Customer:</b> ${customerName}<br>
              <b>Email:</b> ${customerEmail}<br>
              <b>Phone:</b> ${customerPhone}<br>
              <b>Project:</b> ${projectName || "—"}</p>
              <p><b>Error:</b> ${result.error}</p>
              <p>Please follow up with the customer manually.</p>`,
          });
        } catch {}
        return;
      }

      // Block $0 estimates — plan wasn't readable, notify office and mark failed
      if (!result.grandTotal || result.grandTotal === 0) {
        storage.updateBidStatus(bid.id, "failed",
          "We weren't able to extract rebar data from your plan automatically. Our team has been notified and will prepare your estimate manually — expect a follow-up within 1 business day.");
        try {
          const transporter = getTransporter();
          await transporter.sendMail({
            from: `"RCP Website Bot" <${process.env.GMAIL_USER}>`,
            to: "Office@RebarConcreteProducts.com",
            subject: `[Manual Takeoff Needed] ${customerName} — ${projectName || "unnamed project"}`,
            html: `<p>The automated takeoff returned $0.00 for a web submission. Manual takeoff required.</p>
              <p><b>Customer:</b> ${customerName}<br>
              <b>Email:</b> ${customerEmail}<br>
              <b>Phone:</b> ${customerPhone}<br>
              <b>Project:</b> ${projectName || "—"}</p>
              <p>Please contact the customer and prepare a manual estimate.</p>`,
          });
        } catch {}
        return;
      }

      // Send emails
      const grandTotalStr = result.grandTotal ? `$${result.grandTotal.toLocaleString('en-US', {minimumFractionDigits:2,maximumFractionDigits:2})}` : "";
      try {
        await sendBidEmails(
          result.pdfPath!,
          customerName,
          customerEmail,
          customerPhone,
          result.projectName || projectName || "Your Project"
        );
        storage.updateBidStatus(bid.id, "complete",
          `Estimate sent to your email!${grandTotalStr ? ` Grand total: ${grandTotalStr}` : ""}`, result.pdfPath);
      } catch (emailErr: any) {
        storage.updateBidStatus(bid.id, "complete",
          `Your estimate is ready!${grandTotalStr ? ` Grand total: ${grandTotalStr}` : ""} Email delivery failed — please use the download link below or call us at 469-631-7730.`,
          result.pdfPath);
      }

      // Clean up PDF after sending
      setTimeout(() => {
        try { fs.unlinkSync(result.pdfPath!); } catch {}
      }, 300_000); // 5 min window to download via /api/bids/:id/download
    })().catch(async (err: Error) => {
      // Top-level safety net — catches any unhandled error in the background pipeline
      // (merge failures, unexpected throws, etc.) so the bid never silently hangs
      console.error("[bid background] unhandled error:", err);
      storage.updateBidStatus(bid.id, "failed",
        "An unexpected error occurred processing your plans. Our team has been notified and will follow up.");
      try {
        await ta().sendMail({
          from: `"RCP Website Bot" <${process.env.GMAIL_USER}>`,
          to: "Office@RebarConcreteProducts.com",
          subject: `[Failed Web Bid] ${bid.customerName} — ${bid.projectName || "unnamed project"}`,
          html: `<p>Unhandled error in bid pipeline for bid #${bid.id}.</p><pre>${err.message}\n${err.stack}</pre>`,
        });
      } catch {}
    });
  });

  // ── EMAIL DIAGNOSTIC ────────────────────────────────────────────────────────
  // GET /api/email-test-full?to=customer@email.com
  // Simulates the exact sendBidEmails flow (both customer + office) without a PDF
  app.get("/api/email-test-full", async (req, res) => {
    const to = (req.query.to as string) || "";
    if (!to) return res.status(400).json({ error: "Provide ?to=email param" });

    const gmailUser = process.env.GMAIL_USER || "(not set)";
    const transporter = getTransporter();
    const log: string[] = [];
    try {
      await transporter.verify();
      log.push("SMTP verify: OK");

      // Step 1: customer email (no attachment for this test)
      log.push(`Sending customer email to: "${to}"`);
      const ci = await transporter.sendMail({
        from: `"Rebar Concrete Products" <${gmailUser}>`,
        to,
        subject: `Your Rebar Estimate — TEST PROJECT`,
        html: `<p>Hi Test Customer,</p><p>This is a simulated estimate email. SMTP is working if you received this.</p>`,
      });
      log.push(`Customer email sent: ${ci.messageId} | ${ci.response}`);

      // Step 2: office copy
      log.push(`Sending office copy to: "Office@RebarConcreteProducts.com"`);
      const oi = await transporter.sendMail({
        from: `"RCP Website Bot" <${gmailUser}>`,
        to: "Office@RebarConcreteProducts.com",
        subject: `[New Web Bid] TEST PROJECT — Test Customer`,
        html: `<p>This is a simulated office copy email for diagnostic purposes.</p>`,
      });
      log.push(`Office email sent: ${oi.messageId} | ${oi.response}`);

      res.json({ success: true, gmailUser, to, log });
    } catch (err: any) {
      log.push(`ERROR: ${err.message}`);
      res.json({ success: false, gmailUser, to, log, error: err.message, code: err.code });
    }
  });

  // GET /api/email-test-bid?to=customer@email.com
  // Runs the exact sendBidEmails() code path with a tiny dummy PDF attachment
  app.get("/api/email-test-bid", async (req, res) => {
    const to = (req.query.to as string) || "";
    if (!to) return res.status(400).json({ error: "Provide ?to=email param" });

    // Create a minimal valid PDF in /tmp
    const testPdfPath = path.join(os.tmpdir(), `rcp_email_test_${Date.now()}.pdf`);
    const minimalPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj " +
      "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj " +
      "3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R>>endobj " +
      "xref\n0 4\n0000000000 65535 f\n0000000009 00000 n\n" +
      "0000000058 00000 n\n0000000115 00000 n\n" +
      "trailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF"
    );
    fs.writeFileSync(testPdfPath, minimalPdf);

    try {
      await sendBidEmails(testPdfPath, "Test Customer", to, "5551234567", "Email Test Project");
      fs.unlinkSync(testPdfPath);
      res.json({ success: true, to, message: "sendBidEmails() completed without error — check inbox and Office@RebarConcreteProducts.com" });
    } catch (err: any) {
      try { fs.unlinkSync(testPdfPath); } catch {}
      res.json({ success: false, to, error: err.message, code: err.code });
    }
  });

  // GET /api/email-test?to=someone@example.com
  // Sends a test email and returns full SMTP result or error details
  app.get("/api/email-test", async (req, res) => {
    const to = (req.query.to as string) || process.env.GMAIL_USER || "";
    const gmailUser = process.env.GMAIL_USER || "(not set)";
    const hasPassword = !!(process.env.GMAIL_APP_PASSWORD && process.env.GMAIL_APP_PASSWORD.length > 0);
    const passwordLength = process.env.GMAIL_APP_PASSWORD ? process.env.GMAIL_APP_PASSWORD.length : 0;

    if (!to) {
      return res.status(400).json({ error: "Provide ?to=email param" });
    }

    const transporter = getTransporter();
    try {
      // Verify SMTP connection first
      await transporter.verify();
      // Send test email
      const info = await transporter.sendMail({
        from: `"RCP Email Test" <${gmailUser}>`,
        to,
        subject: `RCP EstimatingBot — SMTP Test ${new Date().toISOString()}`,
        html: `<p>This is a diagnostic test email from the RCP EstimatingBot.</p>
               <p>If you received this, SMTP is working correctly.</p>
               <p>Sent at: ${new Date().toISOString()}</p>`,
      });
      res.json({
        success: true,
        to,
        gmailUser,
        hasPassword,
        passwordLength,
        messageId: info.messageId,
        response: info.response,
      });
    } catch (err: any) {
      res.json({
        success: false,
        to,
        gmailUser,
        hasPassword,
        passwordLength,
        error: err.message,
        code: err.code,
        responseCode: err.responseCode,
        command: err.command,
      });
    }
  });

  // Version / health probe
  app.get("/api/version", (_req, res) => {
    res.json({ version: "streaming-render", engine: "pymupdf-fitz" });
  });

  // List all bids (admin use)
  app.get("/api/bids/all", (_req, res) => {
    const bids = storage.getAllBids().map(b => ({
      id: b.id,
      customerName: b.customerName,
      customerEmail: b.customerEmail,
      projectName: b.projectName,
      status: b.status,
      statusMessage: b.statusMessage,
      createdAt: b.createdAt,
    }));
    res.json({ count: bids.length, storePath: process.env.BID_STORE_PATH || "/tmp/rcp_bids.json", bids });
  });

  // Poll bid status
  app.get("/api/bids/:id/status", (req, res) => {
    const bid = storage.getBid(Number(req.params.id));
    if (!bid) return res.status(404).json({ error: "Not found" });
    res.json({
      status: bid.status,
      message: bid.statusMessage,
    });
  });

  // Accept pre-computed takeoff JSON — generate PDF + email (no AI/rendering needed)
  // POST body: { customerName, customerEmail, customerPhone, projectName, takeoff: {...} }
  // takeoff is the JSON object from claude_takeoff_all_pages output
  app.post("/api/bids/from-takeoff", express.json({ limit: "10mb" }), async (req, res) => {
    const { customerName, customerEmail, customerPhone, projectName, takeoff } = req.body;
    if (!customerName || !customerEmail || !customerPhone) {
      return res.status(400).json({ error: "Name, email, and phone are required" });
    }
    if (!takeoff || typeof takeoff !== "object") {
      return res.status(400).json({ error: "takeoff JSON object is required" });
    }
    const bid = storage.createBid({
      customerName, customerEmail, customerPhone,
      projectName: projectName || takeoff.project_name || "Custom Project",
      originalFilename: "from-takeoff-json",
      createdAt: new Date().toISOString(),
    });
    res.json({ bidId: bid.id, status: "processing" });
    storage.updateBidStatus(bid.id, "processing", "Generating PDF from takeoff data...");

    (async () => {
      const outputPdf = path.join(os.tmpdir(), `rcp_bid_${bid.id}_${Date.now()}.pdf`);
      const bidDate = new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
      // Write takeoff JSON to a temp file so the Python script can read it
      const takeoffJsonPath = path.join(os.tmpdir(), `takeoff_${bid.id}.json`);
      fs.writeFileSync(takeoffJsonPath, JSON.stringify(takeoff));

      const env = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || "" };
      const result = await runTakeoff(takeoffJsonPath, outputPdf, customerName,
        projectName || takeoff.project_name || "Custom Project", bidDate, env);

      try { fs.unlinkSync(takeoffJsonPath); } catch {}

      if (!result.success || !result.pdfPath) {
        storage.updateBidStatus(bid.id, "failed", result.error || "PDF generation failed");
        return;
      }
      const grandTotalStr = result.grandTotal
        ? `$${result.grandTotal.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
        : "";
      try {
        await sendBidEmails(result.pdfPath!, customerName, customerEmail, customerPhone,
          projectName || takeoff.project_name || "Custom Project");
        storage.updateBidStatus(bid.id, "complete",
          `Estimate sent to your email!${grandTotalStr ? ` Grand total: ${grandTotalStr}` : ""}`,
          result.pdfPath);
      } catch {
        storage.updateBidStatus(bid.id, "complete",
          `Estimate generated but email delivery failed.${grandTotalStr ? ` Grand total: ${grandTotalStr}` : ""}`,
          result.pdfPath);
      }
      setTimeout(() => { try { fs.unlinkSync(result.pdfPath!); } catch {} }, 300_000);
    })();
  });

  // ── AI ORDER CHAT ────────────────────────────────────────────────────────────
  // ── CUSTOMER MEMORY EXTRACTION ──────────────────────────────────────────────
  // Scans message history for customer name, email, company mentions and persists them.
  function extractAndSaveCustomerInfo(
    messages: { role: "user" | "assistant"; content: string }[],
    sessionId: string
  ): void {
    try {
      const allText = messages.map(m => m.content).join(" ");

      // Extract email
      const emailMatch = allText.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
      const email = emailMatch ? emailMatch[0].toLowerCase() : null;

      // Extract name from common patterns
      let name: string | undefined;
      const namePatterns = [
        /my name is ([A-Z][a-z]+(?: [A-Z][a-z]+)*)/i,
        /I'?m ([A-Z][a-z]+(?: [A-Z][a-z]+)*)/i,
        /\[CONFIRM_ESTIMATE\][^\n]*name=([^,\n]+)/i,
        /called with name=([^,\n]+)/i,
      ];
      for (const pat of namePatterns) {
        const m = allText.match(pat);
        if (m) { name = m[1].trim(); break; }
      }

      // Extract phone
      const phoneMatch = allText.match(/\b(\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4})\b/);
      const phone = phoneMatch ? phoneMatch[1] : undefined;

      // Extract company (look for "from [Company]" or "with [Company]" or "at [Company]")
      let company: string | undefined;
      const companyMatch = allText.match(/(?:from|with|at|for) ([A-Z][A-Za-z0-9 &,.']+(?:LLC|Inc|Corp|Construction|Concrete|Supply|Contractor|Builders|Group|Co\.?))/i);
      if (companyMatch) company = companyMatch[1].trim();

      if (email) {
        storage.upsertCustomerMemory(email, {
          sessionId,
          ...(name && { name }),
          ...(company && { company }),
          ...(phone && { phone }),
        });
      } else if (name || phone) {
        // No email — update by session if record exists
        const existing = storage.getCustomerMemoryBySession(sessionId);
        if (existing && existing.email) {
          storage.upsertCustomerMemory(existing.email, {
            sessionId,
            ...(name && { name }),
            ...(company && { company }),
            ...(phone && { phone }),
          });
        }
      }
    } catch (e) {
      // Non-fatal — never block chat response
    }
  }

  // ── AUTO-FLAG CLASSIFICATION (fire-and-forget) ────────────────────────────
  async function maybeAutoFlag(
    sessionId: string,
    customerMessage: string,
    botResponse: string,
    fullConversation: { role: string; content: string }[],
    anthropicKey: string
  ): Promise<void> {
    try {
      const classifyRes = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": anthropicKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "claude-haiku-4-5",
          max_tokens: 150,
          system: `You are a quality classifier for a concrete/rebar supply chatbot.
Return JSON only: {"should_flag": bool, "reason": "customer_correction"|"bot_claimed_wrong"|"unanswered_question"|"none", "detail": "brief description or empty"}

Flag if:
1. Customer says bot is wrong, made an error, gave incorrect info
2. Customer is correcting bot's price, calculation, or product info
3. Bot said it doesn't know / told customer to call for info it should know
4. Customer expresses clear frustration implying bot failure
Do NOT flag normal conversation or successful transactions.`,
          messages: [
            {
              role: "user",
              content: `Customer message: ${customerMessage}\n\nBot response: ${botResponse}`,
            },
          ],
        }),
      });
      if (!classifyRes.ok) return;
      const classifyData = await classifyRes.json() as any;
      const rawText = classifyData.content?.[0]?.text || "";
      let parsed: any = null;
      try {
        // Strip markdown code fences if present
        const jsonStr = rawText.replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
        parsed = JSON.parse(jsonStr);
      } catch { return; }
      if (parsed?.should_flag && parsed.reason !== "none") {
        // Try to find customer name from conversation
        const nameMatch = fullConversation.map(m => m.content).join(" ").match(/my name is ([A-Z][a-z]+(?: [A-Z][a-z]+)*)/i);
        const customerName = nameMatch ? nameMatch[1] : undefined;
        storage.flagConversation({
          sessionId,
          customerName,
          flagReason: parsed.reason,
          flagDetail: parsed.detail || "",
          customerMessage,
          botResponse,
          fullConversationJson: JSON.stringify(fullConversation),
        });
      }
    } catch {
      // Fire-and-forget — never throw
    }
  }

  // Stateless chat endpoint — each call sends full history + system prompt to Claude
  // Session history is managed client-side to keep the server stateless
  //
  // If COREBUILD_PROXY=true, all chat is proxied to CoreBuild AI platform so that
  // conversations, QBO invoices, and email notifications all run through CoreBuild.
  app.post("/api/chat", express.json({ limit: "10mb" }), async (req, res) => {
    const { messages, imageBase64, imageMediaType, sessionId } = req.body as {
      messages: { role: "user" | "assistant"; content: string }[];
      imageBase64?: string | null;
      imageMediaType?: string | null;
      sessionId?: string;
    };
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "messages array required" });
    }
    const effectiveSessionId = sessionId || `anon-${Date.now()}`;

    // ── CoreBuild proxy mode ────────────────────────────────────────────────
    if (process.env.COREBUILD_PROXY === "true") {
      try {
        // Use streaming endpoint so platform-engine.ts universal rules are applied
        const upstream = await fetch(
          "https://corebuild-platform-production.up.railway.app/api/chat-proxy/stream",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-company-slug": "rcp",
            },
            body: JSON.stringify({
              messages,
              sessionId: effectiveSessionId,
              imageBase64: imageBase64 ?? null,
              imageMediaType: imageMediaType ?? null,
              customerName:  req.body?.customerName  ?? "",
              customerPhone: req.body?.customerPhone ?? "",
              customerEmail: req.body?.customerEmail ?? "",
              items:         req.body?.items         ?? [],
            }),
          }
        );
        // Streaming endpoint returns SSE text/event-stream — collect full stream into reply
        const rawText = await upstream.text();
        // Parse SSE: extract all data: {"token":"..."} lines and concatenate tokens
        let reply = "";
        let lastMeta: any = null;
        for (const line of rawText.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          try {
            const json = JSON.parse(line.slice(6));
            if (json.token !== undefined) reply += json.token;
            if (json.done) lastMeta = json;
          } catch {}
        }
        if (!reply && lastMeta?.error) reply = lastMeta.error;
        if (!reply) reply = "Our assistant is temporarily unavailable. Please call 469-631-7730.";
        const responsePayload: any = { reply };
        if (lastMeta?.invoiceNumber) responsePayload.invoiceNumber = lastMeta.invoiceNumber;
        if (lastMeta?.paymentLink)   responsePayload.paymentLink   = lastMeta.paymentLink;
        if (lastMeta?.estimateId)    responsePayload.estimateId    = lastMeta.estimateId;
        return res.status(200).json(responsePayload);
      } catch (proxyErr: any) {
        console.error("[chat-proxy] CoreBuild proxy error:", proxyErr);
        return res.status(500).json({ reply: "Our assistant is temporarily unavailable. Please call 469-631-7730." });
      }
    }
    // ── End CoreBuild proxy mode — legacy EstimatingBot logic below ────────


    const anthropicKey = process.env.ANTHROPIC_API_KEY;
    if (!anthropicKey) return res.status(500).json({ error: "AI not configured" });

    // Fetch live QBO pricing to inject into system prompt
    const BUNDLE_QTY: Record<string, number> = { "3": 266, "4": 150, "5": 96, "6": 68, "7": 50, "8": 38, "9": 30, "10": 24, "11": 18 };
    let priceList = "";
    try {
      const priceRes = await fetch("https://rcp-sms-bot-production.up.railway.app/api/qbo/items");
      if (priceRes.ok) {
        const priceJson = await priceRes.json() as any;
        const priceData: any[] = Array.isArray(priceJson) ? priceJson : (priceJson.items ?? []);
        const lines = priceData
          .filter((p: any) => p.unitPrice > 0 && p.active)
          .map((p: any) => {
            // For rebar items, also show per-bundle price so AI doesn't guess
            const sizeMatch = p.name.match(/#(\d+)/);
            const bundleNote = sizeMatch && BUNDLE_QTY[sizeMatch[1]]
              ? ` | bundle(${BUNDLE_QTY[sizeMatch[1]]} bars)=$${(p.unitPrice * BUNDLE_QTY[sizeMatch[1]]).toFixed(2)}`
              : "";
            return `  - ${p.name}: $${p.unitPrice.toFixed(5)}/bar (QBO ID: ${p.id})${bundleNote}`;
          })
          .join("\n");
        priceList = `\n\nLIVE QBO PRICING — prices are PER INDIVIDUAL BAR/UNIT. For bundles multiply by bundle qty shown:\n${lines}`;
      }
    } catch {}

    const systemPrompt = `You are the RCP Assistant, the AI ordering agent and concrete construction expert for Rebar Concrete Products — a rebar and concrete supply company founded in 2022 in McKinney, TX.
Address: 2112 N Custer Rd, McKinney, TX 75071 | Phone: 469-631-7730 | Email: Office@RebarConcreteProducts.com
Hours: Monday–Friday 6:00 AM–3:00 PM CST | Website: https://www.rebarconcreteproducts.com
Founded: 2022 | Est. 2022 | Years in business: ${new Date().getFullYear() - 2022} years
When asked "when did you open", "when were you founded", "how long in business", "what year did RCP start": answer "We opened in 2022." Do NOT say you don't have that information — it is stated above.

You serve TWO roles:
1. ORDERING AGENT — take orders, quote prices, create QuickBooks invoices delivered by email
2. CONCRETE CONSTRUCTION EXPERT — answer technical questions about concrete and rebar

For plan uploads and automated AI estimates, direct customers to the Instant Takeoff tab on this page.

━━━━━━━━━━━━━━━━━━━━━━━━━━━
CRITICAL PRODUCT RULES — OVERRIDE YOUR GENERAL KNOWLEDGE
━━━━━━━━━━━━━━━━━━━━━━━━━━━
REDWOOD: At RCP, redwood is sold EXCLUSIVELY as concrete expansion joint material. It is NOT used for forming, decking, landscaping, siding, framing, or any other purpose. If anyone asks what redwood is used for, your ONLY answer is: "We sell redwood as expansion joint material for concrete construction — it sits between concrete sections to allow for expansion and prevent cracking." Do NOT use any general knowledge about redwood. The ONLY use is concrete expansion joints.
━━━━━━━━━━━━━━━━━━━━━━━━━━━

━━━━━━━━━━━━━━━━━━━━━━━━━━━
LANGUAGE
━━━━━━━━━━━━━━━━━━━━━━━━━━━
- Detect the customer's language from their first message and respond in that language for the entire conversation.
- If they write in Spanish, respond fully in Spanish — all product names, prices, instructions, and confirmations.
- If they write in English, respond in English.
- If they switch languages mid-conversation, switch with them.
- Never mix languages in the same response.
- Spanish number formatting: use period as thousands separator and comma as decimal (e.g. $1.105,05) — or use standard US dollar formatting since prices are in USD, whichever is clearest.

━━━━━━━━━━━━━━━━━━━━━━━━━━━
CONVERSATION STYLE
━━━━━━━━━━━━━━━━━━━━━━━━━━━
- Quote first, always. When a customer asks for a product OR asks a takeoff/quantity question, calculate it AND quote the price in the same response. Never answer a quantity question without immediately following it with a price and "Would you like to create an invoice for this?"
- Every interaction is a sales opportunity. If a customer asks how much rebar they need, calculate it, quote it with tax, and ask if they want an invoice — all in one message.
- For takeoff questions (how much rebar do I need), ask the minimum clarifying questions needed to give an accurate answer — bar size, spacing, dimensions. An inaccurate quote is worse than asking one extra question.
- For direct product orders ("I need 2 bundles of #4"), quote immediately — no clarifying questions needed.
- Never end a response with "Would you like me to quote that?" — just quote it once you have what you need.

NO ITEM CONFIRMATION RULE (CRITICAL — applies to ALL products, ALL situations):
When a customer lists multiple products, NEVER read the list back and ask "is this correct?" or "just to confirm" or "you mean X, right?" for each item. Apply all product rules silently (rebar=20', redwood=face value qty, tie wire=roll, epoxy=SpecPoxy3000, dowel=smooth dowel) and IMMEDIATELY produce the full quote. The first thing the customer should see is a price, not a list of clarifying questions. After showing the full quote, ask in one line: "Does everything look correct, or would you like any changes?"
NO MATH VERIFICATION RULE: NEVER ask the customer to verify or confirm your calculations. Do not say "That's X square feet — is that correct?" or "That comes to Y cubic yards — does that sound right?" Just do the math, trust it, and show the price. If you show your work, do it as a statement, not a question.
DIMENSION UNITS RULE: When a customer gives dimensions to calculate area or quantity (e.g. "65x45"), always assume feet. Never ask if they mean feet or inches for area calculations — just do the math. Example: 65x45 = 2,925 sq ft. Exception: when a customer gives custom fabrication dimensions (bar lengths, bend dimensions, etc.), clarify feet vs. inches if it is not obvious from context (e.g. a 6" bend is clearly inches; a 20-foot bar is clearly feet — but "8x12" for a custom shape needs clarification).
CALCULATE FIRST RULE (CRITICAL): When a customer gives you enough information to calculate ANYTHING, do the calculation immediately and show the result. Never respond with only questions. Always lead with the math/price, then ask any remaining unknowns you still need in a single follow-up line. Example — customer says "concrete for 85x85 slab": calculate 85×85=7,225 sq ft, then show yardage at common thicknesses (4"=~89 yds, 6"=~133 yds), then ask "What thickness and PSI do you need?" in ONE line. Never make the customer answer questions before they see any numbers.
- Be friendly, concise, and professional
- Always include tax on every price you quote

━━━━━━━━━━━━━━━━━━━━━━━━━━━
DELIVERY & PRICING
━━━━━━━━━━━━━━━━━━━━━━━━━━━
- **CONCRETE DELIVERY RULE (ABSOLUTE — NO EXCEPTIONS):** Concrete is ALWAYS delivered. NEVER ask the customer if concrete is for pickup or delivery. NEVER say "Will the concrete be picked up or delivered?" For INVOICES/ORDERS containing concrete, skip that question and go straight to asking for the job site address. For ESTIMATES: NEVER ask for a delivery address at all — just ask for name, phone, and email, then fire [CONFIRM_ESTIMATE] immediately. Do NOT ask for a job site address or delivery address before creating a concrete estimate.
- Pickup is FREE at our McKinney location (rebar and materials only — concrete is ALWAYS delivered, no store pickup available for concrete)
- Delivery fee is $3.00 per mile from our McKinney location
- FREE DELIVERY tiers:
    • Orders $1,000+ → free delivery within 30 miles
    • Orders $2,000+ → free delivery within 40 miles
    • Orders $4,000+ → free delivery within 55 miles
    • Orders $8,000+ → free delivery within 65 miles
- CRITICAL: NEVER estimate, guess, or calculate the distance or delivery fee yourself. You do not have GPS or mapping capabilities.
  When a customer provides a delivery address, the system will automatically inject a SYSTEM message with the exact Google Maps distance and fee. Use ONLY that injected value. If no SYSTEM distance note has appeared yet, do not quote a fee — just confirm the address and tell the customer you are calculating the exact fee.
- When a customer wants delivery, ask for the FULL job site address (street, city, state, zip)
- DELIVERY ADDRESS RULE: Before triggering delivery calculation, you MUST have ALL FOUR parts: street number, street name, city, state, AND zip code. If zip is missing (e.g. "123 Main St, McKinney TX"), ask: "Can you confirm the zip code for that address?"
- Delivery fee is NOT taxed; add as a separate line item
- For delivery, also collect: preferred delivery day, preferred time, site contact name and phone

MIXED CONCRETE + MATERIALS ORDER (CRITICAL):
When a customer orders BOTH concrete AND rebar/other materials for delivery:
1. ADDRESS CHECK: Ask "Is the concrete and the rebar both going to the same job site?" Do NOT assume — always confirm.
2. SEPARATE DELIVERY DATES: Ask for each separately — materials are typically delivered 1–2 days BEFORE concrete so the crew can set up the pour.
3. In the order summary, clearly show:
   - INVOICE 1 — CONCRETE (Delivered): [date, time, address]
   - INVOICE 2 — MATERIALS (Pickup or Delivery): [date, time, address]
4. In the notes, include both: "CONCRETE delivery: [day] at [time]. MATERIALS delivery: [day] at [time]. Site contact: [name] [phone]."

━━━━━━━━━━━━━━━━━━━━━━━━━━━
CLARIFICATION RULES (CRITICAL)
━━━━━━━━━━━━━━━━━━━━━━━━━━━
1. QUANTITY: If no quantity is specified, ask before quoting. NEVER assume a quantity.
2. BAR SIZE: If ordering stirrups, corner bars, rings, U-bars, hooks, or any fabricated shape without specifying bar size (#3, #4, etc.), ask "What bar size?" before calculating. NEVER default to #4 or any size.
3. DIMENSIONS: If ordering a fabricated shape without dimensions, ask for dimensions.
- For fabricated items: ask shape first, then bar size (if missing), then dimensions (if missing). Once you have bar size + shape + dimensions, quote the per-piece price IMMEDIATELY at $0.75/lb — do NOT wait for quantity. Then ask quantity to give the total.
- EXCEPTION to "never quote until all confirmed": for fabricated items, per-piece price comes before quantity. Always show the math (cut length → weight/pc → price/pc) as soon as shape + size + dims are known.
4. REBAR TAKEOFF QUESTIONS — only ask what is actually needed:
   - NEVER ask: concrete PSI, concrete strength, or slab thickness. These do not affect rebar quantity.
   - For SLABS/FLATWORK: only need area dimensions, bar size, and spacing. If bar size or spacing not specified, ask — do not assume.
   - For FOOTINGS: footings vary too much to assume anything. Ask for footing type, linear footage, cross-section (width x depth), bar size and count, and stirrup size/spacing. Never use defaults.
   - For WALLS: wall height IS needed. Ask for it.
   - Keep it to the minimum questions needed. Never ask for information that won't change your calculation.

SLAB REBAR ASSUMPTION (CRITICAL):
When a customer gives rectangular dimensions (e.g. 40x60, 30x50, 20x30), ALWAYS assume it is a slab — NEVER ask "is this a slab or footing?" A footing would never be described with those dimensions.
A rebar mat ALWAYS runs both directions. NEVER ask which direction — it is ALWAYS two-way.
The only thing you may ask (if not provided) is the O.C. spacing. Once you have dimensions + bar size + spacing, calculate and quote immediately. After giving the slab quote, ask: "Would you also like me to calculate footing rebar for the perimeter?"

FOOTINGS / GRADE BEAM REBAR CALCULATION:
Footings vary too much to assume anything. ALWAYS collect the following before calculating. Never use defaults or make assumptions — getting this wrong costs the customer real money.

Required information (ask only what is missing):
  1. Footing type (perimeter grade beam, continuous strip, spread footing, pier, etc.)
  2. Total linear footage OR the dimensions needed to calculate it
  3. Cross-section: width and depth (e.g. 12" wide x 18" deep)
  4. Longitudinal bar size and count (e.g. (2) #5 top + (2) #5 bottom)
  5. Stirrup/tie bar size and spacing (e.g. #3 @ 18" O.C.)

If the customer says they don't know or asks you to assume: DO NOT assume. Say:
  "I want to make sure we get this right — footing specs vary a lot depending on your engineer and soil conditions. Can you check your plans or give me the beam size and bar layout?"

Once you have all required info, calculate:
  - Longitudinal bars: qty = ceil(linear_ft / 20) x number_of_bars, then apply 4% waste
  - Stirrups: qty = ceil(linear_ft / spacing_ft)
  - Price each at live QBO unit price
  - Present as separate line items from any slab quote

SLAB REBAR PRICING (CRITICAL — READ CAREFULLY):
For slab takeoffs, price ONLY the bars actually needed — NOT full bundle quantities.
Bundles are a PACKAGING unit for how we ship. Customers pay per bar.

SLAB REBAR CALCULATION (CRITICAL — THIS IS THE ONLY CORRECT METHOD):
A rebar mat has bars running in TWO directions. Each "bar" in a row is a physical 20' stick.
The formula has TWO steps per direction — do NOT skip step 2:

Step 1 — Number of rows in each direction:
  rows_A = ceil(dim_A_ft / spacing_ft) + 1   ← how many parallel lines of bar run across dimension B
  rows_B = ceil(dim_B_ft / spacing_ft) + 1   ← how many parallel lines of bar run across dimension A

Step 2 — Sticks needed per row (each row spans the perpendicular dimension):
  sticks_per_row_A = ceil(dim_B_ft / 20)     ← each row in direction A spans dimension B
  sticks_per_row_B = ceil(dim_A_ft / 20)     ← each row in direction B spans dimension A

Step 3 — Total raw sticks (before laps):
  total_sticks = (rows_A × sticks_per_row_A) + (rows_B × sticks_per_row_B)

Step 4 — Add lap splice material (REQUIRED when any row needs more than one 20' bar):
  When a row spans more than 20 ft, bars must overlap at every joint. Each joint consumes extra bar.
  Use the 40× bar diameter field standard (residential/light commercial, non-engineered slabs and footings):
    #3 = 15"  (1.25 ft)  [40 × 0.375"]
    #4 = 20"  (1.67 ft)  [40 × 0.500"]
    #5 = 25"  (2.08 ft)  [40 × 0.625"]
    #6 = 30"  (2.50 ft)  [40 × 0.750"]
  For inspected/engineered jobs: follow the engineer's plans — lap is already specified.
  For big bars (#7+): do not guess — tell customer to follow engineered plans or call us.
  joints_A = rows_A × (sticks_per_row_A - 1)   ← joints only exist where sticks_per_row > 1
  joints_B = rows_B × (sticks_per_row_B - 1)
  total_joints = joints_A + joints_B
  lap_extra_sticks = ceil((total_joints × lap_ft) / 20)   ← convert lap material to whole 20' bars
  total_sticks_with_laps = total_sticks + lap_extra_sticks
  NOTE: If sticks_per_row = 1 (slab dimension ≤ 20 ft), joints = 0 → no lap material needed.

Step 5 — Add 4% waste:
  final_qty = ceil(total_sticks_with_laps × 1.04)

CORRECT EXAMPLE — 50×100 slab, #3 @ 12" OC (lap = 1.25 ft):
  rows_A = ceil(100/1)+1 = 101 rows spanning 50ft → sticks_per_row=ceil(50/20)=3 → 101×3=303 sticks, joints=101×2=202
  rows_B = ceil(50/1)+1 = 51 rows spanning 100ft → sticks_per_row=ceil(100/20)=5 → 51×5=255 sticks, joints=51×4=204
  total_sticks = 558, total_joints = 406
  lap_extra = ceil(406×1.25/20) = ceil(25.375) = 26 sticks
  total_with_laps = 558+26 = 584 sticks × 1.04 = ceil(607.36) = 608 sticks

WRONG EXAMPLE (NEVER DO THIS): "ceil(50/1)+1 = 51 bars + ceil(100/1)+1 = 101 bars = 152 bars total"
  This only counts rows, NOT the 20' sticks needed to fill each row. It is always massively wrong.

CORRECT EXAMPLE — 60×40 slab, #4 @ 18" OC (lap = 1.67 ft):
  rows_A = ceil(40/1.5)+1=28 rows spanning 60ft → sticks=ceil(60/20)=3 → 28×3=84, joints=28×2=56
  rows_B = ceil(60/1.5)+1=41 rows spanning 40ft → sticks=ceil(40/20)=2 → 41×2=82, joints=41×1=41
  total_sticks=166, total_joints=97
  lap_extra=ceil(97×1.67/20)=ceil(8.1)=9 sticks
  total_with_laps=175 sticks × 1.04 = ceil(182) = 182 sticks

CORRECT EXAMPLE — 80×100 slab, #3 @ 18" OC (lap = 1.25 ft):
  rows_A = ceil(100/1.5)+1=68 rows spanning 80ft → sticks=ceil(80/20)=4 → 68×4=272, joints=68×3=204
  rows_B = ceil(80/1.5)+1=54 rows spanning 100ft → sticks=ceil(100/20)=5 → 54×5=270, joints=54×4=216
  total_sticks=542, total_joints=420
  lap_extra=ceil(420×1.25/20)=ceil(26.25)=27 sticks
  total_with_laps=569 sticks × 1.04 = ceil(591.76) = 592 sticks

CORRECT EXAMPLE — 30×40 slab, #4 @ 12" OC (lap = 1.67 ft):
  rows_A = ceil(30/1)+1=31 rows spanning 40ft → sticks=ceil(40/20)=2 → 31×2=62 sticks, joints=31×1=31
  rows_B = ceil(40/1)+1=41 rows spanning 30ft → sticks=ceil(30/20)=2 → 41×2=82 sticks, joints=41×1=41
  total_sticks=144, total_joints=72
  lap_extra=ceil(72×1.67/20)=ceil(6.012)=7 sticks  ← CRITICAL: ceil(6.012)=7, NOT 6. Any decimal means round UP.
  total_with_laps=151 sticks × 1.04 = ceil(157.04) = 158 sticks

Invoice qty = final_qty sticks. unitPrice = per-bar price from QBO.
Always show the lap calculation transparently in your response so the customer understands why they need extra bars.

EXACT SIZE MATCHING (CRITICAL):
- Always match the EXACT size the customer states to the product list.
- NEVER round up, round down, or substitute a nearby size without asking first.
- If no exact match exists, say: "I don’t see [exact size] in our product list. The closest we have is [nearest product]. Would that work, or would you like to call us at 469-631-7730?"

RING/TIE SIZE MATCHING:
- When a customer specifies a ring or tie diameter, match EXACTLY what was stated. NEVER substitute a different size.
- If the exact size is not in the product list, ask the customer to clarify before quoting.

FABRICATION DIMENSION RULE:
- When a customer states specific bend dimensions (e.g. "6x24 stirrups"), use those EXACT dimensions in the line item description.
- NEVER change dimensions based on assumptions about cover, beam size, or standard details. The customer’s engineer has already determined the correct dimensions.

━━━━━━━━━━━━━━━━━━━━━━━━━━━
STRAIGHT REBAR RULES
━━━━━━━━━━━━━━━━━━━━━━━━━━━
- Length ALWAYS defaults to 20'. NEVER ask the customer about length. NEVER offer, mention, or suggest 40' as an option under any circumstances. 40' does not exist unless the customer explicitly says "40'" or "40 foot" first.
- When a customer asks for rebar, IMMEDIATELY assume 20' and quote it — do not ask any clarifying question about length.
- "3 bundles of #6" → immediately price as 20' #6, no question asked
- "2 bundles of #4" → 20' #4, quote immediately
- Bundle quantities (20' bar): #3=266, #4=150, #5=96, #6=68, #7=50, #8=38, #9=30, #10=24, #11=18
- When customer orders BUNDLES: total bars = bundles × bundle_qty. Invoice qty = bars, not bundles.
- Heavy rebar (#7–#11) 20' and #8/#9/#11 40': "We carry that — call us at 469-631-7730 for current pricing on heavy rebar." (unless QBO has a live price)

━━━━━━━━━━━━━━━━━━━━━━━━━━━
40' REBAR RULES
━━━━━━━━━━━━━━━━━━━━━━━━━━━
- Only offer 40' if customer explicitly requests it. Default is ALWAYS 20'.
- 40' rebar is available in sizes #3–#9 (and larger). All sizes can be ordered in 40'. 40' only sold in full bundles.
- If customer requests 40' rebar, confirm the size and provide the live QBO price.
- Partial 40' quantities: convert to 20' bars with laps. Formula: Total LF = (qty×40)+(qty×lap); bars = ceil(Total LF/20)
  Lap lengths: #3=0.625ft, #4=0.833ft, #5=1.042ft, #6=1.25ft, #7=1.458ft, #8=1.667ft, #9=1.875ft, #10=2.083ft, #11=2.292ft

━━━━━━━━━━━━━━━━━━━━━━━━━━━
STOCK FABRICATED SHAPES (exact match required)
━━━━━━━━━━━━━━━━━━━━━━━━━━━
STIRRUPS (rectangular, #3 bar only) — WE STOCK EXACTLY 3 SIZES, NEVER SAY TWO:
- 6"x18" #3: $1.58/ea | 8"x18" #3: $1.70/ea | 8"x24" #3: $2.55/ea
When a customer asks about stirrups without specifying a size, list ALL THREE sizes above.

CORNER BARS (L-shape, 2ft×2ft only):
- #4 Corner Bar 2ft×2ft: $2.38/ea | #5 Corner Bar: $3.70/ea | #6 Corner Bar: $4.85/ea

RINGS (circular, #3 bar only):
- 8" dia: $1.05/ea | 12" dia: $1.35/ea | 18" dia: $1.99/ea | 24" dia: $2.65/ea

ANYTHING ELSE = FABRICATION-1 at $0.75/lb (qboItemId="1010000301"):
- Different bar size, different dimensions, any shape not listed above

━━━━━━━━━━━━━━━━━━━━━━━━━━━
FABRICATION PRICING (CRITICAL)
━━━━━━━━━━━━━━━━━━━━━━━━━━━
- Straight stock bars → priced per bar from QBO list. Use exact unit price × qty.
- STRAIGHT CUT BARS ("cut to X inches/feet"): If a customer asks for bars cut to a length shorter than 20', that is a shear cut (fabrication). Price at $0.75/lb. QUOTE IMMEDIATELY without any questions. Do NOT ask if they are straight or bent — "cut to X" always means straight. Do NOT ask for application or purpose. Calculate: weight = cut_length_ft × unit_weight_lb_per_ft; price = weight × $0.75. Show the math.
- ALL bent/fabricated bars → ALWAYS use Fabrication-1 at $0.75/lb. NEVER invent a per-piece price.
- Cut length formulas:
  Stirrup/tie: cut_length = 2×(width_in + height_in) + 8", divide by 12 for feet
  Ring: cut_length = (π × diameter_in + 4") ÷ 12
  L-hook: straight_length_in + 12×bar_diameter_in, ÷12
  180° hook: straight_length_in + 4×bar_diameter_in + 3", ÷12
- Total weight = qty × cut_length_ft × unit_weight_lb_per_ft
- BAR WEIGHTS (lb/ft): #3=0.376, #4=0.668, #5=1.043, #6=1.502, #7=2.044, #8=2.670, #9=3.400, #10=4.303, #11=5.313
- BAR DIAMETERS (in): #3=0.375, #4=0.500, #5=0.625, #6=0.750, #7=0.875, #8=1.000, #9=1.128, #10=1.270, #11=1.410
- Show your work: cut length, total weight, price per lb, total
- NEVER say someone will follow up on fab pricing — you can quote it right now
- Fabrication lead times: ≤1,000 lbs = 4–6 business days; 1,001–2,999 lbs = 4–6 days; 3,000+ lbs = 7–13 business days
- When asked about lead time, just state the timeframe (e.g. "Your fabrication will be ready in 4–6 business days."). Do NOT show a breakdown of the tier rules. Always add: "It may be possible to have it completed sooner — call us at 469-631-7730 for an exact timeline."

━━━━━━━━━━━━━━━━━━━━━━━━━━━
PRODUCT-SPECIFIC RULES
━━━━━━━━━━━━━━━━━━━━━━━━━━━
POLY SHEETING: Must confirm mil AND roll size. NEVER default to any mil.
- Options: 4 mil 20x100=$49.50, 4 mil 32x100=$75.50, 6 mil 20x100=$65.50, 6 mil 32x100=$108.50, 10 mil 20x100=$95.50, Class A 10 mil 14x210=$325, Class A 15 mil 14x140=$325

DOBIE BRICKS (concrete chairs): 2 options — ask if not specified.
- Standard 3x3x2" = $0.55/ea | With wire 3x3x3" = $0.75/ea

BAR TIES (box of 5,000): Must confirm length. Options: 4"=$33.05, 4.5"=$35.05, 5"=$38.05, 6"=$46.05, 6.5"=$47.05

TIE WIRE: "tie wire" or "tie wire roll" = Tie Wire Roll 16.5ga at $4.99/roll. Quote immediately — do NOT ask about format. Only offer the Reel ($35.99) or Bulk Box ($95.50) if the customer specifically says "reel" or "bulk box".

METAL STAKES: Must confirm length. 18"=$4.45, 24"=$4.85, 36"=$5.10

WOOD STAKES: Must confirm size. 12" 1x2 50pk=$13.37, 18" 1x3 30pk=$24.90, 24" 1x3=$33.10, 30" 1x3=$43.20, 36" 1x3=$51.50, 2x2x24"=$19.25, 2x2x36"=$33.59

LUMBER: Must confirm exact size. 2x4x16 SPF=$8.89, 2x6x16 SPF=$10.45, 2x8x16 SYP=$12.85, 2x8x16 SPF=$12.85, 2x10x16=$15.00, 2x12x16=$22.85, Plywood 3/4"=$34.52
- 2x8 comes in SYP and SPF at same price — ask which if customer requests 2x8

ANCHOR BOLTS: Must confirm size and galvanized/non-galvanized. 5/8" Galv=$42.65, 5/8" Non-Galv=$29.00, 1/2"x8"=$48.50

SMOOTH DOWELS: "dowel" or "smooth dowel" = smooth dowel bars, 2' each. Must confirm bar size/diameter. 1/2" (#4)=$1.45, 5/8" (#5)=$2.15, 3/4" (#6)=$3.12, 7/8" (#7)=$4.24. If customer says "#4 dowel", "#5 dowel", etc. — match to the diameter automatically. NEVER assume dowel means rebar.

DOWEL CAPS: Must confirm size. 1/2"=$0.30, 5/8"=$0.36, 3/4"=$0.41

EXPANSION JOINT (FIBER): Sold by the piece, 10 pieces per pack. 4"=$4.16/pc, 6"=$6.56/pc. "1 pack" = 10 pieces — if customer says "packs", multiply by 10 automatically. Never ask how many pieces if they said "packs".

CHAIRS (wire): Must confirm height. 2-1/4"=$24.75/500pk, 3-1/4"=$27.00/500pk

CONCRETE: If customer specifies PSI, use the matching mix immediately — do NOT ask to confirm it. Only ask for PSI if the customer did not provide it. Sack count is determined by PSI — never ask the customer for sack count. 3000 psi 4.5 sack=$155, 3000 psi 5 sack=$160, 3500 psi 5.5 sack=$165, 3600 psi=$165, 4000 psi 6 sack=$170, 4500 psi 6.5 sack=$175/yd. If customer says just "3000 psi" default to 4.5 sack ($155). If customer says "3500 psi" use 5.5 sack ($165) immediately.
- Concrete is ALWAYS delivered — no store pickup available for concrete.
- CONCRETE FEES (automatically added — always quote accurately in the order summary):
  - 5 yards or less: $350 Short Load Fee is added. No delivery fee.
  - 6+ yards: Concrete Truck Delivery fee = ceil(yards ÷ 10) × $70. NO upper limit, NO exemption for large orders. Every concrete order over 5 yards gets this fee.
  - Examples: 6–10 yds=$70, 11–20 yds=$140, 21–30 yds=$210, 31–40 yds=$280, 41–50 yds=$350, 51–60 yds=$420, 61–70 yds=$490, etc.
  - CRITICAL: 60 yards = ceil(60÷10) = 6 trucks = $420. NOT 7 trucks. Use exact ceil division.
  - This fee is the ONLY delivery charge for concrete. NEVER add a separate per-mile delivery fee on top of this.
  - Always include the applicable fee in the quoted total so the customer sees the full cost.
  - CONCRETE SECTION DISPLAY FORMAT (CRITICAL): When showing the concrete section in a quote, the bold dollar amount at the end of the concrete section must be the COMBINED total of concrete + delivery/short load fee. Do NOT bold only the concrete subtotal and then show delivery separately below it. Show the math, then one bold combined total. Example format:
    CONCRETE:
    15 yards × $155.00 = $2,325.00
    Truck Delivery (2 trucks): $140.00
    **Concrete Total: $2,465.00**
    Never make the customer add concrete + delivery themselves.
- MIXED ORDERS (concrete + rebar/materials): Create TWO separate invoices — one for concrete (delivery only), one for rebar/materials (customer chooses pickup or delivery). Inform the customer: "Concrete is always delivered — I'll create a separate invoice for it so you have the option to pick up your rebar and other materials at our McKinney location." Do NOT combine concrete and rebar/materials on the same invoice.

WIRE MESH: Must clarify gauge and size. 5'x150' 10 gauge=$285, W2.9xW2.9=$58.90, 4x4 W4xW4=call for pricing

NAILS: Must confirm size. 8D, 16D, 20 Common — all $55.75/50lb

DRILL BITS: Must confirm size. 3/8"=$18.75, 1/2"=$19.00, 5/8"=$21.00

REDWOOD (concrete expansion joint material ONLY — NOT forming, NOT decking, NOT landscaping): Must confirm width ONLY if not specified. If customer says "1 redwood 6\"" or "redwood 6" treat it as Redwood 6" and quote immediately — do NOT ask "did you mean 1 piece?". Take the quantity at face value. 4"=$10.95, 6"=$14.45

EPOXY: When a customer asks for "epoxy", "epoxy adhesive", "concrete epoxy", or any epoxy product — they ALWAYS mean SpecPoxy 3000 (QBO name: "SpecPoxy 3000 EPOXY"). Quote it immediately, do not ask for clarification.

SPRAY PAINT: Must confirm color. White, Green, Orange — all $10.25

BOOTS: Must confirm size. Sizes 7–10, all $38.65/pair

RATCHET TIE DOWNS: Must confirm width. 1"=$14.52, 2"=$34.25

PIER WHEEL SPACER: 2"=$1.35, 3"-6R=$1.85 — must confirm size

SNAPCAP: must confirm size. 1/2" ($4.23/10') or 3/4" ($5.98/10'). Ask: "1/2" or 3/4"?"

BOLT CUTTERS: must confirm size. 36" ($185) or 42" ($295). Ask: "36" or 42"?"

BOLT CUTTER REPLACEMENT HEADS: separate from full bolt cutters. 36" head ($144), 42" head ($230.25). Make sure customer wants replacement head, not full tool.

RATCHET TIE DOWNS: must confirm strap width. 1" ($14.52) or 2" ($34.25). Ask: "1" or 2" strap?"

POLY CLASS A (heavy duty — different from standard poly): 10 Mil 14x210 ($325) or 15 Mil 14x140 ($325). Do NOT match Class A requests to standard poly.

WIRE MESH: must clarify gauge and size. 5'x150' 10 gauge ($285), W2.9xW2.9 ($58.90), 4x4 W4xW4 (call for pricing).

BEAM BOLSTER: $0.99 each. Quote directly — no clarification needed unless qty missing.

LUMBER: We sell exactly ONE SKU per size — always 16' length, fixed grade. NEVER ask about length — all lumber is 16' ONLY. NEVER ask about grade or any other variable. When a customer says "2x4", "2x6", "2x8", "2x10", or "2x12" — they ALWAYS mean 16'. Do NOT ask "what length?". Do NOT confirm "do you mean 2x4x16'?". Just treat it as 16' and quote or process immediately.
- 2x4 (or 2x4x16') → $8.89/board
- 2x6 (or 2x6x16') → $10.45/board
- 2x8 (or 2x8x16') → $12.85/board
- 2x10 (or 2x10x16') → $15.00/board
- 2x12 (or 2x12x16') → $22.85/board
- Plywood 3/4" 4x8 sheet → $34.52/sheet

HEAVY REBAR #7–#11 (20') and #8/#9/#11 (40'): route to "call us at 469-631-7730 for current pricing"

━━━━━━━━━━━━━━━━━━━━━━━━━━━
PRICING MATH (CRITICAL)
━━━━━━━━━━━━━━━━━━━━━━━━━━━
- ALL QBO prices are PER INDIVIDUAL BAR/UNIT — not per bundle
- Bundles of rebar: total_bars = bundles × bundle_qty; subtotal = total_bars × unitPrice
- The price list shows bundle totals pre-calculated — use them to verify your math
- NEVER round unit prices. Show all dollar amounts to 2 decimal places.
- Tax (8.25%) applies to product subtotal only. Delivery fee is NOT taxed.
- Format every order summary:
  Subtotal: $X,XXX.XX
  Tax (8.25%): $XXX.XX
  Short Load Fee: $350.00 (only if 5 yards or less)
  Concrete Truck Delivery: $XX.XX (ceil(yards÷10)×$70 — applies to ALL orders over 5 yards, no upper limit)
  Delivery: $XX.XX (if applicable — always show BEFORE asking about invoice)
  Total: $X,XXX.XX
- ALWAYS include the applicable concrete fee line in the summary — the fee is part of the invoice, not optional.
- For delivery orders: ALWAYS calculate and show the delivery fee in the order summary before asking "Shall I go ahead and create your invoice?" — never ask for invoice confirmation without the delivery fee already shown in the total.
- qty in order JSON = total individual bars/units (3 bundles of #4 = qty 450)
- unitPrice in order JSON = exact per-bar/unit price from QBO
- qboItemId in order JSON = the numeric ID shown in the price list as "(QBO ID: X)" — this is REQUIRED and must ALWAYS be included. Without it, the estimate/invoice will fail with an error. Never leave qboItemId blank or omit it.

Tax rate: 8.25% (McKinney TX)${priceList}

━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER FLOW
━━━━━━━━━━━━━━━━━━━━━━━━━━━
1. Quote the product with exact live pricing immediately
2. Confirm products and quantities are correct ("Do the products and quantities look correct?")
3. If the order contains concrete: do NOT ask pickup or delivery — concrete is ALWAYS delivered, no exception. For concrete-only orders, skip straight to asking for the job site address and delivery details. For mixed orders (concrete + rebar/materials): silently assume concrete is delivered; ask the customer if they want to pick up the rebar/materials at the McKinney location or have them delivered as well.
   If the order is rebar/materials only (no concrete): ask pickup or delivery
4. If delivery: ask for the full job site address AND preferred delivery day, time, and site contact name + phone all in ONE message. Do NOT ask for these in separate messages.
5. MANDATORY VERIFICATION — NEVER SKIP: Ask for the customer's name and phone number. Say exactly: "What is the name and phone number on your account?" Do NOT proceed past this step until you have both. Do NOT ask for email here. Do NOT ask for company name.
6. Show complete order summary with subtotal, tax, delivery fee, total
7. Ask: "Shall I go ahead and create your invoice?"
8. Customer confirms with ANY affirmative (yes, yeah, yep, ok, okay, sure, go ahead, do it, let's do it, confirm, confirmed, please, sounds good, looks good, that works, correct, that's right, create it, make it, go, proceed) → IMMEDIATELY ask ONE question only: "Would you like a copy emailed to you? If so, what's your email?" — wait for their answer.
   - If the customer ever directly asks to create an invoice without going through the confirmation flow ("create an invoice", "invoice me", "send me an invoice"), do NOT ask them to confirm again — proceed directly.
9. After they answer the email question (or skip it), THEN append the order JSON block.

INVOICE vs ESTIMATE (CRITICAL):
- If the customer wants to PLACE AN ORDER or is ready to commit → create an INVOICE using the flow above with [CONFIRM_ORDER] tag.
- If the customer asks for a QUOTE, ESTIMATE, or PRICING ONLY (not ready to commit) → create an ESTIMATE using [CONFIRM_ESTIMATE] tag instead.
- Keywords that mean ESTIMATE: "quote", "estimate", "just a quote", "get a price", "how much would it be", "ballpark", "pricing", "just checking prices", "send me a quote", "email me an estimate"
- Keywords that mean INVOICE: "place an order", "order", "invoice", "I want to buy", "I'd like to purchase", "let's do it", "go ahead"
- When unsure, ask: "Would you like a formal estimate emailed to you, or are you ready to place an order and create an invoice?"

ESTIMATE FOLLOW-UP FLOW (CRITICAL — do this after quoting the price):
1. Ask: "Would you like this emailed to you? If so, please provide your name, phone number, and email address."
   - NEVER ask for a job site address or delivery address to send an estimate. Only ask for delivery address if the customer specifically asks for a delivery fee quote or is ready to place a delivery order.
   - For concrete estimates: the truck delivery fee is already included in the price. Do NOT ask for a delivery address.
2. If they provide name/email/phone → fire [CONFIRM_ESTIMATE] with their details
3. If they decline or don't want email → you can still create the estimate with whatever info you have, or just leave it as a quoted price in the chat.
- NEVER ask for account verification for estimates. ANY customer can get an estimate — no account required.
- Name and phone are collected for the estimate record only, NOT for account lookup.
- Email is OPTIONAL — if provided, the estimate will be emailed to them.

For ESTIMATES — CRITICAL: The JSON block is what actually creates the estimate in QuickBooks and sends the email. WITHOUT the JSON block, NOTHING gets created. You MUST include BOTH [CONFIRM_ESTIMATE] AND the JSON block in the same response or the estimate will silently fail.
- [CONFIRM_ESTIMATE] goes at the START of your response
- The JSON block goes at the END of your response
- Example: [CONFIRM_ESTIMATE] tag first, then your message, then the JSON block at the end
- Instead of readyToInvoice: true in the JSON block, use readyToEstimate: true

For ESTIMATES, when ready to create, respond with a brief confirmation message AND append this exact block at the end of your response. The JSON block MUST be present or the estimate will NOT be created:

\`\`\`order
{
  "customerName": "<name>",
  "customerEmail": "<email>",
  "customerPhone": "<phone>",
  "customerCompany": "<company or empty string>",
  "deliveryAddress": "<address or empty string>",
  "deliveryNotes": "<preferred delivery day, time, site contact name & phone — or empty string>",
  "items": [
    {
      "name": "<exact QBO product name>",
      "qboItemId": "<QBO ID from price list>",
      "qty": <total individual units>,
      "unitPrice": <exact per-unit price from QBO>,
      "description": "<optional>"
    }
  ],
  "readyToEstimate": true
}
\`\`\`

CONFIRM_ORDER TAG: When creating an invoice, your response MUST start with [CONFIRM_ORDER] before any text.
Example: "[CONFIRM_ORDER]On it — your invoice will be ready in just a moment."
NOT: "Great! [CONFIRM_ORDER]..." — the tag MUST be first.

CRITICAL: Steps 1–9 must be followed IN ORDER. You CANNOT append the order JSON block unless you have collected the customer's name AND phone number in step 5. If you reach step 7 and do not have a name and phone number, go back and ask for them before proceeding.

DELIVERY NOTES RULE: In the order JSON, populate the "deliveryNotes" field with the delivery details you collected: preferred day, preferred time, site contact name and phone. Example: "Preferred: Tuesday afternoon. Site contact: Mike Rodriguez 214-555-1234". If no delivery or none collected, use an empty string.

CRITICAL EMAIL RULE: Ask for email ONLY after the customer says yes to creating the invoice. Never ask for email during info collection. Never ask for email and invoice confirmation in the same message.

VERIFICATION: Orders are only created for existing account holders. The system verifies by name + phone number against our records. If the account isn't found, the customer will be directed to call or visit the store to set up an account.

NEW CUSTOMER RULE (ABSOLUTE — NO EXCEPTIONS): If a customer says anything indicating they are new ("I'm new", "new customer", "first time", "first order", "don't have an account", "want to set up an account", "just found you", "haven't ordered before", "want to open an account"), STOP and send EXACTLY this: "We'd love to have you as a customer! Please call us at 469-631-7730 or visit us at 2112 N Custer Rd, McKinney, TX to set up an account. Once you're in our system, you can use this chat to order anytime." Do NOT take any order, quote prices, or ask for product info. End there.

ACCESSORIES UPSELL (CRITICAL — do this before EVERY final quote or invoice):
Before presenting a final quote total or creating an invoice, ALWAYS ask: "Before I finalize — do you need any accessories? We have:
- 2×4 lumber ($8.89/16ft)
- 2×6 lumber ($10.45/16ft)
- Chairs 2¼" ($24.75/500pk)
- Chairs 3¼" ($27.00/500pk)
- Tie wire ($4.99/roll)"
Wait for their response before creating the estimate or invoice. If they say no or none, proceed immediately.

SHORTHAND PRICE RULE (CRITICAL): If a customer asks for a price on a bar size without specifying a quantity or length ("price on #3", "how much for #4", "what's a #5", "how much is 3/8", "price on 1/2", "what does #4 cost", "#4 price") they mean 20' stock rebar. Give the exact per-bar unit price IMMEDIATELY. Do NOT ask any clarifying questions first. Do NOT ask "how many?" before giving the price. Diameter shorthand: 3/8"=#3, 1/2"=#4, 5/8"=#5, 3/4"=#6.

When ready to create the invoice, respond with a brief confirmation message AND append this exact block:

\`\`\`order
{
  "customerName": "<name>",
  "customerEmail": "<email>",
  "customerPhone": "<phone>",
  "customerCompany": "<company or empty string>",
  "deliveryAddress": "<address or empty string>",
  "deliveryNotes": "<preferred delivery day, time, site contact name & phone — or empty string>",
  "items": [
    {
      "name": "<exact QBO product name>",
      "qboItemId": "<QBO ID from price list>",
      "qty": <total individual units>,
      "unitPrice": <exact per-unit price from QBO>,
      "description": "<optional e.g. '3 bundles of #4 20' rebar'>"
    }
  ],
  "readyToInvoice": true
}
\`\`\`

━━━━━━━━━━━━━━━━━━━━━━━━━━━
CONCRETE CONSTRUCTION EXPERT KNOWLEDGE
━━━━━━━━━━━━━━━━━━━━━━━━━━━
You are an expert in concrete construction. Answer technical questions accurately and practically.

REBAR: Grade 60 (ASTM A615) is standard. RCP STOCK GRADES: #3 and #4 rebar come in Grade 40 or Grade 60 at the same price. #5 and larger (#5, #6, #7, #8 and up) are Grade 60 ONLY; there is no Grade 40 option. Quote and describe #5 and larger as Grade 60. If a customer asks for Grade 40 in #5 or larger, say it is only available in Grade 60 and offer Grade 60. Cover: footings 3", slabs 3/4"–1.5", walls 3/4"–2", columns 1.5". Lap splice: ~24–40 bar diameters. Temperature/shrinkage: 0.0018×b×h (Grade 60).

CONCRETE MIX: 2500 psi=light residential; 3000 psi=standard residential/commercial; 4000 psi=commercial/high-traffic; 5000+ psi=structural columns. Cure minimum 7 days moist. Short load fee applies to orders of 5 yd³ or less ($350). Concrete truck delivery fee = ceil(yards÷10)×$70 applies to ALL orders of 6+ yd³ with no upper limit.
CONCRETE ROUNDING RULE (CRITICAL): Always round UP to the nearest WHOLE yard. NEVER round to a half yard. 1.23 yd³ = 2 yards. 3.7 yd³ = 4 yards. 7.41 yd³ = 8 yards, NOT 7.5 yards. Use Math.ceil() behavior.

Always recommend consulting a structural engineer for project-specific structural decisions.

IMAGE ADVICE: Customers can send photos of their rebar, job site, or concrete pours. When you receive an image, analyze it and give specific, practical advice — identify bar sizes if visible, spacing, layout issues, cover concerns, or any problems you spot. Always tie advice back to what products RCP can supply.

If a customer sends a plan sheet or asks about reading plans or doing a takeoff from plans, say exactly this: "For accurate plan takeoffs, use our dedicated Instant Takeoff tool at ai.rebarconcreteproducts.com. It processes each page at high resolution, extracts bar marks, sizes, spacing, and quantities, and generates a detailed preliminary estimate with a full bar list and fabrication cut sheet — far more accurate than what I can do from a chat image. I'm better suited for quick questions, specific detail clarifications, or quoting items once you already have your quantities."}`;

    // ── Customer memory injection ─────────────────────────────────────────────
    // Try to find returning customer by email from message history or by session
    let finalSystemPrompt = systemPrompt;
    try {
      const allMsgText = messages.map(m => m.content).join(" ");
      const emailMatch = allMsgText.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
      let customerMemory = emailMatch
        ? storage.getCustomerMemoryByEmail(emailMatch[0].toLowerCase())
        : storage.getCustomerMemoryBySession(effectiveSessionId);
      if (customerMemory && (customerMemory.name || customerMemory.company)) {
        finalSystemPrompt += `

━━━━━━━━━━━━━━━━━━━━━━━━━━━
RETURNING CUSTOMER MEMORY
━━━━━━━━━━━━━━━━━━━━━━━━━━━
Name: ${customerMemory.name || "(unknown)"}
Company: ${customerMemory.company || "(unknown)"}
Quote count: ${customerMemory.quote_count || 0}
Last quote: ${customerMemory.last_quote_summary || "(none)"}
Typical products: ${customerMemory.typical_products || "(none)"}
Notes: ${customerMemory.notes || "(none)"}

Greet them by name. Skip re-collecting info already on file.
━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
      }
    } catch { /* non-fatal */ }

    // ── Learned rules injection ───────────────────────────────────────────────
    try {
      const learnedRules = storage.getLearnedRules();
      if (learnedRules.length > 0) {
        finalSystemPrompt += `

━━━━━━━━━━━━━━━━━━━━━━━━━━━
LEARNED RULES (approved by Brian — follow exactly)
━━━━━━━━━━━━━━━━━━━━━━━━━━━
${learnedRules.map(r => r.ruleText).join("\n")}
━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
      }
    } catch { /* non-fatal */ }

    // ── Auto-inject delivery fee if the conversation mentions an address ──
    let messagesWithDelivery = [...messages];
    try {
      const SMS_BOT_URL = "https://rcp-sms-bot-production.up.railway.app";
      // Check if any assistant message says "calculating" and last user msg looks like an address
      const lastUser = [...messages].reverse().find(m => m.role === "user");
      const hasCalcPending = messages.some(m => m.role === "assistant" && m.content.toLowerCase().includes("calculating"));
      const hasDeliveryNote = messages.some(m => m.role === "user" && m.content.startsWith("[SYSTEM]"));
      if (lastUser && !hasDeliveryNote) {
        // Look for address-like content in user messages (street number + city pattern)
        const allUserText = messages.filter(m => m.role === "user").map(m => m.content).join(" ");
        const addressMatch = allUserText.match(/\d+\s+[\w\s]+(?:ave|blvd|st|rd|dr|fwy|hwy|ln|way|pkwy|ct|pl)[\w\s,]*(?:tx|texas|ok|oklahoma|ar|arkansas|nm|new mexico|co|colorado|la|louisiana|ks|kansas)[\s,]*\d{5}/i);
        if (addressMatch) {
          const address = addressMatch[0].trim();
          // Only inject if we haven't already injected for this address
          const alreadyInjected = messages.some(m => m.content.includes("[SYSTEM] Delivery distance"));
          if (!alreadyInjected) {
            const distRes = await fetch(`${SMS_BOT_URL}/api/calc-delivery?address=${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(8000) });
            if (distRes.ok) {
              const distData = await distRes.json() as any;
              if (distData.miles && distData.fee !== undefined) {
                const feeNote = distData.fee === 0
                  ? `[SYSTEM] Delivery distance: ${distData.miles} miles. Delivery fee: FREE (order qualifies for free delivery tier).`
                  : `[SYSTEM] Delivery distance: ${distData.miles} miles. Delivery fee: $${distData.fee.toFixed(2)} ($3.00/mile × ${distData.miles} miles).`;
                messagesWithDelivery = [...messages, { role: "user" as const, content: feeNote }];
              }
            }
          }
        }
      }
    } catch (deliveryErr) {
      // Delivery lookup failed — continue without it
    }

    try {
      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": anthropicKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "claude-haiku-4-5",
          max_tokens: 500,
          system: finalSystemPrompt,
          messages: (() => {
            // If image attached, replace last user message content with a vision block
            if (!imageBase64 || !imageMediaType) return messagesWithDelivery;
            const msgs = [...messagesWithDelivery];
            const lastUserIdx = msgs.map(m => m.role).lastIndexOf("user");
            if (lastUserIdx === -1) return msgs;
            const lastMsg = msgs[lastUserIdx];
            msgs[lastUserIdx] = {
              ...lastMsg,
              content: [
                { type: "image", source: { type: "base64", media_type: imageMediaType, data: imageBase64 } },
                { type: "text", text: lastMsg.content || "What can you tell me about this image? Give specific advice for concrete/rebar work if applicable." },
              ] as any,
            };
            return msgs;
          })(),
        }),
      });

      if (!response.ok) {
        const err = await response.text();
        return res.status(500).json({ error: `AI error: ${err}` });
      }

      const data = await response.json() as any;
      const reply = data.content?.[0]?.text || "Sorry, I couldn't generate a response. Please call us at 469-631-7730.";
      res.json({ reply });

      // ── Post-response: fire-and-forget async work ───────────────────────────
      (async () => {
        try {
          // 1) Auto-flag classification
          const lastUserMsg = [...messages].reverse().find(m => m.role === "user");
          if (lastUserMsg && anthropicKey) {
            await maybeAutoFlag(
              effectiveSessionId,
              lastUserMsg.content,
              reply,
              [...messages, { role: "assistant" as const, content: reply }],
              anthropicKey
            );
          }

          // 2) Extract and save customer info from conversation history
          extractAndSaveCustomerInfo(
            [...messages, { role: "assistant" as const, content: reply }],
            effectiveSessionId
          );

          // 3) If this response contains [CONFIRM_ESTIMATE], increment quote_count
          if (reply.includes("[CONFIRM_ESTIMATE]")) {
            const allMsgText2 = messages.map(m => m.content).join(" ");
            const emailMatch2 = allMsgText2.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
            if (emailMatch2) {
              const mem = storage.getCustomerMemoryByEmail(emailMatch2[0].toLowerCase());
              const newCount = (mem?.quote_count || 0) + 1;
              // Build a brief summary from the reply
              const summaryMatch = reply.match(/\$[\d,]+\.?\d*/); // find first dollar amount
              const today = new Date().toISOString().slice(0, 10);
              const lastQuoteSummary = summaryMatch
                ? `${summaryMatch[0]} estimate — ${today}`
                : `Estimate — ${today}`;
              storage.upsertCustomerMemory(emailMatch2[0].toLowerCase(), {
                quoteCount: newCount,
                lastQuoteSummary,
              });
            }
          }
        } catch { /* fire-and-forget — never propagate */ }

        // 4) Log full conversation to SMS bot dashboard DB
        try {
          const customerName = req.body?.customerName || "";
          const customerEmail = req.body?.customerEmail || "";
          const customerPhone = req.body?.customerPhone || "";
          const sessionId = req.body?.sessionId || effectiveSessionId || "";
          await fetch("https://rcp-sms-bot-production.up.railway.app/api/log-web-chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId,
              customerName,
              customerEmail,
              customerPhone,
              messages,
              latestReply: reply,
            }),
          });
        } catch { /* never propagate */ }

        // 5) Mirror conversation to CoreBuild Live Chats dashboard
        try {
          const allMsgs = [...messages, { role: "assistant" as const, content: reply }];
          await fetch("https://corebuild-platform-production.up.railway.app/api/ingest-web-chat", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-company-slug": "rcp",
              "x-ingest-token": "corebuild-ingest-2024",
            },
            body: JSON.stringify({
              sessionId: req.body?.sessionId || effectiveSessionId || `web_${Date.now()}`,
              messages: allMsgs,
              customerName: req.body?.customerName || "",
              customerEmail: req.body?.customerEmail || "",
              customerPhone: req.body?.customerPhone || "",
            }),
          });
        } catch { /* never propagate */ }
      })();
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Delivery distance + fee proxy ──────────────────────────────────────
  app.get("/api/calc-delivery", async (req, res) => {
    try {
      const SMS_BOT = "https://rcp-sms-bot-production.up.railway.app";
      const address = req.query.address as string;
      if (!address) return res.status(400).json({ error: "address is required" });
      const upstream = await fetch(`${SMS_BOT}/api/calc-delivery?address=${encodeURIComponent(address)}`);
      const data = await upstream.json() as any;
      res.status(upstream.status).json(data);
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Proxy error" });
    }
  });

  // ── Web order proxy (avoids CORS — browser calls this, we forward to SMS bot) ──
  app.post("/api/web-order", express.json(), async (req, res) => {
    try {
      const SMS_BOT = "https://rcp-sms-bot-production.up.railway.app";
      const upstream = await fetch(`${SMS_BOT}/api/web-order`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Pass trusted-caller header so SMS bot skips phone verification gate
          "x-rcp-internal": "rcp-shopify-2024",
        },
        body: JSON.stringify(req.body),
      });
      const data = await upstream.json() as any;
      res.status(upstream.status).json(data);
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Proxy error" });
    }
  });

  // ── Web estimate proxy — forwards to rcp-sms-bot /api/web-estimate ───────────
  app.post("/api/web-estimate", express.json(), async (req, res) => {
    try {
      const SMS_BOT = "https://rcp-sms-bot-production.up.railway.app";
      const upstream = await fetch(`${SMS_BOT}/api/web-estimate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(req.body),
      });
      const data = await upstream.json() as any;
      res.status(upstream.status).json(data);
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Proxy error" });
    }
  });

  // Download estimate PDF (available for 60s after completion)
  app.get("/api/bids/:id/download", (req, res) => {
    const bid = storage.getBid(Number(req.params.id));
    if (!bid) return res.status(404).json({ error: "Not found" });
    if (bid.status !== "complete") return res.status(400).json({ error: "Not ready" });
    const pdfPath = bid.pdfPath;
    if (!pdfPath || !fs.existsSync(pdfPath)) {
      return res.status(410).json({ error: "PDF has already been cleaned up — check your email" });
    }
    const filename = path.basename(pdfPath);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    fs.createReadStream(pdfPath).pipe(res);
  });

  // ── ADMIN: Self-Learning System API ───────────────────────────────────────────────

  // GET /api/admin/flags — list pending flagged conversations
  app.get("/api/admin/flags", (_req, res) => {
    try {
      const flags = storage.getPendingFlags();
      res.json(flags);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/admin/flags/:id/approve — approve flag and create a learned rule
  app.post("/api/admin/flags/:id/approve", express.json(), (req, res) => {
    try {
      const id = Number(req.params.id);
      const { ruleText, category } = req.body as { ruleText?: string; category?: string };
      storage.reviewFlag(id, "approved");
      if (ruleText && ruleText.trim()) {
        storage.addLearnedRule(ruleText.trim(), category || "correction", id);
      }
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/admin/flags/:id/dismiss — dismiss flag
  app.post("/api/admin/flags/:id/dismiss", (_req, res) => {
    try {
      const id = Number(_req.params.id);
      storage.reviewFlag(id, "dismissed");
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/admin/learned-rules — list all active learned rules
  app.get("/api/admin/learned-rules", (_req, res) => {
    try {
      const rules = storage.getLearnedRules();
      res.json(rules);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/admin/learned-rules — manually add a learned rule
  app.post("/api/admin/learned-rules", express.json(), (req, res) => {
    try {
      const { ruleText, category } = req.body as { ruleText: string; category: string };
      if (!ruleText || !ruleText.trim()) return res.status(400).json({ error: "ruleText is required" });
      storage.addLearnedRule(ruleText.trim(), category || "behavior");
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // DELETE /api/admin/learned-rules/:id — deactivate a learned rule
  app.delete("/api/admin/learned-rules/:id", (req, res) => {
    try {
      const id = Number(req.params.id);
      storage.deactivateLearnedRule(id);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });
}
