# Probility

Read [README.md](README.md) for setup and checks, and [docs/DESIGN.md](docs/DESIGN.md) for what is built, what is not and why. Paths here are relative to this repository. The workspace rules in `../../../AGENTS.md` apply.

Probability rules belong in `src/domain` and stay free of network and React imports. Derive reads belong in `src/lib/derive.ts` and run on the server only. Components display results.

Never show a chart for data that was not read: a failed or too-sparse read is an error on the page. Say how much of a shape comes from real two-sided quotes. Implied probabilities are not forecasts and are not presented as such.

No order is signed or sent by this code. Step 2 (orders) needs its own approved design first.

After `npm ci`, read the applicable Next guides in `node_modules/next/dist/docs/` before changing framework code. For code changes run `npm run check` and load the page in a browser.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
