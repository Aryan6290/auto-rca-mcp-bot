function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderJoinPage(domain: string, message?: string, mcpCommand?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Join auto-rca MCP Toolbox</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 640px; margin: 48px auto; padding: 0 20px; color: #111; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 24px; background: #fafafa; }
    label { display: block; font-weight: 600; margin-top: 14px; }
    input { width: 100%; box-sizing: border-box; padding: 10px; margin-top: 6px; border: 1px solid #bbb; border-radius: 6px; }
    button { margin-top: 18px; padding: 10px 18px; background: #111; color: #fff; border: 0; border-radius: 6px; cursor: pointer; }
    pre { background: #111; color: #e5e5e5; padding: 12px; border-radius: 6px; overflow-x: auto; white-space: pre-wrap; word-break: break-all; }
    .msg { margin-top: 16px; padding: 10px 12px; border-radius: 6px; background: #eef6ff; border: 1px solid #bdd8ff; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Join auto-rca</h1>
    <p>Enter your <strong>@${escapeHtml(domain)}</strong> email and the invite code to get a personal read-only MCP key.</p>
    <form method="POST" action="/join">
      <label for="email">Work Email</label>
      <input id="email" name="email" type="email" required placeholder="you@${escapeHtml(domain)}" />
      <label for="inviteCode">Invite Code</label>
      <input id="inviteCode" name="inviteCode" type="password" required />
      <button type="submit">Generate Setup Command</button>
    </form>
    ${message ? `<div class="msg">${escapeHtml(message)}</div>` : ''}
    ${mcpCommand ? `<h3>Paste this one line into Terminal:</h3><pre>${escapeHtml(mcpCommand)}</pre>` : ''}
  </div>
</body>
</html>`;
}
