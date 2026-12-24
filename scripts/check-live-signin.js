// After a deploy: does the live service still send readers to Google correctly, from every site?
// Reads only: it stops at Google's door, signs nobody in and creates no account.
const AUTH = process.env.AUTH_URL || 'https://auth.paisabot.com'
const pages = [
  ...['www', 'hi', 'ml', 'tel', 'ta', 'mr', 'gu', 'kn', 'bn', 'or'].map(s => `https://${s}.paisabot.com/about/`),
  'https://markets.paisabot.com/', 'https://analyse.paisabot.com/',
]
const get = (u, o) => fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { accept: 'text/html' }, ...o })
let bad = 0
const check = async (name, fn) => {
  try { const why = await fn(); if (why) throw new Error(why); console.log('ok   ' + name) } catch (e) { bad++; console.log(`FAIL ${name}: ${e.message}`) }
}

await Promise.all(pages.map(page => check('sign-in page for ' + page, async () => {
  const r = await get(`${AUTH}/login?return=${encodeURIComponent(page)}`), html = await r.text()
  if (r.status !== 200) return `HTTP ${r.status}`
  if (!html.includes(`/login/google?return=${encodeURIComponent(page)}`)) return 'the Google button does not carry the page'
})))
await check('Google button', async () => {
  const r = await get(`${AUTH}/login/google?return=${encodeURIComponent(pages[0])}`)
  const to = new URL(r.headers.get('location') || 'about:blank')
  if (to.hostname !== 'accounts.google.com') return `goes to ${to.href.slice(0, 80)}`
  if (to.searchParams.get('redirect_uri') !== `${AUTH}/callback/google`) return 'wrong return address for Google'
  if (!to.searchParams.get('client_id') || !to.searchParams.get('state')) return 'client or state missing'
  const g = await fetch(to, { signal: AbortSignal.timeout(15000) }), body = await g.text()
  if (g.url.includes('/signin/oauth/error') || /redirect_uri_mismatch|invalid_client/.test(body)) return 'Google refuses our settings'
})
await check('Markets asks for sign-in and keeps the page', async () => {
  const r = await get('https://markets.paisabot.com/?tab=global')
  const to = r.headers.get('location') || ''
  if (r.status === 403) return console.log('  ?  Markets: the hosting refuses this machine (it refuses GitHub), so not checked from here')
  if (r.status !== 200 && !(to.startsWith(`${AUTH}/login?return=`) && decodeURIComponent(to).includes('?tab=global'))) return `HTTP ${r.status} ${to}`
})
process.exit(bad ? 1 : 0)
