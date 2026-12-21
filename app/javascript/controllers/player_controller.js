import { Controller } from "@hotwired/stimulus"
import { OfflineMediaStore } from "offline_media_store"
import { OfflineOutbox } from "offline_outbox"
import { EphemeralStreamStore } from "ephemeral_stream_store"

const PLAYER_STATE_KEY = "sonzra:player-state"
const LEGACY_QUEUE_KEY = "sonzra:queue"
const LEGACY_QUEUE_INDEX_KEY = "sonzra:queue-index"
const RADIO_TOP_UP_THRESHOLD = 2
const RADIO_TARGET_AHEAD = 8
const RADIO_MAX_QUEUE_SIZE = 24
const PLAYBACK_RECOVERY_DELAY = 8_000
const MAX_PLAYBACK_RECOVERY_ATTEMPTS = 2
const QUEUE_TRANSITION_DURATION = 320
const LOOKAHEAD_BUFFER_THRESHOLD = 15
const BACKGROUND_HANDOFF_THRESHOLD = 0.35
const EXTENDED_IDLE_THRESHOLD_MS = 15 * 60 * 1000
const INTERRUPTION_RESUME_WINDOW_MS = 10_000
const MAX_PAUSE_DIAGNOSTICS = 25

export default class extends Controller {
  static targets = ["shell", "audio", "artwork", "title", "artist", "toggle", "timeline", "elapsed", "duration", "miniProgress", "miniProgressBar", "queuePanel", "queueList", "queueFeedback", "expandedArtwork", "expandedTitle", "expandedArtist", "expandedToggle", "expandedTimeline", "expandedElapsed", "expandedDuration", "repeat", "shuffle", "favorite", "radio", "volume", "clearDialog", "queueView", "lyricsView", "queueTab", "lyricsTab", "lyricsStatus", "lyricsList", "lyricsFollow", "visualizer", "wifiPreload", "trackSkip", "jumpBack", "jumpForward", "playbackRate", "muteButton", "muteIcon", "sleepButton", "sleepBadge", "sleepDialog"]
  static values = { radioEnabled: Boolean, preferencesUrl: String, offline: Boolean, preloadOnWifiOnly: Boolean }

  connect() {
    // The player is Turbo-permanent. During a deploy or a Turbo restoration it
    // can briefly retain markup from an older version of the component.
    // Do not let that incomplete markup prevent the page from connecting.
    if (!this.hasAudioTarget) return

    this.shuffleMode = false
    this.shuffledIndices = []
    this.pausedAt = null
    this.explicitPauseReason = null
    this.audioSessionInterruptedAt = null
    this.observedAudioSession = null
    this.pauseDiagnostics = []
    this.sleepTimerInterval = null
    this.sleepFadeInterval = null
    this.sleepTimerEndAt = null
    this.sleepTimerMode = null
    this.isFadingOut = false
    this.radioEnabled = this.radioEnabledValue === true
    this.preloadOnWifiOnly = this.preloadOnWifiOnlyValue === true
    this.offlineMode = this.offlineValue === true
    this.outbox = this.outbox || new OfflineOutbox()
    this.ephemeralStreamStore = this.ephemeralStreamStore || new EphemeralStreamStore()
    if (!this.ephemeralStreamStore.supported() && typeof window !== "undefined" && window.isSecureContext === false) {
      console.warn("[Sonzra Stream Cache] Insecure origin detected. Modern browsers disable CacheStorage and ServiceWorker over remote HTTP (e.g. http://192.168.x.x). To enable stream caching, access via http://localhost:3000 (SSH tunnel) or HTTPS, or enable Chrome's unsafely-treat-insecure-origin-as-secure flag.")
    }
    this.preloadAbortController = null
    this.preloadingSource = null
    this.isReconnecting = false
    this.lyricsCache = new Map()
    this.lyricsFollowing = true
    this.bindEventHandlers()
    this.relocateLegacyQueue()
    this.restoreVolume()
    this.restoreQueue()
    this.updateWifiPreloadControls()
    this.audioTarget.preload = "auto"
    this.audioTarget.playsInline = true
    this.configureAudioSession()
    this.audioTarget.addEventListener("timeupdate", this.boundUpdateTimeline)
    this.audioTarget.addEventListener("loadedmetadata", this.boundUpdateTimeline)
    this.audioTarget.addEventListener("durationchange", this.boundUpdateTimeline)
    this.audioTarget.addEventListener("canplay", this.boundUpdateTimeline)
    this.audioTarget.addEventListener("canplay", this.boundHandleCanPlay)
    this.audioTarget.addEventListener("play", this.boundHandlePlay)
    this.audioTarget.addEventListener("pause", this.boundHandlePause)
    this.audioTarget.addEventListener("seeked", this.boundReportProgress)
    this.audioTarget.addEventListener("ended", this.boundPlayNext)
    this.audioTarget.addEventListener("waiting", this.boundHandleBuffering)
    this.audioTarget.addEventListener("stalled", this.boundHandleBuffering)
    this.audioTarget.addEventListener("error", this.boundHandlePlaybackError)
    window.addEventListener("online", this.boundFlushOutbox)
    window.addEventListener("sonzra:connectivity-change", this.boundHandleConnectivityChange)
    window.addEventListener("pagehide", this.boundHandlePageHide)
    window.addEventListener("pageshow", this.boundReconcilePlayback)
    window.addEventListener("pageshow", this.boundFlushOutbox)
    window.addEventListener("keydown", this.boundHandleKeyDown)
    window.addEventListener("sonzra:native-media-command", this.boundHandleNativeMediaCommand)
    window.addEventListener("resize", this.boundUpdateQueueScrollHint)
    document.addEventListener("visibilitychange", this.boundHandleVisibilityChange)
    document.addEventListener("turbo:load", this.boundSyncPageTrackControls)
    document.addEventListener("click", this.boundDismissQueueMenu)
    this.reconcilePlayback()
    this.syncPageTrackControls()
    this.flushOutbox()
  }

  isOffline() {
    if (this.offlineMode) return true
    if (document.body?.dataset?.manualOfflineMode === "true") return true
    if (document.body?.dataset?.connectivityState === "offline") return true
    try {
      if (globalThis.localStorage?.getItem?.("sonzra:manual-offline-mode") === "true") return true
    } catch (_) {
      // Storage may be unavailable.
    }
    return typeof navigator !== "undefined" && navigator.onLine === false
  }

  handleConnectivityChange(event) {
    if (event.detail?.state === "online") {
      this.syncRetryAttempts = 0
      this.clearSyncRetry()
      this.flushOutbox()
    }
  }

  offlineValueChanged(value) {
    this.offlineMode = value
    if (!value) {
      this.syncRetryAttempts = 0
      this.clearSyncRetry()
      this.flushOutbox()
    }
  }

  disconnect() {
    if (!this.hasAudioTarget) return

    this.persistQueue({ force: true })
    this.clearSyncRetry()
    this.detachAudioSessionListener()
    window.removeEventListener("online", this.boundFlushOutbox)
    window.removeEventListener("sonzra:connectivity-change", this.boundHandleConnectivityChange)
    window.removeEventListener("pageshow", this.boundFlushOutbox)
    window.removeEventListener("keydown", this.boundHandleKeyDown)
    this.audioTarget.removeEventListener("timeupdate", this.boundUpdateTimeline)
    this.audioTarget.removeEventListener("loadedmetadata", this.boundUpdateTimeline)
    this.audioTarget.removeEventListener("durationchange", this.boundUpdateTimeline)
    this.audioTarget.removeEventListener("canplay", this.boundUpdateTimeline)
    this.audioTarget.removeEventListener("canplay", this.boundHandleCanPlay)
    this.audioTarget.removeEventListener("play", this.boundHandlePlay)
    this.audioTarget.removeEventListener("pause", this.boundHandlePause)
    this.audioTarget.removeEventListener("seeked", this.boundReportProgress)
    this.audioTarget.removeEventListener("ended", this.boundPlayNext)
    this.audioTarget.removeEventListener("waiting", this.boundHandleBuffering)
    this.audioTarget.removeEventListener("stalled", this.boundHandleBuffering)
    this.audioTarget.removeEventListener("error", this.boundHandlePlaybackError)
    window.removeEventListener("pagehide", this.boundHandlePageHide)
    window.removeEventListener("pageshow", this.boundReconcilePlayback)
    window.removeEventListener("sonzra:native-media-command", this.boundHandleNativeMediaCommand)
    window.removeEventListener("resize", this.boundUpdateQueueScrollHint)
    if (this.hasQueueListTarget) this.queueListTarget.removeEventListener("scroll", this.boundUpdateQueueScrollHint)
    document.removeEventListener("visibilitychange", this.boundHandleVisibilityChange)
    document.removeEventListener("turbo:load", this.boundSyncPageTrackControls)
    document.removeEventListener("click", this.boundDismissQueueMenu)
    this.stopProgressWatch()
    this.stopVisualizer()
    this.clearPlaybackRecovery()
    this.clearSleepTimer()
    this.setReconnectingState(false)
    this.cancelPreload()
    this.pausedAt = null
    this.lyricsRequest?.abort()
    window.clearTimeout(this.lyricScrollTimeout)
  }

  async replaceQueue(event) {
    const tracks = (await this.tracksFor(event)).map((track) => this.normalizeTrack(track))
    if (tracks.length === 0) {
      this.showFeedback("Sonzra couldn’t load playable tracks.")
      return
    }

    const shouldEnableRadio = event.params.radioEnabled === true || event.params.radioEnabled === "true"
    const shouldShuffle = event.params.shuffle === true || event.params.shuffle === "true"
    this.queue = tracks

    if (shouldShuffle) {
      this.shuffleMode = true
      const startIndex = Math.floor(Math.random() * tracks.length)
      this.currentIndex = startIndex
      this.generateShuffledOrder()
      this.updateShuffleControls()
    } else {
      this.currentIndex = 0
      if (this.shuffleMode) {
        this.generateShuffledOrder()
      }
    }

    this.recordRecommendationStart(event.params.recommendationCollectionId)
    this.persistQueue({ force: true })
    this.renderQueue()
    this.playCurrent()
    if (shouldEnableRadio) {
      this.setRadioEnabled(true)
      this.maybeExtendRadioQueue()
    } else if (event.params.queueUrl && this.radioEnabled) {
      this.setRadioEnabled(false)
    }
  }

  toggleShuffle() {
    this.shuffleMode = !this.shuffleMode
    if (this.shuffleMode) {
      this.generateShuffledOrder()
    } else {
      this.shuffledIndices = []
    }
    this.updateShuffleControls()
    this.persistQueue({ force: true })
  }

  generateShuffledOrder() {
    if (!Array.isArray(this.queue) || this.queue.length <= 1) {
      this.shuffledIndices = []
      return
    }
    const remaining = []
    for (let i = 0; i < this.queue.length; i++) {
      if (i !== this.currentIndex) remaining.push(i)
    }
    for (let i = remaining.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      const temp = remaining[i]
      remaining[i] = remaining[j]
      remaining[j] = temp
    }
    this.shuffledIndices = remaining
  }

  updateShuffleControls() {
    this.shuffleTargets.forEach((button) => {
      button.classList.toggle("is-active", this.shuffleMode)
      button.setAttribute("aria-pressed", String(this.shuffleMode))
      button.setAttribute("aria-label", this.shuffleMode ? "Shuffle on" : "Shuffle off")
    })
  }

  recordRecommendationStart(collectionId) {
    if (!collectionId || this.isOffline()) return

    fetch(`/recommendation_collections/${collectionId}/events`, {
      method: "POST",
      headers: { "X-CSRF-Token": document.querySelector("meta[name='csrf-token']")?.content }
    }).catch(() => {})
  }

  async appendQueue(event) {
    const tracks = (await this.tracksFor(event)).map((track) => this.normalizeTrack(track))
    if (tracks.length === 0) {
      this.showFeedback("Sonzra couldn’t load playable tracks.")
      return
    }

    this.queue.push(...tracks)
    this.persistQueue({ force: true })
    this.renderQueue()
    this.showQueueFeedback(tracks)
    if (!this.audioTarget.src) this.playCurrent()
  }

  play() {
    this.configureAudioSession()

    if (!this.audioTarget.src) {
      this.playCurrent()
      return
    }

    if (this.audioTarget.paused) {
      this.refreshStaleConnectionIfIdle()
      this.playbackRequested = true
      const playback = this.audioTarget.play()
      this.monitorPlayback(playback)
    }
  }

  pause(reason = "user") {
    this.requestExplicitPause(reason)
    this.clearPlaybackRecovery()
    if (this.hasAudioTarget && !this.audioTarget.paused) {
      this.audioTarget.pause()
    }
  }

  requestExplicitPause(reason = "user") {
    this.explicitPauseReason = reason
    this.playbackRequested = false
    this.audioSessionInterruptedAt = null
  }

  toggle() {
    this.configureAudioSession()

    if (!this.audioTarget.src) return

    if (this.audioTarget.paused) {
      this.play()
    } else {
      this.pause()
    }
  }

  refreshStaleConnectionIfIdle() {
    if (!this.pausedAt || !this.hasAudioTarget || !this.audioTarget.src) return

    const idleDuration = Date.now() - this.pausedAt
    if (idleDuration > EXTENDED_IDLE_THRESHOLD_MS) {
      const currentPosition = Number(this.audioTarget.currentTime) || this.pendingStartPosition || 0
      this.pendingStartPosition = currentPosition
      this.audioTarget.load()
    }
    this.pausedAt = null
  }

  seek(event) {
    this.cancelPreload()
    const targetTime = Number(event.currentTarget.value)
    const maxDuration = Number(event.currentTarget.max) || this.audioTarget.duration || 0
    this.audioTarget.currentTime = targetTime
    this.updateProgress(targetTime, maxDuration)
    if (this.hasElapsedTarget) this.elapsedTarget.textContent = this.formatTime(targetTime)
    if (this.hasExpandedElapsedTarget) this.expandedElapsedTarget.textContent = this.formatTime(targetTime)
    this.timelineTargets.concat(this.expandedTimelineTargets).forEach((timeline) => {
      timeline.value = targetTime
    })
    this.syncNativeMedia()
    this.syncBrowserMediaPosition()
  }

  calculateMiniSeekRatio(event) {
    const container = event.currentTarget
    const rect = container.getBoundingClientRect()
    if (!rect.width) return 0
    const clientX = event.clientX ?? (event.touches && event.touches[0] ? event.touches[0].clientX : 0)
    const offsetX = clientX - rect.left
    return Math.max(0, Math.min(1, offsetX / rect.width))
  }

  startMiniSeek(event) {
    if (!this.hasAudioTarget || !this.audioTarget.duration) return
    this.isMiniSeeking = true
    event.currentTarget.setPointerCapture?.(event.pointerId)
    this.handleMiniSeek(event, false)
  }

  dragMiniSeek(event) {
    if (!this.isMiniSeeking) return
    this.handleMiniSeek(event, false)
  }

  endMiniSeek(event) {
    if (!this.isMiniSeeking) return
    this.isMiniSeeking = false
    event.currentTarget.releasePointerCapture?.(event.pointerId)
    this.handleMiniSeek(event, true)
  }

  seekMiniProgress(event) {
    if (!this.hasAudioTarget || !this.audioTarget.duration) return
    this.handleMiniSeek(event, true)
  }

  handleMiniSeek(event, commit = false) {
    if (!this.hasAudioTarget || !this.audioTarget.duration) return
    const ratio = this.calculateMiniSeekRatio(event)
    const targetTime = ratio * this.audioTarget.duration

    this.updateProgress(targetTime, this.audioTarget.duration)
    if (this.hasElapsedTarget) this.elapsedTarget.textContent = this.formatTime(targetTime)
    if (this.hasExpandedElapsedTarget) this.expandedElapsedTarget.textContent = this.formatTime(targetTime)
    this.timelineTargets.concat(this.expandedTimelineTargets).forEach((timeline) => {
      timeline.value = targetTime
    })

    if (commit) {
      this.cancelPreload()
      this.audioTarget.currentTime = targetTime
      this.syncNativeMedia()
      this.syncBrowserMediaPosition()
    }
  }

  setVolume(event) {
    const volume = Math.min(1, Math.max(0, Number(event.currentTarget.value) || 0))
    this.audioTarget.volume = volume
    if (volume > 0) this.unmutedVolume = volume
    sessionStorage.setItem("sonzra:volume", String(volume))
    this.updateVolumeControls(volume)
    this.updateMuteControls(volume)
  }

  toggleQueue() {
    this.relocateLegacyQueue()
    if (!this.hasQueuePanelTarget) return

    if (this.queuePanelTarget.hidden) {
      this.openQueue()
    } else {
      this.closeQueue()
    }
  }

  openLyrics() {
    this.openQueue()
    this.showLyricsTab()
  }

  previous() {
    if (this.currentIndex === 0) return

    this.cancelPreload()
    this.currentIndex -= 1
    this.persistQueue({ force: true })
    this.renderQueue()
    this.playCurrent()
  }

  next() {
    if (this.currentIndex >= this.queue.length - 1) return

    this.cancelPreload()
    this.currentIndex += 1
    this.persistQueue({ force: true })
    this.renderQueue()
    this.playCurrent()
  }

  toggleRepeat() {
    this.repeatMode = { off: "all", all: "one", one: "off" }[this.repeatMode || "off"]
    this.updateRepeatControls()
    this.persistQueue({ force: true })
  }

  async toggleRadio() {
    if (this.offlineMode) return

    this.setRadioEnabled(!this.radioEnabled)
    if (this.radioEnabled) await this.maybeExtendRadioQueue()
  }

  toggleFavorite() {
    if (this.offlineMode || !this.currentTrack?.source) return

    const track = this.currentTrack
    const queueTrack = this.queue[this.currentIndex]
    const favorite = !this.favoriteState(track)
    const favoriteUrl = track.source.replace(/\/audio\/([^/?]+).*$/, "/favorites/$1")
    this.setOptimisticFavorite(track, favorite)
    if (queueTrack && queueTrack !== track) this.setOptimisticFavorite(queueTrack, favorite)
    this.updateFavoriteControls()
    this.renderQueue()

    void fetch(favoriteUrl, {
      method: "PATCH",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-CSRF-Token": document.querySelector("meta[name='csrf-token']")?.content },
      body: JSON.stringify({ favorite })
    }).then((response) => {
      if (!response.ok || track.optimisticFavorite !== favorite) return

      this.commitOptimisticFavorite(track, favorite)
      if (queueTrack && queueTrack !== track) this.commitOptimisticFavorite(queueTrack, favorite)
      this.persistQueue({ force: true })
    }).catch(() => {})
  }

  updateTimeline() {
    if (this.isMiniSeeking) return
    const duration = this.audioTarget.duration
    if (this.hasElapsedTarget) this.elapsedTarget.textContent = this.formatTime(this.audioTarget.currentTime)
    if (!Number.isFinite(duration)) return

    if (this.pendingStartPosition > 0) {
      this.audioTarget.currentTime = Math.min(this.pendingStartPosition, duration)
      this.pendingStartPosition = 0
    }

    this.timelineTargets.concat(this.expandedTimelineTargets).forEach((timeline) => {
      timeline.max = duration
      timeline.value = this.audioTarget.currentTime
    })
    this.updateProgress(this.audioTarget.currentTime, duration)
    this.syncBrowserMediaPosition()

    if (!this.audioTarget.paused && !this.advancingQueue && duration > 0 && (duration - this.audioTarget.currentTime) <= BACKGROUND_HANDOFF_THRESHOLD) {
      const hasNextTrack = this.repeatMode === "one" ||
                           this.repeatMode === "all" ||
                           this.currentIndex < this.queue.length - 1 ||
                           this.radioEnabled ||
                           (this.shuffleMode && this.shuffledIndices?.length > 0)
      if (hasNextTrack) {
        this.playNext()
        return
      }
    }

    this.maybePreloadNextTrack()
    if (this.playbackRecoveryAttempts > 0 && this.audioTarget.currentTime >= (this.playbackRecoveryPosition || 0) + 15) {
      this.playbackRecoveryAttempts = 0
    }
    if (this.hasDurationTarget) this.durationTarget.textContent = this.formatTime(duration)
    if (this.hasExpandedElapsedTarget) this.expandedElapsedTarget.textContent = this.formatTime(this.audioTarget.currentTime)
    if (this.hasExpandedDurationTarget) this.expandedDurationTarget.textContent = this.formatTime(duration)
    this.updateActiveLyric()
    if (this.audioTarget.currentTime - (this.lastReportedPosition || 0) >= 15) this.reportProgress()
    this.persistQueue()
  }

  updateToggle() {
    const icon = this.audioTarget.paused ? this.icon("play") : this.icon("pause")
    const label = this.audioTarget.paused ? "Play" : "Pause"
    this.toggleTargets.concat(this.expandedToggleTargets).forEach((button) => {
      button.innerHTML = icon
      button.setAttribute("aria-label", label)
    })
    this.renderQueue()
    this.syncPageTrackControls()
  }

  handlePlay() {
    this.pausedAt = null
    this.explicitPauseReason = null
    this.audioSessionInterruptedAt = null
    this.setReconnectingState(false)
    this.syncPlayingState()
    this.startVisualizer()
    this.updateToggle()
    this.syncNativeMedia()
    this.syncBrowserMedia()
    this.startProgressWatch()
    this.reportPlayback(this.hasReportedStart ? "progress" : "started")
    this.hasReportedStart = true
    this.persistQueue({ force: true })
  }

  handlePause() {
    this.pausedAt = Date.now()
    const explicitReason = this.explicitPauseReason
    this.explicitPauseReason = null
    if (explicitReason) {
      this.playbackRequested = false
      this.audioSessionInterruptedAt = null
      this.recordPauseDiagnostic(`explicit-${explicitReason}`)
    } else if (this.audioTarget?.ended) {
      this.playbackRequested = false
      this.audioSessionInterruptedAt = null
      this.recordPauseDiagnostic("ended")
    } else {
      if (this.playbackRequested && this.audioSessionInterruptedAt == null) {
        this.audioSessionInterruptedAt = this.pausedAt
      }
      this.recordPauseDiagnostic("unexpected-dom-pause")
    }
    this.cancelPreload()
    this.setReconnectingState(false)
    this.syncPlayingState()
    this.stopVisualizer()
    this.updateToggle()
    this.syncNativeMedia()
    this.syncBrowserMedia()
    this.stopProgressWatch()
    if (this.hasReportedStart) this.reportPlayback("progress")
    this.persistQueue({ force: true })
  }

  handleAudioSessionStateChange() {
    const session = this.observedAudioSession || navigator.audioSession
    const state = session?.state
    if (!state) return

    if (state === "interrupted") {
      if (this.playbackRequested) {
        this.audioSessionInterruptedAt = Date.now()
        this.recordPauseDiagnostic("audio-session-interrupted")
      }
      return
    }

    if (state === "active" && this.audioSessionInterruptedAt != null) {
      const elapsed = Date.now() - this.audioSessionInterruptedAt
      this.audioSessionInterruptedAt = null
      if (this.playbackRequested && !this.audioTarget?.ended && this.audioTarget?.paused) {
        if (elapsed <= INTERRUPTION_RESUME_WINDOW_MS) {
          this.recordPauseDiagnostic("audio-session-auto-resume")
          this.monitorPlayback(this.audioTarget.play())
        } else {
          this.playbackRequested = false
          this.recordPauseDiagnostic("audio-session-resume-window-expired")
        }
      }
    }
  }

  recordPauseDiagnostic(reason) {
    if (!Array.isArray(this.pauseDiagnostics)) this.pauseDiagnostics = []
    const entry = {
      reason,
      timestamp: Date.now(),
      visibilityState: typeof document !== "undefined" ? document.visibilityState : "unknown",
      audioSessionState: (typeof navigator !== "undefined" ? navigator.audioSession?.state : null) || null,
      networkState: this.hasAudioTarget ? this.audioTarget.networkState : null,
      readyState: this.hasAudioTarget ? this.audioTarget.readyState : null,
      errorCode: this.hasAudioTarget ? (this.audioTarget.error?.code ?? null) : null
    }
    this.pauseDiagnostics.push(entry)
    if (this.pauseDiagnostics.length > MAX_PAUSE_DIAGNOSTICS) {
      this.pauseDiagnostics.splice(0, this.pauseDiagnostics.length - MAX_PAUSE_DIAGNOSTICS)
    }
    console.debug?.("[Sonzra Audio]", entry)
    return entry
  }

  reportProgress() {
    this.reportPlayback("progress")
  }

  playNext() {
    if (this.advancingQueue) return

    if (this.sleepTimerMode === "track") {
      this.clearSleepTimer()
      this.requestExplicitPause("sleep-timer")
      this.audioTarget?.pause()
      return
    }

    this.advancingQueue = true
    if (this.repeatMode === "one") {
      this.audioTarget.currentTime = 0
      this.monitorPlayback(this.audioTarget.play())
    } else if (this.shuffleMode && this.shuffledIndices?.length > 0) {
      const nextIndex = this.shuffledIndices.shift()
      this.playQueueIndex(nextIndex)
    } else if (this.currentIndex >= this.queue.length - 1 && this.repeatMode === "all") {
      if (this.shuffleMode) {
        this.generateShuffledOrder()
        const nextIndex = this.shuffledIndices.shift()
        this.playQueueIndex(nextIndex !== undefined ? nextIndex : 0)
      } else {
        this.playQueueIndex(0)
      }
    } else if (this.currentIndex >= this.queue.length - 1) {
      this.stopPlayback()
    } else {
      this.playNextCandidateIndex(this.currentIndex + 1)
    }
    this.advancingQueue = false
  }

  playNextCandidateIndex(startIndex) {
    if (!this.isOffline()) {
      this.playQueueIndex(startIndex)
      return
    }

    const store = new OfflineMediaStore({ scope: document.body?.dataset?.offlineMediaScopeValue })
    const downloadedSources = new Set(store.catalog().map((item) => item.source).filter(Boolean))
    for (let index = startIndex; index < this.queue.length; index += 1) {
      if (downloadedSources.has(this.queue[index]?.source)) {
        this.playQueueIndex(index)
        return
      }
    }

    this.pause("offline-unavailable")
    this.showFeedback("Not available offline — open Downloads to play saved music.")
  }

  handleBuffering() {
    if (!this.playbackRequested || this.audioTarget.ended) return

    this.setReconnectingState(true)
    this.schedulePlaybackRecovery(PLAYBACK_RECOVERY_DELAY)
  }

  handleCanPlay() {
    this.setReconnectingState(false)
    this.clearPlaybackRecovery()
  }

  setReconnectingState(reconnecting) {
    this.isReconnecting = reconnecting
    if (this.hasToggleTarget) {
      this.toggleTarget.classList.toggle("is-reconnecting", reconnecting)
      if (reconnecting) {
        this.toggleTarget.setAttribute("aria-busy", "true")
      } else {
        this.toggleTarget.removeAttribute("aria-busy")
      }
    }
    if (this.hasExpandedToggleTarget) {
      this.expandedToggleTarget.classList.toggle("is-reconnecting", reconnecting)
      if (reconnecting) {
        this.expandedToggleTarget.setAttribute("aria-busy", "true")
      } else {
        this.expandedToggleTarget.removeAttribute("aria-busy")
      }
    }
  }

  handlePlaybackError() {
    this.setReconnectingState(false)
    if (this.schedulePlaybackRecovery(0)) return

    if (this.hasArtistTarget) this.artistTarget.textContent = "This track could not be played. Check the server logs and try again."
  }

  schedulePlaybackRecovery(delay) {
    if (!this.playbackRequested || !this.currentTrack?.source || this.audioTarget.ended) return false
    if (this.playbackRecoveryTimeout || this.recoveringPlayback) return true
    if ((this.playbackRecoveryAttempts || 0) >= MAX_PLAYBACK_RECOVERY_ATTEMPTS) return false

    const source = this.currentTrack.source
    this.playbackRecoveryTimeout = window.setTimeout(() => {
      this.playbackRecoveryTimeout = null
      this.recoverPlayback(source)
    }, delay)
    return true
  }

  recoverPlayback(source) {
    if (!this.playbackRequested || this.currentTrack?.source !== source || this.audioTarget.ended) return
    if ((this.playbackRecoveryAttempts || 0) >= MAX_PLAYBACK_RECOVERY_ATTEMPTS) return

    this.recoveringPlayback = true
    this.playbackRecoveryAttempts = (this.playbackRecoveryAttempts || 0) + 1
    this.pendingStartPosition = Number(this.audioTarget.currentTime) || this.pendingStartPosition || 0
    this.playbackRecoveryPosition = this.pendingStartPosition
    this.audioTarget.src = source
    this.audioTarget.load()
    this.monitorPlayback(this.audioTarget.play())
    this.recoveringPlayback = false
  }

  clearPlaybackRecovery() {
    window.clearTimeout(this.playbackRecoveryTimeout)
    this.playbackRecoveryTimeout = null
    this.recoveringPlayback = false
  }

  async tracksFor(event) {
    const isLongformHero = Boolean(event.currentTarget?.closest(".detail-hero--longform"))
    const params = {
      ...event.params,
      resumable: event.params.resumable || isLongformHero,
      kind: event.params.kind || (isLongformHero ? "audiobook" : undefined)
    }
    if (!params.queueUrl) return [ this.trackFrom(params) ]

    try {
      const response = await fetch(params.queueUrl, { headers: { Accept: "application/json" } })
      if (!response.ok) return []

      return (await response.json()).items.map((track) => ({
        ...track,
        itemId: track.item_id,
        reportingUrl: track.reporting_url,
        radioUrl: track.radio_url,
        radioEligible: track.radio_eligible
      }))
    } catch (_) {
      return []
    }
  }

  trackFrom({ source, title, artist, artwork, duration, itemId, reportingUrl, startPosition, resumable, kind, mediaType, type, radioUrl, radioEligible, favorite }) {
    return {
      source,
      title,
      artist,
      artwork,
      duration,
      itemId,
      reportingUrl,
      startPosition,
      favorite: favorite === true || favorite === "true",
      resumable: resumable === true || resumable === "true",
      kind: kind || mediaType || type,
      mediaType: mediaType || kind || type,
      radioUrl,
      radioEligible: radioEligible === true || radioEligible === "true"
    }
  }

  playCurrent() {
    const track = this.queue[this.currentIndex]
    if (!track) return

    this.configureAudioSession()
    this.cancelPreload()
    if (this.currentTrack && this.currentTrack !== track) this.reportPlayback("stopped")
    this.clearPlaybackRecovery()
    this.setReconnectingState(false)
    this.playbackRequested = true
    if (navigator.mediaSession) {
      navigator.mediaSession.playbackState = "playing"
    }
    this.loadTrack(track)
    this.ephemeralStreamStore?.touch?.(track.source)
    const playback = this.audioTarget.play()
    this.monitorPlayback(playback)
    this.maybeExtendRadioQueue()
  }

  setOfflineQueue(tracks, { source = null, autoplay = false } = {}) {
    const downloadedTracks = tracks.map((track) => this.normalizeTrack(track)).filter((track) => track.source)
    if (downloadedTracks.length === 0) return

    const persistedState = this.readPersistedState()
    const rememberedSource = persistedState.queue?.[persistedState.currentIndex]?.source
    const selectedSource = source || rememberedSource
    const selectedIndex = downloadedTracks.findIndex((track) => track.source === selectedSource)
    this.queue = downloadedTracks
    this.currentIndex = selectedIndex >= 0 ? selectedIndex : 0
    this.radioEnabled = false
    this.repeatMode = [ "off", "all", "one" ].includes(persistedState.repeatMode) ? persistedState.repeatMode : "off"
    this.loadTrack(this.queue[this.currentIndex], {
      startPosition: selectedSource === rememberedSource ? Number(persistedState.position) || 0 : 0
    })
    this.requestExplicitPause("offline-queue-init")
    this.audioTarget.pause()
    this.persistQueue({ force: true })
    this.renderQueue()
    this.updateRepeatControls()
    this.updateRadioControls()
    if (autoplay) this.playCurrent()
  }

  restoreCurrentTrack() {
    const track = this.queue[this.currentIndex]
    if (!track) return

    if (this.audioTarget.src) {
      this.currentTrack = track
      this.syncBrowserMedia()
      this.syncPageTrackControls()
      return
    }

    this.loadTrack(track, { startPosition: this.savedPosition })
    this.requestExplicitPause("restore")
    this.audioTarget.pause()
  }

  loadTrack(track, { startPosition = track.startPosition } = {}) {
    this.lyricsRequest?.abort()
    this.currentLyrics = null
    this.activeLyricIndex = null
    this.lyricsFollowing = true
    this.currentTrack = track
    this.hasReportedStart = false
    this.pausedAt = null
    this.lastReportedPosition = 0
    this.playbackRecoveryAttempts = 0
    this.playbackRecoveryPosition = 0
    this.audioTarget.src = track.source
    if (typeof this.audioTarget.load === "function") {
      this.audioTarget.load()
    }
    this.syncPlayingState()
    this.pendingStartPosition = Number(startPosition) || 0
    const artwork = track.artwork || "/brand/sonzra-mark.svg"
    this.titleTarget.textContent = track.title
    this.artistTarget.textContent = track.artist
    this.artworkTarget.src = artwork
    this.showPlayer()
    if (this.hasExpandedTitleTarget) this.expandedTitleTarget.textContent = track.title
    if (this.hasExpandedArtistTarget) this.expandedArtistTarget.textContent = track.artist
    if (this.hasExpandedArtworkTarget) this.expandedArtworkTarget.src = artwork
    this.resetTimeline()
    this.updateFavoriteControls()
    this.updateRadioControls()
    this.updateLongformControls(this.isLongformTrack(track))
    this.resetLyricsView()
    if (this.activeExpandedView === "lyrics") this.loadLyrics()
    this.syncNativeMedia()
    this.syncBrowserMedia()
    this.syncPageTrackControls()
  }

  isLongformTrack(track) {
    if (!track) return false
    const kind = String(track.kind || track.mediaType || track.type || "").toLowerCase()
    return kind === "audiobook" || kind === "podcast" || Boolean(track.resumable)
  }

  updateLongformControls(isLongform) {
    this.jumpBackTargets.forEach((el) => (el.hidden = !isLongform))
    this.jumpForwardTargets.forEach((el) => (el.hidden = !isLongform))
    this.playbackRateTargets.forEach((el) => (el.hidden = !isLongform))
    this.trackSkipTargets.forEach((el) => (el.hidden = Boolean(isLongform)))
    this.shuffleTargets.forEach((el) => (el.hidden = Boolean(isLongform)))

    if (isLongform) {
      let savedRate = 1.0
      try {
        const stored = localStorage.getItem("sonzra:playbackRate")
        if (stored) savedRate = Number(stored) || 1.0
      } catch (_) {}
      this.setPlaybackRate(savedRate)
    } else {
      if (this.hasAudioTarget) {
        this.audioTarget.playbackRate = 1.0
        this.audioTarget.preservesPitch = true
      }
      this.updatePlaybackRateControls(1.0)
    }
  }

  cyclePlaybackRate() {
    const rates = [0.8, 1.0, 1.2, 1.5, 2.0]
    const currentRate = Number(this.audioTarget?.playbackRate) || 1.0
    const currentIndex = rates.findIndex((r) => Math.abs(r - currentRate) < 0.05)
    const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % rates.length : rates.indexOf(1.0)
    const nextRate = rates[nextIndex]
    this.setPlaybackRate(nextRate)
  }

  setPlaybackRate(rate) {
    if (!this.hasAudioTarget) return
    const numericRate = Number(rate) || 1.0
    this.audioTarget.playbackRate = numericRate
    this.audioTarget.preservesPitch = true
    try {
      localStorage.setItem("sonzra:playbackRate", String(numericRate))
    } catch (_) {}
    this.updatePlaybackRateControls(numericRate)
    this.syncBrowserMediaPosition()
  }

  updatePlaybackRateControls(rate = Number(this.audioTarget?.playbackRate) || 1.0) {
    const formatted = `${rate}x`
    this.playbackRateTargets.forEach((target) => {
      target.textContent = formatted
      target.setAttribute("aria-label", `Playback speed ${formatted}`)
    })
  }

  skipBackward(seconds = 15) {
    const offset = typeof seconds === "number" ? seconds : (Number(seconds?.params?.seconds) || 15)
    const currentTime = Number(this.audioTarget?.currentTime) || 0
    const targetTime = Math.max(0, currentTime - offset)
    if (this.hasAudioTarget) this.audioTarget.currentTime = targetTime
    this.updateProgress(targetTime, Number(this.audioTarget?.duration) || 0)
    this.syncBrowserMediaPosition()
    this.syncNativeMedia()
  }

  skipForward(seconds = 30) {
    const offset = typeof seconds === "number" ? seconds : (Number(seconds?.params?.seconds) || 30)
    const currentTime = Number(this.audioTarget?.currentTime) || 0
    const duration = Number(this.audioTarget?.duration) || 0
    const targetTime = duration > 0 ? Math.min(duration, currentTime + offset) : currentTime + offset
    if (this.hasAudioTarget) this.audioTarget.currentTime = targetTime
    this.updateProgress(targetTime, duration)
    this.syncBrowserMediaPosition()
    this.syncNativeMedia()
  }

  restoreQueue() {
    const savedState = this.readPersistedState()
    try {
      this.queue = Array.isArray(savedState.queue) ? savedState.queue.map((track) => this.normalizeTrack(track)) : []
      this.currentIndex = Math.min(Math.max(Number(savedState.currentIndex) || 0, 0), Math.max(this.queue.length - 1, 0))
      this.savedPosition = Number(savedState.position) || 0
      this.queueWasOpen = savedState.queueOpen === true
      this.repeatMode = [ "off", "all", "one" ].includes(savedState.repeatMode) ? savedState.repeatMode : "off"
      this.shuffleMode = savedState.shuffleMode === true
      this.radioEnabled = savedState.radioEnabled === true || this.radioEnabled
    } catch (_) {
      this.queue = []
      this.currentIndex = 0
      this.savedPosition = 0
      this.queueWasOpen = false
      this.repeatMode = "off"
      this.shuffleMode = false
    }
    this.renderQueue()
    this.updateRepeatControls()
    this.updateShuffleControls()
    if (this.shuffleMode) this.generateShuffledOrder()
    this.updateRadioControls()
    this.restoreCurrentTrack()
    if (this.queueWasOpen && this.queue.length > 0 && this.hasQueuePanelTarget) {
      this.queuePanelTarget.hidden = false
      this.queuePanelTarget.classList.add("is-open")
    }
  }

  readPersistedState() {
    try {
      const state = JSON.parse(window.localStorage.getItem(PLAYER_STATE_KEY) || "null")
      if (state?.version === 1) return state

      return {
        queue: JSON.parse(sessionStorage.getItem(LEGACY_QUEUE_KEY) || "[]"),
        currentIndex: Number(sessionStorage.getItem(LEGACY_QUEUE_INDEX_KEY)) || 0,
        position: 0,
        queueOpen: false,
        repeatMode: "off",
        radioEnabled: this.radioEnabled
      }
    } catch (_) {
      return { queue: [], currentIndex: 0, position: 0, queueOpen: false, repeatMode: "off", radioEnabled: this.radioEnabled }
    }
  }

  persistQueue({ force = false } = {}) {
    if (!Array.isArray(this.queue)) return

    const position = Number(this.audioTarget?.currentTime) || this.pendingStartPosition || 0
    const second = Math.floor(position)
    if (!force && this.lastPersistedSecond === second) return

    this.lastPersistedSecond = second
    try {
      window.localStorage.setItem(PLAYER_STATE_KEY, JSON.stringify({
        version: 1,
        queue: this.queue,
        currentIndex: this.currentIndex,
        position,
        queueOpen: this.hasQueuePanelTarget && !this.queuePanelTarget.hidden && !this.queuePanelTarget.classList.contains("is-closing"),
        repeatMode: this.repeatMode || "off",
        shuffleMode: this.shuffleMode === true,
        radioEnabled: this.radioEnabled === true
      }))
    } catch (_) {
      // Storage can be unavailable in private browsing. Playback still works.
    }
  }

  renderQueue() {
    const firstVisibleIndex = Math.max(0, this.currentIndex - 3)
    if (!this.hasQueueListTarget) return

    this.closeQueueMenu()
    this.queueListTarget.textContent = ""
    this.queue.slice(firstVisibleIndex).forEach((track, index) => {
      const item = document.createElement("li")
      const queueIndex = firstVisibleIndex + index
      item.classList.toggle("is-current", queueIndex === this.currentIndex)
      const artwork = document.createElement("img")
      artwork.src = track.artwork || "/brand/sonzra-mark.svg"
      artwork.alt = ""
      const details = document.createElement("div")
      details.className = "listen-queue__item-details"
      const title = document.createElement("strong")
      title.textContent = track.title
      const artist = document.createElement("span")
      artist.textContent = track.artist
      details.append(title, artist)
      const duration = document.createElement("time")
      duration.textContent = track.duration || "—"
      const playButton = document.createElement("button")
      playButton.type = "button"
      const isCurrent = queueIndex === this.currentIndex
      const isPaused = this.audioTarget.paused
      playButton.ariaLabel = `${isCurrent && !isPaused ? "Pause" : "Play"} ${track.title}`
      playButton.innerHTML = this.icon(isCurrent && !isPaused ? "pause" : "play", "listen-queue__item-play-icon")
      playButton.className = "listen-queue__item-action listen-queue__item-play"
      playButton.classList.toggle("is-current", isCurrent)
      playButton.addEventListener("click", () => isCurrent ? this.toggle() : this.playQueueIndex(queueIndex))
      const moreMenu = document.createElement("div")
      moreMenu.className = "listen-queue__item-menu"
      const moreToggle = document.createElement("button")
      moreToggle.type = "button"
      moreToggle.className = "listen-queue__item-menu-toggle"
      moreToggle.ariaLabel = `More actions for ${track.title}`
      moreToggle.innerHTML = this.icon("ellipsis")
      const moreActions = document.createElement("div")
      moreActions.className = "listen-queue__item-menu-actions"
      moreActions.hidden = true
      const closeMoreMenu = () => this.closeQueueMenu()
      moreToggle.addEventListener("click", () => {
        const opening = this.activeQueueMenu !== moreActions
        this.closeQueueMenu()
        if (!opening) return

        moreActions.style.visibility = "hidden"
        moreActions.hidden = false
        moreMenu.classList.add("is-open")
        this.queuePanelTarget.append(moreActions)
        this.activeQueueMenu = moreActions
        this.activeQueueMenuToggle = moreMenu
        this.positionQueueMenu(moreToggle, moreActions)
      })
      if (!this.offlineMode) {
        const favoriteButton = document.createElement("button")
        favoriteButton.type = "button"
        favoriteButton.className = "listen-queue__item-menu-action listen-queue__item-favorite"
        const favorite = this.favoriteState(track)
        favoriteButton.classList.toggle("is-active", favorite)
        favoriteButton.ariaLabel = favorite ? `Remove ${track.title} from favourites` : `Add ${track.title} to favourites`
        favoriteButton.innerHTML = `${this.icon(favorite ? "heart-filled" : "heart")}<span>${favorite ? "Remove from favourites" : "Add to favourites"}</span>`
        favoriteButton.addEventListener("click", () => { closeMoreMenu(); this.toggleQueuedFavorite(queueIndex) })
        const playlistButton = document.createElement("button")
        playlistButton.type = "button"
        playlistButton.className = "listen-queue__item-menu-action listen-queue__item-playlist"
        playlistButton.ariaLabel = `Add ${track.title} to playlist`
        playlistButton.innerHTML = `${this.icon("list-plus")}<span>Add to playlist</span>`
        playlistButton.addEventListener("click", () => { closeMoreMenu(); this.addQueuedTrackToPlaylist(queueIndex) })
        const shareButton = document.createElement("button")
        shareButton.type = "button"
        shareButton.className = "listen-queue__item-menu-action listen-queue__item-share"
        shareButton.ariaLabel = `Share ${track.title}`
        shareButton.innerHTML = `${this.icon("share-2")}<span>Share track</span>`
        shareButton.addEventListener("click", () => { closeMoreMenu(); this.shareQueuedTrack(queueIndex) })
        const downloadButton = document.createElement("button")
        downloadButton.type = "button"
        downloadButton.className = "listen-queue__item-menu-action listen-queue__item-download"
        downloadButton.ariaLabel = `Download ${track.title} for offline playback`
        downloadButton.innerHTML = `${this.icon("download")}<span>Download</span>`
        downloadButton.addEventListener("click", () => { closeMoreMenu(); this.downloadQueuedTrack(queueIndex, downloadButton) })
        moreActions.append(favoriteButton, playlistButton, shareButton, downloadButton)
      }
      const removeButton = document.createElement("button")
      removeButton.type = "button"
      removeButton.className = "listen-queue__item-menu-action listen-queue__item-remove"
      removeButton.ariaLabel = `Remove ${track.title} from queue`
      removeButton.innerHTML = `${this.icon("x")}<span>Remove from queue</span>`
      removeButton.addEventListener("click", () => { closeMoreMenu(); this.removeQueuedTrack(queueIndex) })
      moreActions.append(removeButton)
      moreMenu.append(moreToggle, moreActions)
      item.append(artwork, details, duration, playButton, moreMenu)
      this.queueListTarget.appendChild(item)
    })
    if (this.queue.length === 0) this.queueListTarget.textContent = "Nothing queued"
    this.queueListTarget.addEventListener("scroll", this.boundUpdateQueueScrollHint, { passive: true })
    window.requestAnimationFrame(this.boundUpdateQueueScrollHint)
  }

  updateQueueScrollHint() {
    if (!this.hasQueueListTarget || !this.hasQueueViewTarget) return

    const { clientHeight, scrollHeight, scrollTop } = this.queueListTarget
    const canScroll = clientHeight > 0 && scrollHeight - clientHeight > 1
    const hasMoreBelow = canScroll && scrollTop + clientHeight < scrollHeight - 1
    this.queueViewTarget.classList.toggle("has-scroll-hint", hasMoreBelow)
  }

  positionQueueMenu(toggle, menu) {
    requestAnimationFrame(() => {
      const toggleBounds = toggle.getBoundingClientRect()
      const menuBounds = menu.getBoundingClientRect()
      const edge = 8
      const left = Math.max(edge, Math.min(toggleBounds.right - menuBounds.width, window.innerWidth - menuBounds.width - edge))
      const top = toggleBounds.top >= menuBounds.height + edge ? toggleBounds.top - menuBounds.height - 6 : toggleBounds.bottom + 6

      menu.style.setProperty("--queue-menu-left", `${left}px`)
      menu.style.setProperty("--queue-menu-top", `${top}px`)
      menu.style.visibility = "visible"
    })
  }

  closeQueueMenu() {
    if (!this.activeQueueMenu) return

    this.activeQueueMenu.remove()
    this.activeQueueMenuToggle?.classList.remove("is-open")
    this.activeQueueMenu = null
    this.activeQueueMenuToggle = null
  }

  dismissQueueMenu(event) {
    if (!this.activeQueueMenu || this.activeQueueMenu.contains(event.target) || this.activeQueueMenuToggle?.contains(event.target)) return

    this.closeQueueMenu()
  }

  updateRepeatControls() {
    const labels = { off: "Repeat off", all: "Repeat queue", one: "Repeat current track" }
    this.repeatTargets.forEach((button) => {
      button.classList.toggle("is-active", this.repeatMode !== "off")
      button.setAttribute("aria-label", labels[this.repeatMode])
      button.innerHTML = this.icon(this.repeatMode === "one" ? "repeat-one" : "repeat")
    })
  }

  updateFavoriteControls() {
    const favorite = this.favoriteState(this.currentTrack)
    this.favoriteTargets.forEach((button) => {
      button.hidden = this.offlineMode
      button.classList.toggle("is-active", favorite)
      button.setAttribute("aria-label", favorite ? "Remove from favourites" : "Add to favourites")
      button.innerHTML = this.icon(favorite ? "heart-filled" : "heart")
    })
  }

  favoriteState(track) {
    return typeof track?.optimisticFavorite === "boolean" ? track.optimisticFavorite : track?.favorite === true
  }

  setOptimisticFavorite(track, favorite) {
    Object.defineProperty(track, "optimisticFavorite", { configurable: true, value: favorite, writable: true })
  }

  commitOptimisticFavorite(track, favorite) {
    track.favorite = favorite
    delete track.optimisticFavorite
  }

  updateRadioControls() {
    this.radioTargets.forEach((button) => {
      const radioUrl = this.currentTrack?.radioUrl || this.fallbackRadioUrl(this.currentTrack || {})
      const resumable = this.currentTrack?.resumable === true || this.currentTrack?.resumable === "true"
      const eligible = this.currentTrack?.radioEligible === true || (Boolean(radioUrl) && !resumable)
      if (eligible && this.currentTrack) {
        this.currentTrack.radioEligible = true
        this.currentTrack.radioUrl = radioUrl
      }
      const unavailable = this.offlineMode || !eligible
      const mobileQueueControl = button.classList.contains("listen-queue__radio-control")
      button.hidden = unavailable && !mobileQueueControl
      button.disabled = unavailable
      button.classList.toggle("is-active", eligible && this.radioEnabled)
      const label = unavailable ? "Radio unavailable for this track" : (this.radioEnabled ? "Radio on" : "Radio off")
      button.setAttribute("aria-label", label)
      button.removeAttribute("title")
      button.innerHTML = this.icon("radio")
    })
  }

  toggleQueuedFavorite(index) {
    if (this.offlineMode) return
    const track = this.queue[index]
    if (!track?.source) return

    const favorite = !this.favoriteState(track)
    const favoriteUrl = track.source.replace(/\/audio\/([^/?]+).*$/, "/favorites/$1")
    this.setOptimisticFavorite(track, favorite)
    if (index === this.currentIndex) this.updateFavoriteControls()
    this.renderQueue()

    void fetch(favoriteUrl, {
      method: "PATCH",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-CSRF-Token": document.querySelector("meta[name='csrf-token']")?.content },
      body: JSON.stringify({ favorite })
    }).then((response) => {
      if (!response.ok || track.optimisticFavorite !== favorite) return

      this.commitOptimisticFavorite(track, favorite)
      if (index === this.currentIndex) this.updateFavoriteControls()
      this.persistQueue({ force: true })
    }).catch(() => {})
  }

  addQueuedTrackToPlaylist(index) {
    if (this.offlineMode) return
    const track = this.queue[index]
    const match = track?.source?.match(/^(\/server_connections\/[^/]+)\/audio\/[^/?]+/)
    const cardOptions = this.application.getControllerForElementAndIdentifier(document.body, "card-options")

    if (!track?.itemId || !match || !cardOptions?.openPlaylistPickerForItem) {
      this.showFeedback("Couldn’t open playlists for this track")
      return
    }

    cardOptions.openPlaylistPickerForItem({
      playlistsUrl: `${match[1]}/playlists`,
      itemId: track.itemId,
      itemType: "Audio"
    })
  }

  shareQueuedTrack(index) {
    if (this.offlineMode) return
    const track = this.queue[index]
    if (!track?.itemId) return
    const match = track?.source?.match(/\/server_connections\/([^/]+)/)
    const serverConnectionId = match ? match[1] : ""
    const mediaServerId = serverConnectionId

    window.dispatchEvent(new CustomEvent("sonzra:open-share", {
      bubbles: true,
      composed: true,
      detail: {
        itemId: track.itemId,
        title: track.title || "",
        artist: track.artist || "",
        album: track.album || "",
        artworkUrl: track.artwork || "",
        mediaServerId,
        serverConnectionId
      }
    }))
  }

  async downloadQueuedTrack(index, button) {
    const track = this.queue[index]
    if (!track?.source) return

    button.disabled = true
    try {
      const store = new OfflineMediaStore({ scope: document.body.dataset.offlineMediaScopeValue })
      await store.download(track)
      await store.warmOfflineShell()
      this.showFeedback("Available offline")
    } catch (error) {
      this.showFeedback(error.message || "Sonzra couldn’t save this download.")
      button.disabled = false
    }
  }

  removeQueuedTrack(index) {
    if (index < 0 || index >= this.queue.length) return

    this.cancelPreload()
    const removingCurrent = index === this.currentIndex
    this.queue.splice(index, 1)
    if (this.queue.length === 0) {
      this.clearQueue()
      return
    }

    if (index < this.currentIndex) this.currentIndex -= 1
    if (removingCurrent) {
      this.currentIndex = Math.min(index, this.queue.length - 1)
      this.persistQueue({ force: true })
      this.renderQueue()
      this.playCurrent()
      return
    }

    this.persistQueue({ force: true })
    this.renderQueue()
    this.syncPageTrackControls()
  }

  promptClearQueue() {
    if (!this.hasClearDialogTarget) return

    if (typeof this.clearDialogTarget.showModal === "function") {
      this.clearDialogTarget.showModal()
    } else {
      this.clearDialogTarget.setAttribute("open", "")
    }
  }

  closeClearQueuePrompt() {
    if (!this.hasClearDialogTarget) return

    if (typeof this.clearDialogTarget.close === "function") {
      this.clearDialogTarget.close()
    } else {
      this.clearDialogTarget.removeAttribute("open")
    }
  }

  clearQueue() {
    this.clearSleepTimer()
    this.cancelPreload()
    this.setReconnectingState(false)
    if (this.radioEnabled) this.setRadioEnabled(false)
    this.queue = []
    this.currentIndex = 0
    this.currentTrack = null
    this.savedPosition = 0
    this.pendingStartPosition = 0
    this.hasReportedStart = false
    this.pausedAt = null
    this.lastReportedPosition = 0
    this.requestExplicitPause("clear")
    this.clearPlaybackRecovery()
    this.audioTarget.pause()
    this.audioTarget.removeAttribute("src")
    this.audioTarget.load()
    this.resetTimeline()
    this.updateFavoriteControls()
    this.updateRadioControls()
    if (this.hasShellTarget) this.shellTarget.hidden = true
    this.persistQueue({ force: true })
    this.renderQueue()
    this.syncPageTrackControls()
    document.title = "Sonzra"
  }

  confirmClearQueue() {
    this.closeClearQueuePrompt()
    this.clearSleepTimer()
    this.clearQueue()
  }

  closeClearQueueOnBackdrop(event) {
    if (event.target === this.clearDialogTarget) this.closeClearQueuePrompt()
  }

  openSleepTimer() {
    if (!this.hasSleepDialogTarget) return

    const activeDuration = this.sleepTimerMode === "track" ? "track" : (this.activeSleepMinutes ? String(this.activeSleepMinutes) : null)
    this.sleepDialogTarget.querySelectorAll(".redesign-sleep-dialog__option").forEach((opt) => {
      const param = opt.dataset.playerDurationParam
      if (param && activeDuration && param === activeDuration) {
        opt.classList.add("is-active")
      } else {
        opt.classList.remove("is-active")
      }
    })

    if (typeof this.sleepDialogTarget.showModal === "function") {
      this.sleepDialogTarget.showModal()
    } else {
      this.sleepDialogTarget.hidden = false
      this.sleepDialogTarget.setAttribute("open", "")
    }
  }

  closeSleepTimer() {
    if (!this.hasSleepDialogTarget) return

    if (typeof this.sleepDialogTarget.close === "function") {
      this.sleepDialogTarget.close()
    } else {
      this.sleepDialogTarget.hidden = true
      this.sleepDialogTarget.removeAttribute("open")
    }
  }

  closeSleepTimerOnBackdrop(event) {
    if (event.target === this.sleepDialogTarget) this.closeSleepTimer()
  }

  setSleepTimer(event) {
    const duration = event?.params?.duration || event?.currentTarget?.dataset?.playerDurationParam
    this.closeSleepTimer()
    this.clearSleepTimer()

    if (duration === "track") {
      this.activeSleepMinutes = null
      this.sleepTimerMode = "track"
      this.updateSleepBadge("Track")
      this.showFeedback("Sleep timer set for end of track")
      return
    }

    const minutes = Number(duration) || 30
    this.activeSleepMinutes = minutes
    const totalSeconds = minutes * 60
    this.sleepTimerEndAt = Date.now() + totalSeconds * 1000
    this.sleepOriginalVolume = Number(this.audioTarget?.volume) || 0.8
    this.isFadingOut = false
    this.updateSleepBadge(`${minutes}m`)
    this.showFeedback(`Sleep timer set for ${minutes} minutes`)
    this.sleepTimerInterval = window.setInterval(this.boundTickSleepTimer, 1000)
  }

  tickSleepTimer() {
    if (!this.sleepTimerEndAt) return

    const remainingMs = this.sleepTimerEndAt - Date.now()
    if (remainingMs <= 0) {
      this.clearSleepFadeInterval()
      this.requestExplicitPause("sleep-timer")
      this.audioTarget?.pause()
      if (this.hasAudioTarget && this.sleepOriginalVolume != null) {
        this.audioTarget.volume = this.sleepOriginalVolume
        this.updateVolumeControls(this.sleepOriginalVolume)
      }
      this.clearSleepTimer()
      return
    }

    if (remainingMs <= 10_000 && !this.isFadingOut) {
      this.isFadingOut = true
      this.startSleepFadeOut()
    }

    const remainingMinutes = Math.ceil(remainingMs / 60_000)
    this.updateSleepBadge(`${remainingMinutes}m`)
  }

  startSleepFadeOut() {
    this.clearSleepFadeInterval()
    const originalVol = Number(this.audioTarget?.volume) || 0.8
    const step = originalVol / 50
    this.sleepFadeInterval = window.setInterval(() => {
      if (!this.hasAudioTarget) return
      const nextVol = Math.max(0, this.audioTarget.volume - step)
      this.audioTarget.volume = nextVol
      this.updateVolumeControls(nextVol)
    }, 200)
  }

  clearSleepFadeInterval() {
    if (this.sleepFadeInterval) {
      window.clearInterval(this.sleepFadeInterval)
      this.sleepFadeInterval = null
    }
  }

  cancelSleepTimer() {
    this.clearSleepTimer()
    this.closeSleepTimer()
    this.showFeedback("Sleep timer turned off")
  }

  clearSleepTimer() {
    if (this.sleepTimerInterval) {
      window.clearInterval(this.sleepTimerInterval)
      this.sleepTimerInterval = null
    }
    this.clearSleepFadeInterval()
    if (this.isFadingOut && this.hasAudioTarget && this.sleepOriginalVolume != null) {
      this.audioTarget.volume = this.sleepOriginalVolume
      this.updateVolumeControls(this.sleepOriginalVolume)
    }
    this.isFadingOut = false
    this.sleepTimerEndAt = null
    this.sleepTimerMode = null
    this.activeSleepMinutes = null
    this.updateSleepBadge(null)
  }

  updateSleepBadge(text) {
    this.sleepBadgeTargets.forEach((badge) => {
      if (text) {
        badge.textContent = text
        badge.hidden = false
      } else {
        badge.textContent = ""
        badge.hidden = true
      }
    })
    this.sleepButtonTargets.forEach((btn) => {
      btn.classList.toggle("is-active", Boolean(text))
      btn.setAttribute("aria-label", text ? `Sleep timer ${text}` : "Sleep timer")
    })
  }

  setRadioEnabled(enabled, { feedback = null } = {}) {
    this.radioEnabled = enabled
    this.updateRadioControls()
    this.persistQueue({ force: true })
    this.persistPreferences()
    if (feedback) this.showFeedback(feedback)
  }

  resetTimeline() {
    this.timelineTargets.concat(this.expandedTimelineTargets).forEach((timeline) => {
      timeline.max = 0
      timeline.value = 0
    })
    this.updateProgress(0, 0)
    if (this.hasElapsedTarget) this.elapsedTarget.textContent = "0:00"
    if (this.hasDurationTarget) this.durationTarget.textContent = "0:00"
    if (this.hasExpandedElapsedTarget) this.expandedElapsedTarget.textContent = "0:00"
    if (this.hasExpandedDurationTarget) this.expandedDurationTarget.textContent = "0:00"
  }

  lookaheadBufferSeconds() {
    if (!this.hasAudioTarget) return 0

    const currentTime = Number(this.audioTarget.currentTime) || 0
    const buffered = this.audioTarget.buffered
    if (!buffered || buffered.length === 0) return 0

    for (let i = 0; i < buffered.length; i++) {
      const start = buffered.start(i)
      const end = buffered.end(i)
      if (start <= currentTime && currentTime <= end) {
        return Math.max(0, end - currentTime)
      }
    }

    return 0
  }

  isLookaheadBufferSafe(thresholdSeconds = LOOKAHEAD_BUFFER_THRESHOLD) {
    if (!this.hasAudioTarget) return false

    const duration = this.audioTarget.duration
    const currentTime = Number(this.audioTarget.currentTime) || 0
    if (Number.isFinite(duration) && duration > 0 && currentTime >= duration - 30) {
      return true
    }

    const lookahead = this.lookaheadBufferSeconds()
    if (lookahead >= thresholdSeconds) return true

    const buffered = this.audioTarget.buffered
    if (buffered && buffered.length > 0 && Number.isFinite(duration) && duration > 0) {
      for (let i = 0; i < buffered.length; i++) {
        if (buffered.start(i) <= currentTime && buffered.end(i) >= duration - 1) {
          return true
        }
      }
    }

    return false
  }

  async maybePreloadNextTrack() {
    if (this.offlineMode || !this.currentTrack) return

    const nextTrack = this.queue[this.currentIndex + 1]
    if (!nextTrack?.source) return

    if (!this.isLookaheadBufferSafe(LOOKAHEAD_BUFFER_THRESHOLD)) return
    if (this.preloadingSource === nextTrack.source) return

    const alreadyCached = await this.ephemeralStreamStore?.has(nextTrack.source)
    if (alreadyCached) {
      this.ephemeralStreamStore?.touch?.(nextTrack.source)
      return
    }

    if (this.isPreloadSuppressedByNetwork()) return

    this.cancelPreload()
    this.preloadAbortController = new AbortController()
    this.preloadingSource = nextTrack.source

    try {
      console.info("[Sonzra Stream Cache] Preloading next track into cache:", nextTrack.title || nextTrack.source)
      const response = await fetch(nextTrack.source, {
        signal: this.preloadAbortController.signal,
        credentials: "same-origin"
      })
      if (response.ok) {
        await this.ephemeralStreamStore?.put(nextTrack.source, response)
        console.info("[Sonzra Stream Cache] Successfully cached track in sonzra-stream-cache-v1:", nextTrack.title || nextTrack.source)
      }
    } catch (error) {
      if (error?.name !== "AbortError") {
        console.warn("[Sonzra Stream Cache] Preload failed (non-fatal):", error)
      }
    } finally {
      if (this.preloadingSource === nextTrack.source) {
        this.preloadingSource = null
        this.preloadAbortController = null
      }
    }
  }

  isPreloadSuppressedByNetwork() {
    if (!this.preloadOnWifiOnly) return false

    const connection = globalThis.navigator?.connection
    if (!connection) return false

    if (connection.saveData === true) return true
    if (connection.type === "cellular") return true
    if (["slow-2g", "2g", "3g"].includes(connection.effectiveType)) return true

    return false
  }

  cancelPreload() {
    if (this.preloadAbortController) {
      this.preloadAbortController.abort()
      this.preloadAbortController = null
    }
    this.preloadingSource = null
  }

  updateWifiPreloadControls() {
    this.wifiPreloadTargets.forEach((control) => {
      control.setAttribute("aria-label", this.preloadOnWifiOnly ? "Preload on Wi-Fi only on" : "Preload on Wi-Fi only off")
      control.setAttribute("aria-pressed", this.preloadOnWifiOnly ? "true" : "false")
      control.classList.toggle("is-active", this.preloadOnWifiOnly)
    })
  }

  preloadOnWifiOnlyValueChanged(value) {
    this.preloadOnWifiOnly = value === true
    this.updateWifiPreloadControls()
  }

  async togglePreloadOnWifiOnly() {
    await this.setPreloadOnWifiOnly(!this.preloadOnWifiOnly)
  }

  async setPreloadOnWifiOnly(enabled) {
    this.preloadOnWifiOnly = enabled
    this.updateWifiPreloadControls()

    if (!this.preferencesUrlValue) return

    try {
      await fetch(this.preferencesUrlValue, {
        method: "PATCH",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": document.querySelector("meta[name='csrf-token']")?.content
        },
        body: JSON.stringify({ preload_on_wifi_only: enabled })
      })
    } catch (_) {
      // Preferences update failure is non-fatal
    }
  }

  formatTime(seconds) {
    const totalSeconds = Math.floor(seconds)
    return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`
  }

  updateProgress(position, duration) {
    const percentage = duration > 0 ? (position / duration) * 100 : 0
    this.timelineTargets.concat(this.expandedTimelineTargets).forEach((timeline) => timeline.style.setProperty("--progress", `${percentage}%`))
    if (this.hasMiniProgressTarget) this.miniProgressTarget.style.width = `${percentage}%`
  }

  stopPlayback() {
    this.playbackRequested = false
    this.stopVisualizer()
    this.clearPlaybackRecovery()
    this.persistQueue({ force: true })
    this.reportPlayback("stopped", { keepalive: true })
  }

  reportPlayback(event, { keepalive = false } = {}) {
    if (!this.currentTrack || !this.currentTrack.itemId || !this.hasAudioTarget) return

    const positionTicks = Math.round(this.audioTarget.currentTime * 10_000_000)
    this.lastReportedPosition = this.audioTarget.currentTime
    if (this.currentTrack.resumable) {
      this.currentTrack.startPosition = this.audioTarget.currentTime
      this.persistQueue({ force: true })
    }

    const payload = {
      event,
      serverConnectionId: this.extractServerConnectionId(this.currentTrack),
      itemId: this.currentTrack.itemId,
      reportingUrl: this.currentTrack.reportingUrl,
      positionTicks,
      durationTicks: Math.round((Number(this.audioTarget.duration) || 0) * 10_000_000),
      paused: this.audioTarget.paused,
      resumable: Boolean(this.currentTrack.resumable && !this.audioTarget.ended),
      occurredAt: new Date().toISOString()
    }

    if (this.isOffline() || !this.currentTrack.reportingUrl) {
      this.outbox?.enqueue(payload)?.catch(() => {})
      return
    }

    try {
      fetch(this.currentTrack.reportingUrl, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": document.querySelector("meta[name='csrf-token']")?.content
        },
        body: JSON.stringify({
          event,
          item_id: this.currentTrack.itemId,
          position_ticks: positionTicks,
          duration_ticks: Math.round((Number(this.audioTarget.duration) || 0) * 10_000_000),
          paused: this.audioTarget.paused,
          resumable: this.currentTrack.resumable && !this.audioTarget.ended
        }),
        keepalive
      }).then((response) => {
        if (!response?.ok) {
          this.outbox?.enqueue(payload)?.catch(() => {})
        }
      }).catch(() => {
        this.outbox?.enqueue(payload)?.catch(() => {})
        window.dispatchEvent(new CustomEvent("sonzra:network-error", { detail: { source: "playback-report" } }))
      })
    } catch (_) {
      this.outbox?.enqueue(payload)?.catch(() => {})
    }
  }

  extractServerConnectionId(item) {
    if (!item) return null
    if (item.serverConnectionId) return String(item.serverConnectionId)
    const match = (item.reportingUrl || item.source || "").match(/\/server_connections\/([^/]+)/)
    return match ? match[1] : null
  }

  async flushOutbox() {
    if (this.isFlushingOutbox || !this.outbox || !this.outbox.supported()) return
    if (this.isOffline()) return

    this.isFlushingOutbox = true
    let totalSynced = 0

    try {
      const pending = await this.outbox.pendingEvents().catch(() => [])
      if (!pending || pending.length === 0) return

      const eventsByConnection = new Map()
      for (const ev of pending) {
        const connId = ev.serverConnectionId || this.extractServerConnectionId(ev)
        if (!connId) continue
        if (!eventsByConnection.has(connId)) eventsByConnection.set(connId, [])
        eventsByConnection.get(connId).push(ev)
      }

      for (const [ connId, events ] of eventsByConnection.entries()) {
        const batchUrl = `/server_connections/${connId}/playback_reports/batch`
        const payload = events.map((e) => ({
          event: e.event,
          item_id: e.itemId,
          position_ticks: e.positionTicks,
          duration_ticks: e.durationTicks || 0,
          paused: e.paused,
          resumable: Boolean(e.resumable),
          occurred_at: e.occurredAt
        }))

        const response = await fetch(batchUrl, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "X-CSRF-Token": document.querySelector("meta[name='csrf-token']")?.content
          },
          body: JSON.stringify({ events: payload }),
          keepalive: true
        })

        if (response && response.ok) {
          await this.outbox.clearEvents(events.map((e) => e.id))
          totalSynced += events.length
        } else {
          throw new Error(`Batch reporting failed: ${response?.status}`)
        }
      }

      if (totalSynced > 0) {
        this.syncRetryAttempts = 0
        this.clearSyncRetry()
        this.showSyncToast(totalSynced)
        window.dispatchEvent(new CustomEvent("sonzra:offline-synced", { detail: { count: totalSynced } }))
      }
    } catch (_) {
      this.scheduleSyncRetry()
    } finally {
      this.isFlushingOutbox = false
    }
  }

  scheduleSyncRetry() {
    this.clearSyncRetry()
    this.syncRetryAttempts = (this.syncRetryAttempts || 0) + 1
    const backoffDelays = [ 30_000, 60_000, 120_000, 300_000, 900_000 ]
    const delay = backoffDelays[Math.min(this.syncRetryAttempts - 1, backoffDelays.length - 1)]

    this.syncRetryTimeout = window.setTimeout(() => {
      this.flushOutbox()
    }, delay)
  }

  clearSyncRetry() {
    if (this.syncRetryTimeout) {
      window.clearTimeout(this.syncRetryTimeout)
      this.syncRetryTimeout = null
    }
  }

  showSyncToast(count) {
    if (!count || count <= 0) return

    const message = count === 1 ? "Synced 1 offline play" : `Synced ${count} offline plays`
    const toast = document.createElement("div")
    toast.className = "flash flash--notice"
    toast.setAttribute("role", "status")
    toast.textContent = message

    document.body.appendChild(toast)

    window.setTimeout(() => {
      toast.remove()
    }, 3000)
  }

  restoreVolume() {
    if (!this.hasAudioTarget) return

    const volume = Number(sessionStorage.getItem("sonzra:volume") ?? 0.8)
    this.audioTarget.volume = volume
    this.unmutedVolume = volume > 0 ? volume : 0.8
    this.updateVolumeControls(volume)
    this.updateMuteControls(volume)
  }

  updateVolumeControls(volume) {
    const percentage = `${Math.round(Number(volume) * 100)}%`
    this.volumeTargets.forEach((input) => {
      input.value = volume
      input.style.setProperty("--volume-progress", percentage)
    })
  }

  toggleMute() {
    if (!this.hasAudioTarget) return

    const currentVolume = Number(this.audioTarget.volume) || 0
    if (currentVolume > 0) {
      this.unmutedVolume = currentVolume
      this.audioTarget.volume = 0
      sessionStorage.setItem("sonzra:volume", "0")
      this.updateVolumeControls(0)
      this.updateMuteControls(0)
    } else {
      const restored = Number(this.unmutedVolume) || 0.8
      this.audioTarget.volume = restored
      sessionStorage.setItem("sonzra:volume", String(restored))
      this.updateVolumeControls(restored)
      this.updateMuteControls(restored)
    }
  }

  updateMuteControls(volume = Number(this.audioTarget?.volume) || 0) {
    const isMuted = volume === 0
    if (this.hasMuteButtonTarget) {
      this.muteButtonTarget.setAttribute("aria-label", isMuted ? "Unmute" : "Mute")
    }
    if (this.hasMuteIconTarget) {
      this.muteIconTarget.innerHTML = this.icon(isMuted ? "volume-x" : "volume-2")
    }
  }

  handleKeyDown(event) {
    if (this.isEditableTarget(event.target)) return
    if (event.metaKey || event.ctrlKey || event.altKey) return

    if (event.code === "Space" || event.key === " ") {
      if (!this.currentTrack && !this.hasAudioTarget) return
      event.preventDefault()
      this.toggle()
      return
    }

    if (event.key === "m" || event.key === "M") {
      event.preventDefault()
      this.toggleMute()
      return
    }

    if (event.key === "ArrowLeft") {
      if (!this.currentTrack && !this.hasAudioTarget) return
      event.preventDefault()
      if (event.shiftKey) {
        this.previous()
      } else {
        this.seekRelative(-5)
      }
      return
    }

    if (event.key === "ArrowRight") {
      if (!this.currentTrack && !this.hasAudioTarget) return
      event.preventDefault()
      if (event.shiftKey) {
        this.next()
      } else {
        this.seekRelative(5)
      }
      return
    }
  }

  isEditableTarget(target) {
    if (!target || !(target instanceof Element)) return false
    if (target.matches("input, textarea, select")) return true
    if (target.isContentEditable) return true
    if (target.getAttribute("contenteditable") === "true") return true
    return Boolean(target.closest("input, textarea, select, [contenteditable='true']"))
  }

  seekRelative(seconds) {
    if (!this.hasAudioTarget) return
    const currentTime = Number(this.audioTarget.currentTime) || 0
    const duration = Number(this.audioTarget.duration) || 0
    const target = duration > 0
      ? Math.min(duration, Math.max(0, currentTime + seconds))
      : Math.max(0, currentTime + seconds)
    this.audioTarget.currentTime = target
    this.updateProgress(target, duration)
    this.syncBrowserMediaPosition()
    this.syncNativeMedia()
  }

  showPlayer() {
    if (this.hasShellTarget) this.shellTarget.hidden = false
  }

  playQueueIndex(index) {
    this.currentIndex = index
    this.persistQueue({ force: true })
    this.renderQueue()
    this.playCurrent()
  }

  showQueueTab() {
    this.setExpandedView("queue")
  }

  async showLyricsTab() {
    if (this.isOffline()) return

    this.setExpandedView("lyrics")
    await this.loadLyrics()
  }

  setExpandedView(view) {
    if (!this.hasQueueViewTarget || !this.hasLyricsViewTarget) return

    this.activeExpandedView = view
    const showLyrics = view === "lyrics"
    this.queueViewTarget.hidden = showLyrics
    this.lyricsViewTarget.hidden = !showLyrics
    this.queueTabTarget.classList.toggle("is-active", !showLyrics)
    this.queueTabTarget.setAttribute("aria-selected", String(!showLyrics))
    this.lyricsTabTarget.classList.toggle("is-active", showLyrics)
    this.lyricsTabTarget.setAttribute("aria-selected", String(showLyrics))
    if (!showLyrics) window.requestAnimationFrame(this.boundUpdateQueueScrollHint)
  }

  async loadLyrics() {
    if (this.isOffline()) return

    const track = this.currentTrack
    const url = this.lyricsUrl(track)
    if (!track?.itemId || !url || !this.hasLyricsStatusTarget) {
      this.showLyricsUnavailable()
      return
    }

    const cachedLyrics = this.lyricsCache.get(track.itemId)
    if (cachedLyrics) {
      this.currentLyrics = cachedLyrics
      this.renderLyrics(cachedLyrics)
      return
    }

    this.lyricsRequest?.abort()
    this.lyricsRequest = new AbortController()
    this.lyricsStatusTarget.hidden = false
    this.lyricsStatusTarget.textContent = "Loading lyrics…"
    this.lyricsListTarget.textContent = ""

    try {
      const response = await fetch(url, { headers: { Accept: "application/json" }, signal: this.lyricsRequest.signal })
      if (!response.ok) throw new Error("Lyrics request failed")

      const lyrics = await response.json()
      if (this.currentTrack !== track) return

      this.lyricsCache.set(track.itemId, lyrics)
      this.currentLyrics = lyrics
      this.renderLyrics(lyrics)
    } catch (error) {
      if (error.name === "AbortError" || this.currentTrack !== track) return

      this.showLyricsUnavailable("Lyrics could not be loaded for this track.")
    }
  }

  lyricsUrl(track) {
    const match = track?.source?.match(/^(\/server_connections\/[^/]+)\/audio\/([^/?]+)/)
    return match ? `${match[1]}/lyrics/${match[2]}` : null
  }

  resetLyricsView() {
    if (!this.hasLyricsStatusTarget) return

    this.lyricsStatusTarget.hidden = false
    this.lyricsStatusTarget.textContent = "Open Lyrics to load the words for this track."
    if (this.hasLyricsListTarget) this.lyricsListTarget.textContent = ""
    if (this.hasLyricsFollowTarget) this.lyricsFollowTarget.hidden = true
  }

  showLyricsUnavailable(message = "Lyrics aren’t available for this track.") {
    this.currentLyrics = null
    if (this.hasLyricsStatusTarget) {
      this.lyricsStatusTarget.hidden = false
      this.lyricsStatusTarget.textContent = message
    }
    if (this.hasLyricsListTarget) this.lyricsListTarget.textContent = ""
    if (this.hasLyricsFollowTarget) this.lyricsFollowTarget.hidden = true
  }

  renderLyrics(lyrics) {
    const lines = Array.isArray(lyrics?.lines) ? lyrics.lines : []
    if (!lyrics?.available || lines.length === 0) {
      this.showLyricsUnavailable()
      return
    }

    this.lyricsStatusTarget.hidden = true
    this.lyricsListTarget.textContent = ""
    lines.forEach((line, index) => {
      const item = document.createElement("li")
      item.className = "listen-queue__lyric-group"
      const text = document.createElement("span")
      text.className = "listen-queue__lyric-line"
      text.textContent = line.text.replace(/\s*\r?\n\s*/g, " ").trim()
      item.appendChild(text)
      if (line.start !== null && line.start !== undefined && Number.isFinite(Number(line.start))) {
        item.classList.add("is-timed")
        item.tabIndex = 0
        item.setAttribute("role", "button")
        item.setAttribute("aria-label", `Play from ${this.formatTime(Number(line.start))}: ${line.text}`)
        item.addEventListener("click", () => this.seekLyricsLine(index))
        item.addEventListener("keydown", (event) => {
          if ([ "Enter", " " ].includes(event.key)) {
            event.preventDefault()
            this.seekLyricsLine(index)
          }
        })
      }
      this.lyricsListTarget.appendChild(item)
    })
    this.updateActiveLyric()
  }

  seekLyricsLine(index) {
    const line = this.currentLyrics?.lines?.[index]
    if (line?.start === null || line?.start === undefined || !Number.isFinite(Number(line.start))) return

    this.audioTarget.currentTime = Number(line.start)
    this.lyricsFollowing = true
    if (this.hasLyricsFollowTarget) this.lyricsFollowTarget.hidden = true
    this.updateTimeline()
  }

  updateActiveLyric() {
    const lines = this.currentLyrics?.lines
    if (!this.currentLyrics?.synchronized || !Array.isArray(lines) || !this.hasLyricsListTarget) return

    const position = Number(this.audioTarget.currentTime) || 0
    const index = lines.reduce((activeIndex, line, currentIndex) => Number(line.start) <= position ? currentIndex : activeIndex, -1)
    if (index === this.activeLyricIndex) return

    this.activeLyricIndex = index
    Array.from(this.lyricsListTarget.children).forEach((line, lineIndex) => {
      line.classList.remove("is-current")
      line.classList.toggle("is-current-lyric", lineIndex === index)
    })
    if (index < 0 || !this.lyricsFollowing || this.lyricsViewTarget.hidden) return

    const activeLine = this.lyricsListTarget.children[index]
    if (!activeLine) return

    this.followingLyricScroll = true
    activeLine.scrollIntoView({ block: "center", behavior: "smooth" })
    window.clearTimeout(this.lyricScrollTimeout)
    this.lyricScrollTimeout = window.setTimeout(() => { this.followingLyricScroll = false }, 700)
  }

  pauseLyricsFollow() {
    if (this.followingLyricScroll || !this.currentLyrics?.synchronized) return

    this.lyricsFollowing = false
    if (this.hasLyricsFollowTarget) this.lyricsFollowTarget.hidden = false
  }

  followLyrics() {
    this.lyricsFollowing = true
    if (this.hasLyricsFollowTarget) this.lyricsFollowTarget.hidden = true
    this.activeLyricIndex = null
    this.updateActiveLyric()
  }

  openQueue() {
    window.clearTimeout(this.queueCloseTimeout)
    window.cancelAnimationFrame(this.queueOpenFrame)
    this.queuePanelTarget.hidden = false
    this.queuePanelTarget.classList.remove("is-closing")
    this.showQueueTab()
    this.queueOpenFrame = window.requestAnimationFrame(() => {
      this.queuePanelTarget.classList.add("is-open")
      this.updateQueueScrollHint()
    })
    this.persistQueue({ force: true })
  }

  closeQueue() {
    window.cancelAnimationFrame(this.queueOpenFrame)
    this.queuePanelTarget.classList.remove("is-open")
    this.queuePanelTarget.classList.add("is-closing")
    window.clearTimeout(this.queueCloseTimeout)
    this.queueCloseTimeout = window.setTimeout(() => {
      this.queuePanelTarget.hidden = true
      this.queuePanelTarget.classList.remove("is-closing")
    }, this.queueTransitionDuration())
    this.persistQueue({ force: true })
  }

  queueTransitionDuration() {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0 : QUEUE_TRANSITION_DURATION
  }

  showQueueFeedback(tracks) {
    const message = tracks.length === 1 ? `Added “${tracks[0].title}” to queue` : `Added ${tracks.length} tracks to queue`
    this.showFeedback(message)
  }

  async maybeExtendRadioQueue({ force = false } = {}) {
    if (this.isOffline()) return

    if (!this.radioEnabled || !this.currentTrack?.radioEligible || !this.currentTrack?.radioUrl || this.loadingRadioQueue) return

    const remainingTracks = this.queue.length - this.currentIndex - 1
    const queueCapacity = Math.max(0, RADIO_MAX_QUEUE_SIZE - this.queue.length)
    const neededTracks = Math.min(RADIO_TARGET_AHEAD - remainingTracks, queueCapacity)
    if (!force && remainingTracks > RADIO_TOP_UP_THRESHOLD) return
    if (neededTracks <= 0) return
    const requestKey = `${this.currentTrack.itemId}:${this.currentIndex}:${this.queue.length}`
    if (!force && this.lastRadioRequestKey === requestKey) return

    this.lastRadioRequestKey = requestKey
    this.loadingRadioQueue = true
    try {
      const separator = this.currentTrack.radioUrl.includes("?") ? "&" : "?"
      const response = await fetch(`${this.currentTrack.radioUrl}${separator}limit=${neededTracks}`, { headers: { Accept: "application/json" } })
      if (!response.ok) return

      const payload = await response.json()
      const knownIds = new Set(this.queue.map((track) => track.itemId))
      const additions = (payload.items || [])
        .map((track) => this.normalizeTrack({
          ...track,
          itemId: track.item_id,
          reportingUrl: track.reporting_url,
          radioUrl: track.radio_url,
          radioEligible: track.radio_eligible
        }))
        .filter((track) => track.itemId && !knownIds.has(track.itemId))

      if (additions.length === 0) return

      this.queue.push(...additions)
      this.trimQueueHistory()
      this.persistQueue({ force: true })
      this.renderQueue()
    } catch (_) {
      // Radio is opportunistic. Failing to fetch recommendations must not break playback.
    } finally {
      this.loadingRadioQueue = false
    }
  }

  trimQueueHistory() {
    const keepFromIndex = Math.max(0, this.currentIndex - 3)
    if (keepFromIndex > 0) {
      this.queue = this.queue.slice(keepFromIndex)
      this.currentIndex -= keepFromIndex
    }

    if (this.queue.length > RADIO_MAX_QUEUE_SIZE) this.queue = this.queue.slice(0, RADIO_MAX_QUEUE_SIZE)
  }

  async persistPreferences() {
    if (this.isOffline() || !this.hasPreferencesUrlValue) return

    try {
      await fetch(this.preferencesUrlValue, {
        method: "PATCH",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": document.querySelector("meta[name='csrf-token']")?.content
        },
        body: JSON.stringify({ radio_enabled: this.radioEnabled })
      })
    } catch (_) {
      // Preference sync is best effort only.
    }
  }

  normalizeTrack(track) {
    const radioUrl = track.radioUrl || this.fallbackRadioUrl(track)
    const explicitlyIneligibleForRadio = track.radioEligible === false || track.radioEligible === "false"

    return {
      ...track,
      itemId: track.itemId || track.item_id,
      favorite: track.favorite === true || track.favorite === "true",
      radioEligible: !explicitlyIneligibleForRadio && Boolean(radioUrl),
      radioUrl,
      resumable: track.resumable === true || track.resumable === "true",
      kind: track.kind || track.mediaType || track.type || (track.resumable ? "audiobook" : undefined)
    }
  }

  fallbackRadioUrl(track) {
    const itemId = track.itemId || track.item_id
    if (!itemId || !track.source || track.resumable) return null

    const match = track.source.match(/^(\/server_connections\/[^/]+)\/audio\/[^/?]+/)
    return match ? `${match[1]}/radio_tracks/${itemId}` : null
  }

  showFeedback(message) {
    if (!this.hasQueueFeedbackTarget) return

    window.clearTimeout(this.queueFeedbackTimeout)
    window.clearTimeout(this.queueFeedbackHideTimeout)
    this.queueFeedbackTarget.textContent = message
    this.queueFeedbackTarget.hidden = false
    window.requestAnimationFrame(() => this.queueFeedbackTarget.classList.add("is-visible"))
    this.queueFeedbackTimeout = window.setTimeout(() => {
      this.queueFeedbackTarget.classList.remove("is-visible")
      this.queueFeedbackHideTimeout = window.setTimeout(() => { this.queueFeedbackTarget.hidden = true }, 180)
    }, 2400)
  }

  monitorPlayback(playback) {
    if (!playback) return

    playback.then(() => {
      // A Turbo-permanent audio element can outlive its controller while a
      // native WebView restores a page. The audio can then play before the
      // replacement controller receives its `play` event. The resolved
      // promise gives us a dependable second path to keep the player UI in
      // sync without duplicating normal event-driven updates.
      if (!this.progressWatch) this.handlePlay()
    }).catch((error) => {
      if (error?.name === "NotAllowedError") {
        this.playbackRequested = false
        this.clearPlaybackRecovery()
        this.handlePause()
        return
      }
      if (error?.name === "AbortError") {
        return
      }
      this.handlePlaybackError()
    })
  }

  relocateLegacyQueue() {
    const legacyQueue = document.querySelector("#player .listen-queue")
    if (!legacyQueue) return

    if (document.querySelector("body > #player-queue")) {
      legacyQueue.remove()
    } else {
      document.body.append(legacyQueue)
    }
  }

  bindEventHandlers() {
    this.boundUpdateTimeline = this.updateTimeline.bind(this)
    this.boundHandlePlay = this.handlePlay.bind(this)
    this.boundHandlePause = this.handlePause.bind(this)
    this.boundReportProgress = this.reportProgress.bind(this)
    this.boundPlayNext = this.playNext.bind(this)
    this.boundHandleBuffering = this.handleBuffering.bind(this)
    this.boundHandleCanPlay = this.handleCanPlay.bind(this)
    this.boundHandlePlaybackError = this.handlePlaybackError.bind(this)
    this.boundHandlePageHide = this.handlePageHide.bind(this)
    this.boundReconcilePlayback = this.reconcilePlayback.bind(this)
    this.boundHandleVisibilityChange = this.handleVisibilityChange.bind(this)
    this.boundHandleAudioSessionStateChange = this.handleAudioSessionStateChange.bind(this)
    this.boundHandleNativeMediaCommand = this.handleNativeMediaCommand.bind(this)
    this.boundSyncPageTrackControls = this.syncPageTrackControls.bind(this)
    this.boundDismissQueueMenu = this.dismissQueueMenu.bind(this)
    this.boundUpdateQueueScrollHint = this.updateQueueScrollHint.bind(this)
    this.boundFlushOutbox = this.flushOutbox.bind(this)
    this.boundHandleConnectivityChange = this.handleConnectivityChange.bind(this)
    this.boundHandleKeyDown = this.handleKeyDown.bind(this)
    this.boundTickSleepTimer = this.tickSleepTimer.bind(this)
  }

  startProgressWatch() {
    this.stopProgressWatch()
    this.progressWatch = window.setInterval(this.boundReconcilePlayback, 1000)
  }

  stopProgressWatch() {
    if (!this.progressWatch) return

    window.clearInterval(this.progressWatch)
    this.progressWatch = null
  }

  reconcilePlayback() {
    if (!this.hasAudioTarget) return

    this.syncPlayingState()
    this.updateTimeline()
    this.maybeExtendRadioQueue()
    const duration = this.audioTarget.duration
    const finished = this.audioTarget.ended || (Number.isFinite(duration) && duration > 0 && this.audioTarget.currentTime >= duration - BACKGROUND_HANDOFF_THRESHOLD)
    if (finished && (!this.audioTarget.paused || this.audioTarget.ended || this.playbackRequested)) this.playNext()
  }

  syncPlayingState() {
    if (this.hasShellTarget) this.shellTarget.classList.toggle("is-playing", !this.audioTarget.paused && !this.audioTarget.ended)
  }

  startVisualizer() {
    if (!this.hasVisualizerTarget || this.visualizerUnavailable || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return
    if (!this.prepareVisualizer()) return

    this.audioContext.resume?.().catch(() => {})
    window.cancelAnimationFrame(this.visualizerFrame)
    this.visualizerTarget.classList.add("is-reactive")

    const render = () => {
      if (!this.hasAudioTarget || this.audioTarget.paused || this.audioTarget.ended) {
        this.stopVisualizer()
        return
      }

      this.visualizerAnalyser.getByteFrequencyData(this.visualizerData)
      const bars = this.visualizerTarget.querySelectorAll("i")
      const lastBin = this.visualizerData.length - 1
      bars.forEach((bar, index) => {
        const bin = Math.min(lastBin, 2 + (index * 5))
        const level = Math.max(.34, Math.min(1, .34 + (this.visualizerData[bin] / 255 * .66)))
        bar.style.setProperty("--player-level", level.toFixed(3))
      })
      this.visualizerFrame = window.requestAnimationFrame(render)
    }

    render()
  }

  isIOS() {
    const nav = typeof navigator !== "undefined" ? navigator : null
    if (!nav) return false
    return (
      /iPad|iPhone|iPod/.test(nav.userAgent || "") ||
      (nav.platform === "MacIntel" && (nav.maxTouchPoints || 0) > 1)
    )
  }

  prepareVisualizer() {
    if (this.isIOS()) return false
    if (this.visualizerAnalyser) return true

    const AudioContext = window.AudioContext || window.webkitAudioContext
    if (!AudioContext) return false

    try {
      const graph = this.audioTarget.__sonzraVisualizerGraph
      if (graph) {
        this.audioContext = graph.context
        this.visualizerAnalyser = graph.analyser
        this.visualizerData = graph.data
        return true
      }

      const context = new AudioContext()
      const analyser = context.createAnalyser()
      analyser.fftSize = 64
      analyser.smoothingTimeConstant = .72
      const source = context.createMediaElementSource(this.audioTarget)
      source.connect(analyser)
      analyser.connect(context.destination)
      const data = new Uint8Array(analyser.frequencyBinCount)
      this.audioTarget.__sonzraVisualizerGraph = { context, analyser, data }
      this.audioContext = context
      this.visualizerAnalyser = analyser
      this.visualizerData = data
      return true
    } catch (_) {
      this.visualizerUnavailable = true
      return false
    }
  }

  stopVisualizer() {
    window.cancelAnimationFrame(this.visualizerFrame)
    this.visualizerFrame = null
    if (!this.hasVisualizerTarget) return

    this.visualizerTarget.classList.remove("is-reactive")
    this.visualizerTarget.querySelectorAll("i").forEach((bar) => bar.style.removeProperty("--player-level"))
  }

  handlePageHide() {
    this.persistQueue({ force: true })
    this.reportPlayback("progress", { keepalive: true })
  }

  handleVisibilityChange() {
    if (document.visibilityState === "hidden") {
      this.persistQueue({ force: true })
      this.reportPlayback("progress", { keepalive: true })
      return
    }

    this.configureAudioSession()
    this.reconcilePlayback()
  }

  handleNativeMediaCommand(event) {
    switch (event.detail?.command) {
      case "play":
        this.play()
        break
      case "pause":
        this.pause()
        break
      case "next":
        this.next()
        break
      case "previous":
        this.previous()
        break
      case "seek": {
        const requested = Number(event.detail?.positionSeconds)
        if (!Number.isFinite(requested) || !this.hasAudioTarget) break
        const duration = Number(this.audioTarget.duration)
        const clamped = Number.isFinite(duration) && duration > 0
          ? Math.min(Math.max(requested, 0), duration)
          : Math.max(requested, 0)
        this.audioTarget.currentTime = clamped
        this.updateTimeline()
        this.syncNativeMedia()
        break
      }
      case "duck": {
        if (!this.hasAudioTarget) break
        const factor = Math.min(1, Math.max(0, Number(event.detail?.factor ?? 0.25)))
        if (this.preDuckVolume == null) {
          this.preDuckVolume = Number(this.audioTarget.volume)
        }
        this.audioTarget.volume = this.preDuckVolume * factor
        break
      }
      case "unduck": {
        if (!this.hasAudioTarget || this.preDuckVolume == null) break
        this.audioTarget.volume = this.preDuckVolume
        this.preDuckVolume = null
        break
      }
    }
  }

  syncNativeMedia() {
    if (!this.currentTrack || !this.hasAudioTarget || !window.SonzraNativeMedia?.update) return

    try {
      const artwork = new URL(this.currentTrack.artwork || "/brand/sonzra-mark.svg", window.location.origin).href
      window.SonzraNativeMedia.update(
        this.currentTrack.title || "Sonzra",
        this.currentTrack.artist || "",
        artwork,
        !this.audioTarget.paused,
        Number(this.audioTarget.currentTime) || 0,
        Number(this.audioTarget.duration) || 0
      )
    } catch (_) {
      // The browser version has no native bridge, and playback must remain unaffected.
    }
  }

  syncBrowserMedia() {
    if (!this.currentTrack) return

    const title = this.currentTrack.title || "Sonzra"
    const artist = this.currentTrack.artist || ""
    document.title = artist ? `${title} · ${artist} | Sonzra` : `${title} | Sonzra`

    const mediaSession = navigator.mediaSession
    if (!mediaSession || typeof MediaMetadata === "undefined") return

    try {
      const artwork = new URL(this.currentTrack.artwork || "/brand/sonzra-mark.svg", window.location.origin).href
      mediaSession.metadata = new MediaMetadata({ title, artist, artwork: [ { src: artwork } ] })
      const activelyPlaying = !this.audioTarget?.paused
      const transitioningTrack = this.playbackRequested && this.audioSessionInterruptedAt == null
      mediaSession.playbackState = (activelyPlaying || transitioningTrack) ? "playing" : "paused"
      mediaSession.setActionHandler("play", () => this.play())
      mediaSession.setActionHandler("pause", () => this.pause())
      mediaSession.setActionHandler("stop", () => this.pause())
      mediaSession.setActionHandler("previoustrack", () => this.previous())
      mediaSession.setActionHandler("nexttrack", () => this.next())
      mediaSession.setActionHandler("seekbackward", (details) => this.skipBackward(details?.seekOffset || 15))
      mediaSession.setActionHandler("seekforward", (details) => this.skipForward(details?.seekOffset || 30))
      this.syncBrowserMediaPosition()
    } catch (_) {
      // Media Session support differs across browsers and must remain optional.
    }
  }

  syncBrowserMediaPosition() {
    const mediaSession = navigator.mediaSession
    const duration = Number(this.audioTarget?.duration)
    if (!mediaSession?.setPositionState || !Number.isFinite(duration) || duration <= 0) return

    try {
      mediaSession.setPositionState({
        duration,
        playbackRate: this.audioTarget.playbackRate || 1,
        position: Math.min(Math.max(Number(this.audioTarget.currentTime) || 0, 0), duration)
      })
    } catch (_) {
      // Browsers may reject incomplete or unsupported media-session state.
    }
  }

  configureAudioSession() {
    if (!navigator.audioSession) return

    try {
      navigator.audioSession.type = "playback"
      this.attachAudioSessionListener(navigator.audioSession)
    } catch (_) {
      // Audio Session is optional; unsupported browsers use HTML audio normally.
    }
  }

  attachAudioSessionListener(session) {
    if (!session?.addEventListener || this.observedAudioSession === session) return

    this.detachAudioSessionListener()
    session.addEventListener("statechange", this.boundHandleAudioSessionStateChange)
    this.observedAudioSession = session
  }

  detachAudioSessionListener() {
    if (!this.observedAudioSession) return

    this.observedAudioSession.removeEventListener?.("statechange", this.boundHandleAudioSessionStateChange)
    this.observedAudioSession = null
  }

  syncPageTrackControls() {
    const currentItemId = this.currentTrack?.itemId
    document.querySelectorAll(".track-list .listen-card__play[data-player-item-id-param]").forEach((button) => {
      const isCurrent = currentItemId && button.dataset.playerItemIdParam === currentItemId
      button.classList.toggle("is-current", Boolean(isCurrent))
      button.closest("li")?.classList.toggle("is-playing", Boolean(isCurrent))
      if (isCurrent) {
        const isPaused = this.audioTarget?.paused
        button.dataset.action = "player#toggle"
        button.setAttribute("aria-label", `${isPaused ? "Play" : "Pause"} ${this.currentTrack.title}`)
        button.innerHTML = this.icon(isPaused ? "play" : "pause")
      } else {
        button.dataset.action = "player#replaceQueue"
        button.setAttribute("aria-label", `Play ${button.dataset.playerTitleParam}`)
        button.innerHTML = this.icon("play")
      }
    })
  }

  icon(name, className = "") {
    const paths = {
      play: '<polygon points="5 3 19 12 5 21 5 3"></polygon>',
      pause: '<rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect>',
      repeat: '<path d="m17 1 4 4-4 4"></path><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><path d="m7 23-4-4 4-4"></path><path d="M21 13v2a4 4 0 0 1-4 4H3"></path>',
      "repeat-one": '<path d="m17 1 4 4-4 4"></path><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><path d="m7 23-4-4 4-4"></path><path d="M21 13v2a4 4 0 0 1-4 4H3"></path><path d="M11 10h1v4"></path><path d="M12 14h-1"></path>'
      , x: '<path d="M18 6 6 18"></path><path d="m6 6 12 12"></path>'
      , heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.9-8.6a5.5 5.5 0 0 0-.1-7.8Z"></path>',
      "heart-filled": '<path fill="currentColor" d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.9-8.6a5.5 5.5 0 0 0-.1-7.8Z"></path>',
      radio: '<path d="M4.9 8.9a10 10 0 0 1 14.2 0"></path><path d="M7.8 11.8a6 6 0 0 1 8.4 0"></path><path d="M10.7 14.7a2 2 0 0 1 2.6 0"></path><path d="M12 16v5"></path><circle cx="12" cy="18" r="1"></circle>'
      , ellipsis: '<circle cx="5" cy="12" r="1.5" fill="currentColor"></circle><circle cx="12" cy="12" r="1.5" fill="currentColor"></circle><circle cx="19" cy="12" r="1.5" fill="currentColor"></circle>'
      , "list-plus": '<path d="M11 12H3"></path><path d="M16 6H3"></path><path d="M16 18H3"></path><path d="M18 9v6"></path><path d="M21 12h-6"></path>'
      , "share-2": '<circle cx="18" cy="5" r="3"></circle><circle cx="6" cy="12" r="3"></circle><circle cx="18" cy="19" r="3"></circle><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"></line><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"></line>'
      , download: '<path d="M12 3v12"></path><path d="m7 10 5 5 5-5"></path><path d="M5 21h14"></path>'
      , "volume-2": '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>'
      , "volume-x": '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="22" x2="16" y1="9" y2="15"></line><line x1="16" x2="22" y1="9" y2="15"></line>'
    }
    return `<svg class="${className}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${paths[name]}</svg>`
  }
}
