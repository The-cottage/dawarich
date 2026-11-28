# frozen_string_literal: true

module SharedLinksHelper
  def formatted_date_range(start_date, end_date)
    start_date = Date.parse(start_date.to_s) unless start_date.is_a?(Date)
    end_date   = Date.parse(end_date.to_s)   unless end_date.is_a?(Date)

    if start_date == end_date
      I18n.l(start_date, format: :month_day_year)
    elsif start_date.year == end_date.year && start_date.month == end_date.month
      I18n.t(
        'helpers.shared_links.date_ranges.same_month',
        start_date: I18n.l(start_date, format: :month_day),
        end_date: I18n.l(end_date, format: :day_year)
      )
    elsif start_date.year == end_date.year
      I18n.t(
        'helpers.shared_links.date_ranges.same_year',
        start_date: I18n.l(start_date, format: :month_day),
        end_date: I18n.l(end_date, format: :month_day_year)
      )
    else
      I18n.t(
        'helpers.shared_links.date_ranges.different_years',
        start_date: I18n.l(start_date, format: :medium),
        end_date: I18n.l(end_date, format: :medium)
      )
    end
  end

  def timeline_share_subtitle(share)
    return nil unless share&.timeline?

    range = formatted_date_range(share.settings['start_date'], share.settings['end_date'])
    I18n.t('helpers.shared_links.timeline_subtitle', range:)
  end

  def trip_share_subtitle(trip)
    I18n.t('helpers.shared_links.trip_subtitle', trip: trip.name)
  end

  def track_share_label(track, unit)
    mode = track.dominant_mode.presence
    mode = mode ? I18n.t("transportation_modes.#{mode}") : I18n.t('helpers.shared_links.track')
    zone = track.user.timezone_iana.presence || 'UTC'
    date = I18n.l(track.start_at.in_time_zone(zone).to_date, format: :day_month_year_abbreviated)
    distance = track.distance_in_unit(unit).round
    I18n.t('helpers.shared_links.track_label', mode:, date:, distance:, unit:)
  end

  PUBLIC_SHARE_CTA_BASE = 'https://dawarich.app'

  def public_share_cta_url(utm_content, path: '/')
    utm = {
      utm_source: 'dawarich_share',
      utm_medium: 'public_share',
      utm_campaign: 'cloud',
      utm_content: utm_content
    }.to_query
    "#{PUBLIC_SHARE_CTA_BASE}#{path}?#{utm}"
  end

  # Name shown on a public live-location page. Uses the owner's first and last
  # name when set, otherwise the link name: User#display_name falls back to the
  # email address, which must not appear on a public page.
  def live_share_person_name(link)
    name = [link.user&.first_name, link.user&.last_name].filter_map { |part| part.to_s.strip.presence }.join(' ')
    name.presence || link.name
  end

  # Link-preview title: "Jae's live location" when the owner has a name set,
  # otherwise the link name.
  def live_share_embed_title(link)
    name = [link.user&.first_name, link.user&.last_name].filter_map { |part| part.to_s.strip.presence }.first
    name ? t('shared.links.live.embed_title', name: name) : link.name
  end

  # Link-preview description, with the end time when the link expires.
  def live_share_embed_description(link)
    return t('shared.links.live.embed_description') unless link.expires_at

    zone = Time.find_zone(link.user&.timezone_iana) || Time.zone
    ends = link.expires_at.in_time_zone(zone)
    at = ends.to_date == Time.current.in_time_zone(zone).to_date ? ends.strftime('%H:%M') : ends.strftime('%-d %b, %H:%M')
    t('shared.links.live.embed_description_until', time: at)
  end

  # Epoch seconds of the owner's latest point, for the "last seen" line when the
  # position itself is too old for the live points API to return. nil when there
  # is no point or the latest one is inside a privacy zone, so a masked fix does
  # not reveal when it was recorded.
  def live_share_last_seen_at(link)
    lon, lat, ts = link.user.points.not_anomaly.order(timestamp: :desc).limit(1).pick(
      Arel.sql('ST_X(lonlat::geometry)'), Arel.sql('ST_Y(lonlat::geometry)'), :timestamp
    )
    return if ts.nil?
    return if SharedLinks::LivePoint.new(link.user, lat: lat, lon: lon, timestamp: ts).call[:masked]

    ts.to_i
  end
end
