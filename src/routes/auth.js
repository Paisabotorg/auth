import { Router }     from 'express'
import { randomBytes } from 'crypto'
import config, { isSafeReturn, isLanguageSite, LANG_SUBDOMAIN } from '../config.js'
import { generatePkce, getAuthUrl, exchangeCode, getUserInfo } from '../lib/google.js'
import { signSessionToken, verifySessionToken, hashToken } from '../lib/jwt.js'
import { renderLoginPage } from './loginPage.js'
import { query } from '../lib/db.js'
import { checkRateLimit } from '../lib/redis.js'
import { sendAlert } from '../lib/alerts.js'

const router = Router()

// In-memory state store: state → { return, verifier, expires }
// Short TTL (10 min) so it never grows large even under load.
const stateStore = new Map()
setInterval(() => {
  const now = Date.now()
  for (const [k, v] of stateStore) {
    if (v.expires < now) stateStore.delete(k)
  }
}, 60_000)

const SESSION_COOKIE_OPTS = {
  httpOnly: true,
  secure:   config.cookie.secure,
  sameSite: 'lax',
  domain:   config.cookie.domain,
  path:     '/',
}

const LANG_COOKIE_OPTS = {
  // NOT httpOnly — PHP + JS need to read this
  secure:   config.cookie.secure,
  sameSite: 'lax',
  domain:   config.cookie.domain,
  path:     '/',
}

function setSessionCookies(res, sessionToken, refreshToken, lang) {
  res.cookie('pb_session', sessionToken, {
    ...SESSION_COOKIE_OPTS,
    maxAge: config.jwt.sessionTtlSeconds * 1000,
  })
  if (refreshToken) {
    res.cookie('pb_refresh', refreshToken, {
      ...SESSION_COOKIE_OPTS,
      maxAge: config.jwt.refreshTtlDays * 24 * 60 * 60 * 1000,
    })
  }
  if (lang) {
    res.cookie('pb_lang', lang, {
      ...LANG_COOKIE_OPTS,
      maxAge: config.jwt.refreshTtlDays * 24 * 60 * 60 * 1000,
    })
  }
}

// The page the reader came from, kept for the ten minutes a Google sign-in may
// take. The state store is lost when the service restarts and a cancelled
// sign-in comes back without a page; the reader must still get back to theirs.
const RETURN_COOKIE_OPTS = { httpOnly: true, secure: config.cookie.secure, sameSite: 'lax', path: '/' }

function retryUrl(error, returnUrl) {
  const back = isSafeReturn(returnUrl) ? `&return=${encodeURIComponent(returnUrl)}` : ''
  return `/login?error=${encodeURIComponent(error)}${back}`
}

function clearAllCookies(res) {
  for (const name of ['pb_session', 'pb_refresh', 'pb_lang']) {
    res.clearCookie(name, { domain: config.cookie.domain, path: '/' })
  }
}

async function createSession(userId, ua, ip, ttlDays) {
  const raw   = randomBytes(48).toString('base64url')
  const hash  = hashToken(raw)
  const expires = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000)
  await query(
    `INSERT INTO sessions (user_id, refresh_token_hash, user_agent, ip, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, hash, ua?.slice(0, 255), ip, expires]
  )
  return raw
}

// Session JWT for any role. Guests carry no profile fields.
export function tokenFor(user) {
  return user.role === 'guest'
    ? signSessionToken({ sub: user.id, role: 'guest', lang: user.lang })
    : buildSessionToken(user)
}

const VALID_LANGS = new Set(Object.keys(LANG_SUBDOMAIN))

// The device already told us its language (pb_lang cookie, set the first time
// any account on this device picked one, kept a year). Adopt it for an account
// that has none instead of showing the picker again: before 15 Dec every new
// guest (and every Google sign-in on a new account) was sent back through the
// language page even though the reader had already chosen.
export async function adoptDeviceLang(req, user) {
  if (user.lang) return user.lang
  const lang = req.cookies?.pb_lang
  if (!lang || !VALID_LANGS.has(lang)) return null
  await query('UPDATE users SET lang = $1 WHERE id = $2', [lang, user.id])
  user.lang = lang
  return lang
}

// Where to send a signed-in reader: the language picker only if neither the
// account nor the device has a language yet, and only on the way to a news
// edition. Markets and Stock analysis have one language, so they open at once.
function nextStep(returnUrl, user) {
  if (!user.lang && isLanguageSite(returnUrl)) return `/language?return=${encodeURIComponent(returnUrl)}`
  return returnUrl
}

function buildSessionToken(user) {
  return signSessionToken({
    sub:                user.id,
    email:              user.email,
    name:               user.name,
    picture:            user.picture_url,
    lang:               user.lang,
    role:               user.role,
    cross_lang_routing: user.cross_lang_routing || 'ask',
  })
}

// ── Refresh-token redemption (shared by POST /refresh and GET /login) ─────────
// Rotates a valid pb_refresh into a fresh session + refresh pair and sets the
// cookies. Returns the full user row, or null when the token is missing,
// unknown, expired, or revoked (reuse detection revokes the whole chain).

export async function redeemRefreshToken(req, res) {
  const raw = req.cookies?.pb_refresh
  if (!raw) return null

  const hash = hashToken(raw)
  const ip = req.ip
  const ua = req.headers['user-agent']

  const { rows } = await query(
    `SELECT s.id, s.user_id, s.rotated_from, s.revoked_at, s.expires_at,
            u.email, u.name, u.picture_url, u.lang, u.role, u.cross_lang_routing
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.refresh_token_hash = $1`,
    [hash]
  )

  if (!rows.length) {
    clearAllCookies(res)
    return null
  }
  const session = rows[0]

  // Two callers on one page (the header's profile check and the article gate,
  // or two open tabs) can both present the same refresh token when the 1-hour
  // session lapses. The first rotates it; the second used to look like token
  // theft and signed the reader out everywhere. A token rotated (not logged
  // out) in the last 60 seconds is a benign race: rotate again.
  let benignRace = false
  if (session.revoked_at && Date.now() - new Date(session.revoked_at).getTime() < 60_000) {
    const { rows: kids } = await query(
      'SELECT 1 FROM sessions WHERE rotated_from = $1 AND revoked_at IS NULL LIMIT 1',
      [session.id]
    )
    benignRace = kids.length > 0
  }

  if (session.revoked_at && !benignRace) {
    const { rowCount } = await query(
      'UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
      [session.user_id]
    )
    console.warn(`[auth] refresh token reuse detected for user ${session.user_id} from ${ip}`)
    sendAlert(
      `⚠️ *Refresh token reuse detected*\n` +
      `User: \`${session.user_id}\`\n` +
      `IP: \`${ip}\`\n` +
      `Email: ${session.email || 'guest'}\n` +
      `Revoked ${rowCount} active session(s) for this user.`,
      { dedupeKey: `reuse:${session.user_id}`, dedupeTtl: 600 }
    )
    clearAllCookies(res)
    return null
  }

  if (new Date(session.expires_at) < new Date()) {
    clearAllCookies(res)
    return null
  }

  // Rotate: revoke old token, issue new one
  const newRaw  = randomBytes(48).toString('base64url')
  const newHash = hashToken(newRaw)
  const ttlDays = session.role === 'guest' ? config.jwt.guestRefreshTtlDays : config.jwt.refreshTtlDays
  const expires = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000)

  if (!benignRace) await query(`UPDATE sessions SET revoked_at = NOW() WHERE id = $1`, [session.id])
  await query(
    `INSERT INTO sessions (user_id, refresh_token_hash, user_agent, ip, expires_at, rotated_from)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [session.user_id, newHash, ua?.slice(0, 255), ip, expires, session.id]
  )

  const fullUser = {
    id: session.user_id, email: session.email, name: session.name,
    picture_url: session.picture_url, lang: session.lang, role: session.role,
    cross_lang_routing: session.cross_lang_routing,
  }
  await adoptDeviceLang(req, fullUser)
  setSessionCookies(res, tokenFor(fullUser), newRaw, fullUser.lang)
  return fullUser
}

// ── GET /login ────────────────────────────────────────────────────────────────
// 1. Valid pb_session?               → straight back (nothing to do)
// 2. Valid pb_refresh?               → silent re-auth, straight back
// 3. Otherwise                       → branded sign-in page (Google / guest)
// Google itself is only involved via /login/google — never automatically.

router.get('/login', async (req, res, next) => {
  try {
    const ip = req.ip
    // Page render (not a sensitive action). Its own generous key so an SPA that
    // bounces here on 401 a few times per load can't lock the user out of the
    // sign-in page. Sensitive steps (google-init, callback) keep tighter keys.
    const ok = await checkRateLimit(`rl:login-page:${ip}`, 200, 300)
    if (!ok) return res.status(429).json({ error: 'Too many requests' })

    res.set('Cache-Control', 'private, no-store')
    const returnUrl = isSafeReturn(req.query.return) ? req.query.return : config.defaultRedirect

    // 1. Already signed in (e.g. stale link to /login, or a site that lost a
    //    race with cookie propagation) — never re-prompt.
    const notice = typeof req.query.error === 'string' ? req.query.error : ''
    // ?prompt=1 = the reader clicked "Sign in": a guest must then see the
    // chooser (to reach Google). Without it (a site's auth gate sending an
    // expired visitor here), guests are renewed silently like members — before
    // 6 Dec a returning guest had to click "Continue as guest" every hour.
    const wantsChooser = req.query.prompt === '1' || !!notice
    const keep = u => u && (u.role !== 'guest' || !wantsChooser)

    const existing = notice ? null : verifySessionToken(req.cookies?.pb_session)
    if (keep(existing)) {
      if (!existing.lang && req.cookies?.pb_lang) {
        // Session predates the device's language choice: refresh it so the
        // new JWT carries the language, then carry on.
        const user = await redeemRefreshToken(req, res)
        if (user) return res.redirect(nextStep(returnUrl, user))
      }
      return res.redirect(nextStep(returnUrl, { lang: existing.lang || req.cookies?.pb_lang }))
    }

    // 2. Known device — silent re-auth from the refresh token. This is what
    //    keeps one login working across every *.paisabot.com property even
    //    though the session JWT itself is short-lived.
    if (!existing && !notice) {
      const user = await redeemRefreshToken(req, res)
      if (keep(user)) return res.redirect(nextStep(returnUrl, user))
    }

    // 3. Anonymous or guest — offer the choice (Google or guest).
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.send(renderLoginPage({ returnUrl, notice }))
  } catch (err) {
    next(err)
  }
})

// ── GET /login/google ─────────────────────────────────────────────────────────
// Kicks off the Google OAuth dance. ?switch=1 forces the account chooser
// (linked from the sign-in page as "use another account").

router.get('/login/google', async (req, res) => {
  const ip = req.ip
  const ok = await checkRateLimit(`rl:login-google:${ip}`, 30, 300)
  if (!ok) return res.status(429).json({ error: 'Too many requests' })

  const returnUrl = isSafeReturn(req.query.return) ? req.query.return : config.defaultRedirect

  // A signed-in member who lands here (stale "Sign in" link on a cached page,
  // or a site that could not see the session) goes straight back.
  if (req.query.switch !== '1') {
    const existing = verifySessionToken(req.cookies?.pb_session)
    if (existing && existing.role !== 'guest') return res.redirect(nextStep(returnUrl, { lang: existing.lang || req.cookies?.pb_lang }))
  }

  const { verifier, challenge } = generatePkce()
  const state = randomBytes(16).toString('hex')
  stateStore.set(state, { return: returnUrl, verifier, expires: Date.now() + 10 * 60 * 1000 })

  res.cookie('pb_return', returnUrl, { ...RETURN_COOKIE_OPTS, maxAge: 10 * 60 * 1000 })
  res.redirect(getAuthUrl(state, challenge, { selectAccount: req.query.switch === '1' }))
})

// ── GET /callback/google ──────────────────────────────────────────────────────

router.get('/callback/google', async (req, res, next) => {
  let returnUrl = req.cookies?.pb_return
  try {
    const { code, state, error } = req.query
    const ip = req.ip
    const ua = req.headers['user-agent']

    const ok = await checkRateLimit(`rl:callback:${ip}`, 20, 300)
    if (!ok) return res.status(429).json({ error: 'Too many requests' })

    if (error) return res.redirect(retryUrl(error === 'access_denied' ? 'access_denied' : 'signin_failed', returnUrl))
    if (!code || !state) return res.status(400).json({ error: 'Missing code or state' })

    const stateData = stateStore.get(state)
    if (!stateData) return res.redirect(retryUrl('invalid_state', returnUrl))
    stateStore.delete(state)

    returnUrl = isSafeReturn(stateData.return) ? stateData.return : config.defaultRedirect

    const tokens  = await exchangeCode(code, stateData.verifier)
    const profile = await getUserInfo(tokens.access_token)
    if (!profile.email) return res.redirect(retryUrl('no_email', returnUrl))

    // Upsert user: find by Google sub (most common path) then by email, else create.
    let userId
    const { rows: byIdentity } = await query(
      `SELECT user_id FROM oauth_identities WHERE provider = 'google' AND provider_sub = $1`,
      [profile.sub]
    )
    if (byIdentity.length) {
      userId = byIdentity[0].user_id
      await query(
        `UPDATE users SET name = $1, picture_url = $2, last_login_at = NOW() WHERE id = $3`,
        [profile.name, profile.picture, userId]
      )
    } else {
      // New Google login — upsert user row by email (Google accounts with same email)
      const { rows: [u] } = await query(
        `INSERT INTO users (email, name, picture_url, last_login_at)
           VALUES ($1, $2, $3, NOW())
         ON CONFLICT (email) DO UPDATE
           SET name = EXCLUDED.name, picture_url = EXCLUDED.picture_url,
               last_login_at = NOW()
         RETURNING id`,
        [profile.email, profile.name, profile.picture]
      )
      userId = u.id
      await query(
        `INSERT INTO oauth_identities (user_id, provider, provider_sub) VALUES ($1, 'google', $2)
         ON CONFLICT DO NOTHING`,
        [userId, profile.sub]
      )
    }

    const { rows: [fullUser] } = await query(
      'SELECT id, email, name, picture_url, lang, role, cross_lang_routing FROM users WHERE id = $1',
      [userId]
    )

    await adoptDeviceLang(req, fullUser)

    // Upgrading from guest on this device: retire the guest session.
    if (req.cookies?.pb_refresh) {
      await query(
        'UPDATE sessions SET revoked_at = NOW() WHERE refresh_token_hash = $1 AND revoked_at IS NULL',
        [hashToken(req.cookies.pb_refresh)]
      )
    }

    const refreshToken = await createSession(userId, ua, ip, config.jwt.refreshTtlDays)
    setSessionCookies(res, buildSessionToken(fullUser), refreshToken, fullUser.lang)

    res.clearCookie('pb_return', RETURN_COOKIE_OPTS)
    res.redirect(nextStep(returnUrl, fullUser))
  } catch (err) {
    // Log the real cause, show the visitor a retry instead of a bare 500.
    console.error('[callback/google] sign-in failed:', err?.message || err)
    res.redirect(retryUrl('signin_failed', returnUrl))
  }
})

// ── POST /refresh ─────────────────────────────────────────────────────────────
// Silent re-auth for known devices (called by the WP gate JS on page load).

router.post('/refresh', async (req, res, next) => {
  try {
    if (!req.cookies?.pb_refresh) return res.status(401).json({ error: 'No refresh token' })

    const ip = req.ip
    const ok = await checkRateLimit(`rl:refresh:${ip}`, 30, 300)
    if (!ok) return res.status(429).json({ error: 'Too many requests' })

    const user = await redeemRefreshToken(req, res)
    if (!user) return res.status(401).json({ error: 'Invalid session' })
    res.json({ ok: true, limited: user.role === 'guest' && config.readingPolicy === 'guests-limited' })
  } catch (err) {
    next(err)
  }
})

// ── GET/POST /guest ─────────────────────────────────────────────────────────
// Mints a guest pb_session (full read access, no durable identity).
// Guest users get a short refresh token (7 days) so device recognition works.
// Bound to GET as well as POST because the gate's "Continue as guest" is a
// navigation link (like /login) — a GET that redirects through onboarding.

async function handleGuest(req, res, next) {
  try {
    const ip = req.ip
    const ok = await checkRateLimit(`rl:guest:${ip}`, 10, 300)
    if (!ok) return res.status(429).json({ error: 'Too many requests' })

    const returnUrl = isSafeReturn(req.query.return) ? req.query.return : config.defaultRedirect

    // Already signed in on this device (as a guest or a member)? Reuse it.
    // Before 15 Dec every click minted a brand-new guest with no language,
    // which sent the reader through the language picker again — the
    // sign-in → language → sign-in loop.
    const existing = verifySessionToken(req.cookies?.pb_session)
    if (existing) return res.redirect(nextStep(returnUrl, { lang: existing.lang || req.cookies?.pb_lang }))
    const renewed = await redeemRefreshToken(req, res)
    if (renewed) return res.redirect(nextStep(returnUrl, renewed))

    // Guests have no real identity. Give them a unique, non-routable synthetic
    // email so the NOT NULL + UNIQUE constraint on users.email is satisfied
    // without a schema change. The .invalid TLD is reserved (RFC 2606).
    const guestEmail = `guest-${randomBytes(16).toString('hex')}@guest.paisabot.invalid`
    const { rows: [user] } = await query(
      `INSERT INTO users (email, role) VALUES ($1, 'guest') RETURNING id, role, lang`,
      [guestEmail]
    )
    await adoptDeviceLang(req, user)

    const ua = req.headers['user-agent']
    const refreshToken = await createSession(user.id, ua, ip, config.jwt.guestRefreshTtlDays)
    setSessionCookies(res, tokenFor(user), refreshToken, user.lang)

    res.redirect(nextStep(returnUrl, user))
  } catch (err) {
    next(err)
  }
}

router.get('/guest', handleGuest)
router.post('/guest', handleGuest)

// ── GET/POST /logout ──────────────────────────────────────────────────────────

router.all('/logout', async (req, res, next) => {
  try {
    const raw = req.cookies?.pb_refresh
    if (raw) {
      const hash = hashToken(raw)
      await query(
        'UPDATE sessions SET revoked_at = NOW() WHERE refresh_token_hash = $1 AND revoked_at IS NULL',
        [hash]
      )
    }
    clearAllCookies(res)
    const returnUrl = isSafeReturn(req.query.return) ? req.query.return : config.defaultRedirect
    res.redirect(returnUrl)
  } catch (err) {
    next(err)
  }
})

export default router
