/**
 * Single-concurrency job queue. The daemon owns ONE browser; every operation
 * that touches it must be serialized so two tool calls never fight over the
 * page. Jobs run strictly FIFO; a rejecting job does not stall the queue.
 *
 * Framework-free and fully unit-testable (no Playwright, no Electron).
 */
export class JobQueue {
  private tail: Promise<unknown> = Promise.resolve()
  private pending = 0

  /** Number of jobs queued or running. */
  get size(): number {
    return this.pending
  }

  /**
   * Enqueue a job. Returns a promise that settles with the job's result.
   * The job does not start until all previously-enqueued jobs have settled.
   */
  enqueue<T>(job: () => Promise<T>): Promise<T> {
    this.pending++
    // Chain onto the tail regardless of whether the previous job resolved or
    // rejected, so one failure can't block the rest of the queue.
    const result = this.tail.then(job, job) as Promise<T>
    this.tail = result.then(
      () => undefined,
      () => undefined
    )
    void this.tail.then(() => {
      this.pending--
    })
    return result
  }
}
