import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { withFamily, withSystem } from '../db/context.ts'
import * as s from '../db/schema.ts'
import { ADMIN_EMAIL, Client, adminWithFamily, createHarness, invitedFamily, type Harness } from './harness.ts'

let h: Harness
beforeAll(async () => {
  h = await createHarness()
})
afterAll(async () => {
  await h.close()
})

describe('health', () => {
  it('reports ok', async () => {
    const r = await new Client(h).req('GET', '/api/v1/health')
    expect(r).toMatchObject({ status: 200, body: { status: 'ok' } })
  })
})

describe('sign-up is invite-only', () => {
  it('rejects an email with no invitation', async () => {
    const r = await new Client(h).signUp('stranger@example.com')
    expect(r.status).toBeGreaterThanOrEqual(400)
  })

  it('accepts an instance admin email, who can create a family', async () => {
    const { admin, familyId } = await adminWithFamily(h, 'First Family')
    const me = await admin.req('GET', '/api/v1/me')
    expect(me.body.user).toMatchObject({ email: ADMIN_EMAIL, isAdmin: true })
    expect(me.body.families).toEqual([{ id: familyId, name: 'First Family', role: 'owner' }])
  })

  it('a non-admin without an invite cannot create a family', async () => {
    const admin = new Client(h)
    await admin.signIn(ADMIN_EMAIL)
    await admin.req('POST', '/api/v1/admin/family-invites', { email: 'carol@example.com' })
    const carol = new Client(h)
    expect((await carol.signUp('carol@example.com')).status).toBe(200)
    const r = await carol.req('POST', '/api/v1/families', { name: 'Sneaky' })
    expect(r.status).toBe(403)
  })
})

describe('families are isolated', () => {
  let a: Client, famA: string, b: Client, famB: string

  beforeAll(async () => {
    a = new Client(h)
    await a.signIn(ADMIN_EMAIL)
    famA = (await a.req('POST', '/api/v1/families', { name: 'Family A' })).body.id
    ;({ client: b, familyId: famB } = await invitedFamily(h, a, 'bob@example.com', 'Family B'))
    await a.req('POST', `/api/v1/families/${famA}/videos`, { url: 'https://youtu.be/aaaaaaaaaaa' })
    await b.req('POST', `/api/v1/families/${famB}/videos`, { url: 'https://youtu.be/bbbbbbbbbbb' })
  })

  it('a new family starts empty', async () => {
    const { client, familyId } = await invitedFamily(h, a, 'dana@example.com', 'Family D')
    const vids = await client.req('GET', `/api/v1/families/${familyId}/videos`)
    expect(vids.body).toEqual([])
    const cats = await client.req('GET', `/api/v1/families/${familyId}/categories`)
    expect(cats.body).toEqual([])
  })

  it('the inviting admin is not a member of the invited family', async () => {
    const r = await a.req('GET', `/api/v1/families/${famB}/videos`)
    expect(r.status).toBe(403)
  })

  it("the API refuses another family's data", async () => {
    expect((await b.req('GET', `/api/v1/families/${famA}/videos`)).status).toBe(403)
    expect((await b.req('POST', `/api/v1/families/${famA}/videos`, { url: 'ccccccccccc' })).status).toBe(403)
    const own = await b.req('GET', `/api/v1/families/${famB}/videos`)
    expect(own.body.map((v: { youtubeId: string }) => v.youtubeId)).toEqual(['bbbbbbbbbbb'])
  })

  it('the database itself hides other families (row-level security), even without a WHERE clause', async () => {
    const seenFromA = await withFamily(h.db.db, famA, (tx) => tx.select({ y: s.video.youtubeId }).from(s.video))
    expect(seenFromA.map((r) => r.y)).toEqual(['aaaaaaaaaaa'])
    // no family context at all: nothing is visible
    const unscoped = await h.db.db.select({ y: s.video.youtubeId }).from(s.video)
    expect(unscoped).toEqual([])
  })

  it('the database refuses to write a row into another family', async () => {
    await expect(
      withFamily(h.db.db, famA, (tx) =>
        tx.insert(s.category).values({ id: 'cat_evil', familyId: famB, name: 'x', emoji: '🙂' }),
      ),
    ).rejects.toThrow()
  })

  it('a device paired in one family cannot read another family', async () => {
    const p = await b.req('POST', `/api/v1/families/${famB}/profiles`, { name: 'Kid B' })
    const pair = await b.req('POST', `/api/v1/families/${famB}/devices`, { kidProfileId: p.body.id, name: 'Tablet' })
    const feed = await new Client(h).req('GET', '/api/v1/feed', undefined, { authorization: `Device ${pair.body.deviceKey}` })
    expect(feed.body.videos.map((v: { youtubeId: string }) => v.youtubeId)).toEqual(['bbbbbbbbbbb'])
    const pinCheck = await new Client(h).req('POST', `/api/v1/families/${famA}/pin/verify`, { pin: '1234' }, {
      authorization: `Device ${pair.body.deviceKey}`,
    })
    expect(pinCheck.status).toBe(404)
  })

  it('instance admin sees family names and sizes, never their content', async () => {
    const r = await a.req('GET', '/api/v1/admin/families')
    expect(r.status).toBe(200)
    expect(r.body.find((f: { id: string }) => f.id === famB)).toMatchObject({ name: 'Family B', members: 1 })
    expect(JSON.stringify(r.body)).not.toContain('bbbbbbbbbbb')
  })
})

describe('content', () => {
  let c: Client, fam: string
  beforeAll(async () => {
    c = new Client(h)
    await c.signIn(ADMIN_EMAIL)
    fam = (await c.req('POST', '/api/v1/families', { name: 'Content Family' })).body.id
  })
  const url = (p: string) => `/api/v1/families/${fam}${p}`

  it('categories: create, order, rename, delete', async () => {
    const one = await c.req('POST', url('/categories'), { name: 'Songs', emoji: '🎵' })
    const two = await c.req('POST', url('/categories'), { name: 'Cartoons', emoji: '🎬' })
    expect([one.body.sortOrder, two.body.sortOrder]).toEqual([0, 1])
    const re = await c.req('POST', url('/categories/reorder'), { ids: [two.body.id, one.body.id] })
    expect(re.body.map((x: { name: string }) => x.name)).toEqual(['Cartoons', 'Songs'])
    const ren = await c.req('PATCH', url(`/categories/${one.body.id}`), { name: 'Kids Songs' })
    expect(ren.body.name).toBe('Kids Songs')
    expect((await c.req('DELETE', url(`/categories/${two.body.id}`))).body).toEqual({ emptiedProfiles: [] })
  })

  it('videos: add by link (title looked up), duplicates rejected, edit, hide, delete', async () => {
    const add = await c.req('POST', url('/videos'), { url: 'https://www.youtube.com/watch?v=ddddddddddd' })
    expect(add.status).toBe(201)
    expect(add.body).toMatchObject({ youtubeId: 'ddddddddddd', title: 'Title of ddddddddddd', channel: 'Stub Channel', hidden: false })
    expect((await c.req('POST', url('/videos'), { url: 'ddddddddddd' })).status).toBe(409)
    expect((await c.req('POST', url('/videos'), { url: 'not a link' })).status).toBe(400)
    // lookup fails: needs a title, then it's added as available
    expect((await c.req('POST', url('/videos'), { url: 'xxxxxxxxxxx' })).status).toBe(400)
    const manual = await c.req('POST', url('/videos'), { url: 'xxxxxxxxxxx', title: 'Typed by hand' })
    expect(manual.body).toMatchObject({ title: 'Typed by hand', status: 'ok' })

    const hid = await c.req('PATCH', url(`/videos/${add.body.id}`), { hidden: true })
    expect(hid.body.hidden).toBe(true)
    expect((await c.req('DELETE', url(`/videos/${manual.body.id}`))).status).toBe(204)
  })

  it('bulk import reports per-link results', async () => {
    const r = await c.req('POST', url('/videos/import'), { urls: ['eeeeeeeeeee', 'ddddddddddd', 'nope'] })
    expect(r.body.results.map((x: { ok: boolean }) => x.ok)).toEqual([true, false, false])
  })

  it('rejects categories from another family', async () => {
    const { familyId: other, client: oc } = await invitedFamily(h, c, 'erin@example.com', 'Erin Family')
    const cat = await oc.req('POST', `/api/v1/families/${other}/categories`, { name: 'Theirs', emoji: '🐳' })
    const r = await c.req('POST', url('/videos'), { url: 'fffffffffff', categoryId: cat.body.id })
    expect(r.status).toBe(400)
  })

  it('validation errors are uniform', async () => {
    const r = await c.req('POST', url('/categories'), { name: '', emoji: '' })
    expect(r.status).toBe(400)
    expect(r.body.error.code).toBe('validation_failed')
  })
})

describe('devices and the offline feed', () => {
  let c: Client, fam: string, key: string, deviceId: string, songs: string
  beforeAll(async () => {
    c = new Client(h)
    await c.signIn(ADMIN_EMAIL)
    fam = (await c.req('POST', '/api/v1/families', { name: 'Feed Family' })).body.id
    songs = (await c.req('POST', `/api/v1/families/${fam}/categories`, { name: 'Songs', emoji: '🎵' })).body.id
    const other = (await c.req('POST', `/api/v1/families/${fam}/categories`, { name: 'Science', emoji: '🔬' })).body.id
    await c.req('POST', `/api/v1/families/${fam}/videos`, { url: 'ggggggggggg', categoryId: songs })
    await c.req('POST', `/api/v1/families/${fam}/videos`, { url: 'hhhhhhhhhhh', categoryId: other })
    const hidden = await c.req('POST', `/api/v1/families/${fam}/videos`, { url: 'iiiiiiiiiii', categoryId: songs })
    await c.req('PATCH', `/api/v1/families/${fam}/videos/${hidden.body.id}`, { hidden: true })
    const kid = await c.req('POST', `/api/v1/families/${fam}/profiles`, { name: 'Ali', avatar: '🦁', categoryIds: [songs] })
    const pair = await c.req('POST', `/api/v1/families/${fam}/devices`, { kidProfileId: kid.body.id, name: 'Phone' })
    expect(pair.status).toBe(201)
    key = pair.body.deviceKey
    deviceId = pair.body.device.id
  })
  const dev = () => ({ authorization: `Device ${key}` })

  it('serves only the profile’s categories and visible videos', async () => {
    const r = await new Client(h).req('GET', '/api/v1/feed', undefined, dev())
    expect(r.status).toBe(200)
    expect(r.body.profile).toMatchObject({ name: 'Ali', avatar: '🦁' })
    expect(r.body.categories.map((x: { name: string }) => x.name)).toEqual(['Songs'])
    expect(r.body.videos.map((v: { youtubeId: string }) => v.youtubeId)).toEqual(['ggggggggggg'])
  })

  it('answers 304 until something changes', async () => {
    const first = await new Client(h).req('GET', '/api/v1/feed', undefined, dev())
    const etag = first.headers.etag as string
    const same = await new Client(h).req('GET', '/api/v1/feed', undefined, { ...dev(), 'if-none-match': etag })
    expect(same.status).toBe(304)
    await c.req('POST', `/api/v1/families/${fam}/videos`, { url: 'jjjjjjjjjjj', categoryId: songs })
    const changed = await new Client(h).req('GET', '/api/v1/feed', undefined, { ...dev(), 'if-none-match': etag })
    expect(changed.status).toBe(200)
    expect(changed.body.videos[0].youtubeId).toBe('jjjjjjjjjjj') // newest first
  })

  it('rejects missing, wrong and revoked keys', async () => {
    expect((await new Client(h).req('GET', '/api/v1/feed')).status).toBe(401)
    expect((await new Client(h).req('GET', '/api/v1/feed', undefined, { authorization: 'Device ' + 'x'.repeat(43) })).status).toBe(401)
    await c.req('POST', `/api/v1/families/${fam}/devices/${deviceId}/revoke`)
    expect((await new Client(h).req('GET', '/api/v1/feed', undefined, dev())).status).toBe(401)
  })

  it('stores only a hash of the device key', async () => {
    const rows = await withFamily(h.db.db, fam, (tx) => tx.execute(sql`select key_hash from device`))
    expect(JSON.stringify(rows)).not.toContain(key)
  })
})

describe('parent PIN', () => {
  it('verifies, locks out after 5 misses, and can be removed', async () => {
    const c = new Client(h)
    await c.signIn(ADMIN_EMAIL)
    const fam = (await c.req('POST', '/api/v1/families', { name: 'Pin Family' })).body.id
    const pin = (p: string) => c.req('POST', `/api/v1/families/${fam}/pin/verify`, { pin: p })

    expect((await pin('0000')).body).toEqual({ ok: true }) // no PIN set
    expect((await c.req('PUT', `/api/v1/families/${fam}/pin`, { pin: '12' })).status).toBe(400)
    await c.req('PUT', `/api/v1/families/${fam}/pin`, { pin: '2468' })
    expect((await pin('2468')).body).toEqual({ ok: true })
    for (let i = 0; i < 4; i++) expect((await pin('1111')).body).toEqual({ ok: false })
    expect((await pin('1111')).body).toEqual({ ok: false }) // 5th miss -> locked
    expect((await pin('2468')).status).toBe(429)
    await c.req('PUT', `/api/v1/families/${fam}/pin`, { pin: null })
    expect((await c.req('GET', `/api/v1/families/${fam}/pin`)).body).toEqual({ set: false })
  })
})

describe('members', () => {
  it('owner invites a second parent by email; they sign up, accept, and can manage; non-owners cannot invite', async () => {
    const owner = new Client(h)
    await owner.signIn(ADMIN_EMAIL)
    const fam = (await owner.req('POST', '/api/v1/families', { name: 'Shared Family' })).body.id
    const inv = await owner.req('POST', `/api/v1/families/${fam}/invitations`, { email: 'partner@example.com' })
    expect(inv.status).toBe(201)
    const mail = h.outbox.findLast((m) => m.to === 'partner@example.com')!
    expect(mail.subject).toContain('Shared Family')

    const partner = new Client(h)
    expect((await partner.signUp('partner@example.com')).status).toBe(200) // allowed by the pending invite
    const acc = await partner.req('POST', `/api/v1/invitations/${inv.body.id}/accept`)
    expect(acc.body).toMatchObject({ id: fam, role: 'parent' })
    expect((await partner.req('POST', `/api/v1/families/${fam}/categories`, { name: 'Ours', emoji: '🏠' })).status).toBe(201)
    expect((await partner.req('POST', `/api/v1/families/${fam}/invitations`, { email: 'x@example.com' })).status).toBe(403)

    const members = await owner.req('GET', `/api/v1/families/${fam}/members`)
    expect(members.body.members.map((m: { role: string }) => m.role).sort()).toEqual(['owner', 'parent'])
  })
})

describe('legacy list import format', () => {
  it('accepts the bundled videos.json and the gist document format, dropping invalid entries', async () => {
    const { parseLegacyList, LEGACY_EMOJI } = await import('../scripts/import-list.ts')
    const { readFileSync } = await import('node:fs')
    const seed = parseLegacyList(JSON.parse(readFileSync(new URL('../../../web/public/videos.json', import.meta.url), 'utf8')))
    expect(seed).toHaveLength(65)
    expect(Object.keys(LEGACY_EMOJI).length).toBeGreaterThan(5)
    const doc = parseLegacyList({ version: 2, videos: [{ id: 'aaaaaaaaaaa', title: 't', category: 'c', hidden: true }, { id: 'bad', title: 't', category: 'c' }] })
    expect(doc.map((v) => v.id)).toEqual(['aaaaaaaaaaa'])
  })
})

describe('family export and deletion', () => {
  it('exports only this family, without secrets; deletion needs the owner and the exact name, and removes everything', async () => {
    const owner = new Client(h)
    await owner.signIn(ADMIN_EMAIL)
    const fam = (await owner.req('POST', '/api/v1/families', { name: 'Export Family' })).body.id
    const cat = await owner.req('POST', `/api/v1/families/${fam}/categories`, { name: 'Songs', emoji: '🎵' })
    await owner.req('POST', `/api/v1/families/${fam}/videos`, { url: 'kkkkkkkkkkk', categoryId: cat.body.id })
    const kid = await owner.req('POST', `/api/v1/families/${fam}/profiles`, { name: 'Zeynep' })
    const pair = await owner.req('POST', `/api/v1/families/${fam}/devices`, { kidProfileId: kid.body.id, name: 'Tab' })
    await owner.req('PUT', `/api/v1/families/${fam}/pin`, { pin: '1357' })

    const exp = await owner.req('GET', `/api/v1/families/${fam}/export`)
    expect(exp.status).toBe(200)
    expect(exp.headers['content-disposition']).toMatch(/attachment; filename="kiddietube-export-family-/)
    expect(exp.body).toMatchObject({ format: 'kiddietube-family-export', family: { name: 'Export Family' } })
    expect(exp.body.videos.map((v: { youtubeId: string }) => v.youtubeId)).toEqual(['kkkkkkkkkkk'])
    expect(exp.body.devices[0]).not.toHaveProperty('keyHash')
    const text = JSON.stringify(exp.body)
    expect(text).not.toContain(pair.body.deviceKey)
    expect(text).not.toContain('scrypt$')
    expect(text).not.toContain('aaaaaaaaaaa') // another family's video

    // a non-owner parent can export but not delete
    const inv = await owner.req('POST', `/api/v1/families/${fam}/invitations`, { email: 'coparent@example.com' })
    const co = new Client(h)
    await co.signUp('coparent@example.com')
    await co.req('POST', `/api/v1/invitations/${inv.body.id}/accept`)
    expect((await co.req('GET', `/api/v1/families/${fam}/export`)).status).toBe(200)
    expect((await co.req('DELETE', `/api/v1/families/${fam}`, { confirmName: 'Export Family' })).status).toBe(403)

    expect((await owner.req('DELETE', `/api/v1/families/${fam}`, { confirmName: 'export family' })).status).toBe(400)
    expect((await owner.req('DELETE', `/api/v1/families/${fam}`, { confirmName: 'Export Family' })).status).toBe(204)

    // everything is gone, including rows only visible across families
    const { withSystem } = await import('../db/context.ts')
    const left = await withSystem(h.db.db, async (tx) => ({
      videos: (await tx.select().from(s.video).where(sql`family_id = ${fam}`)).length,
      devices: (await tx.select().from(s.device).where(sql`family_id = ${fam}`)).length,
      audit: (await tx.select().from(s.auditLog).where(sql`family_id = ${fam}`)).length,
      members: (await tx.select().from(s.member).where(sql`organization_id = ${fam}`)).length,
    }))
    expect(left).toEqual({ videos: 0, devices: 0, audit: 0, members: 0 })
    expect((await new Client(h).req('GET', '/api/v1/feed', undefined, { authorization: `Device ${pair.body.deviceKey}` })).status).toBe(401)
    expect((await owner.req('GET', '/api/v1/me')).body.families.some((f: { id: string }) => f.id === fam)).toBe(false)
  })
})

describe('nightly availability check', () => {
  it('marks gone videos unavailable (hidden from the feed), restores them when back, and ignores network errors', async () => {
    const { checkAllVideos } = await import('../scripts/check-videos.ts')
    const c = new Client(h)
    await c.signIn(ADMIN_EMAIL)
    const fam = (await c.req('POST', '/api/v1/families', { name: 'Check Family' })).body.id
    await c.req('POST', `/api/v1/families/${fam}/videos`, { url: 'lllllllllll' })
    await c.req('POST', `/api/v1/families/${fam}/videos`, { url: 'mmmmmmmmmmm' })
    const kid = await c.req('POST', `/api/v1/families/${fam}/profiles`, { name: 'K' })
    const key = (await c.req('POST', `/api/v1/families/${fam}/devices`, { kidProfileId: kid.body.id, name: 'D' })).body.deviceKey
    const feedIds = async () =>
      (await new Client(h).req('GET', '/api/v1/feed', undefined, { authorization: `Device ${key}` })).body.videos.map((v: { youtubeId: string }) => v.youtubeId)

    let gone = new Set(['lllllllllll'])
    let netDown = false
    const fakeFetch = async (url: string) => {
      if (netDown) throw new Error('offline')
      const id = /v%3D([A-Za-z0-9_-]{11})/.exec(url)![1]
      return new Response('{}', { status: gone.has(id) ? 404 : 200 })
    }

    await checkAllVideos(h.db.db, { fetchImpl: fakeFetch as never })
    expect(await feedIds()).toEqual(['mmmmmmmmmmm'])
    const list = await c.req('GET', `/api/v1/families/${fam}/videos`)
    expect(list.body.find((v: { youtubeId: string }) => v.youtubeId === 'lllllllllll').status).toBe('unavailable')

    netDown = true // a network outage must not change anything
    const r = await checkAllVideos(h.db.db, { fetchImpl: fakeFetch as never })
    expect(r.nowUnavailable + r.restored).toBe(0)
    expect(await feedIds()).toEqual(['mmmmmmmmmmm'])

    netDown = false
    gone = new Set()
    await checkAllVideos(h.db.db, { fetchImpl: fakeFetch as never })
    expect((await feedIds()).sort()).toEqual(['lllllllllll', 'mmmmmmmmmmm'])
  })
})

describe('cross-site requests', () => {
  it('refuses state-changing API calls from another origin, even with a valid session', async () => {
    const c = new Client(h)
    await c.signIn(ADMIN_EMAIL)
    const evil = await c.req('POST', '/api/v1/families', { name: 'From evil.com' }, { origin: 'https://evil.example' })
    expect(evil.status).toBe(403)
    expect(evil.body.error.code).toBe('bad_origin')
    const ok = await c.req('POST', '/api/v1/families', { name: 'Same origin' })
    expect(ok.status).toBe(201)
  })
})

describe('PIN lockout escalation', () => {
  it('doubles the lock time after each lockout, up to a cap', async () => {
    const { pinLockMs } = await import('../routes/content.ts')
    const min = 60 * 1000
    expect([1, 2, 3, 4].map((n) => pinLockMs(n) / min)).toEqual([5, 10, 20, 40])
    expect(pinLockMs(50) / min).toBe(5 * 256)
  })
})

describe('language', () => {
  const TR = { 'x-kt-lang': 'tr' }

  it('answers errors in the device language (header, then Accept-Language), English otherwise', async () => {
    const admin = new Client(h)
    await admin.signIn(ADMIN_EMAIL)
    const fam = (await admin.req('POST', '/api/v1/families', { name: 'Dil Ailesi' })).body.id
    const en = await admin.req('POST', `/api/v1/families/${fam}/videos`, { url: 'not a link' })
    expect(en.body.error.message).toBe('Not a YouTube link or video id')
    const tr = await admin.req('POST', `/api/v1/families/${fam}/videos`, { url: 'not a link' }, TR)
    expect(tr.status).toBe(400)
    expect(tr.body.error.message).toBe('Bu bir YouTube bağlantısı ya da video kimliği değil.')
    const viaAccept = await admin.req('GET', '/api/v1/families/nope/videos', undefined, { 'accept-language': 'tr-TR,tr;q=0.9' })
    expect(viaAccept.body.error.message).toBe('Bu ailenin üyesi değilsiniz.')
    const imp = await admin.req('POST', `/api/v1/families/${fam}/videos/import`, { urls: ['nope'], categoryId: null }, TR)
    expect(imp.body.results[0]).toMatchObject({ ok: false, error: 'Bu bir YouTube bağlantısı ya da video kimliği değil.' })
  })

  it('translates sign-in errors and explains the invite-only refusal', async () => {
    const wrong = await new Client(h).req('POST', '/api/auth/sign-in/email', { email: ADMIN_EMAIL, password: 'wrong-password-1' }, TR)
    expect(wrong.status).toBe(401)
    expect(wrong.body.message).toBe('E-posta ya da şifre yanlış.')
    const stranger = await new Client(h).req('POST', '/api/v1/signup', { email: 'nobody@example.com', name: 'X' }, TR)
    expect(stranger.status).toBe(403)
    expect(stranger.body.error.message).toBe('Bu e-posta kayıt olamaz. Davetin gönderildiği adresi tam olarak kullanın.')
    const strangerEn = await new Client(h).signUp('nobody2@example.com')
    expect(strangerEn.body.error.message).toBe('This email can’t register. Use the exact address the invitation was sent to.')
  })

  it('sends invitation and password-reset emails in the sender’s language', async () => {
    const admin = new Client(h)
    await admin.signIn(ADMIN_EMAIL)
    await admin.req('POST', '/api/v1/admin/family-invites', { email: 'ayse@example.com' }, TR)
    const invite = h.outbox.findLast((m) => m.to === 'ayse@example.com')!
    expect(invite.subject).toContain('Kiddie Tube’a davet etti')
    expect(invite.html).toContain('lang="tr"')
    expect(invite.text).toMatch(/invite=/)

    await new Client(h).req('POST', '/api/auth/request-password-reset', { email: ADMIN_EMAIL, redirectTo: '/reset-password' }, TR)
    const reset = h.outbox.findLast((m) => m.to === ADMIN_EMAIL)!
    expect(reset.subject).toBe('Kiddie Tube şifrenizi sıfırlayın')
  })
})

describe('review fixes', () => {
  const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => (prefix + String(i).padStart(2, '0')).padEnd(11, 'x'))

  it('[H1, R2-4] the password is chosen only through the emailed link; a squatter gains nothing and blocks nothing', async () => {
    const admin = new Client(h)
    await admin.signIn(ADMIN_EMAIL)
    await admin.req('POST', '/api/v1/admin/family-invites', { email: 'slow@example.com' })

    // Better Auth's own sign-up (which takes a password) is closed
    const direct = await new Client(h).req('POST', '/api/auth/sign-up/email', { email: 'slow@example.com', password: 'squatter-password', name: 'S' })
    expect(direct.status).toBe(404)

    // Someone registers the invited address first: no password is set, nothing to sign in with
    const squatter = new Client(h)
    expect((await squatter.req('POST', '/api/v1/signup', { email: 'slow@example.com', name: 'Squatter' })).status).toBe(200)
    const mail = h.outbox.findLast((m) => m.to === 'slow@example.com')!
    expect(mail.subject).toBe('Finish your Kiddie Tube account')
    const si = await squatter.signIn('slow@example.com', 'squatter-password')
    expect(si.status).toBe(401)

    // The real owner signs up too (no "already exists") and finishes from their inbox
    const owner = new Client(h)
    expect((await owner.req('POST', '/api/v1/signup', { email: 'slow@example.com', name: 'Slow' })).status).toBe(200)
    expect((await owner.finishFromEmail('slow@example.com')).status).toBe(200)
    expect((await owner.signIn('slow@example.com')).status).toBe(200)
    expect((await owner.req('GET', '/api/v1/me')).body.user).toMatchObject({ email: 'slow@example.com', isAdmin: false })

    // An account whose password was never chosen can't sign in
    await admin.req('POST', '/api/v1/admin/family-invites', { email: 'never@example.com' })
    await new Client(h).req('POST', '/api/v1/signup', { email: 'never@example.com', name: 'N' })
    const unfinished = await new Client(h).signIn('never@example.com', 'any-guess-at-all')
    expect(unfinished.status).toBeGreaterThanOrEqual(401)
  })

  it('[R2-3] import shows only our own messages, never raw database errors', async () => {
    const c = new Client(h)
    await c.signIn(ADMIN_EMAIL)
    const fam = (await c.req('POST', '/api/v1/families', { name: 'Raw Family' })).body.id
    const cat = (await c.req('POST', `/api/v1/families/${fam}/categories`, { name: 'Gone', emoji: '🎵' })).body.id
    const original = h.ctx.fetchMeta
    // the category is deleted by another parent while the links are looked up
    h.ctx.fetchMeta = async (id) => {
      await c.req('DELETE', `/api/v1/families/${fam}/categories/${cat}`)
      return { title: `Video ${id}`, channel: 'C' }
    }
    try {
      const r = await c.req('POST', `/api/v1/families/${fam}/videos/import`, { urls: ['rawrawraw01'], categoryId: cat })
      expect(r.body.results[0]).toEqual({ url: 'rawrawraw01', ok: false, error: 'Something went wrong' })
    } finally {
      h.ctx.fetchMeta = original
    }
  })

  it('[K1] a paired device can ask whether a PIN is set', async () => {
    const c = new Client(h)
    await c.signIn(ADMIN_EMAIL)
    const fam = (await c.req('POST', '/api/v1/families', { name: 'Probe Family' })).body.id
    const kid = await c.req('POST', `/api/v1/families/${fam}/profiles`, { name: 'P' })
    const key = (await c.req('POST', `/api/v1/families/${fam}/devices`, { kidProfileId: kid.body.id, name: 'D' })).body.deviceKey
    const probe = () => new Client(h).req('GET', '/api/v1/device/pin', undefined, { authorization: `Device ${key}` })
    expect((await probe()).body).toEqual({ set: false })
    await c.req('PUT', `/api/v1/families/${fam}/pin`, { pin: '4321' })
    expect((await probe()).body).toEqual({ set: true })
    expect((await new Client(h).req('GET', '/api/v1/device/pin')).status).toBe(401)
  })

  it('[H3] parallel wrong PINs still trigger the lockout', async () => {
    const c = new Client(h)
    await c.signIn(ADMIN_EMAIL)
    const fam = (await c.req('POST', '/api/v1/families', { name: 'Race Family' })).body.id
    await c.req('PUT', `/api/v1/families/${fam}/pin`, { pin: '9753' })
    const guesses = await Promise.all(
      Array.from({ length: 20 }, (_, i) => c.req('POST', `/api/v1/families/${fam}/pin/verify`, { pin: String(1000 + i) })),
    )
    expect(guesses.filter((g) => g.status === 429).length).toBeGreaterThan(0)
    expect((await c.req('POST', `/api/v1/families/${fam}/pin/verify`, { pin: '9753' })).status).toBe(429)
  })

  it('[M2] accepting an invitation twice (or in parallel) makes one membership', async () => {
    const owner = new Client(h)
    await owner.signIn(ADMIN_EMAIL)
    const fam = (await owner.req('POST', '/api/v1/families', { name: 'Twice Family' })).body.id
    const inv = await owner.req('POST', `/api/v1/families/${fam}/invitations`, { email: 'twice@example.com' })
    const p = new Client(h)
    await p.signUp('twice@example.com')
    const [a, b] = await Promise.all([
      p.req('POST', `/api/v1/invitations/${inv.body.id}/accept`),
      p.req('POST', `/api/v1/invitations/${inv.body.id}/accept`),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 404])
    expect((await p.req('POST', `/api/v1/invitations/${inv.body.id}/accept`)).status).toBe(404)
    const members = (await owner.req('GET', `/api/v1/families/${fam}/members`)).body.members
    expect(members.filter((m: { email: string }) => m.email === 'twice@example.com')).toHaveLength(1)
  })

  it('[L1, L2, M1] empty updates are 400; duplicates are 409, even in parallel; import dedupes and is capped', async () => {
    const c = new Client(h)
    await c.signIn(ADMIN_EMAIL)
    const fam = (await c.req('POST', '/api/v1/families', { name: 'Edge Family' })).body.id
    const cat = await c.req('POST', `/api/v1/families/${fam}/categories`, { name: 'C', emoji: '🎵' })
    expect((await c.req('PATCH', `/api/v1/families/${fam}/categories/${cat.body.id}`, {})).status).toBe(400)

    const [x, y] = await Promise.all([
      c.req('POST', `/api/v1/families/${fam}/videos`, { url: 'dupdupdup01' }),
      c.req('POST', `/api/v1/families/${fam}/videos`, { url: 'dupdupdup01' }),
    ])
    expect([x.status, y.status].sort()).toEqual([201, 409])

    const imp = await c.req('POST', `/api/v1/families/${fam}/videos/import`, {
      urls: ['impimpimp01', 'impimpimp01', 'https://youtu.be/impimpimp02', 'dupdupdup01', 'nope'],
    })
    expect(imp.body.results.map((r: { ok: boolean }) => r.ok)).toEqual([true, true, false, false])
    expect(imp.body.results[2].error).toBe('That video is already in the list')
    expect((await c.req('POST', `/api/v1/families/${fam}/videos/import`, { urls: ids('cap', 51) })).status).toBe(400)
  })

  it('[M4] the nightly check changes nothing when YouTube refuses most lookups', async () => {
    const { checkAllVideos } = await import('../scripts/check-videos.ts')
    const c = new Client(h)
    await c.signIn(ADMIN_EMAIL)
    const fam = (await c.req('POST', '/api/v1/families', { name: 'Throttle Family' })).body.id
    await c.req('POST', `/api/v1/families/${fam}/videos/import`, { urls: ids('thr', 12) })
    const throttled = async () => new Response('', { status: 403 })
    const r = await checkAllVideos(h.db.db, { fetchImpl: throttled as never })
    expect(r.aborted).toMatch(/throttling/)
    const list = (await c.req('GET', `/api/v1/families/${fam}/videos`)).body
    expect(list.every((v: { status: string }) => v.status === 'ok')).toBe(true)
  })

  it('[L3] family names are escaped once in invitation emails', async () => {
    const owner = new Client(h)
    await owner.signIn(ADMIN_EMAIL)
    const fam = (await owner.req('POST', '/api/v1/families', { name: 'Ali & Ayşe' })).body.id
    await owner.req('POST', `/api/v1/families/${fam}/invitations`, { email: 'amp@example.com' })
    const mail = h.outbox.findLast((m) => m.to === 'amp@example.com')!
    expect(mail.html).toContain('Join Ali &#38; Ayşe')
    expect(mail.html).not.toContain('&#38;#38;')
  })
})

describe('unfinished sign-ups', () => {
  it('[R2-4] are removed after a week by the nightly job; finished accounts stay', async () => {
    const { pruneUnfinishedAccounts } = await import('../scripts/check-videos.ts')
    const admin = new Client(h)
    await admin.signIn(ADMIN_EMAIL)
    await admin.req('POST', '/api/v1/admin/family-invites', { email: 'stale@example.com' })
    await new Client(h).req('POST', '/api/v1/signup', { email: 'stale@example.com', name: 'Stale' })
    expect(await pruneUnfinishedAccounts(h.db.db)).toBe(0) // not a week old yet
    const removed = await pruneUnfinishedAccounts(h.db.db, -1000) // "older than now + 1s": every unfinished one
    expect(removed).toBeGreaterThan(0)
    expect((await admin.req('GET', '/api/v1/me')).status).toBe(200)
  })
})

describe('kid profile restrictions', () => {
  async function setup(name: string) {
    const c = new Client(h)
    await c.signIn(ADMIN_EMAIL)
    const fam = (await c.req('POST', '/api/v1/families', { name })).body.id
    const u = (p: string) => `/api/v1/families/${fam}${p}`
    const toddler = (await c.req('POST', u('/categories'), { name: 'Toddler songs', emoji: '🎵' })).body.id
    const teen = (await c.req('POST', u('/categories'), { name: 'Teen stuff', emoji: '🎬' })).body.id
    await c.req('POST', u('/videos'), { url: 'toddler0001', categoryId: toddler })
    await c.req('POST', u('/videos'), { url: 'teenteen001', categoryId: teen })
    await c.req('POST', u('/videos'), { url: 'nocategory1' })
    const kid = await c.req('POST', u('/profiles'), { name: 'Baby', allCategories: false, categoryIds: [toddler] })
    const key = (await c.req('POST', u('/devices'), { kidProfileId: kid.body.id, name: 'Tab' })).body.deviceKey
    const feed = async () => (await new Client(h).req('GET', '/api/v1/feed', undefined, { authorization: `Device ${key}` })).body
    return { c, fam, u, toddler, teen, kid: kid.body, feed }
  }

  it('[R3-1] deleting a restricted kid’s last category leaves them with nothing, and says so', async () => {
    const { c, u, toddler, feed } = await setup('Restrict Family')
    expect((await feed()).categories.map((x: { name: string }) => x.name)).toEqual(['Toddler songs'])
    const del = await c.req('DELETE', u(`/categories/${toddler}`))
    expect(del.body).toEqual({ emptiedProfiles: ['Baby'] })
    const after = await feed()
    expect(after.categories).toEqual([])
    expect(after.videos).toEqual([])
    const p = (await c.req('GET', u('/profiles'))).body.find((x: { name: string }) => x.name === 'Baby')
    expect(p).toMatchObject({ allCategories: false, categoryIds: [] })
  })

  it('[R3-1] "no categories" is a real choice; "all categories" is explicit', async () => {
    const { c, u, kid, feed } = await setup('Choice Family')
    await c.req('PATCH', u(`/profiles/${kid.id}`), { allCategories: false, categoryIds: [] })
    expect((await feed()).videos).toEqual([])
    // an empty list without the flag (older client) doesn't turn into "everything"
    await c.req('PATCH', u(`/profiles/${kid.id}`), { categoryIds: [] })
    expect((await feed()).videos).toEqual([])
    await c.req('PATCH', u(`/profiles/${kid.id}`), { allCategories: true })
    expect((await feed()).videos.map((v: { youtubeId: string }) => v.youtubeId).sort()).toEqual(['nocategory1', 'teenteen001', 'toddler0001'])
  })

  it('[R3-1] the migration marks existing restricted profiles, under row-level security', async () => {
    const { readFileSync } = await import('node:fs')
    const { fam, kid, feed } = await setup('Migrate Family')
    // back to the pre-migration state: the flag says "all" although rows exist
    await withSystem(h.db.db, (tx) => tx.execute(sql`update kid_profile set all_categories = true`))
    expect((await feed()).categories.length).toBe(2)
    // the migration's statements, run as the app's ordinary role (RLS applies)
    const file = readFileSync(new URL('../../migrations/0004_kid_all_categories.sql', import.meta.url), 'utf8')
    for (const stmt of file.split('--> statement-breakpoint').slice(1)) await h.db.db.execute(sql.raw(stmt))
    const rows = await withFamily(h.db.db, fam, (tx) => tx.execute(sql`select all_categories from kid_profile where id = ${kid.id}`))
    expect(JSON.stringify(rows)).toContain('false')
    expect((await feed()).categories.map((x: { name: string }) => x.name)).toEqual(['Toddler songs'])
  })
})

describe('password-link emails', () => {
  it('[R3-2] go out at most once per address per cooldown, from sign-up and from "forgot password" alike', async () => {
    const admin = new Client(h)
    await admin.signIn(ADMIN_EMAIL)
    await admin.req('POST', '/api/v1/admin/family-invites', { email: 'flood@example.com' })
    const sent = () => h.outbox.filter((m) => m.to === 'flood@example.com' && /reset-password/.test(m.text)).length
    for (let i = 0; i < 5; i++) {
      const r = await new Client(h).req('POST', '/api/v1/signup', { email: 'flood@example.com', name: 'F' })
      expect(r.body).toEqual({ sent: true }) // same answer every time
    }
    expect(sent()).toBe(1)
    for (let i = 0; i < 3; i++) {
      const r = await new Client(h).req('POST', '/api/auth/request-password-reset', { email: 'flood@example.com', redirectTo: '/reset-password' })
      expect(r.status).toBe(200)
    }
    expect(sent()).toBe(1)
  })
})

describe('sign out everywhere [security review T5]', () => {
  it('ends every session of the account, through the auth proxy', async () => {
    await adminWithFamily(h, 'Revoke Family')
    const phone = new Client(h)
    const laptop = new Client(h)
    await phone.signIn(ADMIN_EMAIL)
    await laptop.signIn(ADMIN_EMAIL)
    expect((await laptop.req('GET', '/api/v1/me')).status).toBe(200)
    expect((await phone.req('POST', '/api/auth/revoke-sessions', {})).status).toBe(200)
    expect((await phone.req('GET', '/api/v1/me')).status).toBe(401)
    expect((await laptop.req('GET', '/api/v1/me')).status).toBe(401)
  })
})
