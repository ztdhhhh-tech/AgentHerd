// A shareable local artifact. Render only public labels, aggregate measurements and IDs.
import type { Method, RetrievalReport } from "./benchmark.ts";

type Run = RetrievalReport["results"][number];
type Row = Run["rows"][number];

const css = `
:root{--ink:#172e3b;--muted:#506573;--accent:#006c61;--line:#d9e2e6;--surface:#f2f6f7;--warm:#a03625}
*{box-sizing:border-box}body{margin:0;color:var(--ink);background:var(--surface);font:15px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main{margin:auto;max-width:1180px;padding:20px clamp(14px,4vw,44px) 36px}
.row,summary{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px}
.brand{padding:0 0 12px;margin-bottom:20px;border-bottom:1px solid var(--line)}
.brand b{font-size:13px;letter-spacing:.08em;text-transform:uppercase;border-left:5px solid var(--accent);padding-left:10px}
h1,h2,p{margin:0}h1{font-size:clamp(27px,4vw,38px);letter-spacing:-.035em}h2{margin:24px 0 10px;font-size:19px;letter-spacing:-.02em}
small,p,footer,time{font-size:13px;color:var(--muted)}small{display:block;font-weight:400}
p{margin:8px 0;max-width:104ch}.lead{font-size:15px;color:var(--ink)}
.box{border:1px solid var(--line);border-radius:12px;background:white;overflow:hidden}
.summary{display:flex;flex-wrap:wrap;gap:14px 28px;padding:14px 18px;margin-top:14px}
.summary div{flex:auto}.summary b{font-weight:600}
.status{font-size:13px;font-weight:650;padding:4px 11px;border-radius:20px;color:var(--accent);background:#dff4ed}
.up{color:var(--accent)}.down{color:var(--warm)}.down.status{background:#ffebe6}
.scroll{max-width:100%;overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:14px;text-align:right}
th,td{padding:12px 14px;vertical-align:middle;white-space:nowrap}
th{text-align:left;font-weight:600}thead th{background:#e8eff2;color:#405762;font-size:12px}
thead th:not(:first-child){text-align:right}tbody tr{border-top:1px solid var(--line)}
th[scope=row]{max-width:240px;white-space:normal;position:sticky;left:0;background:white}
.metrics td{min-width:95px}.metrics b{font-weight:650;font-size:16px}
.metrics .default,.default th[scope=row]{background:#eef8f5}.default th[scope=row]{box-shadow:inset 3px 0 var(--accent)}
meter{appearance:none;width:100%;height:4px;display:block;border:0;border-radius:4px;background:var(--line);margin-top:6px}
meter::-webkit-meter-bar{background:var(--line);border:0;height:4px}
meter::-webkit-meter-optimum-value{background:var(--accent)}meter::-moz-meter-bar{background:var(--accent)}
summary{cursor:pointer;padding:13px 18px;font-size:14px}summary::-webkit-details-marker{display:none}
summary:before{content:"+";font:18px monospace;color:var(--accent)}
details[open]>summary:before{content:"−"}summary:hover,details[open]>summary{background:#eef8f5}
summary strong{flex:1}details+details{border-top:1px solid var(--line)}
.detail{padding:0 16px 12px}.detail th,.detail td{padding:9px 10px}.detail code{font-size:13px}
summary:focus-visible,.scroll:focus-visible,a:focus-visible{outline:3px solid #2772a0;outline-offset:-3px}
footer{margin-top:24px;padding-top:12px;border-top:1px solid var(--line)}a{color:var(--accent)}
@media(max-width:680px){main{padding-top:12px}.summary{padding:12px;gap:8px 16px}.summary div{flex:1 1 42%}
th,td,summary{padding:10px}.metrics td{min-width:86px}th[scope=row]{min-width:114px;max-width:132px}.detail{padding:0 6px 6px}
summary strong{flex-basis:80%}summary .up{margin-left:25px}}
@media print{body{background:white}main{padding:0}.scroll{overflow:visible}.metrics td,th[scope=row]{min-width:0}
th,td,.detail th,.detail td{padding:6px;font-size:11px}tr{break-inside:avoid}}
`;

function escaped(s: string) {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function number(n: number | undefined, digits = 0) {
  return n !== undefined && Number.isFinite(n)
    ? n.toLocaleString("en-US", { maximumFractionDigits: digits })
    : "—";
}

function ms(n: number) {
  if (!Number.isFinite(n)) return "—";
  return n > 0 && n < 0.001 ? "&lt;0.001 ms" : `${number(n, 3)} ms`;
}

function score(n: number, ratio = false) {
  if (!Number.isFinite(n)) return "—";
  return ratio ? number(n, 4) : `${number(n * 100, 2)}%`;
}

function bar(n: number, ratio = false) {
  const fill = Number.isFinite(n)
    ? `<meter aria-hidden="true" value="${Math.max(0, Math.min(n, 1))}"></meter>`
    : "";
  return `<td><b>${score(n, ratio)}</b>${fill}</td>`;
}

function outside(n: number) {
  return `<td class="${n > 0 ? "down" : ""}">${number(n)}</td>`;
}

function table(title: string, headings: string[], rows: string, style = "") {
  return `<div class="scroll" tabindex="0" role="region" aria-label="${title}"><table aria-label="${title}" class="${style}">
<thead><tr>${headings.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function methodNames(encoded: boolean): Record<Method, string> {
  return {
    previous: encoded ? "Original weighted hybrid" : "Original lexical fallback",
    scoped: "Original + project filter",
    bm25: "BM25 + short terms",
    vector: "Best entry or example vector",
    rrf: "Reciprocal rank fusion",
    reranked: encoded ? "Fusion + local reranking" : "Lexical + local reranking",
  };
}

function metrics(run: Run, names: Record<Method, string>) {
  const main = run.method === "reranked";
  return `<tr class="${main ? "default" : ""}"><th scope="row">${names[run.method]}<small>${escaped(run.method)}${main ? " · default" : ""}</small></th>
  ${bar(run.precision)}${bar(run.recall)}${bar(run.mrr, true)}
  <td>${ms(run.meanMs)}</td><td>${ms(run.p95Ms)}</td>${outside(run.outside)}</tr>`;
}

function change(a: number, b: number, ratio = false) {
  const style = b > a ? "up" : b < a ? "down" : "";
  return `<td class="${style}">${score(a, ratio)} → ${score(b, ratio)}</td>`;
}

function differences(run: Run, base: Map<string, Row>, names: Record<Method, string>, k: string) {
  let gains = 0,
    losses = 0,
    paired = 0;
  const rows: string[] = [];
  for (const row of run.rows) {
    const before = base.get(row.id);
    if (!before) continue;
    paired++;
    if (row.recall > before.recall) gains++;
    if (row.recall < before.recall) losses++;
    if (before.recall === row.recall && before.mrr === row.mrr && before.outside === row.outside)
      continue;
    rows.push(`<tr><th scope="row"><code>${escaped(row.id)}</code><small>${escaped(row.category)}</small></th>
    ${change(before.precision, row.precision)}${change(before.recall, row.recall)}${change(before.mrr, row.mrr, true)}
    <td>${number(before.outside)} → ${number(row.outside)}</td></tr>`);
  }
  const body = table(
    "Changed queries",
    ["Query ID", `P@${k}`, `R@${k}`, `MRR@${k}`, "Outside scope"],
    rows.join(""),
  );
  return `<details><summary><strong>${names[run.method]}</strong><span class="up">Recall gains · ${number(gains)}</span>
  <span class="down">Recall losses · ${number(losses)}</span></summary>
  <div class="detail"><p>Paired queries · ${number(paired)} &nbsp; Changes · ${number(rows.length)}</p>${rows.length ? body : ""}</div></details>`;
}

export function html(report: RetrievalReport): string {
  const embedding = report.embedding;
  const names = methodNames(embedding !== null);
  const k = number(report.k);
  const metadata = (label: string, value: string) =>
    `<div><small>${label}</small><b>${value}</b></div>`;
  const model =
    embedding && /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/i.test(embedding.model)
      ? escaped(embedding.model)
      : "Local encoder";
  const encoder = embedding
    ? metadata("Embedding model", model) +
      metadata("Vector dimensions", number(embedding.dimensions)) +
      metadata("Encoder P95 per query", ms(embedding.query.p95Ms)) +
      metadata("Unique queries encoded", number(embedding.query.samples))
    : metadata("Embedding model", "Lexical fallback") + metadata("Encoder P95 per query", "—");
  const overview = table(
    "Retrieval metrics",
    ["Method", `P@${k}`, `R@${k}`, `MRR@${k}`, "Mean", "P95", "Outside scope"],
    report.results.map((r) => metrics(r, names)).join(""),
    "metrics",
  );
  const previous = report.results.find((r) => r.method === "previous");
  const base = new Map(previous?.rows.map((r) => [r.id, r]));
  const compare = report.results
    .filter((r) => r !== previous)
    .map((r) => differences(r, base, names, k))
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>AgentHerd · Memory retrieval</title><style>${css}</style></head>
<body><main id="top"><header>
<div class="row brand"><b>AgentHerd / Retrieval benchmark</b><time>${escaped(report.createdAt)}</time></div>
<div class="row"><h1>Memory retrieval</h1><span class="status${report.ok ? "" : " down"}">Scope checks ${report.ok ? "passed" : "failed"}</span></div>
<p class="lead">Split · ${escaped(report.split)} &nbsp;·&nbsp; ${number(report.documents)} documents · ${number(report.queries)} queries · Top ${k} · ${number(report.rounds)} timing rounds</p>
<div class="summary box">${encoder}</div></header>
<section><h2>Retrieval quality and speed</h2><div class="box">${overview}</div>
<p>Precision divides relevant hits by ${k}. Recall divides them by the number of relevant documents. MRR averages the reciprocal rank of the first hit, with zero for a miss.</p>
<p>Retrieval times exclude embedding and warmup. Outside scope counts hits from other projects. The original method is exempt from the scope check.</p></section>
${
  previous && compare
    ? `<section><h2>Changes from the original</h2><p>Expand a method for changes in recall, rank or scope. Values show original → selected method for the same query.</p>
<div class="box">${compare}</div></section>`
    : ""
}
<footer><div class="row"><span>${escaped(report.platform)} · Node ${escaped(report.node)}</span><a href="#top">Back to top</a></div>
Dataset fingerprint · <code>${escaped(report.datasetHash)}</code></footer>
</main></body></html>\n`;
}
