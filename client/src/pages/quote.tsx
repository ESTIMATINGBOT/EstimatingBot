import { useEffect, useMemo, useState } from "react";
import { useParams } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Printer, Upload, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";

type Line = { kind: "stock_rebar" | "fabricated_rebar" | "catalog_item" | "unpriced"; description: string; source: string; note: string;
  size?: number; lengthFt?: number; developedInches?: number; pieces?: number | null; quantity?: number | null; unit?: string;
  elementId?: string; inputStatus?: string; category?: "calculated" | "allowance" | "waste"; package?: Pkg; bendType?: "STR" | "STK" | "LB" | "HB" };
type Pkg = "1A" | "1B" | "2" | "other";
const PKG_ORDER: Pkg[] = ["1A", "1B", "2", "other"];
const PKG_LABEL: Record<Pkg, string> = { "1A": "Package 1A — Building Foundation & Slab", "1B": "Package 1B — Masonry (CMU) Reinforcing", "2": "Package 2 — Sitework Concrete", other: "Other items" };
const BEND_LABEL = { STR: "Straight", STK: "20' stock", LB: "Light bend", HB: "Heavy bend" } as const;
const pkgOf = (v: unknown): Pkg => v === "1A" || v === "1B" || v === "2" ? v : "other";
type Reconciliation = { title: string; partial: boolean; partialReasons: string[]; totalLb: number; totalTons: number;
  bySize: Array<{ size: number; totalLb: number; tons: number }>;
  byPackage?: Array<{ package: Pkg; label: string; LB: number; HB: number; STK: number; STR: number; totalLb: number; tons: number }> };
type Row = { status: "priced" | "needs_quantity" | "not_priced"; basis: string; unitPrice: number | null; billQty: number | null;
  billUnit: string; amount: number | null; reason?: string };
type Question = string | { question: string; options?: string[]; needs?: "answer" | "sheet" | "screenshot"; sheet?: string; instructions?: string; package?: Pkg; impactLb?: number | null };
type Answer = { question: string; answer: string; at?: string };
type Quote = { state: "working" | "ready" | "failed"; revision: number; projectName: string | null; customerName: string | null;
  answers?: Answer[]; updatesLeft?: number; updateFailed?: boolean;
  lines: Line[] | null; notes: string[]; reconciliation?: Reconciliation | null;
  report?: { topQuestions?: Question[]; missingReferences?: string[] } | null; priced: { rows: Row[]; subtotal: number; tax: number; total: number; openLines: number; pricedAt?: string } | null };

const API_BASE = "__PORT_5000__".startsWith("__") ? "https://estimatingbot-production.up.railway.app" : "__PORT_5000__";
const money = (n: number | null | undefined) => n == null ? "—" : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const qtyOf = (l: Line) => (l.kind === "stock_rebar" || l.kind === "fabricated_rebar" ? l.pieces : l.quantity) ?? null;
const unitPrice = (r?: Row) => r?.unitPrice == null ? "—" : `${money(r.unitPrice)}${r.billUnit === "lb" ? "/lb" : ""}`;
const asQ = (x: Question) => typeof x === "string" ? { question: x, options: [] as string[] } : { options: [], ...x };
const unitOf = (l: Line) => l.kind === "stock_rebar" || l.kind === "fabricated_rebar" ? "pcs" : l.unit || "ea";

function Tags({ l }: { l: Line }) {
  const tags = [l.elementId, l.bendType ? BEND_LABEL[l.bendType] : null, l.category === "allowance" ? "Allowance" : l.category === "waste" ? "Waste" : null,
    l.inputStatus && l.inputStatus !== "EXPLICIT" ? l.inputStatus.charAt(0) + l.inputStatus.slice(1).toLowerCase() : null].filter(Boolean) as string[];
  if (!tags.length) return null;
  return <span className="inline-flex flex-wrap gap-1 ml-2 align-middle">{tags.map(t =>
    <span key={t} className={`text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded border ${/allowance|unresolved|assumed/i.test(t) ? "border-amber-400 text-amber-800" : "border-muted-foreground/30 text-muted-foreground"}`}>{t}</span>)}</span>;
}

export default function QuotePage() {
  const { token } = useParams<{ token: string }>();
  const qc = useQueryClient();
  const { toast } = useToast();
  const auth = { Authorization: `Bearer ${token}` };
  const [edits, setEdits] = useState<Record<number, string>>({});
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [sheets, setSheets] = useState<File[]>([]);
  const [itemFiles, setItemFiles] = useState<Record<number, File[]>>({});
  const [comment, setComment] = useState("");

  const quote = useQuery<Quote | null>({
    queryKey: ["instant-quote", token],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/instant-takeoff/quote`, { headers: auth, cache: "no-store" });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`${r.status}`);
      return r.json();
    },
    refetchInterval: q => (q.state.data as Quote | null | undefined)?.state === "working" ? 5000 : false,
  });
  const q = quote.data;

  useEffect(() => { setEdits({}); setAnswers({}); setSheets([]); setItemFiles({}); setComment(""); }, [q?.revision]);
  const questions = (q?.report?.topQuestions ?? []).map(asQ).filter(x => x.question);
  const missing = q?.report?.missingReferences ?? [];
  // A file attached to a checklist item is named after that item so the re-read knows what it answers.
  const attached = Object.entries(itemFiles).flatMap(([i, fs]) => fs.map(f => ({ i: Number(i), f })));
  const filled = questions.flatMap((x, i) => {
    const typed = answers[i]?.trim(), files = itemFiles[i] ?? [];
    const answer = [typed, files.length ? `Attached: ${files.map(f => f.name).join(", ")}` : ""].filter(Boolean).join(" — ");
    return answer ? [{ question: x.question.slice(0, 600), answer: answer.slice(0, 1000) }] : [];
  });
  const allFiles = [...sheets, ...attached.map(a => a.f)];
  const sheetBytes = allFiles.reduce((n, f) => n + f.size, 0);
  const groups = PKG_ORDER.map(pkg => ({ pkg, idx: (q?.lines ?? []).flatMap((l, i) => pkgOf(l.package) === pkg ? [i] : []) })).filter(g => g.idx.length);
  const showGroups = groups.length > 1 || (groups[0] && groups[0].pkg !== "other");
  const groupSubtotal = (idx: number[]) => idx.reduce((n, i) => n + (q?.priced?.rows[i]?.status === "priced" ? q.priced.rows[i].amount ?? 0 : 0), 0);
  const qGroups = PKG_ORDER.map(pkg => ({ pkg, items: questions.flatMap((x, i) => pkgOf(x.package) === pkg ? [{ x, i }] : []) })).filter(g => g.items.length);
  const pkgTons = (pkg: Pkg) => q?.reconciliation?.byPackage?.find(b => b.package === pkg);

  const send = useMutation({
    mutationFn: async () => {
      const form = new FormData();
      form.set("revision", String(q!.revision));
      form.set("answers", JSON.stringify(filled));
      if (comment.trim()) form.set("comment", comment.trim());
      sheets.forEach(f => form.append("plans", f, f.name));
      attached.forEach(({ i, f }) => form.append("plans", f, `Checklist ${i + 1} - ${questions[i]?.sheet || "item"} - ${f.name}`.slice(0, 200)));
      const r = await fetch(`${API_BASE}/api/instant-takeoff/quote/answers`, { method: "POST", headers: auth, body: form });
      const body = await r.json().catch(() => ({}));
      if (r.status !== 202) throw new Error(body.error || "Could not send your answers. Please call us.");
      return body as Quote;
    },
    onSuccess: data => { qc.setQueryData(["instant-quote", token], data); window.scrollTo({ top: 0 }); },
    onError: (e: Error) => toast({ title: "Not sent", description: e.message, variant: "destructive" }),
  });

  const changes = useMemo(() => Object.entries(edits).flatMap(([i, v]) => {
    const idx = Number(i), line = q?.lines?.[idx];
    if (!line) return [];
    const n = v.trim() === "" ? null : Number(v);
    if (n !== null && !(Number.isFinite(n) && n > 0)) return [];
    return n === qtyOf(line) ? [] : [{ index: idx, quantity: n }];
  }), [edits, q]);
  const invalid = Object.values(edits).some(v => v.trim() !== "" && !(Number(v) > 0));

  const save = useMutation({
    mutationFn: async () => {
      const r = await fetch(`${API_BASE}/api/instant-takeoff/quote`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ revision: q!.revision, changes }) });
      const body = await r.json().catch(() => ({}));
      if (r.status === 409) throw new Error("This estimate was updated in another window. Reload to see the latest version.");
      if (!r.ok) throw new Error(body.error || "Could not update the estimate.");
      return body as Quote;
    },
    onSuccess: data => { qc.setQueryData(["instant-quote", token], data); toast({ title: "Estimate updated", description: "Repriced at today's prices." }); },
    onError: (e: Error) => toast({ title: "Update failed", description: e.message, variant: "destructive" }),
  });

  return (
    <div className="min-h-screen bg-background flex flex-col">
      <header className="bg-black text-white print:bg-white print:text-black">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 flex items-center justify-between h-[64px]">
          <div className="flex items-baseline gap-1">
            <span className="text-[#C8D400] font-extrabold text-2xl tracking-tight" style={{ fontFamily: "'Cabinet Grotesk', sans-serif" }}>REBAR</span>
            <span className="hidden sm:inline font-semibold text-lg tracking-wide" style={{ fontFamily: "'Cabinet Grotesk', sans-serif" }}> CONCRETE PRODUCTS</span>
          </div>
          <a href="tel:4696317730" className="text-[#C8D400] font-extrabold text-base sm:text-lg whitespace-nowrap">469-631-7730</a>
        </div>
        <div className="h-[3px] bg-[#C8D400]" />
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 py-8 space-y-6">
        {quote.isLoading || q?.state === "working" ? (
          <div className="text-center py-16 space-y-4" data-testid="quote-working">
            <span className="w-10 h-10 border-4 border-[#C8D400] border-t-transparent rounded-full animate-spin inline-block" />
            <h1 className="text-2xl font-bold">{q?.answers?.length || (q?.revision ?? 0) > 0 ? "Updating your estimate..." : "Reading your plans..."}</h1>
            <p className="text-muted-foreground">{q?.answers?.length || (q?.revision ?? 0) > 0
              ? "We're re-reading your plans with your answers. This usually takes 5–15 minutes. You can leave this page; we'll email you when it's ready."
              : "We read every structural sheet up close and double-check the takeoff, so most plan sets take 5–15 minutes. You can leave this page; we'll email you a link when your estimate is ready."}</p>
          </div>
        ) : !q || q.state === "failed" || quote.isError ? (
          <div className="text-center py-16 space-y-3" data-testid="quote-failed">
            <AlertCircle className="w-10 h-10 text-red-600 mx-auto" />
            <h1 className="text-2xl font-bold">{q ? "We couldn't read your plans automatically" : "Estimate not found"}</h1>
            <p className="text-muted-foreground">{q ? "Our estimating team has been notified and will send your estimate shortly." : "This link may have expired. Call us at 469-631-7730."}</p>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <h1 className="text-2xl font-bold">{q.projectName || "Your rebar estimate"}</h1>
                {q.customerName && <p className="text-muted-foreground">Prepared for {q.customerName}</p>}
              </div>
              <Button variant="outline" onClick={() => window.print()} className="print:hidden"><Printer className="w-4 h-4 mr-2" />Print</Button>
            </div>

            {q.updateFailed && (
              <div className="border border-amber-300 bg-amber-50 rounded-lg p-3 text-sm text-amber-900" data-testid="quote-update-failed">
                We received your latest answers but couldn't apply them automatically. Our estimating team has them and will send your updated estimate shortly.
              </div>
            )}
            {q.reconciliation?.partial && (
              <div className="border border-amber-300 bg-amber-50 rounded-lg p-3 text-sm" data-testid="quote-partial">
                <div className="font-bold text-amber-900">{q.reconciliation.title}</div>
                <ul className="list-disc pl-5 mt-1 text-amber-900">{q.reconciliation.partialReasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
              </div>
            )}
            <p className="bg-muted/50 border-l-4 border-[#C8D400] p-3 text-sm">
              <strong>PRELIMINARY ESTIMATE</strong> — For bidding purposes only. Final quantities are subject to a full engineering takeoff upon contract award.
            </p>

            <div className="hidden sm:block overflow-x-auto border rounded-lg">
              <table className="w-full text-sm">
                <thead className="bg-muted/60 text-left">
                  <tr><th className="p-3">Item</th><th className="p-3 w-36">Quantity</th><th className="p-3 text-right">Unit price</th><th className="p-3 text-right">Amount</th></tr>
                </thead>
                {groups.map(g => (
                <tbody key={g.pkg} data-testid={`quote-package-${g.pkg}`}>
                  {showGroups && (
                    <tr className="bg-black text-white"><td colSpan={4} className="p-2 px-3 font-semibold">{PKG_LABEL[g.pkg]}
                      {pkgTons(g.pkg) && <span className="ml-2 font-normal text-[#C8D400] text-xs">{pkgTons(g.pkg)!.totalLb.toLocaleString("en-US")} lb · {pkgTons(g.pkg)!.tons} tons</span>}</td></tr>
                  )}
                  {g.idx.map(i => { const l = q.lines![i];
                    const r = q.priced?.rows[i];
                    const editable = l.kind !== "unpriced" && r?.status !== "not_priced";
                    const current = qtyOf(l);
                    return (
                      <tr key={i} className={`border-t align-top ${r?.status === "priced" ? "" : "bg-amber-50/60"}`} data-testid={`quote-row-${i}`}>
                        <td className="p-3">
                          <div className="font-medium">{l.description}<Tags l={l} /></div>
                          {r?.basis && <div className="text-xs text-muted-foreground">{r.basis}</div>}
                          {l.note && <div className="text-xs text-muted-foreground mt-1">Estimator note: {l.note}</div>}
                          {r?.status !== "priced" && <div className="text-xs text-amber-800 mt-1">{r?.reason || "Not included in the total."}</div>}
                        </td>
                        <td className="p-3">
                          {editable ? (
                            <div className="flex items-center gap-1">
                              <Input inputMode="decimal" className="h-8 w-20 print:border-0" aria-label={`Quantity for ${l.description}`}
                                value={edits[i] ?? (current == null ? "" : String(current))} placeholder="Enter"
                                onChange={e => setEdits(s => ({ ...s, [i]: e.target.value }))} data-testid={`quote-qty-${i}`} />
                              <span className="text-xs text-muted-foreground">{unitOf(l)}</span>
                            </div>
                          ) : <span className="text-muted-foreground">{current == null ? "—" : `${current} ${unitOf(l)}`}</span>}
                        </td>
                        <td className="p-3 text-right whitespace-nowrap">{unitPrice(r)}</td>
                        <td className="p-3 text-right font-medium">{r?.status === "priced" ? money(r.amount) : "Excluded"}</td>
                      </tr>
                    );
                  })}
                  {showGroups && <tr className="border-t bg-muted/20"><td colSpan={3} className="p-2 px-3 text-right text-sm">{PKG_LABEL[g.pkg].split(" — ")[0]} subtotal (priced items)</td>
                    <td className="p-2 px-3 text-right font-semibold" data-testid={`quote-subtotal-${g.pkg}`}>{money(groupSubtotal(g.idx))}</td></tr>}
                </tbody>
                ))}
                <tfoot className="border-t bg-muted/30">
                  <tr><td colSpan={3} className="p-3 text-right">Subtotal</td><td className="p-3 text-right">{money(q.priced?.subtotal)}</td></tr>
                  <tr><td colSpan={3} className="p-3 text-right">Sales tax</td><td className="p-3 text-right">{money(q.priced?.tax)}</td></tr>
                  <tr><td colSpan={3} className="p-3 text-right font-bold">Total (priced items)</td><td className="p-3 text-right font-bold text-lg" data-testid="quote-total">{money(q.priced?.total)}</td></tr>
                </tfoot>
              </table>
            </div>

            <div className="sm:hidden space-y-3">
              {groups.map(g => (<div key={g.pkg} className="space-y-3">
              {showGroups && <div className="bg-black text-white rounded-md px-3 py-2 text-sm font-semibold flex justify-between gap-2"><span>{PKG_LABEL[g.pkg]}</span><span className="text-[#C8D400] whitespace-nowrap">{money(groupSubtotal(g.idx))}</span></div>}
              {g.idx.map(i => { const l = q.lines![i];
                const r = q.priced?.rows[i];
                const editable = l.kind !== "unpriced" && r?.status !== "not_priced";
                const current = qtyOf(l);
                return (
                  <div key={i} className={`border rounded-lg p-3 space-y-2 ${r?.status === "priced" ? "" : "bg-amber-50/60"}`}>
                    <div className="flex justify-between gap-3">
                      <div className="font-medium">{l.description}<Tags l={l} /></div>
                      <div className="font-semibold whitespace-nowrap">{r?.status === "priced" ? money(r.amount) : "Excluded"}</div>
                    </div>
                    {r?.basis && <div className="text-xs text-muted-foreground">{r.basis}</div>}
                    <div className="flex items-center gap-2 text-sm">
                      {editable ? (
                        <Input inputMode="decimal" className="h-8 w-24" aria-label={`Quantity for ${l.description}`}
                          value={edits[i] ?? (current == null ? "" : String(current))} placeholder="Enter"
                          onChange={e => setEdits(s => ({ ...s, [i]: e.target.value }))} />
                      ) : <span className="text-muted-foreground">{current == null ? "—" : current}</span>}
                      <span className="text-xs text-muted-foreground">{unitOf(l)} × {unitPrice(r)}</span>
                    </div>
                    {l.note && <div className="text-xs text-muted-foreground">Estimator note: {l.note}</div>}
                    {r?.status !== "priced" && <div className="text-xs text-amber-800">{r?.reason || "Not included in the total."}</div>}
                  </div>
                );
              })}
              </div>))}
              <div className="border rounded-lg p-3 text-sm space-y-1">
                <div className="flex justify-between"><span>Subtotal</span><span>{money(q.priced?.subtotal)}</span></div>
                <div className="flex justify-between"><span>Sales tax</span><span>{money(q.priced?.tax)}</span></div>
                <div className="flex justify-between font-bold text-base"><span>Total (priced items)</span><span>{money(q.priced?.total)}</span></div>
              </div>
            </div>

            {(q.priced?.openLines ?? 0) > 0 && (
              <p className="text-sm text-amber-800">{q.priced!.openLines} item{q.priced!.openLines === 1 ? "" : "s"} could not be counted or matched from the plans and {q.priced!.openLines === 1 ? "is" : "are"} excluded. Enter quantities where you can, or call us and we'll finish them.</p>
            )}

            <div className="flex flex-wrap items-center gap-3 print:hidden">
              <Button onClick={() => save.mutate()} disabled={!changes.length || invalid || save.isPending}
                className="bg-[#C8D400] text-black hover:bg-[#b5bf00]" data-testid="quote-update">
                {save.isPending ? "Updating..." : "Update quote"}
              </Button>
              {invalid && <span className="text-sm text-red-600">Quantities must be numbers greater than zero.</span>}
              <span className="text-xs text-muted-foreground">Prices are live{q.priced?.pricedAt ? ` as of ${new Date(q.priced.pricedAt).toLocaleString()}` : ""} and may change.</span>
            </div>

            {(questions.length > 0 || missing.length > 0) && (
              <div className="border-2 border-[#C8D400] rounded-lg p-4 space-y-4" data-testid="quote-needs">
                <div>
                  <h2 className="font-semibold text-lg">To complete your estimate</h2>
                  <p className="text-sm text-muted-foreground">Work through this checklist: answer the questions, upload the sheets we're missing, and take zoomed-in screenshots where we couldn't read a detail. We'll re-read your plans with everything you send and update the estimate. Items are listed by how much steel they affect.</p>
                </div>
                {missing.length > 0 && (
                  <div>
                    <h3 className="text-sm font-semibold mb-1">Sheets or details referenced in your plans but not included</h3>
                    <ul className="list-disc pl-5 text-sm space-y-0.5">{missing.map((m, i) => <li key={i}>{m}</li>)}</ul>
                  </div>
                )}
                {qGroups.map(g => (
                  <div key={g.pkg} className="space-y-3" data-testid={`quote-checklist-${g.pkg}`}>
                    {(qGroups.length > 1 || g.pkg !== "other") && <h3 className="text-sm font-bold uppercase tracking-wide border-b pb-1">{PKG_LABEL[g.pkg]}</h3>}
                    <ol className="space-y-4">
                      {g.items.map(({ x, i }) => {
                        const done = !!answers[i]?.trim() || (itemFiles[i]?.length ?? 0) > 0;
                        const upload = x.needs === "screenshot" || x.needs === "sheet";
                        return (
                        <li key={i} className={`text-sm border rounded-md p-3 ${done ? "border-[#C8D400] bg-[#C8D400]/10" : ""}`} data-testid={`quote-question-${i}`}>
                          <div className="flex flex-wrap items-start gap-2">
                            <span className={`mt-0.5 w-4 h-4 shrink-0 rounded-sm border-2 ${done ? "bg-[#C8D400] border-[#C8D400]" : "border-muted-foreground/50"}`} aria-hidden />
                            <div className="flex-1 min-w-0">
                              <div className="font-medium">{i + 1}. {x.question}
                                <span className="ml-2 text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded border border-muted-foreground/30 text-muted-foreground align-middle">
                                  {x.needs === "screenshot" ? "Screenshot" : x.needs === "sheet" ? "Upload sheet" : "Question"}</span>
                                {x.impactLb ? <span className="ml-1 text-[10px] text-muted-foreground align-middle">≈ {Math.round(x.impactLb).toLocaleString("en-US")} lb</span> : null}
                              </div>
                              {x.instructions && <div className="text-sm text-muted-foreground mt-1">{x.instructions}</div>}
                              {!x.instructions && upload && x.sheet && <div className="text-sm text-muted-foreground mt-1">{x.needs === "screenshot" ? `Zoom in on ${x.sheet} until the text is readable and upload a screenshot.` : `Upload ${x.sheet}.`}</div>}
                            </div>
                          </div>
                          <div className="flex flex-wrap gap-2 mt-2 print:hidden">
                            {(x.options ?? []).map(o => (
                              <button key={o} type="button" onClick={() => setAnswers(a => ({ ...a, [i]: a[i] === o ? "" : o }))}
                                className={`px-3 py-1.5 rounded-full border text-sm ${answers[i] === o ? "bg-[#C8D400] border-[#C8D400] text-black font-semibold" : "border-muted-foreground/30 hover:border-black"}`}>{o}</button>
                            ))}
                          </div>
                          <div className="flex flex-wrap items-center gap-2 mt-2 print:hidden">
                            <Input className="flex-1 min-w-[12rem]" placeholder={upload ? "Add a note (optional)" : (x.options ?? []).length ? "Or type your answer" : "Type your answer"} maxLength={1000}
                              value={answers[i] ?? ""} onChange={e => setAnswers(a => ({ ...a, [i]: e.target.value }))} aria-label={`Answer to item ${i + 1}`} />
                            <label className={`inline-flex items-center gap-2 border rounded-md px-3 py-2 text-sm cursor-pointer hover:border-black ${upload ? "border-black font-medium" : ""}`}>
                              <Upload className="w-4 h-4" /> {x.needs === "screenshot" ? "Upload screenshot" : x.needs === "sheet" ? "Upload sheet" : "Attach file"}
                              <input type="file" accept="image/png,image/jpeg,application/pdf,.png,.jpg,.jpeg,.pdf" multiple className="hidden" data-testid={`quote-item-file-${i}`}
                                onChange={e => { const add = Array.from(e.target.files ?? []); setItemFiles(s => ({ ...s, [i]: [...(s[i] ?? []), ...add].slice(0, 5) })); e.target.value = ""; }} />
                            </label>
                          </div>
                          {(itemFiles[i]?.length ?? 0) > 0 && (
                            <ul className="text-xs mt-2 space-y-1">{itemFiles[i].map((f, j) => (
                              <li key={j} className="flex items-center gap-2"><span className="truncate">{f.name}</span>
                                <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setItemFiles(s => ({ ...s, [i]: s[i].filter((_, k) => k !== j) }))}><X className="w-3 h-3" /></button></li>))}
                            </ul>
                          )}
                        </li>);
                      })}
                    </ol>
                  </div>
                ))}
                <div className="space-y-2 print:hidden">
                  <label className="inline-flex items-center gap-2 border rounded-md px-3 py-2 text-sm cursor-pointer hover:border-black">
                    <Upload className="w-4 h-4" /> Attach other sheets or screenshots
                    <input type="file" accept="image/png,image/jpeg,application/pdf,.png,.jpg,.jpeg,.pdf" multiple className="hidden" data-testid="quote-sheets"
                      onChange={e => { const add = Array.from(e.target.files ?? []); setSheets(s => [...s, ...add].slice(0, 10)); e.target.value = ""; }} />
                  </label>
                  {sheets.length > 0 && (
                    <ul className="text-sm space-y-1">{sheets.map((f, i) => (
                      <li key={i} className="flex items-center gap-2"><span className="truncate">{f.name}</span>
                        <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setSheets(s => s.filter((_, j) => j !== i))}><X className="w-4 h-4" /></button></li>))}
                    </ul>
                  )}
                  <Input placeholder="Anything else we should know? (optional)" maxLength={4000} value={comment} onChange={e => setComment(e.target.value)} />
                </div>
                {(q.updatesLeft ?? 0) > 0 ? (
                  <div className="flex flex-wrap items-center gap-3 print:hidden">
                    <Button onClick={() => send.mutate()} disabled={(!filled.length && !allFiles.length) || sheetBytes > 100 * 1024 * 1024 || send.isPending}
                      className="bg-black text-white hover:bg-black/80" data-testid="quote-send-answers">
                      {send.isPending ? "Sending..." : "Send and update my estimate"}
                    </Button>
                    {sheetBytes > 100 * 1024 * 1024 && <span className="text-sm text-red-600">Attachments must total 100 MB or less.</span>}
                    {changes.length > 0 && <span className="text-xs text-muted-foreground">Unsaved quantity changes above will be replaced when the plans are re-read.</span>}
                  </div>
                ) : <p className="text-sm">Call us at <a href="tel:4696317730" className="font-semibold">469-631-7730</a> and we'll finish the rest with you.</p>}
              </div>
            )}
            {(q.answers?.length ?? 0) > 0 && (
              <div className="border rounded-lg p-4">
                <h2 className="font-semibold mb-2">Your answers</h2>
                <ul className="text-sm text-muted-foreground space-y-1">{q.answers!.map((a, i) => <li key={i}><span className="text-foreground">{a.question}</span> — {a.answer}</li>)}</ul>
              </div>
            )}
            {q.reconciliation && q.reconciliation.totalLb > 0 && (
              <p className="text-sm text-muted-foreground">Steel weight: {q.reconciliation.totalLb.toLocaleString("en-US")} lb ({q.reconciliation.totalTons} tons) —{" "}
                {q.reconciliation.bySize.map(x => `#${x.size} ${x.totalLb.toLocaleString("en-US")} lb`).join(" · ")}</p>
            )}
            {(q.reconciliation?.byPackage?.length ?? 0) > 0 && (
              <div className="overflow-x-auto border rounded-lg" data-testid="quote-weight-matrix">
                <table className="w-full text-sm">
                  <thead className="bg-muted/60 text-left"><tr><th className="p-2 px-3">Steel by package (lb)</th><th className="p-2 text-right">Light bend</th><th className="p-2 text-right">Heavy bend</th>
                    <th className="p-2 text-right">20' stock</th><th className="p-2 text-right">Straight</th><th className="p-2 text-right">Total lb</th><th className="p-2 px-3 text-right">Tons</th></tr></thead>
                  <tbody>{q.reconciliation!.byPackage!.map(b => (
                    <tr key={b.package} className="border-t"><td className="p-2 px-3">{PKG_LABEL[pkgOf(b.package)]}</td>
                      {[b.LB, b.HB, b.STK, b.STR, b.totalLb].map((n, k) => <td key={k} className="p-2 text-right">{Math.round(n).toLocaleString("en-US")}</td>)}
                      <td className="p-2 px-3 text-right">{b.tons}</td></tr>))}</tbody>
                </table>
              </div>
            )}
            {q.notes?.length > 0 && (
              <div className="border rounded-lg p-4">
                <h2 className="font-semibold mb-2">How we read your plans</h2>
                <ul className="list-disc pl-5 text-sm text-muted-foreground space-y-1">{q.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
              </div>
            )}
            <p className="text-sm">Ready to order or have questions? Call <a href="tel:4696317730" className="font-semibold">469-631-7730</a> or email <a href="mailto:Office@RebarConcreteProducts.com" className="font-semibold">Office@RebarConcreteProducts.com</a>.</p>
          </>
        )}
      </main>
    </div>
  );
}
