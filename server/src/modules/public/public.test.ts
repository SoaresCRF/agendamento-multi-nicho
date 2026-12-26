import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../../app'
import { cleanDatabase, createTestUser } from '../../../test/helpers'
import { prisma } from '../../lib/prisma'

describe('public booking-page endpoints', () => {
  beforeEach(cleanDatabase)
  afterEach(() => vi.useRealTimers())

  it('returns the public profile by slug', async () => {
    const { user } = await createTestUser({ email: 'pub@example.com', slug: 'pub-slug' })
    await prisma.user.update({ where: { id: user.id }, data: { niche: 'Psicologia' } })
    const res = await request(createApp()).get('/api/public/pub-slug')
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ niche: 'Psicologia', timezone: 'America/Sao_Paulo' })
  })

  it('includes profilePhotoUrl and bio in the public profile', async () => {
    const { user } = await createTestUser({ email: 'photo-pub@example.com', slug: 'photo-pub-slug' })
    await prisma.user.update({
      where: { id: user.id },
      data: { profilePhotoUrl: 'https://example.com/photo.jpg', bio: 'Psicóloga clínica há 10 anos.' },
    })
    const res = await request(createApp()).get('/api/public/photo-pub-slug')
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      profilePhotoUrl: 'https://example.com/photo.jpg',
      bio: 'Psicóloga clínica há 10 anos.',
    })
  })

  it('returns 404 for an unknown slug', async () => {
    const res = await request(createApp()).get('/api/public/does-not-exist')
    expect(res.status).toBe(404)
  })

  it('does not cache a 404 for an unknown slug', async () => {
    const res = await request(createApp()).get('/api/public/does-not-exist')
    expect(res.headers['cache-control'] ?? '').not.toMatch(/public, max-age/)
  })

  it('sets a short public cache on the profile, since it rarely changes', async () => {
    await createTestUser({ email: 'cache@example.com', slug: 'cache-slug' })
    const res = await request(createApp()).get('/api/public/cache-slug')
    expect(res.headers['cache-control']).toMatch(/public, max-age=\d+/)
  })

  it('sets a short public cache on the service-type list', async () => {
    const { user } = await createTestUser({ email: 'cache2@example.com', slug: 'cache2-slug' })
    await prisma.serviceType.create({ data: { userId: user.id, name: 'Sessão', durationMinutes: 30 } })
    const res = await request(createApp()).get('/api/public/cache2-slug/service-types')
    expect(res.headers['cache-control']).toMatch(/public, max-age=\d+/)
  })

  it('lists every professional slug for the sitemap, without requiring auth', async () => {
    await createTestUser({ email: 'sm1@example.com', slug: 'sm1-slug' })
    await createTestUser({ email: 'sm2@example.com', slug: 'sm2-slug' })
    const res = await request(createApp()).get('/api/public/sitemap-slugs')
    expect(res.status).toBe(200)
    expect(res.body.items.map((r: { slug: string }) => r.slug).sort()).toEqual(['sm1-slug', 'sm2-slug'])
    expect(res.body.items[0]).toHaveProperty('updatedAt')
    expect(res.body.nextCursor).toBeNull()
  })

  it('paginates the sitemap slug list via cursor, so the professional count never forces one unbounded query', async () => {
    await createTestUser({ email: 'sm3@example.com', slug: 'sm3-slug' })
    await createTestUser({ email: 'sm4@example.com', slug: 'sm4-slug' })
    const page1 = await request(createApp()).get('/api/public/sitemap-slugs?limit=1')
    expect(page1.body.items).toHaveLength(1)
    expect(page1.body.nextCursor).not.toBeNull()

    const page2 = await request(createApp()).get(`/api/public/sitemap-slugs?limit=1&cursor=${page1.body.nextCursor}`)
    expect(page2.body.items).toHaveLength(1)
    expect(page2.body.nextCursor).toBeNull()

    const allSlugs = [...page1.body.items, ...page2.body.items].map((r: { slug: string }) => r.slug).sort()
    expect(allSlugs).toEqual(['sm3-slug', 'sm4-slug'])
  })

  it('never caches available slots, since they change on every booking/cancellation', async () => {
    const { user } = await createTestUser({ email: 'cache3@example.com', slug: 'cache3-slug' })
    const serviceType = await prisma.serviceType.create({
      data: { userId: user.id, name: 'Sessão', durationMinutes: 60 },
    })
    const res = await request(createApp()).get(
      `/api/public/cache3-slug/service-types/${serviceType.id}/slots?date=2026-09-07`,
    )
    expect(res.headers['cache-control'] ?? '').not.toMatch(/max-age/)
  })

  it('lists service types, including custom fields only when required', async () => {
    const { user } = await createTestUser({ email: 'st@example.com', slug: 'st-slug' })
    await prisma.serviceType.create({ data: { userId: user.id, name: 'Sem form', durationMinutes: 30 } })
    await prisma.serviceType.create({
      data: {
        userId: user.id,
        name: 'Com form',
        durationMinutes: 60,
        requiresCustomForm: true,
        customFields: { create: [{ label: 'Objetivo', fieldType: 'TEXT', required: true, order: 0 }] },
      },
    })
    const res = await request(createApp()).get('/api/public/st-slug/service-types')
    expect(res.body).toHaveLength(2)
    const withForm = res.body.find((s: { requiresCustomForm: boolean }) => s.requiresCustomForm)
    expect(withForm.customFields).toHaveLength(1)
    const withoutForm = res.body.find((s: { requiresCustomForm: boolean }) => !s.requiresCustomForm)
    expect(withoutForm.customFields).toHaveLength(0)
  })

  it('returns available slots for a date, respecting general availability', async () => {
    // 2026-09-14 is a fixed Monday (not a national holiday) used as the test
    // date; pin "now" to just before its 09:00 local slot so the engine
    // doesn't exclude it as past once the real clock catches up to that date.
    vi.setSystemTime(new Date('2026-09-14T08:00:00.000Z'))
    const { user } = await createTestUser({ email: 'slots@example.com', slug: 'slots-slug' })
    await prisma.availability.create({ data: { userId: user.id, dayOfWeek: 1, startTime: '09:00', endTime: '10:00' } })
    const serviceType = await prisma.serviceType.create({
      data: { userId: user.id, name: 'Sessão', durationMinutes: 60 },
    })

    const res = await request(createApp()).get(
      `/api/public/slots-slug/service-types/${serviceType.id}/slots?date=2026-09-14`,
    )
    expect(res.status).toBe(200)
    expect(res.body.slots).toEqual(['2026-09-14T12:00:00.000Z'])
  })

  it('returns no slots for a date that is a national holiday', async () => {
    const { user } = await createTestUser({ email: 'holiday@example.com', slug: 'holiday-slug' })
    await prisma.availability.create({ data: { userId: user.id, dayOfWeek: 1, startTime: '09:00', endTime: '10:00' } })
    const serviceType = await prisma.serviceType.create({
      data: { userId: user.id, name: 'Sessão', durationMinutes: 60 },
    })

    const res = await request(createApp()).get(
      `/api/public/holiday-slug/service-types/${serviceType.id}/slots?date=2026-09-07`,
    )
    expect(res.status).toBe(200)
    expect(res.body.slots).toEqual([])
  })

  it('lists days with available slots for a month, respecting weekly availability', async () => {
    const { user } = await createTestUser({ email: 'avail@example.com', slug: 'avail-slug' })
    await prisma.availability.create({ data: { userId: user.id, dayOfWeek: 1, startTime: '09:00', endTime: '10:00' } })
    const serviceType = await prisma.serviceType.create({
      data: { userId: user.id, name: 'Sessão', durationMinutes: 60 },
    })

    const res = await request(createApp()).get(
      `/api/public/avail-slug/service-types/${serviceType.id}/available-days?month=2026-12`,
    )
    expect(res.status).toBe(200)
    expect(res.body.availableDates.length).toBeGreaterThan(0)
    for (const dateStr of res.body.availableDates as string[]) {
      expect(dateStr).toMatch(/^2026-12-\d{2}$/)
      expect(new Date(`${dateStr}T00:00:00Z`).getUTCDay()).toBe(1) // Monday, per the rule above
    }
  })

  it('excludes a day from available-days once its only slot is booked', async () => {
    // Pinned before December so the asserted Mondays are never in the past.
    vi.setSystemTime(new Date('2026-12-01T08:00:00.000Z'))
    const { user } = await createTestUser({ email: 'avail2@example.com', slug: 'avail2-slug' })
    await prisma.availability.create({ data: { userId: user.id, dayOfWeek: 1, startTime: '09:00', endTime: '10:00' } })
    const serviceType = await prisma.serviceType.create({
      data: { userId: user.id, name: 'Sessão', durationMinutes: 60 },
    })
    await prisma.booking.create({
      data: {
        userId: user.id,
        serviceTypeId: serviceType.id,
        clientName: 'Cliente',
        clientEmail: 'cliente@example.com',
        startsAt: new Date('2026-12-07T12:00:00.000Z'),
        endsAt: new Date('2026-12-07T13:00:00.000Z'),
      },
    })

    const res = await request(createApp()).get(
      `/api/public/avail2-slug/service-types/${serviceType.id}/available-days?month=2026-12`,
    )
    expect(res.body.availableDates).not.toContain('2026-12-07')
    expect(res.body.availableDates).toContain('2026-12-14')
  })

  it('never caches available-days, since they change on every booking/cancellation', async () => {
    const { user } = await createTestUser({ email: 'avail3@example.com', slug: 'avail3-slug' })
    const serviceType = await prisma.serviceType.create({
      data: { userId: user.id, name: 'Sessão', durationMinutes: 60 },
    })
    const res = await request(createApp()).get(
      `/api/public/avail3-slug/service-types/${serviceType.id}/available-days?month=2026-12`,
    )
    expect(res.headers['cache-control'] ?? '').not.toMatch(/max-age/)
  })
})
