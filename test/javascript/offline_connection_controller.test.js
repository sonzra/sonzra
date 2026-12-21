import { Application } from "@hotwired/stimulus"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import OfflineConnectionController from "../../app/javascript/controllers/offline_connection_controller.js"

describe("offline connection controller", () => {
  let application
  let controller
  let fetchMock

  beforeEach(async () => {
    vi.useFakeTimers()
    fetchMock = vi.fn(async () => { throw new Error("Offline") })
    vi.stubGlobal("fetch", fetchMock)
    document.body.innerHTML = `
      <main data-controller="offline-connection">
        <span data-offline-connection-target="status"></span>
        <button data-offline-connection-target="retry"></button>
        <a href="/library/albums" data-offline-connection-target="navigationLink"></a>
      </main>
    `
    application = Application.start()
    application.register("offline-connection", OfflineConnectionController)
    await Promise.resolve()
    controller = application.getControllerForElementAndIdentifier(document.querySelector("[data-controller='offline-connection']"), "offline-connection")
  })

  afterEach(() => {
    application?.stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("keeps server navigation disabled while Sonzra is unreachable", async () => {
    await Promise.resolve()
    const event = { preventDefault: vi.fn() }

    controller.preventNavigation(event)

    expect(event.preventDefault).toHaveBeenCalled()
    expect(document.querySelector("[data-offline-connection-target='status']").textContent).toBe("Offline — downloads only")
  })

  it("shows a green reconnection state when the health endpoint succeeds", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true })

    await controller.check()

    const status = document.querySelector("[data-offline-connection-target='status']")
    expect(fetchMock).toHaveBeenLastCalledWith("/up", expect.objectContaining({ cache: "no-store" }))
    expect(status.dataset.state).toBe("online")
    expect(status.textContent).toBe("Back online")
    expect(document.querySelector("[data-offline-connection-target='retry']").hidden).toBe(true)
  })

  it("checks connection when document becomes visible", async () => {
    fetchMock.mockClear()
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true })

    document.dispatchEvent(new Event("visibilitychange"))

    expect(fetchMock).toHaveBeenCalledWith("/up", expect.objectContaining({ cache: "no-store" }))
  })

  it("does not check connection when document becomes hidden", async () => {
    fetchMock.mockClear()
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true })

    document.dispatchEvent(new Event("visibilitychange"))

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("checks connection when window receives focus", async () => {
    fetchMock.mockClear()

    window.dispatchEvent(new Event("focus"))

    expect(fetchMock).toHaveBeenCalledWith("/up", expect.objectContaining({ cache: "no-store" }))
  })

  it("synchronizes multiple status and retry targets across the page", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true })
    document.body.innerHTML = `
      <main data-controller="offline-connection">
        <span data-offline-connection-target="status" id="status-1"></span>
        <span data-offline-connection-target="status" id="status-2"></span>
        <button data-offline-connection-target="retry" id="retry-1"></button>
        <button data-offline-connection-target="retry" id="retry-2"></button>
      </main>
    `
    await Promise.resolve()
    await Promise.resolve()

    const status1 = document.getElementById("status-1")
    const status2 = document.getElementById("status-2")
    const retry1 = document.getElementById("retry-1")
    const retry2 = document.getElementById("retry-2")

    expect(status1.textContent).toBe("Back online")
    expect(status2.textContent).toBe("Back online")
    expect(status1.dataset.state).toBe("online")
    expect(status2.dataset.state).toBe("online")
    expect(retry1.hidden).toBe(true)
    expect(retry2.hidden).toBe(true)
  })
})

describe("global offline detection mode (#51)", () => {
  let application
  let controller
  let fetchMock

  beforeEach(async () => {
    vi.useFakeTimers()
    fetchMock = vi.fn(async () => ({ ok: true }))
    vi.stubGlobal("fetch", fetchMock)
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true })
    document.body.className = ""
    delete document.body.dataset.connectivityState
    document.body.innerHTML = `
      <main data-controller="offline-connection" data-offline-connection-shell-value="false">
        <span data-offline-connection-target="status"></span>
      </main>
    `
    application = Application.start()
    application.register("offline-connection", OfflineConnectionController)
    await Promise.resolve()
    controller = application.getControllerForElementAndIdentifier(
      document.querySelector("[data-controller='offline-connection']"),
      "offline-connection"
    )
  })

  afterEach(() => {
    application?.stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("starts online without polling when navigator.onLine is true", async () => {
    expect(document.body.dataset.connectivityState).toBe("online")
    expect(fetchMock).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(20_000)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("flips offline after 2 transient probe failures even when navigator.onLine stays true", async () => {
    const events = []
    window.addEventListener("sonzra:connectivity-change", (e) => events.push(e.detail))
    fetchMock.mockRejectedValue(new Error("Network error"))

    await controller.check()
    expect(document.body.dataset.connectivityState).toBe("online")

    await controller.check()
    expect(document.body.dataset.connectivityState).toBe("offline")
    expect(events[events.length - 1]).toMatchObject({ state: "offline" })
  })

  it("flips offline immediately on timeout (AbortError) or when returning from background in Airplane Mode", async () => {
    fetchMock.mockImplementationOnce((_url, { signal } = {}) => new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
    }))

    const pending = controller.check()
    await vi.advanceTimersByTimeAsync(3_000)
    await pending

    expect(document.body.dataset.connectivityState).toBe("offline")
  })

  it("probes /up on sonzra:network-error hint", async () => {
    fetchMock.mockClear()
    window.dispatchEvent(new CustomEvent("sonzra:network-error"))
    await Promise.resolve()

    expect(fetchMock).toHaveBeenCalledWith("/up", expect.objectContaining({ cache: "no-store" }))
  })

  it("recovers online without auto-reloading inside the normal app and stops polling", async () => {
    fetchMock.mockRejectedValue(new Error("Offline"))
    await controller.check({ immediate: true })
    expect(document.body.dataset.connectivityState).toBe("offline")

    const events = []
    window.addEventListener("sonzra:connectivity-change", (e) => events.push(e.detail))
    fetchMock.mockResolvedValue({ ok: true })
    await vi.advanceTimersByTimeAsync(10_000)

    expect(document.body.dataset.connectivityState).toBe("online")
    expect(events[events.length - 1]).toMatchObject({ state: "online" })

    fetchMock.mockClear()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
