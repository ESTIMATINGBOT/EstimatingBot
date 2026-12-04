import { useEffect, useMemo, useState } from "react";
import { useParams } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";

type Line = { kind: "stock_rebar" | "fabricated_rebar" | "catalog_item" | "unpriced"; description: string; source: string; note: string;
  size?: number; lengthFt?: number; developedInches?: number; pieces?: number | null; quantity?: number | null; unit?: string;
  elementId?: string; inputStatus?: string; category?: "calculated" | "allowance" | "waste" };
type Reconciliation = { title: string; partial: boolean; partialReasons: string[]; totalLb: number; totalTons: number;
  bySize: Array<{ size: number; totalLb: number; tons: number }> };
type Row = { status: "priced" | "needs_quantity" | "not_priced"; basis: string; unitPrice: number | null; billQty: number | null;
  billUnit: string; amount: number | null; reason?: string };
type Quote = { state: "working" | "ready" | "failed"; revision: number; projectName: string | null; customerName: string | null;
  lines: Line[] | null; notes: string[]; reconciliation?: Reconciliation | null; report?: { topQuestions?: string[] } | null; priced: { rows: Row[]; subtotal: number; tax: number; total: number; openLines: number; pricedAt?: string } | null };

const API_BASE = "__PORT_5000__".startsWith("__") ? "https://estimatingbot-production.up.railway.app" : "__PORT_5000__";
const money = (n: number | null | undefined) => n == null ? "—" : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const qtyOf = (l: Line) => (l.kind === "stock_rebar" || l.kind === "fabricated_rebar" ? l.pieces : l.quantity) ?? null;
const unitPrice = (r?: Row) => r?.unitPrice == null ? "—" : `${money(r.unitPrice)}${r.billUnit === "lb" ? "/lb" : ""}`;
const unitOf = (l: Line) => l.kind === "stock_rebar" || l.kind === "fabricated_rebar" ? "pcs" : l.unit || "ea";

function Tags({ l }: { l: Line }) {
  const tags = [l.elementId, l.category === "allowance" ? "Allowance" : l.category === "waste" ? "Waste" : null,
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

  useEffect(() => { setEdits({}); }, [q?.revision]);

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
            <h1 className="text-2xl font-bold">Reading your plans...</h1>
            <p className="text-muted-foreground">Most plan sets take 1–5 minutes. You can leave this page; we'll email you a link when your estimate is ready.</p>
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
                <tbody>
                  {(q.lines ?? []).map((l, i) => {
                    const r = q.priced?.rows[i];
                    const editable = l.kind !== "unpriced" && r?.status !== "not_priced";
                    const current = qtyOf(l);
                    return (
                      <tr key={i} className={`border-t align-top ${r?.status === "priced" ? "" : "bg-amber-50/60"}`} data-testid={`quote-row-${i}`}>
                        <td className="p-3">
                          <div className="font-medium">{l.description}<Tags l={l} /></div>
                          {r?.basis && <div className="text-xs text-muted-foreground">{r.basis}</div>}
                          {l.note && <div className="text-xs text-muted-foreground mt-1">Bot note: {l.note}</div>}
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
                </tbody>
                <tfoot className="border-t bg-muted/30">
                  <tr><td colSpan={3} className="p-3 text-right">Subtotal</td><td className="p-3 text-right">{money(q.priced?.subtotal)}</td></tr>
                  <tr><td colSpan={3} className="p-3 text-right">Sales tax</td><td className="p-3 text-right">{money(q.priced?.tax)}</td></tr>
                  <tr><td colSpan={3} className="p-3 text-right font-bold">Total (priced items)</td><td className="p-3 text-right font-bold text-lg" data-testid="quote-total">{money(q.priced?.total)}</td></tr>
                </tfoot>
              </table>
            </div>

            <div className="sm:hidden space-y-3">
              {(q.lines ?? []).map((l, i) => {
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
                    {l.note && <div className="text-xs text-muted-foreground">Bot note: {l.note}</div>}
                    {r?.status !== "priced" && <div className="text-xs text-amber-800">{r?.reason || "Not included in the total."}</div>}
                  </div>
                );
              })}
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

            {(q.report?.topQuestions?.length ?? 0) > 0 && (
              <div className="border rounded-lg p-4">
                <h2 className="font-semibold mb-2">Questions that could change this estimate</h2>
                <ol className="list-decimal pl-5 text-sm text-muted-foreground space-y-1">{q.report!.topQuestions!.map((n, i) => <li key={i}>{n}</li>)}</ol>
              </div>
            )}
            {q.reconciliation && q.reconciliation.totalLb > 0 && (
              <p className="text-sm text-muted-foreground">Steel weight: {q.reconciliation.totalLb.toLocaleString("en-US")} lb ({q.reconciliation.totalTons} tons) —{" "}
                {q.reconciliation.bySize.map(x => `#${x.size} ${x.totalLb.toLocaleString("en-US")} lb`).join(" · ")}</p>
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
