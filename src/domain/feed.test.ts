import { describe, it, expect } from 'vitest'
import { parseFeed, parseFeedPagination, dedupeFeedPosts } from './feed'

/**
 * Build a /feed/ document from synthetic flight rows — the same
 * `__como_rehydration__` mechanism the real page uses, with NO real personal
 * data (so it's committed and runs in CI). Mirrors the captured structure: each
 * post is one row carrying `feed-full-update`, with text tagged by the nearest
 * `viewTrackingSpecs.viewName` (feed-actor / feed-actor-sub-description /
 * feed-commentary), an actor NavigateToUrl, and the activity URN.
 */
function buildFeedHtml(rows: Array<[string, unknown]>): string {
  const stream = rows.map(([id, v]) => `${id}:${JSON.stringify(v)}`).join('\n')
  const payload = `window.__como_rehydration__ = ${JSON.stringify([stream])}`
  return `<!doctype html><html><body><script id="rehydrate-data">${payload}</script></body></html>`
}

/** An SDUI node that scopes its children under a viewName. */
const view = (viewName: string, children: unknown[]): unknown => [
  '$',
  'div',
  null,
  { viewTrackingSpecs: { viewName }, children }
]

/** A node carrying an actor NavigateToUrl (binds the author profile url). */
const actorLink = (slug: string, children: unknown[]): unknown => [
  '$',
  'div',
  null,
  {
    viewTrackingSpecs: { viewName: 'feed-actor-image' },
    onTap: { $type: 'proto.sdui.actions.core.NavigateToUrl', url: `https://www.linkedin.com/in/${slug}/` },
    children
  }
]

/** A vector-image avatar payload (rootUrl + renditions), as LinkedIn encodes it. */
const avatar = (slug: string): unknown => ({
  rootUrl: `https://media.licdn.com/dms/image/v2/${slug}/profile-displayphoto-`,
  imageRenditions: [
    { width: 100, suffixUrl: 'scale_100/x' },
    { width: 400, suffixUrl: 'scale_400/x' },
    { width: 800, suffixUrl: 'crop_800/x' }
  ]
})

/** A full post row mirroring the captured shape. */
const post = (opts: {
  slug: string
  name: string
  degree?: string
  headline?: string
  time?: string
  body: string
  activityId: string
}): unknown =>
  view('feed-full-update', [
    'Feed post',
    actorLink(opts.slug, [avatar(opts.slug)]),
    view('feed-actor', [opts.name, ...(opts.degree ? [opts.degree] : [])]),
    ...(opts.headline ? [opts.headline] : []),
    ...(opts.time ? [view('feed-actor-sub-description', [opts.time])] : []),
    view('feed-commentary', [opts.body]),
    // tracking metadata carrying the activity urn (not under children, but present in the row)
    ['$', 'span', null, { 'data-urn': `urn:li:activity:${opts.activityId}`, children: [] }]
  ])

describe('parseFeed', () => {
  it('returns [] when there is no flight payload', () => {
    expect(parseFeed('<html><body>no rehydration here</body></html>')).toEqual([])
  })

  it('parses a post: author, body, time, degree, activity url', () => {
    const html = buildFeedHtml([
      [
        '1',
        post({
          slug: 'jane-doe',
          name: 'Jane Doe',
          degree: '• 1st',
          headline: 'Partner at Example Ventures | ex-Founder',
          time: '11h •',
          body: 'We just shipped something I am proud of.',
          activityId: '7476346716842164225'
        })
      ]
    ])
    const posts = parseFeed(html)
    expect(posts).toHaveLength(1)
    const p = posts[0]
    expect(p.author.name).toBe('Jane Doe')
    expect(p.author.slug).toBe('jane-doe')
    expect(p.author.url).toBe('https://www.linkedin.com/in/jane-doe/')
    expect(p.author.connectionDegree).toBe(1)
    expect(p.author.headline).toBe('Partner at Example Ventures | ex-Founder')
    expect(p.author.imageUrl).toContain('scale_400/x')
    expect(p.text).toBe('We just shipped something I am proud of.')
    expect(p.postedAt).toBe('11h')
    expect(p.activityUrn).toBe('urn:li:activity:7476346716842164225')
    expect(p.url).toBe('https://www.linkedin.com/feed/update/urn:li:activity:7476346716842164225/')
  })

  it('parses multiple posts in feed order and flags edited', () => {
    const html = buildFeedHtml([
      ['1', post({ slug: 'a-one', name: 'Aaron One', degree: '• 1st', time: '3h •', body: 'first', activityId: '111' })],
      ['2', post({ slug: 'b-two', name: 'Bella Two', degree: '• 2nd', time: '1d • Edited •', body: 'second', activityId: '222' })]
    ])
    const posts = parseFeed(html)
    expect(posts.map((p) => p.author.name)).toEqual(['Aaron One', 'Bella Two'])
    expect(posts[1].author.connectionDegree).toBe(2)
    expect(posts[1].postedAt).toBe('1d')
    expect(posts[1].edited).toBe(true)
    expect(posts[0].edited).toBeUndefined()
  })

  it('dedupes posts sharing an activity urn', () => {
    const html = buildFeedHtml([
      ['1', post({ slug: 'a-one', name: 'Aaron One', time: '3h', body: 'dup', activityId: '999' })],
      ['2', post({ slug: 'a-one', name: 'Aaron One', time: '3h', body: 'dup', activityId: '999' })]
    ])
    expect(parseFeed(html)).toHaveLength(1)
  })

  it('drops a post with no author name', () => {
    const html = buildFeedHtml([
      ['1', view('feed-full-update', [view('feed-commentary', ['orphan body with no actor'])])]
    ])
    expect(parseFeed(html)).toEqual([])
  })
})

/** A raw RSC flight stream (the wrapper-free pagination body) from rows. */
function buildFlightStream(rows: Array<[string, unknown]>): string {
  return rows.map(([id, v]) => `${id}:${JSON.stringify(v)}`).join('\n')
}

describe('parseFeedPagination', () => {
  it('parses the wrapper-free pagination flight body', () => {
    // A leading client-module line ("1:I[…]") as the real payload starts with —
    // the parser must skip it and still find the post row.
    const body =
      '1:I["abc",[],"default"]\n' +
      buildFlightStream([
        ['2', post({ slug: 'p-three', name: 'Pat Three', degree: '• 1st', time: '2h', body: 'paged in', activityId: '333' })]
      ])
    const posts = parseFeedPagination(body)
    expect(posts).toHaveLength(1)
    expect(posts[0].author.name).toBe('Pat Three')
    expect(posts[0].activityUrn).toBe('urn:li:activity:333')
  })

  it('returns [] for a non-flight body', () => {
    expect(parseFeedPagination('not a flight at all')).toEqual([])
  })
})

describe('dedupeFeedPosts', () => {
  it('merges sources keeping first-seen order, deduping by activity urn', () => {
    const initial = parseFeed(
      buildFeedHtml([['1', post({ slug: 'a-one', name: 'Aaron One', time: '3h', body: 'a', activityId: '111' })]])
    )
    const paged = parseFeedPagination(
      buildFlightStream([
        ['1', post({ slug: 'a-one', name: 'Aaron One', time: '3h', body: 'a', activityId: '111' })], // dup
        ['2', post({ slug: 'b-two', name: 'Bella Two', time: '5h', body: 'b', activityId: '222' })]
      ])
    )
    const merged = dedupeFeedPosts([...initial, ...paged])
    expect(merged.map((p) => p.activityUrn)).toEqual(['urn:li:activity:111', 'urn:li:activity:222'])
  })
})
