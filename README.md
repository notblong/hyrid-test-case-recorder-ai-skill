# hybrid-test-recorder

An agent skill for **record once, replay with a human in the loop** browser testing.

1. **Record**: you perform a test manually in a real browser. Every click, fill, select and Enter is captured with several selector candidates and a screenshot.
2. **Generate**: a draft `test.yaml` is written automatically.
   - Password and OTP values are never stored.
   - Login steps are collapsed into a single `manual` step.
   - Your API hosts are suggested as the network filter.
3. **Replay in hybrid mode**: the agent runs the automatic steps and pauses on manual ones (login, 2FA, CAPTCHA, payment). It continues when the step's `doneWhen` condition is met, when the agent is told "done" (it touches a `continue` file), or when you press Enter.
4. **Diagnose failures**: each failure is classified with evidence.

| Category | Meaning | Evidence |
|---|---|---|
| `NETWORK` | A watched API request returned 4xx/5xx, failed, or hung | method, URL, status, response body |
| `JAVASCRIPT` | An uncaught exception or `console.error`, with no failed request | message, stack, source file:line |
| `TEST` | No app errors were captured: the selector, text or expectation is wrong | failure vs. recording screenshots |

Every run also produces a screenshot and a Playwright `trace.zip`. Steps that passed while errors occurred are reported as warnings.

The network filter keeps the report free of noise. Configure `network.include` / `exclude` in the spec, or pass `--net-include "api.example.com,/api/" --net-exclude "analytics"` on the command line. Plain text is a substring match and `/.../` is a regex. `--net-all` watches everything.

Built on plain Node.js + Playwright, so it works with **any agent that can run shell commands**: Claude Code, Claude.ai, Codex, Cursor, Gemini CLI, and others.

## Install the skill

The skill lives in [`skills/hybrid-test-recorder/`](skills/hybrid-test-recorder). `SKILL.md` is self-contained: the scripts are embedded in it, and also shipped in `scripts/`.

```bash
# skills CLI (Claude Code, Codex, Cursor, ...)
npx skills add notblong/hyrid-test-case-recorder-ai-skill

# or copy manually into your agent's skills folder, e.g.
cp -r skills/hybrid-test-recorder ~/.claude/skills/        # Claude Code
cp -r skills/hybrid-test-recorder .agents/skills/          # project-level, other agents
```

For Claude.ai, zip the `skills/hybrid-test-recorder` folder and upload it under Settings → Capabilities → Skills.

Then, in your app's project:

```bash
npm i -D playwright yaml && npx playwright install chromium
```

Run the recorder and runner on your own machine (they need a visible browser for recording and for manual steps).

## Use without an agent

```bash
cp -r skills/hybrid-test-recorder/scripts .hybrid-test
node .hybrid-test/record.mjs https://app.example.com/login --name checkout
# ...perform the test, close the window, edit hybrid-tests/checkout/test.yaml...
node .hybrid-test/run.mjs hybrid-tests/checkout/test.yaml --net-include "api.example.com"
```

See [`SKILL.md`](skills/hybrid-test-recorder/SKILL.md) for the full workflow, spec format and flags.

## Development

```bash
npm install && npx playwright install chromium
npm test   # runs the demo app headless: one pass + NETWORK / JAVASCRIPT / TEST failure cases, secret redaction, SKILL.md sync check
```

If you change `scripts/*.mjs`, update the embedded copies at the end of `SKILL.md`. `npm run check-sync` verifies they match.

## License

MIT
