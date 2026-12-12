export function getLoginFlowHtml(nonce: string, cspSource: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <title>Astrelium Sign in</title>
  <style>
    :root {
      --bg: var(--vscode-editor-background);
      --card: var(--vscode-sideBar-background);
      --text: var(--vscode-foreground);
      --muted: var(--vscode-descriptionForeground);
      --border: var(--vscode-widget-border, rgba(127,127,127,.35));
      --accent: var(--vscode-button-background);
      --accent-fg: var(--vscode-button-foreground);
      --input: var(--vscode-input-background);
      --danger: var(--vscode-errorForeground);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: var(--vscode-font-family);
      color: var(--text);
      background: var(--bg);
      display: grid;
      place-items: center;
      padding: 16px;
    }
    .card {
      width: min(380px, 100%);
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 20px 16px 14px;
    }
    .brand { text-align: center; margin-bottom: 16px; }
    .mark {
      width: 42px; height: 42px; margin: 0 auto 10px;
      display: grid; place-items: center; opacity: .9;
    }
    h1 { margin: 0 0 6px; font-size: 20px; font-weight: 500; letter-spacing: -0.02em; }
    .sub { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.4; }
    .steps { display: flex; gap: 6px; justify-content: center; margin: 14px 0 16px; }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--border); }
    .dot.on { background: var(--accent); }
    .stack { display: flex; flex-direction: column; gap: 8px; }
    button, input {
      font: inherit; color: inherit;
    }
    .btn {
      border: 1px solid var(--border);
      background: transparent;
      border-radius: 10px;
      padding: 10px 12px;
      cursor: pointer;
      text-align: left;
    }
    .btn:hover { border-color: color-mix(in srgb, var(--accent) 50%, var(--border)); }
    .btn.primary {
      background: var(--accent);
      color: var(--accent-fg);
      border-color: transparent;
      text-align: center;
      font-weight: 600;
    }
    .btn.ghost {
      border: none;
      color: var(--muted);
      text-align: center;
      background: transparent;
    }
    input {
      width: 100%;
      border: 1px solid var(--border);
      background: var(--input);
      border-radius: 10px;
      padding: 10px 12px;
      outline: none;
    }
    .err { color: var(--danger); font-size: 12px; margin-top: 8px; }
    .info { color: var(--muted); font-size: 12px; margin-top: 8px; }
    .hidden { display: none !important; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <div class="mark" aria-hidden>
        <svg width="42" height="42" viewBox="0 0 512 512" fill="none">
          <g transform="translate(256 256)" fill="currentColor">
            <rect x="-150" y="-120" width="300" height="52" rx="16" transform="rotate(-12)"/>
            <rect x="-118" y="-20" width="236" height="52" rx="16" transform="rotate(-12)"/>
            <rect x="-86" y="80" width="172" height="52" rx="16" transform="rotate(-12)"/>
          </g>
        </svg>
      </div>
      <h1>Astrelium</h1>
      <p class="sub" id="subtitle">Sign in to use Astrelium as your provider</p>
    </div>
    <div class="steps" aria-hidden>
      <span class="dot on" id="d1"></span>
      <span class="dot" id="d2"></span>
    </div>

    <div id="step-welcome" class="stack">
      <button class="btn primary" data-action="github">Continue with GitHub</button>
      <button class="btn" data-go="cloud">Google / Microsoft</button>
      <button class="btn" data-go="email">Continue with email</button>
      <button class="btn ghost" data-action="offline">Continue offline</button>
    </div>

    <div id="step-cloud" class="stack hidden">
      <button class="btn" data-action="github">GitHub</button>
      <button class="btn" data-action="google">Google</button>
      <button class="btn" data-action="microsoft">Microsoft</button>
      <button class="btn ghost" data-go="welcome">Back</button>
    </div>

    <div id="step-email" class="stack hidden">
      <div class="row">
        <button class="btn" id="tab-signin">Sign in</button>
        <button class="btn" id="tab-signup">Create</button>
      </div>
      <input id="name" class="hidden" placeholder="Name" />
      <input id="email" type="email" placeholder="Email" />
      <input id="password" type="password" placeholder="Password" />
      <button class="btn primary" data-action="email-submit">Continue</button>
      <button class="btn ghost" data-go="welcome">Back</button>
    </div>

    <div id="msg" class="info"></div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let step = 'welcome';
    let emailMode = 'signin';
    const panels = {
      welcome: document.getElementById('step-welcome'),
      cloud: document.getElementById('step-cloud'),
      email: document.getElementById('step-email')
    };
    const dots = [document.getElementById('d1'), document.getElementById('d2')];
    const subtitle = document.getElementById('subtitle');
    const msg = document.getElementById('msg');
    const nameEl = document.getElementById('name');

    function setStep(next) {
      step = next;
      Object.entries(panels).forEach(([k, el]) => el.classList.toggle('hidden', k !== next));
      const idx = next === 'welcome' ? 0 : 1;
      dots.forEach((d, i) => d.classList.toggle('on', i <= idx));
      subtitle.textContent =
        next === 'welcome' ? 'Sign in to use Astrelium as your provider' :
        next === 'cloud' ? 'Continue with GitHub, Google, or Microsoft' :
        (emailMode === 'signup' ? 'Create your Astrelium account' : 'Sign in with email');
      msg.textContent = '';
      msg.className = 'info';
    }

    function setEmailMode(mode) {
      emailMode = mode;
      nameEl.classList.toggle('hidden', mode !== 'signup');
      document.getElementById('tab-signin').style.borderColor = mode === 'signin' ? 'var(--accent)' : '';
      document.getElementById('tab-signup').style.borderColor = mode === 'signup' ? 'var(--accent)' : '';
      setStep('email');
    }

    document.getElementById('tab-signin').onclick = () => setEmailMode('signin');
    document.getElementById('tab-signup').onclick = () => setEmailMode('signup');

    document.querySelectorAll('[data-go]').forEach((btn) => {
      btn.addEventListener('click', () => setStep(btn.getAttribute('data-go')));
    });

    document.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const action = btn.getAttribute('data-action');
        msg.textContent = '';
        msg.className = 'info';
        if (action === 'offline') {
          vscode.postMessage({ type: 'auth', action: 'offline' });
        } else if (action === 'github') {
          msg.textContent = 'Opening GitHub sign-in…';
          vscode.postMessage({ type: 'auth', action: 'github' });
        } else if (action === 'google' || action === 'microsoft') {
          msg.textContent = 'Opening browser for sign-in…';
          vscode.postMessage({ type: 'auth', action });
        } else if (action === 'email-submit') {
          vscode.postMessage({
            type: 'auth',
            action: emailMode,
            email: document.getElementById('email').value,
            password: document.getElementById('password').value,
            name: nameEl.value
          });
        }
      });
    });

    window.addEventListener('message', (event) => {
      const data = event.data || {};
      if (data.type === 'authError') {
        msg.className = 'err';
        msg.textContent = data.message || 'Sign-in failed';
      }
      if (data.type === 'authInfo') {
        msg.className = 'info';
        msg.textContent = data.message || '';
      }
    });
  </script>
</body>
</html>`;
}
