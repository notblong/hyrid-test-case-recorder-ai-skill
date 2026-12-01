import { chromium } from 'playwright';
const b = await chromium.connectOverCDP('http://127.0.0.1:' + (process.env.CDP_PORT || 9444));
const p = b.contexts()[0].pages().at(-1);
await p.fill('#u','me@x.com'); await p.fill('input[type=password]','x'); await p.click('button');
await p.waitForURL('**/dashboard*'); process.exit(0);
