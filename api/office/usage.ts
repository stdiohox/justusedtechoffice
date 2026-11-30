import type { VercelRequest, VercelResponse } from '@vercel/node'
import { createHash, timingSafeEqual } from 'node:crypto'
import { serviceClient } from '../_lib/server.js'

/**
 * How much the JustUsedTech office is used, for Koret's MyOfficeSpace operator desk.
 *
 * GET with "Authorization: Bearer <OFFICE_USAGE_SECRET>". Returns counts and
 * dates only: team size, reports filed, when the office started and when
 * anyone was last in it. Never a name, an email, or what any report says.
 * The secret is compared in constant time, and an unset or short secret
 * refuses every call rather than opening the route.
 */

function secretOk(given: string | undefined): boolean {
  const secret = process.env.OFFICE_USAGE_SECRET
  if (!secret || secret.length < 16) return false
  const a = createHash('sha256').update(given ?? '').digest()
  const b = createHash('sha256').update(`Bearer ${secret}`).digest()
  return timingSafeEqual(a, b)
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET')
    return res.status(405).json({ error: 'Method not allowed' })
  }
  if (!secretOk(req.headers.authorization)) return res.status(401).json({ error: 'Not authorised.' })

  const url = process.env.SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !serviceKey) {
    console.error('office/usage: needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY')
    return res.status(500).json({ error: 'Not set up.' })
  }
  const db = serviceClient(url, serviceKey)

  const [membersR, reportsR, firstR, lastR, seenR] = await Promise.all([
    db.from('office_members').select('user_id, active, added_at'),
    db.from('office_reports').select('id', { count: 'exact', head: true }),
    db.from('office_reports').select('submitted_at').order('submitted_at', { ascending: true }).limit(1),
    db.from('office_reports').select('submitted_at').order('submitted_at', { ascending: false }).limit(1),
    db.from('office_presence').select('last_seen_at').order('last_seen_at', { ascending: false }).limit(1),
  ])
  const err = membersR.error ?? reportsR.error ?? firstR.error ?? lastR.error ?? seenR.error
  if (err) {
    console.error('office/usage:', err.message)
    return res.status(500).json({ error: 'Could not read the office.' })
  }

  const members = (membersR.data ?? []) as { user_id: string; active: boolean; added_at: string }[]
  // A member counts as active only if their login is not switched off too.
  const ids = members.filter((m) => m.active).map((m) => m.user_id)
  const { data: live, error: liveErr } = ids.length
    ? await db.from('profiles').select('id').in('id', ids).is('deactivated_at', null)
    : { data: [] as { id: string }[], error: null }
  if (liveErr) {
    console.error('office/usage users:', liveErr.message)
    return res.status(500).json({ error: 'Could not read the office.' })
  }

  const first = (firstR.data as { submitted_at: string }[] | null)?.[0]?.submitted_at ?? null
  const lastReport = (lastR.data as { submitted_at: string }[] | null)?.[0]?.submitted_at ?? null
  const lastSeen = (seenR.data as { last_seen_at: string }[] | null)?.[0]?.last_seen_at ?? null
  const firstAdded = members.map((m) => m.added_at).sort()[0] ?? null
  const latest = (...xs: (string | null)[]) => xs.filter((x): x is string => !!x).sort().at(-1) ?? null
  const earliest = (...xs: (string | null)[]) => xs.filter((x): x is string => !!x).sort()[0] ?? null

  return res.status(200).json({
    people: members.length,
    active_people: (live ?? []).length,
    reports: reportsR.count ?? 0,
    since: earliest(firstAdded, first),
    last_active: latest(lastReport, lastSeen),
  })
}
