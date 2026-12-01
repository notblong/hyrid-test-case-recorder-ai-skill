// Ensures the scripts embedded in SKILL.md are identical to scripts/*.mjs.
import fs from 'node:fs';
const dir = 'skills/hybrid-test-recorder';
const md = fs.readFileSync(`${dir}/SKILL.md`, 'utf8');
let bad = 0;
for (const name of ['record', 'run']) {
  const m = new RegExp('## `\\.hybrid-test/' + name + '\\.mjs`\\n\\n```javascript\\n([\\s\\S]*?)```\\n').exec(md);
  const file = fs.readFileSync(`${dir}/scripts/${name}.mjs`, 'utf8');
  const ok = m && m[1] === file;
  console.log(`${name}.mjs embedded copy ${ok ? 'matches' : 'DIFFERS'}`);
  if (!ok) bad++;
}
process.exit(bad ? 1 : 0);
