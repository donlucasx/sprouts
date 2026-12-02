import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('@/lib/session', () => ({ loadSession: async () => null }))
import { api, ApiError, API_UNANSWERED, API_TIMEOUT_MS } from '@/lib/api'

const answer = (status: number, body: string) => vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })))
async function failure(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p
  } catch (e) {
    return e as ApiError
  }
  throw new Error('did not throw')
}
afterEach(() => vi.unstubAllGlobals())

describe('api(): an error body that is not JSON', () => {
  it('a Vercel timeout page becomes the unknown-outcome sentence, never "Nothing moved."', async () => {
    answer(504, '<html><body>An error occurred with your deployment FUNCTION_INVOCATION_TIMEOUT</body></html>')
    const e = await failure(api('/api/moves/confirm', { method: 'POST', auth: false }))
    expect(e).toBeInstanceOf(ApiError)
    expect(e.status).toBe(504)
    expect(e.message).toBe("Sprouts didn't answer. Check Home in a minute.")
    expect(e.message).not.toContain('Nothing moved')
    expect(API_UNANSWERED).toBe(e.message)
  })
  it('an empty error body is the same sentence for a 5xx, and the plain one for a 4xx', async () => {
    answer(502, '')
    expect((await failure(api('/x', { auth: false }))).message).toBe(API_UNANSWERED)
    answer(404, '')
    expect((await failure(api('/x', { auth: false }))).message).toBe('Request failed (404).')
  })
  it('a 200 with a non-JSON body is also unanswered', async () => {
    answer(200, 'not json')
    expect((await failure(api('/x', { auth: false }))).message).toBe(API_UNANSWERED)
  })
  it('a dropped connection is the unknown-outcome sentence too', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Network request failed') }))
    const e = await failure(api('/x', { auth: false }))
    expect(e).toBeInstanceOf(ApiError)
    expect(e.message).toBe(API_UNANSWERED)
  })
  it('a null, number or array body is unanswered, not a TypeError that reads as "Nothing moved."', async () => {
    for (const body of ['null', '42', '[]', 'true']) {
      answer(500, body)
      const e = await failure(api('/x', { auth: false }))
      expect(e).toBeInstanceOf(ApiError)
      expect(e.message).toBe(API_UNANSWERED)
    }
    answer(200, 'null')
    expect((await failure(api('/x', { auth: false }))).message).toBe(API_UNANSWERED)
  })
  it('a valid JSON error is unchanged, and carries its body', async () => {
    answer(409, JSON.stringify({ error: 'Back in your wallet.', partial: true, unwrapTransaction: 'AAA' }))
    const e = await failure(api('/x', { auth: false }))
    expect(e.status).toBe(409)
    expect(e.message).toBe('Back in your wallet.')
    expect(e.body).toEqual({ error: 'Back in your wallet.', partial: true, unwrapTransaction: 'AAA' })
  })
  it('P8: a JSON error surfaces its machine code; an older API without one leaves it undefined', async () => {
    answer(409, JSON.stringify({ error: 'No delegation found for this wallet yet. Sign the approval first.', code: 'no_delegation' }))
    const e = await failure(api('/x', { auth: false }))
    expect(e.code).toBe('no_delegation')
    expect(e.message).toBe('No delegation found for this wallet yet. Sign the approval first.')
    answer(409, JSON.stringify({ error: 'No delegation found for this wallet yet. Sign the approval first.' }))
    expect((await failure(api('/x', { auth: false }))).code).toBeUndefined()
    answer(409, JSON.stringify({ error: 'x', code: 42 }))
    expect((await failure(api('/x', { auth: false }))).code).toBeUndefined()
    answer(504, '<html>timeout</html>')
    expect((await failure(api('/x', { auth: false }))).code).toBeUndefined()
  })
  it('a valid JSON success is returned', async () => {
    answer(200, '{"ok":1}')
    expect(await api('/x', { auth: false })).toEqual({ ok: 1 })
  })
})

// 12-02 (app-wide audit): RN fetch has no timeout; a hung request used to leave a confirm spinner up for good.
describe('api(): a request that never answers', () => {
  const hang = () => vi.stubGlobal('fetch', vi.fn((_u: string, init: { signal?: AbortSignal }) => new Promise((_r, reject) => {
    init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })))
  })))
  it('gives up after API_TIMEOUT_MS with the unknown-outcome sentence (never "Nothing moved")', async () => {
    vi.useFakeTimers()
    try {
      hang()
      const p = failure(api('/api/withdraw/confirm', { method: 'POST', auth: false }))
      await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS + 1)
      const e = await p
      expect(e).toBeInstanceOf(ApiError)
      expect(e.status).toBe(0)
      expect(e.message).toBe(API_UNANSWERED)
      expect(API_TIMEOUT_MS).toBe(75_000)   // above every user route's 60 s maxDuration
    } finally {
      vi.useRealTimers()
    }
  })
  it("a caller's own signal is used as is (no timeout of ours), and its abort is rethrown unchanged", async () => {
    hang()
    const c = new AbortController()
    const p = api('/x', { auth: false, signal: c.signal }).catch((e) => e)
    c.abort()
    expect(((await p) as Error).name).toBe('AbortError')
  })
})
