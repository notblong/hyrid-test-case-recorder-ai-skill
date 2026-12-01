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
