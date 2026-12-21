import { Controller } from "@hotwired/stimulus"

const PROBE_TIMEOUT_MS = 3_000
const OFFLINE_POLL_INTERVAL_MS = 10_000
const MAX_TRANSIENT_FAILURES = 2

export default class extends Controller {
  static targets = [ "status", "retry", "navigationLink" ]
  static values = {
    shell: { type: Boolean, default: true }
  }

  connect() {
    this.checking = false
    this.consecutiveFailures = 0
    this.connected = !this.shellValue
    this.boundOnline = () => this.check()
    this.boundOffline = () => this.check({ immediate: true })
    this.boundFocus = () => this.check()
    this.boundNetworkError = () => this.check()
    this.boundVisibility = this.handleVisibilityChange.bind(this)
    this.boundCheck = () => this.check()

    window.addEventListener("online", this.boundOnline)
    window.addEventListener("offline", this.boundOffline)
    window.addEventListener("focus", this.boundFocus)
    window.addEventListener("sonzra:network-error", this.boundNetworkError)
    document.addEventListener("visibilitychange", this.boundVisibility)

    if (this.shellValue) {
      this.setConnectivityState("offline", { emit: false })
      this.startPolling()
      this.check()
    } else {
      this.setConnectivityState("online", { emit: false })
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        this.check({ immediate: true })
      }
    }
  }

  disconnect() {
    window.removeEventListener("online", this.boundOnline)
    window.removeEventListener("offline", this.boundOffline)
    window.removeEventListener("focus", this.boundFocus)
    window.removeEventListener("sonzra:network-error", this.boundNetworkError)
    document.removeEventListener("visibilitychange", this.boundVisibility)
    this.stopPolling()
    window.clearTimeout(this.reloadTimeout)
  }

  handleVisibilityChange() {
    if (document.visibilityState === "visible") {
      this.check({ fromBackground: true })
    }
  }

  preventNavigation(event) {
    event.preventDefault()
    this.showOffline()
  }

  async check(event) {
    const isDomEvent = typeof event?.preventDefault === "function"
    if (isDomEvent) event.preventDefault()

    const options = isDomEvent ? {} : (event || {})
    if (this.checking) return
    if (this.shellValue && this.connected) return

    this.checking = true
    if (this.shellValue || !this.connected) {
      this.setStatus("checking", "Checking connection…")
      this.retryTargets.forEach((target) => { target.disabled = true })
    }

    const abortController = new AbortController()
    const timer = window.setTimeout(() => abortController.abort(), PROBE_TIMEOUT_MS)
    try {
      const response = await fetch("/up", { cache: "no-store", signal: abortController.signal })
      if (!response.ok) throw new Error("Sonzra is unavailable")

      const wasOffline = !this.connected
      this.consecutiveFailures = 0
      this.connected = true
      this.stopPolling()
      this.setStatus("online", "Back online")
      this.retryTargets.forEach((target) => { target.hidden = true })
      this.setConnectivityState("online", { emit: wasOffline || this.shellValue })

      if (this.shellValue && !this.isAudioActivelyPlaying()) {
        this.reloadTimeout = window.setTimeout(() => window.location.reload(), 700)
      }
    } catch (error) {
      this.handleProbeFailure(error, options)
    } finally {
      window.clearTimeout(timer)
      this.checking = false
      if (!this.connected) {
        this.retryTargets.forEach((target) => { target.disabled = false })
      }
    }
  }

  handleProbeFailure(error, { immediate = false, fromBackground = false } = {}) {
    if (this.shellValue) {
      this.showOffline()
      this.startPolling()
      return
    }

    this.consecutiveFailures += 1
    const isAbort = error?.name === "AbortError"
    const navigatorOffline = typeof navigator !== "undefined" && navigator.onLine === false
    const shouldFlipOffline = immediate || fromBackground || isAbort || navigatorOffline || this.consecutiveFailures >= MAX_TRANSIENT_FAILURES

    if (shouldFlipOffline && this.connected) {
      this.connected = false
      this.setConnectivityState("offline", { emit: true })
      this.showOffline()
      this.startPolling()
    } else if (!this.connected) {
      this.showOffline()
    }
  }

  startPolling() {
    if (this.checkInterval) return
    this.checkInterval = window.setInterval(this.boundCheck, OFFLINE_POLL_INTERVAL_MS)
  }

  stopPolling() {
    if (!this.checkInterval) return
    window.clearInterval(this.checkInterval)
    this.checkInterval = null
  }

  isAudioActivelyPlaying() {
    const audio = document.querySelector("#player audio")
    return Boolean(audio && !audio.paused && !audio.ended)
  }

  setConnectivityState(state, { emit = true } = {}) {
    document.body.dataset.connectivityState = state
    if (emit) {
      window.dispatchEvent(new CustomEvent("sonzra:connectivity-change", {
        detail: { state, shell: this.shellValue }
      }))
    }
  }

  showOffline() {
    this.setStatus("offline", "Offline — downloads only")
  }

  setStatus(state, message) {
    this.statusTargets.forEach((target) => {
      target.dataset.state = state
      target.textContent = message
      target.title = message
      target.setAttribute("aria-label", message)
    })
  }
}
