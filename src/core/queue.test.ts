import { describe, it, expect } from 'vitest'
import { JobQueue } from './queue'

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('JobQueue', () => {
  it('runs jobs strictly in FIFO order', async () => {
    const q = new JobQueue()
    const order: number[] = []
    const jobs = [1, 2, 3].map((n) =>
      q.enqueue(async () => {
        await tick(15 - n * 4) // later jobs would finish first if run concurrently
        order.push(n)
      })
    )
    await Promise.all(jobs)
    expect(order).toEqual([1, 2, 3])
  })

  it('never runs two jobs concurrently', async () => {
    const q = new JobQueue()
    let active = 0
    let maxActive = 0
    const jobs = Array.from({ length: 5 }, () =>
      q.enqueue(async () => {
        active++
        maxActive = Math.max(maxActive, active)
        await tick(5)
        active--
      })
    )
    await Promise.all(jobs)
    expect(maxActive).toBe(1)
  })

  it('a rejecting job does not stall the queue', async () => {
    const q = new JobQueue()
    const ran: string[] = []
    const failed = q.enqueue(async () => {
      throw new Error('boom')
    })
    const after = q.enqueue(async () => {
      ran.push('after')
    })
    await expect(failed).rejects.toThrow('boom')
    await after
    expect(ran).toEqual(['after'])
  })

  it('tracks size and returns the job result', async () => {
    const q = new JobQueue()
    const p = q.enqueue(async () => 42)
    expect(q.size).toBe(1)
    expect(await p).toBe(42)
    await tick()
    expect(q.size).toBe(0)
  })
})
