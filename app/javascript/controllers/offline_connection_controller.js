import { Controller } from "@hotwired/stimulus"

const PROBE_TIMEOUT_MS = 3_000
const OFFLINE_POLL_INTERVAL_MS = 10_000
const MAX_TRANSIENT_FAILURES = 2
const MANUAL_OFFLINE_KEY = "sonzra:manual-offline-mode"

export default class extends Controller {
  static targets = [ "status", "retry", "navigationLink", "banner", "bannerMessage", "exitOffline", "manualToggle" ]
  static values = {
    shell: { type: Boolean, default: true }
  }

  connect() {
    this.checking = false
    this.consecutiveFailures = 0
    this.manualOffline = this.readManualOffline()
    this.serverReachable = !this.shellValue && !this.manualOffline
    this.connected = !this.shellValue && !this.manualOffline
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

    this.syncManualToggleState()

    if (this.manualOffline) {
      this.setConnectivityState("offline", { emit: false, manual: true, serverReachable: false })
      this.updateBanner("Offline Mode on", { showRetry: false, showExit: true })
      this.startPolling()
    } else if (this.shellValue) {
      this.setConnectivityState("offline", { emit: false, manual: false, serverReachable: false })
      this.startPolling()
      this.check()
    } else {
      this.setConnectivityState("online", { emit: false, manual: false, serverReachable: true })
      this.hideBanner()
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

  toggleManualOffline(event) {
    event?.preventDefault()
    if (this.manualOffline) {
      this.disableManualOffline()
    } else {
      this.enableManualOffline()
    }
  }

  enableManualOffline() {
    this.manualOffline = true
    this.connected = false
    this.writeManualOffline(true)
    this.syncManualToggleState()
    this.setStatus("offline", "Offline Mode on")
    this.updateBanner("Offline Mode on", { showRetry: false, showExit: true })
    this.setConnectivityState("offline", { emit: true, manual: true, serverReachable: false })
    this.startPolling()
  }

  disableManualOffline() {
    this.manualOffline = false
    this.consecutiveFailures = 0
    this.writeManualOffline(false)
    this.syncManualToggleState()
    this.connected = true
    this.serverReachable = true
    this.stopPolling()
    this.hideBanner()
    this.setStatus("online", "Back online")
    this.setConnectivityState("online", { emit: true, manual: false, serverReachable: true })
  }

  async check(event) {
    const isDomEvent = typeof event?.preventDefault === "function"
    if (isDomEvent) event.preventDefault()

    const options = isDomEvent ? {} : (event || {})
    if (this.checking) return
    if (this.shellValue && !this.manualOffline && this.connected) return

    this.checking = true
    if ((this.shellValue || !this.connected) && !this.manualOffline) {
      this.setStatus("checking", "Checking connection…")
      this.retryTargets.forEach((target) => { target.disabled = true })
    }

    const abortController = new AbortController()
    const timer = window.setTimeout(() => abortController.abort(), PROBE_TIMEOUT_MS)
    try {
      const response = await fetch("/up", { cache: "no-store", signal: abortController.signal })
      if (!response.ok) throw new Error("Sonzra is unavailable")

      this.serverReachable = true
      this.consecutiveFailures = 0

      if (this.manualOffline) {
        this.updateBanner("Back online — Exit Offline Mode?", { showRetry: false, showExit: true })
        return
      }

      const wasOffline = !this.connected
      this.connected = true
      this.stopPolling()
      this.hideBanner()
      this.setStatus("online", "Back online")
      this.retryTargets.forEach((target) => { target.hidden = true })
      this.setConnectivityState("online", { emit: wasOffline || this.shellValue, manual: false, serverReachable: true })

      if (this.shellValue && !this.isAudioActivelyPlaying()) {
        this.reloadTimeout = window.setTimeout(() => window.location.reload(), 700)
      }
    } catch (error) {
      this.serverReachable = false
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
    if (this.manualOffline) {
      this.updateBanner("Offline Mode on", { showRetry: false, showExit: true })
      this.startPolling()
      return
    }

    if (this.shellValue) {
      this.showOffline()
      this.updateBanner("Offline — playing downloads only", { showRetry: true, showExit: false })
      this.startPolling()
      return
    }

    this.consecutiveFailures += 1
    const isAbort = error?.name === "AbortError"
    const navigatorOffline = typeof navigator !== "undefined" && navigator.onLine === false
    const shouldFlipOffline = immediate || fromBackground || isAbort || navigatorOffline || this.consecutiveFailures >= MAX_TRANSIENT_FAILURES

    if (shouldFlipOffline && this.connected) {
      this.connected = false
      this.setConnectivityState("offline", { emit: true, manual: false, serverReachable: false })
      this.showOffline()
      this.updateBanner("Offline — playing downloads only", { showRetry: true, showExit: false })
      this.startPolling()
    } else if (!this.connected) {
      this.showOffline()
      this.updateBanner("Offline — playing downloads only", { showRetry: true, showExit: false })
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

  setConnectivityState(state, { emit = true, manual = this.manualOffline, serverReachable = this.serverReachable } = {}) {
    document.body.dataset.connectivityState = state
    document.body.dataset.manualOfflineMode = String(Boolean(manual))
    if (emit) {
      window.dispatchEvent(new CustomEvent("sonzra:connectivity-change", {
        detail: { state, manual: Boolean(manual), serverReachable: Boolean(serverReachable), shell: this.shellValue }
      }))
    }
  }

  updateBanner(message, { showRetry = false, showExit = false } = {}) {
    this.bannerTargets.forEach((banner) => { banner.hidden = false })
    this.bannerMessageTargets.forEach((target) => { target.textContent = message })
    this.retryTargets.forEach((target) => { target.hidden = !showRetry })
    this.exitOfflineTargets.forEach((target) => { target.hidden = !showExit })
  }

  hideBanner() {
    this.bannerTargets.forEach((banner) => { banner.hidden = true })
    this.exitOfflineTargets.forEach((target) => { target.hidden = true })
  }

  syncManualToggleState() {
    document.body.dataset.manualOfflineMode = String(this.manualOffline)
    this.manualToggleTargets.forEach((toggle) => {
      toggle.setAttribute("aria-pressed", String(this.manualOffline))
      toggle.classList.toggle("is-active", this.manualOffline)
    })
  }

  readManualOffline() {
    try {
      return globalThis.localStorage?.getItem?.(MANUAL_OFFLINE_KEY) === "true"
    } catch (_) {
      return false
    }
  }

  writeManualOffline(enabled) {
    try {
      if (enabled) {
        globalThis.localStorage?.setItem?.(MANUAL_OFFLINE_KEY, "true")
      } else {
        globalThis.localStorage?.removeItem?.(MANUAL_OFFLINE_KEY)
      }
    } catch (_) {
      // Storage may be unavailable in restricted contexts.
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
