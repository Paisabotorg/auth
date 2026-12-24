import config from '../config.js'

// What the page promises guests must match the paywall (PB_READING_POLICY in config.js).
const GUESTS = {
  'guests-unlimited': 'Guests can read everything. An account',
  'guests-limited':   'Guests get the same number of free stories a day as readers who are not signed in. A Google account has no limit. It also',
  'open':             'Everyone can read everything. An account',
}

// Branded sign-in chooser rendered by GET /login for truly anonymous visitors.
// Pure HTML + CSS (no script) so it needs nothing from the CSP beyond styles.

const NOTICES = {
  signin_failed: 'Google sign-in did not complete. Please try again.',
  invalid_state: 'That sign-in link expired. Please try again.',
  access_denied: 'Google sign-in was cancelled.',
  no_email:      'Your Google account did not share an email address, so we could not sign you in.',
}

export function renderLoginPage({ returnUrl = '', notice = '' } = {}) {
  const noticeText = NOTICES[notice] || ''
  const ret = encodeURIComponent(returnUrl)
  const googleHref = `/login/google?return=${ret}`
  const switchHref = `/login/google?switch=1&return=${ret}`
  const guestHref  = `/guest?return=${ret}`

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Paisabot</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&family=Source+Serif+4:ital,opsz,wght@1,8..60,400;1,8..60,700&display=swap" rel="stylesheet">
<style>
:root{
  --cream:#FFF9F4;--navy:#0F1E33;--navy-2:#1B2E45;--amber:#C4820A;--amber-3:#9E6808;--amber-soft:#FFF3DC;
  --surface:#FFFFFF;--surface-hover:#FFF3E6;--border:#E8D8C4;--border-strong:#D4BFA5;
  --fg:#0F1E33;--fg-2:#2C3E50;--fg-3:#4A6070;--fg-muted:#7A93A3;
  --font-sans:'Inter',system-ui,sans-serif;--font-serif:'Source Serif 4',Georgia,serif;
  --r-sm:6px;--r-lg:16px;--r-full:9999px;
  --s-sm:0 2px 8px rgba(15,30,51,.07);--s-lg:0 8px 32px rgba(15,30,51,.12);
}
*{box-sizing:border-box;margin:0;padding:0}
html,body{min-height:100%}
body{background:var(--cream);color:var(--fg);font-family:var(--font-sans);-webkit-font-smoothing:antialiased;
  display:flex;flex-direction:column;min-height:100vh}
.topbar{height:62px;background:var(--surface);border-bottom:1px solid var(--border);display:flex;align-items:center;padding:0 32px}
.brand{display:flex;align-items:center;gap:10px;text-decoration:none}
.brand .name{font-size:21px;font-weight:900;color:var(--navy);letter-spacing:-.04em;line-height:1}
.brand .name em{color:var(--amber);font-style:italic;font-family:var(--font-serif);font-weight:700}
.brand .sub{font-size:9px;color:var(--fg-muted);letter-spacing:.16em;text-transform:uppercase;font-weight:700;margin-top:4px}
.brand .stack{display:flex;flex-direction:column;line-height:1}
main{flex:1;display:flex;align-items:center;justify-content:center;padding:40px 20px}
.card{width:100%;max-width:420px;background:var(--surface);border:1px solid var(--border);border-radius:var(--r-lg);
  box-shadow:var(--s-lg);padding:40px 36px 32px;text-align:center}
.kicker{display:inline-flex;align-items:center;gap:8px;margin-bottom:16px;font-size:11px;font-weight:800;
  letter-spacing:.09em;text-transform:uppercase;color:var(--navy)}
.kicker .dot{width:6px;height:6px;border-radius:var(--r-full);background:var(--amber)}
h1{font-size:28px;line-height:1.15;letter-spacing:-.03em;font-weight:900;margin-bottom:10px}
h1 em{font-family:var(--font-serif);font-style:italic;font-weight:700;color:var(--amber-3)}
.deck{font-family:var(--font-serif);font-style:italic;font-size:15px;line-height:1.5;color:var(--fg-3);margin-bottom:28px}
.btn{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;height:48px;border-radius:var(--r-full);
  font-family:var(--font-sans);font-size:15px;font-weight:700;text-decoration:none;transition:all 120ms ease;cursor:pointer}
.btn-google{background:var(--navy);color:#fff;box-shadow:var(--s-sm)}
.btn-google:hover{background:var(--navy-2)}
.btn-google .gmark{width:20px;height:20px;background:#fff;border-radius:var(--r-full);display:flex;align-items:center;justify-content:center}
.btn-guest{background:transparent;color:var(--fg-2);border:1.5px solid var(--border-strong);margin-top:12px}
.btn-guest:hover{background:var(--surface-hover);border-color:var(--amber);color:var(--navy)}
.divider{display:flex;align-items:center;gap:12px;margin:22px 0;color:var(--fg-muted);font-size:11px;font-weight:700;
  letter-spacing:.08em;text-transform:uppercase}
.divider::before,.divider::after{content:'';flex:1;height:1px;background:var(--border)}
.fine{margin-top:24px;font-size:12px;line-height:1.55;color:var(--fg-muted)}
.fine a{color:var(--amber-3);font-weight:600;text-decoration:none}
.fine a:hover{text-decoration:underline}
.switch{display:block;margin-top:14px;font-size:12px;color:var(--fg-muted)}
.switch a{color:var(--fg-3);font-weight:600;text-decoration:none}
.switch a:hover{color:var(--navy);text-decoration:underline}
footer{padding:18px;text-align:center;font-size:11px;color:var(--fg-muted)}
</style>
</head>
<body>

<header class="topbar">
  <a class="brand" href="https://paisabot.com">
    <svg viewBox="0 0 40 40" width="36" height="36" fill="none" aria-hidden="true">
      <rect width="40" height="40" rx="9" fill="#1B2E45"/>
      <rect x="7"  y="22" width="5" height="12" rx="2" fill="#C4820A"/>
      <rect x="14" y="15" width="5" height="19" rx="2" fill="#C4820A" opacity=".75"/>
      <rect x="21" y="9"  width="5" height="25" rx="2" fill="#C4820A" opacity=".5"/>
      <rect x="28" y="5"  width="5" height="29" rx="2" fill="#C4820A" opacity=".3"/>
      <path d="M9.5 19 L17 12 L24 8 L31.5 4.5" stroke="white" stroke-width="1.5" stroke-linecap="round" opacity=".35"/>
    </svg>
    <span class="stack">
      <span class="name">Paisa<em>bot</em></span>
      <span class="sub">Economic Intelligence</span>
    </span>
  </a>
</header>

<main>
  <div class="card">
    <span class="kicker"><span class="dot"></span><span>Members &amp; guests welcome</span></span>
    ${noticeText ? `<p role="alert" style="margin:0 0 14px;padding:10px 12px;border-radius:8px;background:#FDECEA;color:#8A1C12;font-size:14px">${noticeText}</p>` : ''}
    <h1>Your markets, <em>your briefing.</em></h1>
    <p class="deck">Sign in once and stay signed in across every Paisabot property — news, markets and stock analysis.</p>

    <a class="btn btn-google" href="${googleHref}">
      <span class="gmark">
        <svg width="12" height="12" viewBox="0 0 18 18" aria-hidden="true"><path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92a8.78 8.78 0 0 0 2.68-6.62z"/><path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.32A9 9 0 0 0 9 18z"/><path fill="#FBBC05" d="M3.97 10.72a5.41 5.41 0 0 1 0-3.44V4.96H.96a9 9 0 0 0 0 8.08l3.01-2.32z"/><path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.59A9 9 0 0 0 .96 4.96l3.01 2.32C4.68 5.16 6.66 3.58 9 3.58z"/></svg>
      </span>
      Continue with Google
    </a>

    <div class="divider">or</div>

    <a class="btn btn-guest" href="${guestHref}">Continue as guest</a>

    <span class="switch">Different account? <a href="${switchHref}">Sign in with another Google account</a></span>

    <p class="fine">${GUESTS[config.readingPolicy]} keeps your language and watchlists in sync across devices. By continuing you accept our <a href="https://paisabot.com/terms">Terms</a> and <a href="https://paisabot.com/privacy">Privacy&nbsp;Policy</a>.</p>
  </div>
</main>

<footer>© Paisabot · Economic Intelligence</footer>
</body>
</html>`
}
