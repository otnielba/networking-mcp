import { describe, it, expect } from 'vitest'
import { extractRehydration, walkText, rowText, parseRscProfile, mergeRscIntoProfile } from './rsc'
import type { Profile } from './profile'

/**
 * Build a `<script id="rehydrate-data">` block from flight rows. Each row is
 * `[id, value]`; values are JSON.stringify'd, joined with newlines, and the
 * resulting stream is sliced into `chunks` array elements — so tests can force a
 * row to straddle a chunk boundary (the real payload does this).
 */
function buildFlightHtml(rows: Array<[string, unknown]>, opts: { chunks?: number; title?: string; urn?: string } = {}): string {
  const stream = rows.map(([id, v]) => `${id}:${JSON.stringify(v)}`).join('\n')
  const chunks: string[] = []
  const n = opts.chunks ?? 1
  const size = Math.ceil(stream.length / n)
  for (let i = 0; i < stream.length; i += size) chunks.push(stream.slice(i, i + size))
  const payload = `window.__como_rehydration__ = ${JSON.stringify(chunks)}`
  const title = opts.title ? `<title>${opts.title}</title>` : ''
  const urn = opts.urn ? `<meta data-urn="urn:li:fsd_profile:${opts.urn}">` : ''
  return `<!doctype html><html><head>${title}</head><body>${urn}<script id="rehydrate-data">${payload}</script></body></html>`
}

// A React element in flight form: ["$", type, key, props].
const el = (type: string, children: unknown): unknown => ['$', type, null, { children }]

describe('extractRehydration', () => {
  it('parses rows out of the rehydration payload', () => {
    const html = buildFlightHtml([['0', el('div', ['Hello'])]])
    const flight = extractRehydration(html)
    expect(flight).not.toBeNull()
    expect(flight!.rows.has('0')).toBe(true)
  })

  it('reassembles a row that straddles an array-chunk boundary', () => {
    // The decisive bug: splitting each chunk on its own corrupts straddling rows.
    const html = buildFlightHtml([['0', el('div', ['About'])], ['1', el('p', ['A long paragraph of profile content here'])]], { chunks: 5 })
    const flight = extractRehydration(html)!
    expect(walkText(flight)).toContain('A long paragraph of profile content here')
  })

  it('skips client-module (I[…]) rows and returns null without a marker', () => {
    expect(extractRehydration('<html><body>no payload</body></html>')).toBeNull()
  })
})

describe('walkText / rowText', () => {
  it('collects children text, resolves $L pointers, and drops pointer/undefined junk', () => {
    const html = buildFlightHtml([
      ['0', el('div', ['Real text', '$L5', '$undefined', '$3d:props:children:0'])],
      ['5', el('span', ['Resolved via ref'])]
    ])
    const flight = extractRehydration(html)!
    const text = rowText(flight, '0')
    expect(text).toContain('Real text')
    expect(text).toContain('Resolved via ref') // $L5 resolved
    expect(text.some((l) => l.startsWith('$'))).toBe(false) // no pointer leaked
  })

  it('does not emit className/identifier props, only children', () => {
    const html = buildFlightHtml([['0', ['$', 'div', null, { className: 'ember123 hashed', children: ['Visible'] }]]])
    const flight = extractRehydration(html)!
    expect(rowText(flight, '0')).toEqual(['Visible'])
  })
})

// One experience row holding two real entries, then the "people also viewed"
// sidebar (date-less, degree-badged) and the global footer — both must be
// trimmed so they don't pollute the last entry. Row "0" supplies the footer set.
const FOOTER = el('footer', ['About', 'Accessibility', 'Careers'])
const EXPERIENCE_ROW = el('section', [
  'Experience',
  el('span', ['Senior Engineer']),
  el('span', ['Acme Inc.']), // company ending in "." — must NOT be filtered as prose
  el('span', ['Jan 2020 - Present · 4 yrs']),
  el('span', ['Remote']),
  el('span', ['Founder']),
  '$L7', // company via pointer
  el('span', ['2015 - 2019']),
  'More profiles for you',
  el('span', ['Jane Doe']),
  '· 2nd',
  el('span', ['CTO at Foo']),
  'About',
  'Accessibility',
  'Careers'
])

describe('parseRscProfile', () => {
  const main = buildFlightHtml([['0', el('div', ['ignored'])]], { title: 'Test User | LinkedIn', urn: 'ACoAAABCDEFGHIJKLMNOP' })
  const experience = buildFlightHtml([
    ['0', FOOTER],
    ['2a', EXPERIENCE_ROW],
    ['7', el('span', ['Beta Co.'])]
  ])

  it('recovers name from <title> and urn from the document', () => {
    const rsc = parseRscProfile(main, experience, 'https://www.linkedin.com/in/testuser/')!
    expect(rsc.name).toBe('Test User')
    expect(rsc.urn).toBe('ACoAAABCDEFGHIJKLMNOP')
    expect(rsc.slug).toBe('testuser')
  })

  it('extracts the full experience list, resolving pointers and trimming the sidebar/footer', () => {
    const rsc = parseRscProfile(main, experience, 'https://www.linkedin.com/in/testuser/')!
    expect(rsc.experience).toHaveLength(2)
    expect(rsc.experience[0]).toMatchObject({ title: 'Senior Engineer', company: { name: 'Acme Inc.' } })
    expect(rsc.experience[0].dateRange.isCurrent).toBe(true)
    expect(rsc.experience[0].location).toBe('Remote')
    expect(rsc.experience[1]).toMatchObject({ title: 'Founder', company: { name: 'Beta Co.' } }) // $L7 resolved
    // The sidebar person and footer never become an entry or a description.
    expect(rsc.experience.map((e) => e.title)).not.toContain('Jane Doe')
    expect(JSON.stringify(rsc.experience)).not.toContain('More profiles for you')
  })

  it('returns null when neither page carries a flight payload', () => {
    expect(parseRscProfile('<html></html>', '<html></html>', 'https://x/in/y/')).toBeNull()
  })
})

describe('mergeRscIntoProfile', () => {
  const dom: Profile = {
    url: 'https://www.linkedin.com/in/testuser/',
    name: 'Test User',
    headline: 'Engineer',
    location: 'NYC',
    about: 'About me',
    experience: [
      { title: 'Old Preview Role', company: { name: 'PreviewCo' }, dateRange: { start: { year: 2020 }, end: null, isCurrent: true } }
    ],
    education: [{ school: { name: 'State University' }, dateRange: { start: null, end: null, isCurrent: false } }]
  }

  it('overlays urn + full experience and keeps rendered headline/about/education', () => {
    const merged = mergeRscIntoProfile(dom, {
      urn: 'ACoAA123',
      experience: [
        { title: 'CEO', company: { name: 'NewCo' }, dateRange: { start: { year: 2022 }, end: null, isCurrent: true } },
        { title: 'Engineer', company: { name: 'OldCo' }, dateRange: { start: { year: 2018 }, end: { year: 2022 }, isCurrent: false } }
      ]
    })
    expect(merged.urn).toBe('ACoAA123')
    expect(merged.experience).toHaveLength(2) // full RSC list, not the preview
    expect(merged.currentCompany?.name).toBe('NewCo') // recomputed from the winning experience
    expect(merged.about).toBe('About me') // untouched — RSC never carries it
    expect(merged.education).toHaveLength(1)
  })

  it('falls back to the rendered preview when RSC recovered no experience', () => {
    const merged = mergeRscIntoProfile(dom, { urn: 'ACoAA123', experience: [] })
    expect(merged.experience[0].title).toBe('Old Preview Role')
  })

  it('passes the rendered profile through unchanged when RSC is null', () => {
    expect(mergeRscIntoProfile(dom, null)).toBe(dom)
  })
})
