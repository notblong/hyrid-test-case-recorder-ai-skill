#!/usr/bin/env node
// Hybrid test runner: executes `auto` steps, pauses on `manual` steps until the
// human is done, and on failure classifies the cause as NETWORK / JAVASCRIPT /
// TEST (selector/assertion) with evidence. Writes report.md + result.json + trace.zip.
//
// Usage: node .hybrid-test/run.mjs <test.yaml>
//   [--net-include "api.example.com,/api/"] [--net-exclude "analytics,/\.png$/"] [--net-all]
//   [--storage auth.json] [--save-storage auth.json] [--headless] [--out <dir>]
//   [--step-timeout 10000] [--manual-timeout 900] [--from s5] [--continue-on-fail]
// Manual step done signal: doneWhen condition met, OR `touch <runDir>/continue`, OR Enter in terminal.
import { chromium } from 'playwright';
import YAML from 'yaml';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = parseArgs(process.argv.slice(2));
const specPath = args._[0];
if (!specPath) { console.error('Usage: node run.mjs <test.yaml> [options]'); process.exit(2); }
const spec = YAML.parse(fs.readFileSync(specPath, 'utf8'));
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const runDir = args.out || path.join(path.dirname(specPath), 'runs', stamp);
fs.mkdirSync(runDir, { recursive: true });
const contFile = path.join(runDir, 'continue');
const STEP_TIMEOUT = +(args['step-timeout'] || spec.stepTimeout || 10000);
const MANUAL_TIMEOUT = +(args['manual-timeout'] || spec.manualTimeout || 900) * 1000;

// ---------- network filter ----------
const net = spec.network || {};
const splitList = (v) => (v === undefined || v === true ? null : String(v).split(',').map((s) => s.trim()).filter(Boolean));
const include = args['net-all'] ? [] : splitList(args['net-include']) ?? net.include ?? [];
const exclude = splitList(args['net-exclude']) ?? net.exclude ?? [];
const resourceTypes = args['net-all'] ? null : net.resourceTypes || ['xhr', 'fetch', 'document'];
const toMatcher = (p) => {
  const m = /^\/(.+)\/([a-z]*)$/.exec(p);
  if (m) { const re = new RegExp(m[1], m[2]); return (u) => re.test(u); }
  return (u) => u.includes(p);
};
const inc = include.map(toMatcher), exc = exclude.map(toMatcher);
const watched = (req) =>
  (!resourceTypes || resourceTypes.includes(req.resourceType())) &&
  (inc.length === 0 || inc.some((f) => f(req.url()))) && !exc.some((f) => f(req.url()));

// ---------- evidence collection ----------
const redact = (u) => { try { const x = new URL(u); for (const k of [...x.searchParams.keys()]) if (/pass|pwd|token|secret|code|key|auth|session|otp/i.test(k)) x.searchParams.set(k, '***'); return x.toString(); } catch { return u; } };
const redactText = (t) => String(t).replace(/([?&][^=&\s]*(?:pass|pwd|token|secret|code|key|auth|session|otp)[^=&\s]*=)[^&\s:)"']*/gi, '$1***');
const netEvents = [], jsEvents = [], pending = new Map();
let currentStep = null;
const browser = await chromium.launch({ headless: !!args.headless, args: args['cdp-port'] ? [`--remote-debugging-port=${args['cdp-port']}`] : [] });
const storage = args.storage || spec.storage;
const context = await browser.newContext({ viewport: args.headless ? undefined : null,
  ...(storage && fs.existsSync(storage) ? { storageState: storage } : {}) });
await context.tracing.start({ screenshots: true, snapshots: true });

context.on('request', (r) => { if (watched(r)) pending.set(r, { method: r.method(), url: redact(r.url()), t: Date.now(), step: currentStep }); });
context.on('requestfinished', (r) => pending.delete(r));
context.on('requestfailed', (r) => {
  pending.delete(r);
  if (!watched(r)) return;
  const err = r.failure()?.errorText || 'failed';
  if (/ERR_ABORTED|NS_BINDING_ABORTED/.test(err) && r.resourceType() !== 'document') return; // cancelled by app/navigation
  netEvents.push({ kind: 'failed', method: r.method(), url: redact(r.url()), error: err, t: Date.now(), step: currentStep });
});
context.on('response', async (res) => {
  const req = res.request();
  if (res.status() < 400 || !watched(req)) return;
  const ev = { kind: 'http', status: res.status(), method: req.method(), url: redact(res.url()), t: Date.now(), step: currentStep };
  netEvents.push(ev);
  try { ev.body = (await res.text()).slice(0, 800); } catch {}
  try { const pd = req.postData(); if (pd) ev.requestBody = pd.slice(0, 400); } catch {}
});
const hookPage = (p) => {
  p.on('pageerror', (e) => jsEvents.push({ kind: 'exception', message: redactText(e.message), stack: redactText((e.stack || '').split('\n').slice(0, 6).join('\n')), url: redact(p.url()), t: Date.now(), step: currentStep }));
  p.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (/Failed to load resource|net::ERR_/.test(text)) return; // network noise, already captured from requests
    const loc = m.location();
    jsEvents.push({ kind: 'console.error', message: redactText(text.slice(0, 600)), source: loc?.url ? `${redact(loc.url)}:${loc.lineNumber}` : '', url: redact(p.url()), t: Date.now(), step: currentStep });
  });
};
context.on('page', hookPage);
let page = await context.newPage();
const activePage = () => { const ps = context.pages().filter((p) => !p.isClosed()); return ps[ps.length - 1] || page; };

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const subst = (v) => typeof v !== 'string' ? v : v.replace(/\{\{(env|secret):([A-Z0-9_]+)\}\}/gi, (_, kind, k) => {
  if (process.env[k] === undefined) throw new Error(`Missing env var ${k} for {{${kind}:${k}}} (set it, or make this step manual)`);
  return process.env[k];
});
const globRe = (g) => new RegExp('^' + g.split('**').map((a) => a.split('*').map((b) => b.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*') + '$');
const urlMatches = (u, pattern) => pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2 ? new RegExp(pattern.slice(1, -1)).test(u) : globRe(pattern).test(u) || u.includes(pattern);
const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
function candidates(p, t) {
  if (typeof t === 'string') return [['selector', p.locator(t)]];
  const c = [];
  if (t.selector) c.push(['selector', p.locator(t.selector)]);
  if (t.testid) c.push(['testid', p.locator(['data-testid', 'data-test', 'data-cy', 'data-qa'].map((a) => `[${a}="${q(t.testid)}"]`).join(','))]);
  if (t.role && t.name) c.push(['role', p.getByRole(t.role, { name: t.name })]);
  if (t.label) c.push(['label', p.getByLabel(t.label)]);
  if (t.placeholder) c.push(['placeholder', p.getByPlaceholder(t.placeholder)]);
  if (t.nameAttr) c.push(['name', p.locator(`[name="${q(t.nameAttr)}"]`)]);
  if (t.id) c.push(['id', p.locator(`[id="${q(t.id)}"]`)]);
  if (t.text) c.push(['text', p.getByText(t.text)]);
  if (t.css) c.push(['css', p.locator(t.css)]);
  return c;
}
async function resolve(t, timeout = STEP_TIMEOUT) {
  const end = Date.now() + timeout;
  let tried = [];
  while (Date.now() < end) {
    const p = activePage();
    tried = [];
    for (const [how, loc] of candidates(p, t)) {
      let count = 0; try { count = await loc.count(); } catch {}
      tried.push(`${how}=${count}`);
      if (count > 0) {
        const first = loc.first();
        if (await first.isVisible().catch(() => false)) return { loc: first, how };
      }
    }
    await sleep(250);
  }
  const e = new Error(`Element not found/visible within ${timeout}ms: ${JSON.stringify(t)} [tried ${tried.join(', ')}]`);
  e.code = 'TARGET_NOT_FOUND'; throw e;
}
async function poll(fn, timeout, what) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { last = await fn(); if (last === true) return; } catch (e) { last = e.message; } await sleep(250); }
  const e = new Error(`Timed out after ${timeout}ms waiting for ${what}${last && last !== false ? ` (last: ${last})` : ''}`); e.code = 'ASSERTION'; throw e;
}

let stdinLines = 0;
if (process.stdin.isTTY) readline.createInterface({ input: process.stdin }).on('line', () => stdinLines++);
async function doneWhenMet(dw) {
  if (!dw) return false;
  const p = activePage();
  if (dw.url && !urlMatches(p.url(), dw.url)) return false;
  if (dw.visible) { const c = candidates(p, dw.visible); let ok = false; for (const [, l] of c) if (await l.first().isVisible().catch(() => false)) { ok = true; break; } if (!ok) return false; }
  if (dw.text && !(await p.getByText(dw.text).first().isVisible().catch(() => false))) return false;
  return true;
}
async function manual(step) {
  fs.rmSync(contFile, { force: true });
  if (step.skipIfDone !== false && (await doneWhenMet(step.doneWhen))) { console.log(`[[MANUAL-SKIPPED ${step.id}]] doneWhen already satisfied`); return; }
  const lines0 = stdinLines;
  console.log(`\n[[MANUAL ${step.id}]] ${step.instruction || 'Perform this step in the browser.'}`);
  console.log(`   continue when: ${step.doneWhen ? JSON.stringify(step.doneWhen) + ' is met, or ' : ''}file "${contFile}" exists${process.stdin.isTTY ? ', or Enter is pressed' : ''}`);
  status({ state: 'waiting_manual', step: step.id, instruction: step.instruction, continueFile: contFile });
  const end = Date.now() + MANUAL_TIMEOUT;
  while (Date.now() < end) {
    if (fs.existsSync(contFile) || stdinLines > lines0) { fs.rmSync(contFile, { force: true }); console.log(`[[MANUAL-DONE ${step.id}]] signalled`); return; }
    if (await doneWhenMet(step.doneWhen)) { console.log(`[[MANUAL-DONE ${step.id}]] doneWhen met`); return; }
    await sleep(1000);
  }
  const e = new Error(`Manual step not completed within ${MANUAL_TIMEOUT / 1000}s`); e.code = 'MANUAL_TIMEOUT'; throw e;
}
async function runStep(s) {
  const p = activePage(); const T = s.timeout || STEP_TIMEOUT;
  switch (s.action) {
    case 'manual': return manual(s);
    case 'goto': return p.goto(new URL(subst(s.url), spec.baseUrl).toString(), { timeout: Math.max(T, 30000) });
    case 'click': { const { loc } = await resolve(s.target, T); return loc.click({ timeout: T }); }
    case 'dblclick': { const { loc } = await resolve(s.target, T); return loc.dblclick({ timeout: T }); }
    case 'hover': { const { loc } = await resolve(s.target, T); return loc.hover({ timeout: T }); }
    case 'fill': { const { loc } = await resolve(s.target, T); return loc.fill(String(subst(s.value ?? '')), { timeout: T }); }
    case 'select': { const { loc } = await resolve(s.target, T); return loc.selectOption(String(subst(s.value)), { timeout: T }); }
    case 'check': { const { loc } = await resolve(s.target, T); return loc.check({ timeout: T }); }
    case 'uncheck': { const { loc } = await resolve(s.target, T); return loc.uncheck({ timeout: T }); }
    case 'press': { if (s.target) { const { loc } = await resolve(s.target, T); return loc.press(s.key, { timeout: T }); } return p.keyboard.press(s.key); }
    case 'wait': return sleep(s.ms || 1000);
    case 'expectVisible': return void (await resolve(s.target, T));
    case 'expectHidden': return poll(async () => { for (const [, l] of candidates(activePage(), s.target)) if (await l.first().isVisible().catch(() => false)) return 'still visible'; return true; }, T, `hidden ${JSON.stringify(s.target)}`);
    case 'expectText': return poll(async () => { const { loc } = await resolve(s.target, 1000); const txt = await loc.innerText(); return txt.includes(subst(s.text)) || `got "${txt.replace(/\s+/g, ' ').slice(0, 120)}"`; }, T, `text "${s.text}"`);
    case 'expectUrl': return poll(async () => urlMatches(activePage().url(), s.url) || `url is ${activePage().url()}`, T, `url ${s.url}`);
    default: throw new Error(`Unknown action "${s.action}"`);
  }
}

// ---------- diagnosis ----------
function diagnose(stepStart, err) {
  const from = Math.min(stepStart - 3000, prevStepStart);
  const nets = netEvents.filter((e) => e.t >= from);
  const js = jsEvents.filter((e) => e.t >= from);
  const hanging = [...pending.values()].filter((r) => Date.now() - r.t > 3000);
  let category, reason;
  if (err.code === 'MANUAL_TIMEOUT') { category = 'MANUAL_TIMEOUT'; reason = 'Human step was not completed in time.'; }
  else if (nets.length && js.length) { category = 'NETWORK'; reason = 'Watched API request(s) failed and JS errors followed. The failed request is the likely root cause; the JS errors are probably the UI failing to handle it (check both).'; }
  else if (nets.length) { category = 'NETWORK'; reason = 'Watched API request(s) failed around this step.'; }
  else if (js.length) { category = 'JAVASCRIPT'; reason = 'No watched request failed, but the page threw JS errors around this step.'; }
  else if (hanging.length) { category = 'NETWORK'; reason = 'Watched request(s) were still pending (slow/hung API) when the step timed out.'; }
  else { category = 'TEST'; reason = 'No network or JS errors captured. Likely a changed selector/text, timing, or wrong expectation. If you filtered the network, re-run with --net-all to rule out unwatched requests.'; }
  return { category, reason, network: nets, javascript: js, pending: hanging.map((r) => ({ method: r.method, url: r.url, pendingMs: Date.now() - r.t })) };
}
function status(o) { fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({ ...o, at: new Date().toISOString() }, null, 2)); }

// ---------- main ----------
console.log(`[[RUN]] ${spec.name} -> ${runDir}`);
console.log(`network filter: include=${JSON.stringify(include)} exclude=${JSON.stringify(exclude)} types=${resourceTypes ? resourceTypes.join('|') : 'all'}`);
const results = []; let prevStepStart = Date.now(); let failed = false; let started = !args.from;
for (const [idx, s] of spec.steps.entries()) {
  s.id = s.id || `s${idx + 1}`;
  if (!started) { if (s.id === args.from) started = true; else { if (s.action !== 'goto') { results.push({ id: s.id, action: s.action, status: 'skipped' }); continue; } } }
  currentStep = s.id;
  const netBefore = netEvents.length, jsBefore = jsEvents.length, t0 = Date.now();
  status({ state: 'running', step: s.id, action: s.action });
  const r = { id: s.id, mode: s.mode || (s.action === 'manual' ? 'manual' : 'auto'), action: s.action, desc: describeStep(s) };
  try {
    await runStep(s);
    r.status = 'passed';
  } catch (err) {
    r.error = err.message.split('\n')[0];
    await sleep(1500); // let in-flight responses/errors land
    try { await activePage().screenshot({ path: path.join(runDir, `${s.id}-failure.png`) }); r.screenshot = `${s.id}-failure.png`; } catch {}
    if (s.soft) { r.status = 'warning'; }
    else { r.status = 'failed'; r.diagnosis = diagnose(t0, err); failed = true; }
  }
  r.ms = Date.now() - t0; if (s.action !== 'manual') prevStepStart = t0;
  const n = netEvents.slice(netBefore), j = jsEvents.slice(jsBefore);
  if (r.status === 'passed' && (n.length || j.length)) { r.status = 'passed_with_errors'; r.netErrors = n; r.jsErrors = j; }
  results.push(r);
  console.log(`[${r.status.toUpperCase()}] ${s.id} ${r.desc} (${r.ms}ms)${r.error ? ' :: ' + r.error : ''}`);
  if (r.diagnosis) console.log(`   cause: ${r.diagnosis.category} - ${r.diagnosis.reason}`);
  if (failed && !args['continue-on-fail']) break;
}
currentStep = null;
if (args['save-storage']) await context.storageState({ path: args['save-storage'] }).catch(() => {});
await context.tracing.stop({ path: path.join(runDir, 'trace.zip') }).catch(() => {});
await browser.close();

const summary = { name: spec.name, result: failed ? 'FAIL' : 'PASS', runDir, filter: { include, exclude, resourceTypes }, steps: results, allNetworkErrors: netEvents, allJsErrors: jsEvents };
fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(summary, null, 2));
fs.writeFileSync(path.join(runDir, 'report.md'), report(summary));
status({ state: 'finished', result: summary.result });
console.log(`\n[[RESULT ${summary.result}]] report: ${path.join(runDir, 'report.md')}`);
process.exit(failed ? 1 : 0);

function describeStep(s) {
  const t = s.target; const tt = !t ? '' : typeof t === 'string' ? t : t.testid ? `[testid=${t.testid}]` : t.role && t.name ? `${t.role} "${t.name}"` : t.label || t.placeholder || t.text || t.css || t.selector || '';
  return [s.action, tt, s.url || '', s.value !== undefined ? `= ${String(s.value).startsWith('{{secret') ? '***' : JSON.stringify(s.value)}` : '', s.text ? `"${s.text}"` : ''].filter(Boolean).join(' ');
}
function report(S) {
  const esc = (x) => String(x ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const L = [`# ${S.name}: **${S.result}**`, '', `Run dir: \`${S.runDir}\`  ·  Trace: \`npx playwright show-trace ${path.join(S.runDir, 'trace.zip')}\``,
    `Network filter: include \`${JSON.stringify(S.filter.include)}\`, exclude \`${JSON.stringify(S.filter.exclude)}\`, types \`${S.filter.resourceTypes ? S.filter.resourceTypes.join('|') : 'all'}\``, '',
    '| Step | Mode | Action | Status | ms |', '|---|---|---|---|---|',
    ...S.steps.map((r) => `| ${r.id} | ${r.mode || ''} | ${esc(r.desc || r.action)} | ${r.status} | ${r.ms ?? ''} |`), ''];
  for (const r of S.steps.filter((x) => x.status === 'failed')) {
    const d = r.diagnosis;
    L.push(`## Failure at ${r.id}: ${d.category}`, '', `**Error:** ${esc(r.error)}`, '', `**Diagnosis:** ${d.reason}`, '');
    if (r.screenshot) L.push(`Screenshot: \`${r.screenshot}\``, '');
    if (d.network.length) { L.push('### Network errors', '', '| Method | Status / error | URL | Response body (truncated) |', '|---|---|---|---|', ...d.network.map((e) => `| ${e.method} | ${e.status || e.error} | ${esc(e.url)} | ${esc((e.body || '').slice(0, 300))} |`), ''); }
    if (d.pending.length) { L.push('### Requests still pending', '', ...d.pending.map((p) => `- ${p.method} ${p.url} (${p.pendingMs}ms)`), ''); }
    if (d.javascript.length) { L.push('### JavaScript errors', '', ...d.javascript.map((e) => `- **${e.kind}** on ${esc(e.url)}: ${esc(e.message)}${e.source ? ` (${e.source})` : ''}\n\n  \`\`\`\n  ${(e.stack || '').replace(/\n/g, '\n  ')}\n  \`\`\``), ''); }
  }
  const warn = S.steps.filter((x) => x.status === 'passed_with_errors' || x.status === 'warning');
  if (warn.length) { L.push('## Warnings (step passed or was soft, but errors occurred)', ''); for (const r of warn) { L.push(`- **${r.id}** ${esc(r.desc)}: ${r.error ? esc(r.error) + '; ' : ''}${(r.netErrors || []).map((e) => `${e.method} ${e.status || e.error} ${e.url}`).join('; ')} ${(r.jsErrors || []).map((e) => `JS: ${e.message}`).join('; ')}`); } }
  return L.join('\n') + '\n';
}
function parseArgs(a) { const o = { _: [] }; for (let i = 0; i < a.length; i++) { if (a[i].startsWith('--')) { const k = a[i].slice(2); const v = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; o[k] = v; } else o._.push(a[i]); } return o; }
