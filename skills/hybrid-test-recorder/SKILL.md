---
name: hybrid-test-recorder
description: Record a manual browser test performed by a human, turn it into a replayable test spec, and replay it in hybrid mode where the agent runs automatic steps and pauses for the human on manual steps (login, 2FA, CAPTCHA, payment). On failure, diagnoses whether the cause is a failed network/API request, a JavaScript UI error, or the test itself, with a filterable network log. Works with any agent that can run shell commands (Claude Code, Codex, Cursor, Gemini CLI, etc.).
---

# Hybrid Test Recorder

Record a manual test once, then replay it with an agent. Automatic steps run on their own. Manual steps (login, 2FA, CAPTCHA, payment) pause until the human is done. When a step fails, the runner reports whether the cause was **NETWORK** (a failed or hung API request), **JAVASCRIPT** (an uncaught exception or console error), or **TEST** (a changed selector or text, timing, or a wrong expectation). It attaches the evidence: request URL, status, response body, JS stack trace, a screenshot and a Playwright trace.

The engine is plain Node.js + Playwright, so it works with any agent that can run shell commands. No agent-specific browser tools are needed.

## Requirements and setup (once per project)

- Node 18+. Run on the **user's own machine** with a display, because recording and manual steps need a visible browser. A cloud sandbox can only run tests whose manual steps are skipped by a saved login (`--storage`).
- Install: `npm i -D playwright yaml && npx playwright install chromium`
- If `.hybrid-test/record.mjs` and `.hybrid-test/run.mjs` don't exist in the project, copy them from this skill's `scripts/` folder. If the skill was installed without that folder, create them **verbatim** from the two code blocks at the end of this file. Don't rewrite or "improve" them.
- Add `hybrid-tests/**/runs/`, `hybrid-tests/**/shots/`, and `*.auth.json` to `.gitignore`. Storage files contain live session cookies.

## Workflow

### 1. Record (the human performs the test)

```bash
node .hybrid-test/record.mjs https://app.example.com/login --name checkout-happy-path
```

A browser opens. Tell the user to do the test normally, and to close the window when finished. They can also press Ctrl+C, or you can `touch hybrid-tests/<name>/stop`. Output goes to `hybrid-tests/<name>/`:
- `recording.jsonl`: every click, fill, select, Enter and navigation, with several selector candidates per element (testid, role+name, label, placeholder, name, id, text, css)
- `shots/NNN.png`: a screenshot after each action
- `test.yaml`: a **draft spec**

What the recorder does automatically:
- Password, OTP and card fields are never stored. They become `{{secret:NAME}}`.
- Consecutive actions on login/auth/OTP/CAPTCHA pages are collapsed into one `manual` step. Its `doneWhen` is the URL of the first page reached after leaving the auth area.
- `network.include` is pre-filled with the API hosts/paths seen during recording (xhr/fetch only).

Optional: `--save-storage app.auth.json` saves the logged-in session so later replays can skip the manual login.

### 2. Review the draft spec (the agent does this, then confirms with the user)

Open `test.yaml` and the screenshots, then:
1. **Tag manual steps.** Anything the agent must not or cannot do (login, 2FA, CAPTCHA, real payments, approvals, external email links) becomes `action: manual` with a clear `instruction` and, where possible, a `doneWhen`.
2. **Add assertions.** A recording only has actions. After the important actions, add `expectVisible`, `expectText` or `expectUrl` so the test actually checks the outcome. Use the screenshots to choose them.
3. **Tune the network filter.** Keep only the user's backend, e.g. `api.example.com` or `example.com/api`. Drop analytics, ads, CDNs and third-party widgets.
4. Replace environment-specific literals with `{{env:VAR}}` if needed.
5. Show the user a short summary: steps, which ones are manual, assertions and filter. Ask them to confirm.

### 3. Replay in hybrid mode

```bash
node .hybrid-test/run.mjs hybrid-tests/<name>/test.yaml > hybrid-tests/<name>/run.log 2>&1
```

Run it **in the background** and poll `run.log` (or `runs/<ts>/status.json`), because manual steps block. Protocol:
- When a `[[MANUAL <id>]] <instruction>` line appears, relay the instruction to the user verbatim and wait.
- The step continues when **any** of these happens:
  - its `doneWhen` becomes true (detected automatically, so the user often doesn't have to say anything);
  - the user says they're done in chat: run `touch <runDir>/continue` (the exact path is printed);
  - the user presses Enter, if they started the runner in their own terminal.
- If `doneWhen` is already true when the step starts (e.g. a saved login via `--storage`), the step is skipped automatically.
- `[[RESULT PASS|FAIL]] report: <path>` marks the end. The exit code is 0 for pass and 1 for fail.

If your agent can't run background processes, ask the user to run the command in their own terminal and press Enter after each manual step. Then read `report.md`.

Useful flags:

| Flag | Meaning |
|---|---|
| `--net-include "api.example.com,/api/"` | Only watch these requests (overrides the spec). Comma-separated; plain text = substring match on the full URL, `/.../` = regex |
| `--net-exclude "analytics,/\\.(png|woff2?)$/"` | Ignore matches (applied after include) |
| `--net-all` | Watch every request of every type. Use it when a failure was classified TEST but you suspect an unwatched request |
| `--storage app.auth.json` / `--save-storage app.auth.json` | Reuse / save the logged-in session |
| `--step-timeout 10000` | Per-step timeout in ms (default 10000) |
| `--manual-timeout 900` | Seconds to wait for a human step (default 900) |
| `--from s7` | Skip ahead to step s7 (earlier `goto` steps still run) |
| `--continue-on-fail` | Don't stop at the first failure |
| `--headless` | Only when there are no manual steps, or they are skipped by `--storage` |

### 4. Report failures

Each run writes `runs/<timestamp>/` containing `report.md`, `result.json`, `status.json`, `<step>-failure.png` and `trace.zip` (open it with `npx playwright show-trace <path>`).

How the cause is classified (errors from the failing step and the step before it are considered):

| Category | Rule | What to tell the user |
|---|---|---|
| NETWORK | A watched request returned 4xx/5xx or failed (DNS, CORS, connection), or was still pending (hung) | Method, URL, status, response body. If JS errors also happened, say the API failure is the likely root cause and the JS errors are the UI not handling it, and mention both |
| JAVASCRIPT | No watched request failed, but there was an uncaught exception or `console.error` | Message, top of the stack trace, source file:line, page URL |
| TEST | No network or JS errors | The selector or text probably changed, timing is off, or the expectation is wrong. Compare the failure screenshot with the recording screenshot (`shot:` on the step) and suggest a spec fix. If the network was filtered, re-run with `--net-all` before concluding |
| MANUAL_TIMEOUT | The human didn't finish in time | Ask whether to retry |

Also report **warnings**: steps that passed but produced watched network or JS errors (`passed_with_errors`). These are often real bugs that the test didn't assert on.

When reporting, lead with PASS/FAIL, the failing step and its category. Then give the evidence (a short table of failed requests, JS error + stack), the screenshot path and the trace command. Then suggest a next step: a bug in the app (backend or frontend), or a fix to the test. Don't change the spec to make a real app bug pass.

## Spec reference (`test.yaml`)

```yaml
name: checkout-happy-path
baseUrl: https://app.example.com       # relative goto URLs resolve against this
storage: app.auth.json                  # optional saved session
stepTimeout: 10000                      # optional
network:
  include: ["api.example.com", "example.com/api/"]   # empty = all requests of resourceTypes
  exclude: ["analytics", "/sentry|hotjar|intercom/"]
  resourceTypes: [xhr, fetch, document]  # default; add script/stylesheet/image if needed
steps:
  - { action: goto, url: /login }
  - id: login
    action: manual
    instruction: "Log in with the QA account (and complete 2FA)"
    doneWhen: { url: "**/dashboard*" }     # also: visible: <target>, text: "Welcome"
  - { action: fill,   target: { label: Email }, value: "{{env:QA_EMAIL}}" }
  - { action: click,  target: { testid: add-to-cart, role: button, name: Add to cart } }
  - { action: select, target: { label: Country }, value: VN }
  - { action: press,  target: { placeholder: Search }, key: Enter }
  - { action: expectText, target: { css: "#cart-count" }, text: "1" }
  - { action: expectUrl,  url: "**/checkout*", soft: true }   # soft = warning instead of failure
```

- **Actions:** `goto`, `click`, `dblclick`, `hover`, `fill`, `select`, `check`, `uncheck`, `press`, `wait` (`ms`), `expectVisible`, `expectHidden`, `expectText` (`text`), `expectUrl` (`url`: glob like `**/path*` or `/regex/`), `manual`.
- **Targets:** an object with any of `testid`, `role`+`name`, `label`, `placeholder`, `nameAttr`, `id`, `text`, `css`, `selector`, or a plain Playwright selector string. Candidates are tried in that order, and the first visible match wins. Keep several, because that makes replays resilient to UI changes.
- **Values:** `{{env:NAME}}` and `{{secret:NAME}}` are read from environment variables at run time. Never write real secrets into the spec.
- Any step can set `timeout` (ms) and `soft: true`.

## Limitations

- Records the main page and same-context popups. Cross-origin iframes (e.g. embedded payment widgets), drag-and-drop, file uploads and canvas interactions are not recorded. Make those steps `manual`, or add them by hand with Playwright selectors.
- The draft spec has no assertions until you add them in step 2.
- Chromium only.

---

## `.hybrid-test/record.mjs`

```javascript
#!/usr/bin/env node
// Hybrid test recorder: you perform the test manually in a real browser; every
// click / fill / select / Enter is logged with robust selectors + screenshots.
// On stop it writes recording.jsonl and a draft spec (test.yaml).
//
// Usage: node .hybrid-test/record.mjs <url> --name <test-name>
//          [--out hybrid-tests] [--storage auth.json] [--save-storage auth.json] [--headless]
// Stop:   close the browser window, press Ctrl+C, or create file <dir>/stop
import { chromium } from 'playwright';
import YAML from 'yaml';
import fs from 'node:fs';
import path from 'node:path';

const args = parseArgs(process.argv.slice(2));
const startUrl = args._[0];
if (!startUrl) { console.error('Usage: node record.mjs <url> --name <test-name>'); process.exit(2); }
const name = args.name || `rec-${Date.now()}`;
const dir = path.join(args.out || 'hybrid-tests', name);
fs.mkdirSync(path.join(dir, 'shots'), { recursive: true });
const jsonl = path.join(dir, 'recording.jsonl');
fs.writeFileSync(jsonl, '');
const stopFile = path.join(dir, 'stop');
fs.rmSync(stopFile, { force: true });

const browser = await chromium.launch({ headless: !!args.headless, args: args['cdp-port'] ? [`--remote-debugging-port=${args['cdp-port']}`] : [] });
const context = await browser.newContext({
  viewport: null,
  ...(args.storage && fs.existsSync(args.storage) ? { storageState: args.storage } : {}),
});

const events = [];
const apiSeen = new Map(); // "host/firstPathSegment" -> count (xhr/fetch only)
let n = 0;

await context.exposeBinding('__hrec', async ({ page }, ev) => {
  ev.i = ++n; ev.t = Date.now(); ev.url = ev.url || page.url();
  ev.shot = `shots/${String(n).padStart(3, '0')}.png`;
  events.push(ev);
  fs.appendFileSync(jsonl, JSON.stringify(ev) + '\n');
  console.log(`[rec ${n}] ${ev.type} ${describe(ev.target)} ${ev.value !== undefined ? '= ' + JSON.stringify(ev.value) : ''}`);
  try { await page.screenshot({ path: path.join(dir, ev.shot), timeout: 3000 }); } catch {}
});

await context.addInitScript(() => {
  if (window.__hrecInstalled) return; window.__hrecInstalled = true;
  const send = (e) => { try { window.__hrec(e); } catch {} };
  const AUTH_URL = /login|signin|sign-in|sign_in|auth|sso|oauth|otp|mfa|2fa|verify|captcha/i;
  const isAuthCtx = (el) =>
    AUTH_URL.test(location.href) ||
    !!document.querySelector('input[type=password]') ||
    (el && /one-time-code/.test(el.getAttribute('autocomplete') || ''));
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const implicitRole = (el) => {
    const tag = el.tagName.toLowerCase(), type = (el.getAttribute('type') || '').toLowerCase();
    if (el.getAttribute('role')) return el.getAttribute('role');
    if (tag === 'button' || (tag === 'input' && ['button', 'submit', 'reset'].includes(type))) return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') return { checkbox: 'checkbox', radio: 'radio' }[type] || (['text', 'email', 'search', 'tel', 'url', 'password', 'number', ''].includes(type) ? (type === 'password' ? null : 'textbox') : null);
    return null;
  };
  const labelOf = (el) => {
    if (el.labels && el.labels.length) return clean(el.labels[0].innerText);
    const by = el.getAttribute('aria-labelledby');
    if (by) { const l = document.getElementById(by.split(' ')[0]); if (l) return clean(l.innerText); }
    return null;
  };
  const cssPath = (el) => {
    const parts = [];
    while (el && el.nodeType === 1 && parts.length < 5) {
      let p = el.tagName.toLowerCase();
      if (el.id && !/\d{3,}|^:/.test(el.id)) { parts.unshift(`#${CSS.escape(el.id)}`); break; }
      const sib = el.parentElement ? [...el.parentElement.children].filter((c) => c.tagName === el.tagName) : [];
      if (sib.length > 1) p += `:nth-of-type(${sib.indexOf(el) + 1})`;
      parts.unshift(p); el = el.parentElement;
    }
    return parts.join(' > ');
  };
  const target = (el) => {
    const t = { tag: el.tagName.toLowerCase() };
    const tidEl = el.closest('[data-testid],[data-test],[data-cy],[data-qa]');
    if (tidEl) t.testid = tidEl.getAttribute('data-testid') || tidEl.getAttribute('data-test') || tidEl.getAttribute('data-cy') || tidEl.getAttribute('data-qa');
    const role = implicitRole(el); if (role) t.role = role;
    const label = labelOf(el); if (label) t.label = label;
    const name = clean(el.getAttribute('aria-label')) || label || (['input', 'select', 'textarea'].includes(t.tag) ? '' : clean(el.innerText)) || clean(el.getAttribute('title')) || (t.tag === 'input' && ['button', 'submit'].includes(el.type) ? clean(el.value) : '');
    if (name) t.name = name;
    if (el.getAttribute('placeholder')) t.placeholder = el.getAttribute('placeholder');
    if (el.getAttribute('name')) t.nameAttr = el.getAttribute('name');
    if (el.id && !/\d{3,}|^:/.test(el.id)) t.id = el.id;
    if (!['input', 'select', 'textarea'].includes(t.tag) && clean(el.innerText)) t.text = clean(el.innerText);
    t.css = cssPath(el);
    return t;
  };
  const interactive = (el) => el.closest('a,button,input,select,textarea,label,summary,[role],[onclick],[data-testid],[tabindex]') || el;
  const isTextField = (el) => el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image'].includes(el.type));
  const lastVal = new WeakMap();
  const recordFill = (el) => {
    if (lastVal.get(el) === el.value) return;
    lastVal.set(el, el.value);
    const secret = el.type === 'password' || /one-time-code|cc-|current-password|new-password/.test(el.getAttribute('autocomplete') || '');
    send({ type: 'fill', target: target(el), value: secret ? '{{secret:' + (el.name || el.id || 'PASSWORD').toUpperCase() + '}}' : el.value, secret, auth: isAuthCtx(el) });
  };
  document.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    const el = interactive(e.target);
    if (isTextField(el) || el.tagName === 'SELECT' || el.tagName === 'OPTION') return; // focus clicks are noise
    if (el.tagName === 'LABEL' && el.control) return; // the control's own click follows
    const type = el.type === 'checkbox' || el.type === 'radio' ? (el.checked ? 'check' : 'uncheck') : 'click';
    send({ type, target: target(el), auth: isAuthCtx(el) });
  }, true);
  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el.tagName === 'SELECT') send({ type: 'select', target: target(el), value: el.value, auth: isAuthCtx(el) });
    else if (isTextField(el)) recordFill(el);
  }, true);
  document.addEventListener('keydown', (e) => {
    if (!e.isTrusted || e.key !== 'Enter') return;
    const el = e.target;
    if (isTextField(el)) { recordFill(el); send({ type: 'press', key: 'Enter', target: target(el), auth: isAuthCtx(el) }); }
  }, true);
});

const hook = (page) => {
  page.on('framenavigated', (f) => {
    if (f !== page.mainFrame()) return;
    const ev = { type: 'navigate', url: f.url(), i: ++n, t: Date.now() };
    events.push(ev); fs.appendFileSync(jsonl, JSON.stringify(ev) + '\n');
  });
};
context.on('page', hook);
context.on('request', (r) => {
  if (!['xhr', 'fetch'].includes(r.resourceType())) return;
  try { const u = new URL(r.url()); const seg = u.pathname.split('/')[1]; const key = u.host + (seg ? '/' + seg : '');
    apiSeen.set(key, (apiSeen.get(key) || 0) + 1); } catch {}
});

const page = await context.newPage();
await page.goto(startUrl).catch((e) => console.error('goto failed:', e.message));
console.log(`\n[[RECORDING]] Perform your test in the browser. Stop by closing the window, Ctrl+C, or: touch ${stopFile}\n`);

let stopping = false;
process.on('SIGINT', () => { stopping = true; });
while (!stopping && context.pages().length > 0 && !fs.existsSync(stopFile) && browser.isConnected()) {
  await new Promise((r) => setTimeout(r, 500));
}
if (args['save-storage'] && browser.isConnected()) {
  try { await context.storageState({ path: args['save-storage'] }); console.log('saved storage state ->', args['save-storage']); } catch {}
}
await browser.close().catch(() => {});
fs.rmSync(stopFile, { force: true });

// ---------- draft spec ----------
const steps = [{ id: 's1', mode: 'auto', action: 'goto', url: startUrl }];
const actions = events.filter((e) => e.type !== 'navigate');
const navs = events.filter((e) => e.type === 'navigate');
const pathGlob = (u) => { try { const x = new URL(u); return '**' + x.pathname + '*'; } catch { return u; } };
let k = 0;
while (k < actions.length) {
  const ev = actions[k];
  if (ev.auth) {
    const block = [];
    while (k < actions.length && actions[k].auth) block.push(actions[k++]);
    const last = block[block.length - 1];
    const after = navs.find((nv) => nv.t > last.t && !/login|signin|sign-in|auth|sso|oauth|otp|mfa|2fa|verify|captcha/i.test(nv.url));
    steps.push({
      mode: 'manual', action: 'manual',
      instruction: `Complete the login/verification step yourself (recorded: ${block.map((b) => b.type + ' ' + describe(b.target)).join(', ')})`,
      ...(after ? { doneWhen: { url: pathGlob(after.url) } } : {}),
      recorded: block.map((b) => b.i),
    });
    continue;
  }
  const s = { mode: 'auto', action: ev.type, target: slimTarget(ev.target) };
  if (ev.value !== undefined) s.value = ev.value;
  if (ev.key) s.key = ev.key;
  s.shot = ev.shot;
  steps.push(s);
  // checkpoint if this action triggered a navigation before the next action
  const next = actions[k + 1];
  const nav = navs.find((nv) => nv.t > ev.t && (!next || nv.t < next.t));
  if (nav && !/about:blank/.test(nav.url)) steps.push({ mode: 'auto', action: 'expectUrl', url: pathGlob(nav.url), soft: true });
  k++;
}
steps.forEach((s, i) => { s.id = `s${i + 1}`; });
const ordered = steps.map(({ id, ...rest }) => ({ id, ...rest }));
const suggestions = [...apiSeen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([key]) => key);
const spec = {
  name, baseUrl: new URL(startUrl).origin,
  network: { include: suggestions, exclude: [], resourceTypes: ['xhr', 'fetch', 'document'] },
  steps: ordered,
};
const header = `# Draft generated from your recording. Review: tag manual steps, add expect* checks, trim network.include.\n# network.include/exclude: substring match on full URL, or /regex/. Empty include = all requests of resourceTypes.\n`;
fs.writeFileSync(path.join(dir, 'test.yaml'), header + YAML.stringify(spec, { lineWidth: 0 }));
console.log(`\n[[RECORDED]] ${actions.length} actions -> ${path.join(dir, 'test.yaml')}`);

function slimTarget(t) { if (!t) return t; const { tag, ...rest } = t; return rest; }
function describe(t) { if (!t) return ''; return t.testid ? `[testid=${t.testid}]` : t.role && t.name ? `${t.role} "${t.name}"` : t.label ? `label "${t.label}"` : t.placeholder ? `placeholder "${t.placeholder}"` : t.text ? `"${t.text}"` : t.css; }
function parseArgs(a) { const o = { _: [] }; for (let i = 0; i < a.length; i++) { if (a[i].startsWith('--')) { const k = a[i].slice(2); const v = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; o[k] = v; } else o._.push(a[i]); } return o; }
```

## `.hybrid-test/run.mjs`

```javascript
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
```
