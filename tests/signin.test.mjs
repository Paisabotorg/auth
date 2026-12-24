// The whole Google sign-in, from every site and back to the page the reader came from (QA round 3, Q13).
// Google itself is replaced by a stand-in (Google blocks robots); everything on our side is the real service.
// Needs an empty scratch Postgres:  TEST_DATABASE_URL=postgres://… node --test tests/
import test from 'node:test'
import assert from 'node:assert'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { generateKeyPairSync, createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'

const DB = process.env.TEST_DATABASE_URL
if (!DB && process.env.CI) throw new Error('TEST_DATABASE_URL is not set')
const opts = { skip: DB ? false : 'TEST_DATABASE_URL is not set' }

const SITES = ['www', 'hi', 'ml', 'tel', 'ta', 'mr', 'gu', 'kn', 'bn', 'or']
const STORY = '/some-story/?a=1&b=%E0%A4%95'
let base, stop, google

if (DB) {
  const dir = mkdtempSync(join(tmpdir(), 'pb-auth-')), k = generateKeyPairSync('rsa', { modulusLength: 2048 })
  writeFileSync(join(dir, 'priv.pem'), k.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  writeFileSync(join(dir, 'pub.pem'), k.publicKey.export({ type: 'spki', format: 'pem' }))
  const port = 20000 + Math.floor(Math.random() * 20000)
  Object.assign(process.env, {
    NODE_ENV: 'test', PORT: String(port), DATABASE_URL: DB, REDIS_URL: 'redis://127.0.0.1:1',
    PB_AUTH_PRIVATE_KEY_PATH: join(dir, 'priv.pem'), PB_AUTH_PUBLIC_KEY_PATH: join(dir, 'pub.pem'),
    GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret',
  })
  base = `http://127.0.0.1:${port}`

  const db = new pg.Client(DB)
  await db.connect()
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name = 'paisabot_auth'`)
  if (!n) for (const f of ['001_auth_schema', '002_cross_lang_routing'])
    await db.query(readFileSync(new URL(`../migrations/${f}.sql`, import.meta.url), 'utf8'))

  // The stand-in for Google: gives a code for a challenge, and a token only for the matching verifier.
  const real = globalThis.fetch, codes = new Map()
  google = { fail: false, approve(url, who) { const c = 'code-' + codes.size; codes.set(c, { url, who }); return c } }
  globalThis.fetch = async (url, o) => {
    const u = String(url)
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      const b = o.body, c = codes.get(b.get('code'))
      const ok = !google.fail && c && b.get('client_secret') === 'test-secret' &&
        b.get('redirect_uri') === c.url.searchParams.get('redirect_uri') &&
        createHash('sha256').update(b.get('code_verifier')).digest('base64url') === c.url.searchParams.get('code_challenge')
      return ok ? Response.json({ access_token: c.who }) : new Response('invalid_grant', { status: 400 })
    }
    if (u.startsWith('https://www.googleapis.com/oauth2/v3/userinfo')) {
      const who = o.headers.Authorization.split(' ')[1]
      return Response.json({ sub: who, email: `${who}@example.test`, name: who, picture: null })
    }
    return real(url, o)
  }
  const { pool } = await import('../src/lib/db.js')
  await import('../src/index.js')
  for (let i = 0; i < 50; i++) { try { await real(base + '/health'); break } catch { await new Promise(r => setTimeout(r, 50)) } }
  stop = async () => { await db.end(); await pool.end(); setTimeout(() => process.exit(), 50).unref?.() }
}

let readers = 0
const run = Date.now().toString(36)
// One reader's browser: keeps cookies, does not follow redirects by itself.
function reader() {
  const jar = {}, ip = `10.0.${readers >> 8}.${++readers & 255}`
  const go = async (path, o = {}) => {
    const r = await fetch(path.startsWith('http') ? path : base + path, {
      redirect: 'manual', ...o,
      headers: { ...o.headers, 'x-forwarded-for': ip, cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') },
    })
    for (const c of r.headers.getSetCookie()) {
      const [k, v] = c.split(';')[0].split(/=(.*)/s)
      if (/expires=Thu, 01 Jan 1970/i.test(c)) delete jar[k]; else jar[k] = v
    }
    return { status: r.status, to: r.headers.get('location'), html: await r.text() }
  }
  // Sign-in page → the button on it → Google → back.
  const signIn = async (page, who) => {
    const login = await go(`/login?return=${encodeURIComponent(page)}`)
    assert.equal(login.status, 200)
    const button = /class="btn btn-google" href="([^"]+)"/.exec(login.html)[1]
    return google1(await go(button), who)
  }
  const google1 = async (r, who) => {
    const url = new URL(r.to)
    assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
    assert.equal(url.searchParams.get('redirect_uri'), 'https://auth.paisabot.com/callback/google')
    return go(`/callback/google?state=${url.searchParams.get('state')}&code=${google.approve(url, who)}`)
  }
  return { jar, go, signIn, google1 }
}
const pages = [...SITES.map(s => `https://${s}.paisabot.com${STORY}`), 'https://markets.paisabot.com/?tab=global', 'https://analyse.paisabot.com/stock/TCS']

test('Google sign-in returns the reader to the page, from every site', opts, async () => {
  for (const page of pages) {
    const r = reader(); r.jar.pb_lang = 'en'
    const back = await r.signIn(page, `${run}-a${readers}`)
    assert.equal(back.to, page)
    assert.equal(JSON.parse((await r.go('/me/check')).html).authenticated, true)
  }
})

test('from the paywall button, straight to Google and back to the story', opts, async () => {
  const php = readFileSync(new URL('../wordpress-plugin/pb-auth-gate/pb-auth-gate.php', import.meta.url), 'utf8')
  assert.match(php, /PB_AUTH_SERVICE \. '\/login\/google\?return=' \. rawurlencode\(\$here\)/)
  const r = reader(), page = `https://hi.paisabot.com${STORY}`; r.jar.pb_lang = 'hi'
  const back = await r.google1(await r.go(`/login/google?return=${encodeURIComponent(page)}`), `${run}-wall`)
  assert.equal(back.to, page)
})

test('a new reader picks a language once, then lands on the story', opts, async () => {
  const r = reader(), page = `https://ta.paisabot.com${STORY}`
  const step = await r.signIn(page, `${run}-new`)
  assert.equal(step.to, `/language?return=${encodeURIComponent(page)}`)
  assert.equal((await r.go(step.to)).status, 200)
  const done = await r.go('/language', { method: 'POST', body: new URLSearchParams({ lang: 'ta', return: page, skip: '0' }) })
  assert.equal(done.to, page)
  assert.equal((await r.go(`/login?return=${encodeURIComponent(page)}`)).to, page)
})

test('Markets and Stock analysis open without the language question', opts, async () => {
  for (const page of pages.slice(-2)) {
    assert.equal((await reader().signIn(page, `${run}-m${readers}`)).to, page)
    assert.equal((await reader().go(`/guest?return=${encodeURIComponent(page)}`)).to, page)
  }
})

test('an expired session is renewed without asking again', opts, async () => {
  const r = reader(), page = pages[1]; r.jar.pb_lang = 'hi'
  await r.signIn(page, `${run}-back`)
  delete r.jar.pb_session
  assert.equal((await r.go(`/login?return=${encodeURIComponent(page)}`)).to, page)
})

test('a sign-in that fails keeps the page, and the retry returns to it', opts, async () => {
  const page = pages[0]
  const start = async r => new URL((await r.go(`/login/google?return=${encodeURIComponent(page)}`)).to).searchParams.get('state')
  const want = e => `/login?error=${e}&return=${encodeURIComponent(page)}`
  let r = reader(); let s = await start(r)
  assert.equal((await r.go(`/callback/google?error=access_denied&state=${s}`)).to, want('access_denied'))
  r = reader(); await start(r)
  assert.equal((await r.go('/callback/google?code=x&state=lost-in-a-restart')).to, want('invalid_state'))
  r = reader(); r.jar.pb_lang = 'en'; google.fail = true
  const failed = await r.signIn(page, `${run}-f`); google.fail = false
  assert.equal(failed.to, want('signin_failed'))
  const button = /class="btn btn-google" href="([^"]+)"/.exec((await r.go(failed.to)).html)[1]
  assert.equal((await r.google1(await r.go(button), `${run}-f`)).to, page)
})

test('never sends a reader to another site', opts, async () => {
  const r = reader(); r.jar.pb_lang = 'en'
  assert.equal((await r.signIn('https://paisabot.com.evil.test/', `${run}-x`)).to, 'https://paisabot.com')
})

test('the sign-in page and the paywall say the same about guests', opts, async () => {
  const { default: config } = await import('../src/config.js')
  const page = pages[1], was = config.readingPolicy
  const r = reader(); r.jar.pb_lang = 'hi'
  await r.go(`/guest?return=${encodeURIComponent(page)}`)
  const seen = async p => {
    config.readingPolicy = p
    const me = JSON.parse((await r.go('/me/check')).html)
    const re = JSON.parse((await r.go('/refresh', { method: 'POST' })).html)
    const text = (await reader().go('/login')).html
    return [!!me.limited, !!re.limited, !!me.open, /Guests can read everything/.test(text), /same number of free stories/.test(text)]
  }
  assert.deepEqual(await seen('guests-unlimited'), [false, false, false, true, false])
  assert.deepEqual(await seen('guests-limited'), [true, true, false, false, true])
  assert.deepEqual(await seen('open'), [false, false, true, false, false])
  config.readingPolicy = was
})

if (DB) test.after(() => stop())
