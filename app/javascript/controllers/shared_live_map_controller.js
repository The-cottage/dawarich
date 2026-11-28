import { Controller } from "@hotwired/stimulus"
import { createConsumer } from "@rails/actioncable"
import * as maplibregl from "maplibre-gl"
import { getMapStyle } from "maps_maplibre/utils/style_manager"

// Public live-location page (/s/:id for a live share). Full-screen map with
// one marker and a status card. States, shown on the root as data-state:
//   connecting – nothing loaded yet
//   live       – a fix newer than staleAfter seconds
//   stale      – the last fix is older than that (marker greyed if we have one)
//   waiting    – no position available yet
//   hidden     – the owner is inside a privacy zone
//   ended      – the share was revoked
const DARK_QUERY = "(prefers-color-scheme: dark)"
const TICK_MS = 15_000
const MOVE_MS = 1_000
const FOLLOW_ZOOM = 15
const DAWARICH_CREDIT =
  '<a href="https://dawarich.app" target="_blank" rel="noopener">Dawarich</a>'
const ROUTE_COLORS = { light: "#2563eb", dark: "#60a5fa" }

export default class extends Controller {
  static values = {
    linkId: String,
    showRoute: Boolean,
    lastSeen: Number,
    staleAfter: { type: Number, default: 900 },
    strings: Object,
  }

  static targets = ["map", "pill", "line", "hint", "follow"]

  connect() {
    this.state = "connecting"
    this.following = true
    this.lastSeenTs = this.lastSeenValue || null
    this.accuracy = null
    this.routeCoords = []
    this.darkQuery = window.matchMedia(DARK_QUERY)
    this.onSchemeChange = () => this.applyScheme()
    this.darkQuery.addEventListener("change", this.onSchemeChange)
    this.onVisibility = () => {
      if (document.visibilityState === "visible") this.refresh()
    }
    document.addEventListener("visibilitychange", this.onVisibility)
    this.render()
    this.initializeMap()
  }

  disconnect() {
    this.darkQuery?.removeEventListener("change", this.onSchemeChange)
    document.removeEventListener("visibilitychange", this.onVisibility)
    if (this.ticker) clearInterval(this.ticker)
    this.ticker = null
    if (this.markerRAF) cancelAnimationFrame(this.markerRAF)
    this.markerRAF = null
    this.subscription?.unsubscribe()
    this.subscription = null
    this.consumer?.disconnect()
    this.consumer = null
    this.marker?.remove()
    this.marker = null
    this.map?.remove()
    this.map = null
  }

  // --- map -----------------------------------------------------------------

  get scheme() {
    return this.darkQuery.matches ? "dark" : "light"
  }

  async initializeMap() {
    this.currentScheme = this.scheme
    const style = await getMapStyle(this.currentScheme)
    if (!this.element.isConnected) return

    this.map = new maplibregl.Map({
      container: this.mapTarget,
      style,
      center: [0, 20],
      zoom: 1,
      attributionControl: {
        compact: false,
        customAttribution: DAWARICH_CREDIT,
      },
    })
    this.map.addControl(
      new maplibregl.NavigationControl({ showCompass: false }),
      "top-right",
    )

    // Fires for the first style and again after every theme switch, which
    // replaces the whole style and drops any layer added on top of it.
    this.map.on("style.load", () => this.addRouteLayer())
    this.map.on("dragstart", (e) => {
      if (!e.originalEvent) return
      this.following = false
      this.renderFollow()
    })
    this.map.once("load", () => {
      if (this.showRouteValue) this.loadRoute()
      this.refresh()
      this.subscribe()
      this.ticker = setInterval(() => this.tick(), TICK_MS)
    })
  }

  async applyScheme() {
    if (!this.map || this.scheme === this.currentScheme) return
    this.currentScheme = this.scheme
    const style = await getMapStyle(this.currentScheme)
    this.map?.setStyle(style, { diff: false })
  }

  follow() {
    this.following = true
    this.renderFollow()
    if (this.markerPos) {
      this.map.easeTo({
        center: this.markerPos,
        zoom: Math.max(this.map.getZoom(), FOLLOW_ZOOM),
      })
    }
  }

  // --- data ----------------------------------------------------------------

  async refresh() {
    let rows
    try {
      const res = await fetch(`/api/v1/shared/${this.linkIdValue}/points`, {
        cache: "no-store",
      })
      if (!res.ok) return
      rows = await res.json()
    } catch (_error) {
      return
    }
    if (!this.map || this.state === "ended") return

    if (rows.length) {
      const [lon, lat, ts, acc] = rows[0]
      this.showFix(lon, lat, ts, acc)
    } else if (this.marker || this.isStale()) {
      // The API hides fixes older than staleAfter; keep what we have, greyed.
      this.setState("stale")
    } else if (this.state !== "hidden") {
      this.setState("waiting")
    }
  }

  subscribe() {
    this.consumer = createConsumer(
      `/cable?share_id=${encodeURIComponent(this.linkIdValue)}`,
    )
    this.subscription = this.consumer.subscriptions.create(
      { channel: "SharedLocationChannel", share_id: this.linkIdValue },
      {
        connected: () => {
          const wasOffline = this.offline
          this.offline = false
          this.render()
          // Messages sent while the socket was down are gone; catch up.
          if (wasOffline) this.refresh()
        },
        disconnected: () => {
          this.offline = true
          this.render()
        },
        received: (data) => this.handleMessage(data),
      },
    )
  }

  handleMessage(data) {
    if (data.revoked) {
      this.removeMarker()
      this.setState("ended")
      this.subscription?.unsubscribe()
      return
    }
    if (data.masked) {
      this.removeMarker()
      this.lastSeenTs = null
      this.setState("hidden")
      return
    }
    if (data.lon != null && data.lat != null) {
      this.showFix(data.lon, data.lat, data.ts, data.acc)
      this.appendToRoute(data.lon, data.lat)
    }
  }

  showFix(lon, lat, ts, acc) {
    if (ts != null) this.lastSeenTs = Number(ts)
    this.accuracy = acc != null && Number(acc) > 0 ? Number(acc) : null
    this.moveMarker(Number(lon), Number(lat))
    this.setState(this.isStale() ? "stale" : "live")
  }

  isStale() {
    if (this.lastSeenTs == null) return false
    return Date.now() / 1000 - this.lastSeenTs > this.staleAfterValue
  }

  tick() {
    if (this.state === "live" && this.isStale()) this.setState("stale")
    else this.render()
  }

  // --- marker --------------------------------------------------------------

  moveMarker(lon, lat) {
    if (!this.marker) {
      const el = document.createElement("div")
      el.className = "live-share__marker"
      el.innerHTML =
        '<span class="live-share__marker-pulse"></span><span class="live-share__marker-dot"></span>'
      this.marker = new maplibregl.Marker({ element: el, anchor: "center" })
        .setLngLat([lon, lat])
        .addTo(this.map)
      this.markerPos = [lon, lat]
      this.map.jumpTo({
        center: [lon, lat],
        zoom: Math.max(this.map.getZoom(), FOLLOW_ZOOM),
      })
      return
    }

    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches
    const duration = reduceMotion || document.hidden ? 0 : MOVE_MS
    this.markerAnim = {
      from: this.markerPos,
      to: [lon, lat],
      start: performance.now(),
      duration,
    }
    if (!this.markerRAF) this.stepMarker()
    if (this.following) {
      this.map.easeTo({ center: [lon, lat], duration, easing: easeInOut })
    }
  }

  stepMarker() {
    const anim = this.markerAnim
    if (!anim || !this.marker) {
      this.markerRAF = null
      return
    }
    const t =
      anim.duration > 0
        ? Math.min(1, (performance.now() - anim.start) / anim.duration)
        : 1
    const k = easeInOut(t)
    this.markerPos = [
      anim.from[0] + (anim.to[0] - anim.from[0]) * k,
      anim.from[1] + (anim.to[1] - anim.from[1]) * k,
    ]
    this.marker.setLngLat(this.markerPos)
    if (t < 1) {
      this.markerRAF = requestAnimationFrame(() => this.stepMarker())
    } else {
      this.markerAnim = null
      this.markerRAF = null
    }
  }

  removeMarker() {
    this.marker?.remove()
    this.marker = null
    this.markerPos = null
    this.markerAnim = null
  }

  // --- route (link setting "show route") -----------------------------------

  async loadRoute() {
    try {
      const res = await fetch(`/api/v1/shared/${this.linkIdValue}/route`)
      if (!res.ok) return
      const rows = await res.json()
      this.routeCoords = rows.map(([lon, lat]) => [lon, lat])
      this.renderRoute()
    } catch (_error) {
      // The route is decoration; the marker still works without it.
    }
  }

  addRouteLayer() {
    if (!this.showRouteValue || this.map.getSource("live-route-source")) return
    this.map.addSource("live-route-source", {
      type: "geojson",
      data: this.routeFeature(),
    })
    this.map.addLayer({
      id: "live-route",
      type: "line",
      source: "live-route-source",
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": ROUTE_COLORS[this.currentScheme],
        "line-width": 4,
        "line-opacity": 0.75,
      },
    })
  }

  appendToRoute(lon, lat) {
    if (!this.showRouteValue) return
    const last = this.routeCoords[this.routeCoords.length - 1]
    if (last && last[0] === lon && last[1] === lat) return
    this.routeCoords.push([lon, lat])
    this.renderRoute()
  }

  renderRoute() {
    this.map?.getSource("live-route-source")?.setData(this.routeFeature())
  }

  routeFeature() {
    return {
      type: "Feature",
      properties: {},
      geometry: { type: "LineString", coordinates: this.routeCoords },
    }
  }

  // --- card ----------------------------------------------------------------

  setState(state) {
    this.state = state
    this.render()
  }

  render() {
    const s = this.stringsValue
    const state = this.state
    this.element.dataset.state = state

    const pill = {
      connecting: s.statusWaiting,
      live: s.statusLive,
      stale: s.statusStale,
      waiting: s.statusWaiting,
      hidden: s.statusHidden,
      ended: s.statusEnded,
    }[state]
    this.pillTarget.textContent = pill

    let line
    let hint = ""
    if (state === "connecting") {
      line = s.connecting
    } else if (state === "ended") {
      line = s.ended
    } else if (state === "hidden") {
      line = s.hidden
    } else if (this.lastSeenTs != null) {
      line = this.interpolate(state === "live" ? s.updated : s.lastSeen, {
        relative: this.relativeTime(this.lastSeenTs),
      })
      if (state === "live" && this.accuracy != null) {
        line += ` · ${this.interpolate(s.accuracy, { distance: this.formatDistance(this.accuracy) })}`
      }
      if (state === "stale") {
        hint = this.marker ? s.staleMarkerHint : s.staleHint
      }
    } else {
      line = s.waiting
    }
    if (this.offline && state !== "ended") hint = s.reconnecting

    this.lineTarget.textContent = line
    if (this.lastSeenTs != null && state !== "ended" && state !== "hidden") {
      this.lineTarget.title = new Date(this.lastSeenTs * 1000).toLocaleString(
        this.locale,
      )
    } else {
      this.lineTarget.removeAttribute("title")
    }
    this.hintTarget.textContent = hint
    this.hintTarget.hidden = !hint
    this.renderFollow()
  }

  renderFollow() {
    this.followTarget.hidden =
      this.following || !this.marker || this.state === "ended"
  }

  get locale() {
    return document.documentElement.lang || undefined
  }

  interpolate(template, values) {
    return String(template || "").replace(
      /%\{([^}]+)\}/g,
      (_m, name) => values[name] ?? "",
    )
  }

  relativeTime(ts) {
    const diff = Math.max(0, Math.floor(Date.now() / 1000 - ts))
    if (diff < 60) return this.stringsValue.justNow
    const rtf = new Intl.RelativeTimeFormat(this.locale, { numeric: "auto" })
    if (diff < 3600) return rtf.format(-Math.floor(diff / 60), "minute")
    if (diff < 86400) return rtf.format(-Math.floor(diff / 3600), "hour")
    return rtf.format(-Math.floor(diff / 86400), "day")
  }

  formatDistance(meters) {
    const km = meters >= 1000
    return new Intl.NumberFormat(this.locale, {
      style: "unit",
      unit: km ? "kilometer" : "meter",
      unitDisplay: "short",
      maximumFractionDigits: km ? 1 : 0,
    }).format(km ? meters / 1000 : meters)
  }
}

function easeInOut(t) {
  return t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2
}
