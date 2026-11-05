// Plain HTML with inline CSS: no JavaScript, no tracking, no external requests (see the CSP in index.ts).
// The copy is neutral by construction: it describes the product and makes no claim about anyone.
export const HOLDING_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>democracy.watch</title>
<meta name="description" content="What members of Congress say, how they vote, and who funds them, side by side. Rebuilding; back in 2027.">
<style>
  :root { --bg: #fbfaf7; --fg: #1d1d1b; --muted: #5f5e58; --rule: #d9d6cc; }
  @media (prefers-color-scheme: dark) { :root { --bg: #141412; --fg: #ecebe6; --muted: #a3a29b; --rule: #3a3934; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg);
         font: 18px/1.6 Georgia, "Times New Roman", serif; }
  main { max-width: 36rem; margin: 0 auto; padding: 18vh 16px 4rem; }
  .mark { font: 600 0.95rem/1 ui-sans-serif, system-ui, sans-serif; letter-spacing: 0.02em; color: var(--muted); }
  h1 { font-size: clamp(1.6rem, 5vw, 2.2rem); line-height: 1.2; margin: 1rem 0 1.25rem; font-weight: 600; }
  p { margin: 0 0 1rem; }
  .muted { color: var(--muted); }
  hr { border: 0; border-top: 1px solid var(--rule); margin: 2rem 0 1rem; }
  a { color: inherit; }
</style>
</head>
<body>
<main>
  <div class="mark">democracy.watch</div>
  <h1>What they said, how they voted, and who funds them: side by side.</h1>
  <p>We're rebuilding. When the site returns, it will show every member of Congress, and the people
  running against them, the same way: their public statements, their recorded votes and their campaign
  funding, from official sources, with links to every original.</p>
  <p class="muted">Back in 2027.</p>
  <hr>
  <p class="muted">Questions or press: <a href="mailto:hello@democracy.watch">hello@democracy.watch</a></p>
</main>
</body>
</html>`;
