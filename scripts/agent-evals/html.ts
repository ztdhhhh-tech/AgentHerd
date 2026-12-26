// A portable report with no scripts or external resources. Only render public evidence.
import type { Charge, Comparison, EvalReport, Rate, Result, TurnGrade, Variant } from "./types.ts";

const css = `
:root{--ink:#18293a;--muted:#56687a;--line:#d8e1e6;--paper:#fff;--soft:#f2f6f8;--accent:#006a60;--error:#a23228}
*{box-sizing:border-box}
body{margin:0;background:var(--soft);color:var(--ink);font:15px/1.55 system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main{max-width:1200px;margin:auto;padding:26px clamp(14px,4vw,48px) 42px}
header,section,article{margin-bottom:30px}
.row,summary{display:flex;align-items:center;gap:8px 22px;flex-wrap:wrap}
.between{justify-content:space-between}
.brand{border-bottom:1px solid var(--line);padding-bottom:14px;margin-bottom:22px}
.brand b{letter-spacing:.08em;text-transform:uppercase;font-size:13px}
.brand b:before{content:'';display:inline-block;width:5px;height:14px;background:var(--accent);margin-right:10px;vertical-align:-2px}
h1,h2,p{margin:0}
h1{font-size:clamp(26px,4vw,40px);letter-spacing:-.035em;line-height:1.25}
h2{font-size:20px;letter-spacing:-.02em;margin-bottom:10px}
small,.note,time,footer,code{font-size:13px;color:var(--muted)}
small{display:block;font-weight:400}
.note{margin-top:10px;max-width:100ch}
a{color:var(--accent);text-underline-offset:3px}
a:focus-visible,summary:focus-visible,.scroll:focus-visible{outline:3px solid #2877a6;outline-offset:-3px}
.box{border:1px solid var(--line);border-radius:12px;background:var(--paper);overflow:hidden}
.scroll{max-width:100%;overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:14px;text-align:left}
th,td{padding:14px 16px;vertical-align:top}
th{font-weight:600}
thead th{background:#e9f0f3;color:#45586c;font-size:12px}
tbody tr{border-top:1px solid var(--line)}
th[scope=row]{min-width:140px;max-width:220px;position:sticky;left:0;background:var(--paper)}
.scores td{min-width:110px}
.scores b{font-size:18px;letter-spacing:-.02em}
meter{appearance:none;display:block;border:0;background:#e1e9ed;height:5px;border-radius:4px;width:100%;margin:6px 0;--fill:var(--accent)}
meter::-webkit-meter-bar{border:0;background:#e1e9ed;height:5px}
meter::-webkit-meter-optimum-value{background:var(--fill)}
meter::-moz-meter-bar{background:var(--fill)}
meter.lower{--fill:var(--error)}
.good,.bad{font-weight:650}
.good{color:var(--accent)}
.bad{color:var(--error)}
.pill{display:inline-block;font-size:13px;line-height:1.6;padding:2px 10px;border-radius:20px;background:#dff4ed}
.bad.pill{background:#ffebe6}
.change{padding:16px 20px}
.change+.change,details+details{border-top:1px solid var(--line)}
.change p{margin-top:6px;font-size:14px}
.change code{margin-left:10px;display:inline-block}
article{scroll-margin:18px}
article .note{margin:0 0 12px}
summary{cursor:pointer;padding:12px 16px;font-size:14px}
summary::-webkit-details-marker{display:none}
summary:before{content:'+';font:18px monospace;color:var(--accent)}
details[open]>summary:before{content:'−'}
details[open]>summary,summary:hover{background:#ecf5f4}
summary strong{flex:1;min-width:120px}
summary .pill{text-align:center;min-width:64px}
.detail{padding:10px 16px 16px}
.detail p{font-size:13px;margin:6px 0}
.detail table th,.detail td{padding:8px 12px}
.usage{margin-bottom:12px}
.usage td{white-space:nowrap}
footer{border-top:1px solid var(--line);padding-top:16px}
@media(max-width:680px){
main{padding-top:14px}th,td{padding:10px}th[scope=row]{min-width:108px;max-width:125px}
.row,summary{gap:6px 12px}.detail,.change,summary{padding:10px}
summary small{order:1;flex-basis:100%;padding-left:22px}
.scores td{min-width:98px}.scores b{font-size:16px}
}
@media print{body{background:white}main{padding:0}details,.change{break-inside:avoid}.scroll{overflow:visible}.scores td,th[scope=row]{min-width:0}th,td{padding:6px;font-size:10px}}
`;

function escaped(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function number(value: number | null, digits = 0) {
  if (value === null || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", { maximumFractionDigits: digits });
}

function dollars(value: number | null) {
  if (value === null || !Number.isFinite(value)) return "—";
  return value > 0 && value < 0.00000001 ? "&lt;$0.00000001" : `$${number(value, 8)}`;
}

function duration(ms: number | null) {
  if (ms === null || !Number.isFinite(ms)) return "—";
  return ms < 1000 ? `${number(ms, 1)} ms` : `${number(ms / 1000, 2)} s`;
}

function percentage(value: number) {
  return `${number(value * 100, 2)}%`;
}

function score({ rate, count, total }: Rate, lower = false) {
  if (rate === null || !Number.isFinite(rate) || !total) return "<td>—</td>";
  const bar = `<meter aria-hidden="true" class="${lower ? "lower" : "higher"}" value="${Math.max(0, Math.min(rate, 1))}"></meter>`;
  return `<td><b>${percentage(rate)}</b>${bar}<small>${number(count)} / ${number(total)}</small></td>`;
}

function source(v: Variant) {
  return v.source === "replay"
    ? "ACP replay"
    : [v.model, v.prompt]
        .filter((x): x is string => x !== null)
        .map(escaped)
        .join(" · ");
}

function scoreRow(v: Variant, index: number) {
  const s = v.summary;
  return `<tr><th scope="row"><a href="#variant-${index}">${escaped(v.id)}</a><small>${source(v)}</small></th>
  ${score({ count: s.passed, total: s.total, rate: s.successRate })}${score(s.tools)}${score(s.instructions)}${score(s.hallucinations, true)}${score(s.judged)}
  <td><b>${duration(s.latency.p95Ms)}</b><small>${number(s.latency.count)} timed</small></td>
  <td>${dollars(s.costPerTaskUSD)}</td></tr>`;
}

function changes(c: Comparison) {
  const sign = c.successDelta > 0 ? "+" : "";
  const classify = (cases: string[], good: boolean) =>
    `<p><span class="${!cases.length ? "" : good ? "good" : "bad"}">${cases.length} ${good ? "improved" : "regressed"}</span>${cases.map((key) => `<code>${escaped(key)}</code>`).join("")}</p>`;
  return `<div class="change"><div class="row between"><strong>${escaped(c.from)} → ${escaped(c.to)}</strong>
  <b class="${c.successDelta === 0 ? "" : c.successDelta > 0 ? "good" : "bad"}">${sign}${number(c.successDelta * 100, 2)} pp</b></div>
  ${classify(c.improved, true)}${classify(c.regressed, false)}</div>`;
}

function table(label: string, headings: string[], body: string, className = "") {
  return `<div class="scroll" role="region" aria-label="${label}" tabindex="0"><table class="${className}" aria-label="${label}">
  <thead><tr>${headings.map((s) => `<th scope="col">${s}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function charge(label: string, c: Charge) {
  return `<tr><th scope="row">${label}</th><td>${number(c.reported)} / ${number(c.requests)}</td>
  <td>${number(c.input)}</td><td>${number(c.output)}</td><td>${dollars(c.costUSD)}</td></tr>`;
}

function usage(candidate: Charge, grader: Charge) {
  if (!candidate.requests && !grader.requests) return "";
  return table(
    "Model usage",
    ["Role", "Usage reports / requests", "Input tokens", "Output tokens", "Estimated USD"],
    charge("Candidate", candidate) + (grader.requests ? charge("Judge", grader) : ""),
  );
}

function check(value: boolean | null, flag = false) {
  if (value === null) return "—";
  const good = flag ? !value : value;
  return `<span class="${good ? "good" : "bad"}">${flag ? (value ? "Flagged" : "Clear") : value ? "Pass" : "Fail"}</span>`;
}

function turn(g: TurnGrade, index: number) {
  const path = (names: string[]) => (names.length ? names.map(escaped).join(" → ") : "none");
  let calls = "None";
  if (!g.tools) {
    const why =
      g.mismatch === "arguments"
        ? "Arguments differ"
        : g.mismatch === "count"
          ? "Call count differs"
          : "Tool name or order differs";
    calls = `<b class="bad">${why}</b><small>Expected ${path(g.expected)}</small><small>Observed ${path(g.observed)}</small>`;
  } else if (g.observed.length) calls = path(g.observed);
  return `<tr><th scope="row">${index + 1}</th><td>${check(g.answer)}</td><td>${calls}</td><td>${check(g.instructions)}</td><td>${check(g.hallucination, true)}</td></tr>`;
}

function evidence(r: Result) {
  const j = r.judge;
  const verdict = j
    ? `<p>Judge · Task ${check(j.taskSuccess)} · Instructions ${check(j.instructionFollowing)} · Hallucination ${check(j.hallucination, true)} · ${duration(r.judgeMs)}</p>`
    : "";
  const rows = r.turns.length
    ? table(
        "Turn evidence",
        ["Turn", "Answer", "Tool calls", "Instructions", "Hallucination"],
        r.turns.map(turn).join(""),
      )
    : "";
  return `<details><summary><strong>${escaped(r.caseId)}</strong><small>Trial ${number(r.trial)} · ${duration(r.durationMs)}</small>
  <span class="pill ${r.status === "pass" ? "good" : "bad"}">${escaped(r.status)}</span></summary>
  <div class="detail">${r.error ? `<p class="bad">Error · ${escaped(r.error)}</p>` : ""}${rows}${verdict}${usage(r.candidate, r.grader)}</div></details>`;
}

function variant(v: Variant, i: number) {
  const s = v.summary;
  const charges = usage(s.candidate, s.grader);
  return `<article id="variant-${i}"><h2>${escaped(v.id)} <small>${source(v)} · ${number(s.passed)} passed · ${number(s.failed)} failed · ${number(s.errors)} errors · P50 ${duration(s.latency.p50Ms)}</small></h2>
  ${charges ? `<div class="box usage">${charges}</div>` : ""}
  <div class="box">${v.results.map(evidence).join("")}</div>
  <small>Variant fingerprint <code>${escaped(v.fingerprint)}</code></small></article>`;
}

export function html(report: EvalReport): string {
  const dataset = escaped(report.dataset);
  const overview = table(
    "Variant comparison",
    [
      "Variant",
      "Task success",
      "Tool accuracy",
      "Instructions",
      "Hallucination ↓",
      "Judge pass",
      "P95 latency",
      "USD / task",
    ],
    report.variants.map(scoreRow).join(""),
    "scores",
  );
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>AgentHerd · ${dataset}</title><style>${css}</style></head>
<body><main id="top"><header>
<div class="row between brand"><b>AgentHerd / Evaluation report</b><time>${escaped(report.createdAt)}</time></div>
<div class="row between"><h1>${dataset}</h1><span class="pill ${report.ok ? "good" : "bad"}">${report.ok ? "Passed" : "Failed"}</span></div>
<p class="note">Variants ${report.variants.length} · Trials per case ${number(report.repeat)} · Minimum success ${percentage(report.minPass)} · Judge ${report.judge ? escaped(report.judge) : "Off"}</p>
</header>
<section><h2>Performance by variant</h2><div class="box">${overview}</div>
<p class="note">Task success includes errors in the denominator. Tool accuracy covers turns with expected or observed calls. Instructions and hallucination flags cover labeled turns only. Fewer hallucination flags are better. Judge pass counts valid verdicts.</p>
<p class="note">Latency excludes judging. Replays measure local execution. Token totals require usage for every request. Costs also require prices. A dash means unavailable.</p></section>
${report.comparisons.length ? `<section><h2>Changes in task success</h2><div class="box">${report.comparisons.map(changes).join("")}</div><p class="note">Changes in percentage points (pp) compare the same cases and trials. Each entry shows case ID and trial number.</p></section>` : ""}
<section><h2>Case evidence</h2><p class="note">Expand a trial to review turn checks, model usage and any errors.</p></section>
${report.variants.map(variant).join("")}
<footer><a href="#top">Back to top</a> · Dataset fingerprint <code>${escaped(report.datasetHash)}</code></footer></main></body></html>\n`;
}
