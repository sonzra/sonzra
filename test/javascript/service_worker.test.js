import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

describe("offline service worker", () => {
  let handlers
  let cache

  beforeEach(async () => {
    handlers = {}
    cache = { match: vi.fn(async () => undefined), put: vi.fn(async () => undefined) }
    vi.stubGlobal("self", {
      addEventListener: (name, handler) => { handlers[name] = handler },
      skipWaiting: vi.fn(),
      clients: { claim: vi.fn() },
      location: { origin: "http://sonzra.test" }
    })
    vi.stubGlobal("caches", {
      open: vi.fn(async () => cache),
      keys: vi.fn(async () => []),
      delete: vi.fn(async () => true)
    })
    vi.stubGlobal("fetch", vi.fn(async () => ({ network: true })))

    vi.resetModules()
    await import("../../public/service-worker.js")
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("serves a downloaded audio copy before attempting the network", async () => {
    const downloadedAudio = { offline: true }
    cache.match.mockResolvedValue(downloadedAudio)
    const event = requestEvent("http://sonzra.test/server_connections/1/audio/track-1")

    handlers.fetch(event)

    await expect(event.response).resolves.toBe(downloadedAudio)
    expect(fetch).not.toHaveBeenCalled()
  })

  it("uses the normal stream when no offline copy exists", async () => {
    const event = requestEvent("http://sonzra.test/server_connections/1/audio/track-1")

    handlers.fetch(event)

    await expect(event.response).resolves.toEqual({ network: true })
    expect(fetch).toHaveBeenCalledWith(event.request)
  })

  it("serves from the ephemeral stream cache when no offline copy exists", async () => {
    const streamCopy = { stream: true }
    const offlineCache = { match: vi.fn(async () => undefined) }
    const streamCache = { match: vi.fn(async () => streamCopy) }
    caches.open.mockImplementation(async (name) => {
      if (name === "sonzra-offline-media-v1") return offlineCache
      if (name === "sonzra-stream-cache-v1") return streamCache
      return cache
    })
    const event = requestEvent("http://sonzra.test/server_connections/1/audio/track-1")

    handlers.fetch(event)

    await expect(event.response).resolves.toBe(streamCopy)
    expect(fetch).not.toHaveBeenCalled()
  })

  it("falls back to the normal stream when offline cache access fails", async () => {
    caches.open.mockRejectedValue(new Error("Cache unavailable"))
    const event = requestEvent("http://sonzra.test/server_connections/1/audio/track-1")

    handlers.fetch(event)

    await expect(event.response).resolves.toEqual({ network: true })
    expect(fetch).toHaveBeenCalledWith(event.request)
  })

  it("serves the requested byte range from a downloaded audio file", async () => {
    const headers = new Headers({ "Content-Type": "audio/mpeg" })
    cache.match.mockResolvedValue(new Response(new Uint8Array([ 10, 20, 30, 40 ]), { headers }))
    const event = requestEvent("http://sonzra.test/server_connections/1/audio/track-1", "bytes=1-2")

    handlers.fetch(event)

    const response = await event.response
    expect(response.status).toBe(206)
    expect(response.headers.get("Content-Range")).toBe("bytes 1-2/4")
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([ 20, 30 ])
  })

  it("does not intercept unrelated requests", () => {
    const event = requestEvent("http://sonzra.test/library/albums")

    handlers.fetch(event)

    expect(event.response).toBeUndefined()
  })

  it("retains app assets while connected and serves them from cache offline", async () => {
    const asset = { ok: true, clone: vi.fn(() => ({ cached: true })) }
    fetch.mockResolvedValueOnce(asset)
    const event = requestEvent("http://sonzra.test/icon-192.png")

    handlers.fetch(event)

    await expect(event.response).resolves.toBe(asset)
    expect(caches.open).toHaveBeenCalledWith("sonzra-offline-assets-v2")
    expect(cache.put).toHaveBeenCalledWith(event.request, expect.any(Object))

    const offlineAsset = { offline: true }
    cache.match.mockResolvedValueOnce(offlineAsset)
    fetch.mockRejectedValueOnce(new Error("Network unavailable"))
    const offlineEvent = requestEvent("http://sonzra.test/icon-192.png")

    handlers.fetch(offlineEvent)

    await expect(offlineEvent.response).resolves.toBe(offlineAsset)
  })

  it("replaces any unreachable app page with the Downloads-only offline screen", async () => {
    const offlineScreen = { offline: true }
    cache.match.mockResolvedValue(offlineScreen)
    fetch.mockRejectedValueOnce(new Error("Network unavailable"))
    const event = documentRequestEvent("http://sonzra.test/library/albums")

    handlers.fetch(event)

    await expect(event.response).resolves.toBe(offlineScreen)
  })

  it("returns an inline HTML recovery UI when navigation fails and no offline shell is cached", async () => {
    cache.match.mockResolvedValue(undefined)
    fetch.mockRejectedValueOnce(new Error("Network unavailable"))
    const event = documentRequestEvent("http://sonzra.test/library/albums")

    handlers.fetch(event)

    const response = await event.response
    expect(response.status).toBe(503)
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
    const body = await response.text()
    expect(body).toContain("<!DOCTYPE html>")
    expect(body).toContain("Sonzra is offline")
    expect(body).toContain("Retry Connection")
    expect(body).toContain("/up")
    expect(body).toContain("sonzra-mark")
  })

  it("prunes obsolete sonzra caches on activation", async () => {
    caches.keys.mockResolvedValue([
      "sonzra-offline-shell-v2",
      "sonzra-offline-assets-v1",
      "sonzra-offline-shell-v3",
      "sonzra-offline-assets-v2",
      "unrelated-cache"
    ])
    const waitUntilPromises = []
    const event = { waitUntil: vi.fn((promise) => waitUntilPromises.push(promise)) }

    handlers.activate(event)
    await Promise.all(waitUntilPromises)

    expect(caches.delete).toHaveBeenCalledWith("sonzra-offline-shell-v2")
    expect(caches.delete).toHaveBeenCalledWith("sonzra-offline-assets-v1")
    expect(caches.delete).not.toHaveBeenCalledWith("sonzra-offline-shell-v3")
    expect(caches.delete).not.toHaveBeenCalledWith("sonzra-offline-assets-v2")
    expect(caches.delete).not.toHaveBeenCalledWith("unrelated-cache")
    expect(self.clients.claim).toHaveBeenCalled()
  })

  it("aborts hanging navigation fetches after 4s and falls back to the offline shell", async () => {
    vi.useFakeTimers()
    const offlineScreen = { offline: true }
    cache.match.mockResolvedValue(offlineScreen)
    fetch.mockImplementation((_request, { signal } = {}) => new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
    }))
    const event = documentRequestEvent("http://sonzra.test/library/albums")

    handlers.fetch(event)
    await vi.advanceTimersByTimeAsync(4_000)

    await expect(event.response).resolves.toBe(offlineScreen)
    vi.useRealTimers()
  })

  it("does not intercept sub-page HTML fetches that are not full navigations", () => {
    const event = {
      request: {
        method: "GET",
        mode: "cors",
        url: "http://sonzra.test/library/albums",
        headers: new Headers({ Accept: "text/html" })
      },
      respondWith(response) { this.response = response }
    }

    handlers.fetch(event)

    expect(event.response).toBeUndefined()
  })

  it("serves cached fingerprinted /assets/* cache-first without hitting network", async () => {
    const cachedAsset = { cached: true }
    cache.match.mockResolvedValueOnce(cachedAsset)
    const event = requestEvent("http://sonzra.test/assets/redesign-abc123.css")

    handlers.fetch(event)

    await expect(event.response).resolves.toBe(cachedAsset)
    expect(fetch).not.toHaveBeenCalled()
  })

  it("fetches and caches uncached fingerprinted /assets/* only when response is ok", async () => {
    cache.match.mockResolvedValueOnce(undefined)
    const asset = { ok: true, clone: vi.fn(() => ({ cloned: true })) }
    fetch.mockResolvedValueOnce(asset)
    const event = requestEvent("http://sonzra.test/assets/redesign-abc123.css")

    handlers.fetch(event)

    await expect(event.response).resolves.toBe(asset)
    expect(cache.put).toHaveBeenCalledWith(event.request, { cloned: true })

    cache.put.mockClear()
    cache.match.mockResolvedValueOnce(undefined)
    const errorResponse = { ok: false, status: 500 }
    fetch.mockResolvedValueOnce(errorResponse)
    const failEvent = requestEvent("http://sonzra.test/assets/missing-abc123.css")

    handlers.fetch(failEvent)

    await expect(failEvent.response).resolves.toBe(errorResponse)
    expect(cache.put).not.toHaveBeenCalled()
  })

  it("aborts hanging non-fingerprinted asset fetches after 3s and falls back to cache", async () => {
    vi.useFakeTimers()
    const cachedIcon = { cached: true }
    cache.match.mockResolvedValueOnce(cachedIcon)
    fetch.mockImplementation((_request, { signal } = {}) => new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
    }))
    const event = requestEvent("http://sonzra.test/icon-192.png")

    handlers.fetch(event)
    await vi.advanceTimersByTimeAsync(3_000)

    await expect(event.response).resolves.toBe(cachedIcon)
    vi.useRealTimers()
  })

  function requestEvent(url, range = null) {
    return {
      request: { method: "GET", url, headers: new Headers(range ? { Range: range } : {}) },
      respondWith(response) { this.response = response }
    }
  }

  function documentRequestEvent(url) {
    const event = requestEvent(url)
    event.request.mode = "navigate"
    return event
  }
})
