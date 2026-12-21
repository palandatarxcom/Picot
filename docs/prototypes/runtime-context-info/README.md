# Picot runtime / context / Info prototype

Open `index.html` directly. It is self-contained: no external assets, requests, APIs, daemon commands, or clipboard access. It demonstrates the three existing entry points only, not a new dashboard or working product feature.

## Review path

- Switch among **Settings → Daemon**, **Chat → Context**, and **Info → History**. Tabs support Left/Right, Home, and End.
- Settings states: selected runtime, no agents (zero), and daemon unavailable. Select either runtime to compare its sample session totals.
- Context states: available, known zero, partial sources, and unavailable. The `Compact` button remains visible; it only reports a local preview message.
- Info states: loaded, partial, refreshing, failed, missing session path, and no session. Expand a branch or try Stop, Restart, Refresh, and Copy. These controls do not perform product actions.

## Sample data and display boundaries

All names, paths, IDs, counts, costs, and context-category values are **fabricated**.

- Settings and Info show **session cumulative cost** and **session cumulative tokens**. They describe the sample session's recorded usage, not live process totals. Cost is an estimate.
- Context's first bar shows a **Pi current-context estimate** against the model's nominal context-window size. It is not a provider-measured occupancy or an API bill.
- The second bar shows illustrative, mutually exclusive estimates for classified text only: system/developer prompt, tool definitions, and session messages/tool results. Its percentages are only within that classified-text subtotal, not percentages of the full context estimate. Tool schemas and tool results are separate categories.
- Images/non-text blocks and provider-added or transformed content have no numeric segment. Missing and unknown sources stay labeled as such, not zero or a guessed share. This follows the source/provenance classification idea from [session-observer](https://github.com/radekwojpl2/session-observer/tree/2dea8bb5916687f0aebbe38b83a8c70c321a19b4/server/lib/agents/pi); no recorder or production data is used.

The prototype does not establish a production data contract or modify product code.

## Visual references and open decisions

The existing night-theme layout follows `public/index.html`, `public/settings/daemon-runtimes.js`, `public/ui/context-viz.js`, and `public/info-panel.js` / `public/info-panel.css`. The three review tabs and preview-state selector are prototype-only.

Before implementation, confirm: (1) which authorized source and completeness rules provide session cumulative totals for live and historical sessions; (2) whether any text-category estimates are appropriate in product UI, given that they are not provider token receipts; and (3) exact unavailable-state copy and host sizing. The narrow layout is a review adaptation, not a change to Picot's minimum window or side-panel contract.

## Browser check

Rendered with local headless Google Chrome 159.0.8154.113 by opening the file URL; no app or local web server was started. CSSOM exposed 184 inline rules, and computed styles showed the Context popover rendered as a 370px absolute panel at desktop width. Checked all three entry points and their state/interaction paths at 1280×900 and 320×760; no horizontal overflow, the Compact control stayed visible, and Chrome reported no runtime exceptions. Desktop and narrow screenshots were reviewed from `/tmp/runtime-context-info-screenshots/` (temporary, not tracked).
