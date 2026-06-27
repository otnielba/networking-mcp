import { describe, expect, it } from 'vitest'
import type { Page, Response } from 'playwright-core'
import { collectConversations, collectThread } from './messaging'

type ResponseHandler = (response: Response) => void

const GQL = 'https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql'

function response(body: string, ok = true): Response {
  return {
    ok: () => ok,
    url: () => GQL,
    text: async () => body
  } as unknown as Response
}

function pageWithGoto(onGoto: (url: string, emit: (response: Response) => void) => void): Page {
  const handlers = new Set<ResponseHandler>()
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
      onGoto(url, emit)
    },
    url: () => currentUrl,
    waitForTimeout: async () => {},
    viewportSize: () => ({ width: 1000, height: 700 }),
    mouse: {
      move: async () => {},
      wheel: async () => {}
    }
  } as unknown as Page
}

describe('collectConversations', () => {
  it('captures only messaging conversation-list GraphQL bodies', async () => {
    const listBody = '{"data":{"messengerConversationsByCategoryQuery":{"elements":[]}}}'
    const page = pageWithGoto((_url, emit) => {
      emit(response('{"data":{"presence":{"elements":[]}}}'))
      emit(response(listBody))
    })

    const result = await collectConversations(page)

    expect(result).toEqual({
      state: 'AUTHENTICATED',
      bodies: [listBody]
    })
  })
})

describe('collectThread', () => {
  it('resolves a conversation from the inbox and keeps only the target thread message body', async () => {
    const listBody = '{"data":{"messengerConversationsBySyncToken":{"elements":[]}}}'
    const otherThread = '{"data":{"messengerMessagesByConversation":{"elements":[]}},"backendConversationUrn":"2-other"}'
    const targetThread = '{"data":{"messengerMessagesByConversation":{"elements":[]}},"backendConversationUrn":"2-target"}'
    const page = pageWithGoto((url, emit) => {
      if (url.endsWith('/messaging/')) {
        emit(response(listBody))
        emit(response(otherThread))
      } else if (url.includes('/messaging/thread/2-target/')) {
        emit(response(targetThread))
      }
    })

    const result = await collectThread(page, () => ({ conversationId: 'urn:li:msg_conversation:(me,2-target)', threadId: '2-target' }))

    expect(result).toEqual({
      state: 'AUTHENTICATED',
      listBody,
      conversationId: 'urn:li:msg_conversation:(me,2-target)',
      messageBodies: [targetThread]
    })
  })

  it('returns not-found shape when the resolver cannot pick a thread', async () => {
    const listBody = '{"data":{"messengerConversationsByCategoryQuery":{"elements":[]}}}'
    const page = pageWithGoto((_url, emit) => emit(response(listBody)))

    const result = await collectThread(page, () => null)

    expect(result).toEqual({
      state: 'AUTHENTICATED',
      listBody,
      conversationId: null,
      messageBodies: []
    })
  })
})
