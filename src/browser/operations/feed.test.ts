import { describe, expect, it } from 'vitest'
import type { Page, Response } from 'playwright-core'
import { collectFeed } from './feed'

type ResponseHandler = (response: Response) => void

function response(url: string, body: string, resourceType = 'fetch', ok = true): Response {
  return {
    ok: () => ok,
    url: () => url,
    text: async () => body,
    request: () => ({ resourceType: () => resourceType })
  } as unknown as Response
}

function feedPage(): Page {
  const handlers = new Set<ResponseHandler>()
  const pagination = ['page-1', 'page-2']
  let currentUrl = 'about:blank'

  const emit = (res: Response): void => {
    for (const handler of handlers) handler(res)
  }

  return {
    on: (event: string, handler: ResponseHandler) => {
      if (event === 'response') handlers.add(handler)
    },
    off: (event: string, handler: ResponseHandler) => {
      if (event === 'response') handlers.delete(handler)
    },
    goto: async (url: string) => {
      currentUrl = url
      emit(response('https://www.linkedin.com/feed/', '<html>initial</html>', 'document'))
    },
    url: () => currentUrl,
    waitForTimeout: async () => {},
    viewportSize: () => ({ width: 1200, height: 800 }),
    mouse: {
      move: async () => {},
      wheel: async () => {
        const next = pagination.shift()
        if (next) {
          emit(
            response(
              `https://www.linkedin.com/rsc-action/actions/pagination?sduiid=${next}.feed.mainFeed`,
              next
            )
          )
        }
      }
    }
  } as unknown as Page
}

describe('collectFeed', () => {
  it('captures the feed document and scroll pagination flights', async () => {
    const result = await collectFeed(feedPage(), { targetBatches: 2, maxScrolls: 5 })

    expect(result).toEqual({
      state: 'AUTHENTICATED',
      initialHtml: '<html>initial</html>',
      paginationBodies: ['page-1', 'page-2']
    })
  })

  it('returns the classified non-authenticated state without captured content', async () => {
    const page = {
      on: () => {},
      off: () => {},
      goto: async () => {},
      url: () => 'https://www.linkedin.com/checkpoint/challenge/',
      waitForTimeout: async () => {},
      viewportSize: () => null,
      mouse: { move: async () => {}, wheel: async () => {} }
    } as unknown as Page

    await expect(collectFeed(page)).resolves.toEqual({
      state: 'CHECKPOINT',
      initialHtml: null,
      paginationBodies: []
    })
  })
})
