require "json"
require "net/http"
require "uri"
require_relative "../capabilities"
require_relative "../capability_support"

module Integrations
  module Jellyfin
    class Client
      CAPABILITIES = [
        Integrations::Capabilities::LETTER_FILTERING,
        Integrations::Capabilities::SONIC_GRAPH,
        Integrations::Capabilities::COLLABORATIVE_PLAYLISTS
      ].freeze
      include Integrations::CapabilitySupport

      class AuthenticationError < Integrations::AuthenticationError; end
      class ConnectionError < Integrations::ConnectionError; end

      def initialize(base_url:, username: nil, password: nil, access_token: nil, remote_user_id: nil, http: Net::HTTP, on_token_refreshed: nil, on_user_resolved: nil, device_id: nil)
        @base_url = base_url
        @username = username
        @password = password
        @access_token = access_token
        @remote_user_id = remote_user_id
        @http = http
        @on_token_refreshed = on_token_refreshed
        @on_user_resolved = on_user_resolved
        @device_id = device_id
        @reauth_attempted = false
      end

      attr_reader :base_url, :username, :password, :access_token, :remote_user_id, :http

      def authenticate
        authentication.fetch("User").fetch("Name")
      end

      def resolved_user_id
        @resolved_user&.dig("Id")
      end

      def home_content
        session = authentication
        user_id = session.fetch("User").fetch("Id")
        token = session.fetch("AccessToken")
        podcast_library = podcast_library(user_id, token)
        podcast_album_ids = podcast_library ? podcast_album_ids(user_id, token, podcast_library) : []
        recently_played = items(user_id, token, SortBy: "DatePlayed", IncludeItemTypes: "Audio")
        recently_played_podcast_ids = podcast_library ? podcast_items(user_id, token, podcast_library: podcast_library, Limit: 48, SortBy: "DatePlayed").fetch("Items", []).pluck("Id") : []
        recently_played_music = recently_played.reject { |item| recently_played_podcast_ids.include?(item["Id"]) }
        resumable_audiobooks = resume_items(user_id, token, IncludeItemTypes: "AudioBook")
        resumable_podcasts = podcast_library ? resume_items(user_id, token, IncludeItemTypes: "Audio", ParentId: podcast_library.fetch("Id")) : []
        recently_added_albums = music_albums_without_podcasts(items(user_id, token, SortBy: "DateCreated", IncludeItemTypes: "MusicAlbum"), podcast_library, podcast_album_ids)
        recently_added_artists = get("Artists", token, UserId: user_id, Limit: 8).fetch("Items", [])
        available_genres = get("MusicGenres", token, UserId: user_id, Limit: 8).fetch("Items", [])
        most_played_songs = music_songs_without_podcasts(played_items(items(user_id, token, limit: 48, SortBy: "PlayCount", EnableUserData: true, IncludeItemTypes: "Audio", Fields: "Genres")), podcast_album_ids)
        most_played_albums = music_albums_without_podcasts(played_items(items(user_id, token, limit: 48, SortBy: "PlayCount", EnableUserData: true, IncludeItemTypes: "MusicAlbum")), podcast_library, podcast_album_ids)
        recently_added_audiobooks = items(user_id, token, SortBy: "DateCreated", IncludeItemTypes: "AudioBook")
        recently_added_podcasts = podcast_library ? podcast_items(user_id, token, podcast_library: podcast_library, Limit: 8, SortBy: "DateCreated", SortOrder: "Descending").fetch("Items", []) : []

        content = {
          user_name: session.fetch("User").fetch("Name"),
          recently_played: recently_played_music,
          recently_added_albums: recently_added_albums,
          recently_added_artists: recently_added_artists,
          genres: personalized_genres(most_played_songs, recently_played_music).presence || available_genres,
          most_played_songs: most_played_songs,
          most_played_albums: most_played_albums,
          continue_audiobooks: resumable_audiobooks,
          continue_podcasts: resumable_podcasts,
          recently_added_audiobooks: recently_added_audiobooks,
          recently_added_podcasts: recently_added_podcasts
        }

        HomeContentResponseData.new(content: content, access_token: current_access_token(token))
      rescue Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED
        raise ConnectionError, "Could not reach the server. Check the address and try again."
      rescue OpenSSL::SSL::SSLError
        raise ConnectionError, "Could not establish a secure connection to the server."
      end

      def library_item_details(item_id)
        session = authentication
        user_id = session.fetch("User").fetch("Id")
        token = session.fetch("AccessToken")
        item = get("Users/#{user_id}/Items/#{item_id}", token, EnableUserData: true, Fields: "Overview,Genres,DateCreated,RunTimeTicks,AlbumArtists,People,ProductionYear,PremiereDate,Studios,SeriesName,IndexNumber")
        item["UserData"] = get("UserItems/#{item_id}/UserData", token, UserId: user_id)
        return playlist_details(item, user_id, token) if item["Type"] == "Playlist"
        podcast_library = podcast_library(user_id, token)
        podcast_album_ids = podcast_library ? podcast_album_ids(user_id, token, podcast_library) : []
        kind = media_kind(item, user_id, token, podcast_library)
        return non_music_item_details(item, user_id, token, kind) unless kind == :music

        artist = item["Type"] == "MusicArtist"
        album = item["Type"] == "Audio" && item["AlbumId"] ? get("Users/#{user_id}/Items/#{item["AlbumId"]}", token, Fields: "AlbumArtists,Overview") : item
        tracks = album["Type"] == "MusicAlbum" ? all_items(user_id, token, ParentId: album["Id"], IncludeItemTypes: "Audio", SortBy: "ParentIndexNumber,IndexNumber", sort_order: "Ascending") : []
        artist_id = artist ? item["Id"] : album.dig("AlbumArtists", 0, "Id") || item.dig("AlbumArtists", 0, "Id")
        other_albums = artist_id ? optional_items { artist_albums(user_id, token, artist_id) } : []
        similar_albums = artist ? [] : optional_items { get("Items/#{album["Id"]}/Similar", token, UserId: user_id, Limit: 8).fetch("Items", []) }

        details = {
          item: item,
          album: album,
          tracks: tracks,
          other_albums: music_albums_without_podcasts(other_albums, podcast_library, podcast_album_ids),
          similar_albums: music_albums_without_podcasts(similar_albums.select { |similar| similar["Type"] == "MusicAlbum" }, podcast_library, podcast_album_ids)
        }
        LibraryItemDetailsResponseData.new(details: details, access_token: current_access_token(token))
      end

      def library_collection(collection, page:, query:, genre: nil, letter: nil)
        session = authentication
        user_id = session.fetch("User").fetch("Id")
        token = session.fetch("AccessToken")
        parameters = { UserId: user_id, Limit: Library::Pagination::PAGE_SIZE, StartIndex: (page - 1) * Library::Pagination::PAGE_SIZE, SearchTerm: query, Genres: genre, NameStartsWith: letter, EnableImages: true }.compact
        response = case collection
        when :artists then get("Artists", token, **parameters)
        when :albums then get("Users/#{user_id}/Items", token, **parameters.merge(Recursive: true, IncludeItemTypes: "MusicAlbum", SortBy: "SortName"))
        when :songs then music_collection_response(user_id, token, parameters, IncludeItemTypes: "Audio", SortBy: "SortName", EnableUserData: true) { |items, podcast_ids| music_songs_without_podcasts(items, podcast_ids) }
        when :favorite_tracks then favorite_tracks_collection(user_id, token)
        when :audiobooks then get("Users/#{user_id}/Items", token, **parameters.merge(Recursive: true, IncludeItemTypes: "AudioBook", SortBy: "SortName"))
        when :podcasts then podcast_shows(user_id, token, **parameters)
        when :playlists then get("Users/#{user_id}/Items", token, **parameters.merge(Recursive: true, IncludeItemTypes: "Playlist", SortBy: "SortName"))
        when :recently_played then recently_played_collection(user_id, token, page: page, query: query)
        when :most_played_songs then music_collection_response(user_id, token, parameters, IncludeItemTypes: "Audio", SortBy: "PlayCount", SortOrder: "Descending", EnableUserData: true) { |items, podcast_ids| music_songs_without_podcasts(items, podcast_ids).select { |item| item.dig("UserData", "PlayCount").to_i.positive? } }
        when :recently_added_albums then music_collection_response(user_id, token, parameters, IncludeItemTypes: "MusicAlbum", SortBy: "DateCreated", SortOrder: "Descending") { |items, podcast_ids, podcast_view| music_albums_without_podcasts(items, podcast_view, podcast_ids) }
        when :genres then get("MusicGenres", token, **parameters.merge(Limit: 1_000, StartIndex: 0, SortBy: "Name"))
        else raise ArgumentError, "Unsupported collection: #{collection}"
        end

        LibraryCollectionResponseData.new(content: response.fetch("Items", []), total: response.fetch("TotalRecordCount", 0), access_token: current_access_token(token))
      end

      def playback_queue(item_id)
        session = authentication
        user_id = session.fetch("User").fetch("Id")
        token = session.fetch("AccessToken")
        item = get("Users/#{user_id}/Items/#{item_id}", token, Fields: "AlbumArtists")
        items = case item["Type"]
        when "MusicAlbum"
          all_items(user_id, token, ParentId: item["Id"], IncludeItemTypes: "Audio", SortBy: "ParentIndexNumber,IndexNumber", Fields: "AlbumPrimaryImageTag", EnableImages: true, sort_order: "Ascending")
        when "MusicArtist"
          items(user_id, token, limit: 20, ArtistIds: item["Id"], IncludeItemTypes: "Audio", SortBy: "Random")
        when "Playlist"
          playlist_items(item["Id"], user_id, token)
        else
          [ item ]
        end

        PlaybackQueueResponseData.new(items: items, access_token: current_access_token(token))
      end

      def recommendation_tracks(strategy, period_date, excluded_genres: [])
        session = authentication
        user_id = session.fetch("User").fetch("Id")
        token = session.fetch("AccessToken")
        fields = "Genres,AlbumArtists,AlbumPrimaryImageTag,RunTimeTicks"
        podcast_view = podcast_library(user_id, token)
        podcast_ids = podcast_view ? podcast_album_ids(user_id, token, podcast_view) : []
        case strategy
        when "friday_rediscovery"
          unplayed = items(user_id, token, limit: 200, IncludeItemTypes: "Audio", IsPlayed: false, SortBy: "Random", EnableUserData: true, Fields: fields)
          long_unheard = items(user_id, token, limit: 200, sort_order: "Ascending", IncludeItemTypes: "Audio", IsPlayed: true, SortBy: "DatePlayed", EnableUserData: true, Fields: fields)
            .select { |item| (last_played_at = playback_time(item)) && last_played_at < period_date - 14.days }
          tracks = music_songs_without_podcasts(unplayed + long_unheard, podcast_ids)
          tracks = music_songs_without_podcasts(items(user_id, token, limit: 200, IncludeItemTypes: "Audio", SortBy: "Random", EnableUserData: true, Fields: fields), podcast_ids) if tracks.empty?
          tracks
        when "best_of_genre"
          excluded_set = Array(excluded_genres).map { |g| g.to_s.strip.downcase }.to_set
          played = items(user_id, token, limit: 100, IncludeItemTypes: "Audio", SortBy: "PlayCount", SortOrder: "Descending", EnableUserData: true, Fields: fields)
          genre = music_songs_without_podcasts(played, podcast_ids)
            .flat_map { |item| item["Genres"] || [] }
            .reject { |g| excluded_set.include?(g.to_s.strip.downcase) }
            .tally.max_by { |_, count| count }&.first
          if genre
            music_songs_without_podcasts(items(user_id, token, limit: 200, IncludeItemTypes: "Audio", Genres: genre, SortBy: "PlayCount", SortOrder: "Descending", EnableUserData: true, Fields: fields), podcast_ids)
          else
            music_songs_without_podcasts(items(user_id, token, limit: 200, IncludeItemTypes: "Audio", SortBy: "Random", EnableUserData: true, Fields: fields), podcast_ids)
          end
        when "more_from_artist"
          recent_tracks = music_songs_without_podcasts(
            items(user_id, token, limit: 200, IncludeItemTypes: "Audio", IsPlayed: true, SortBy: "DatePlayed", EnableUserData: true, Fields: fields),
            podcast_ids
          ).select { |item| (last_played_at = playback_time(item)) && last_played_at >= period_date - 7.days }
          artist = recent_tracks.group_by { |item| [ item.dig("AlbumArtists", 0, "Id"), item["AlbumArtist"] || item["Artists"]&.first ] }
            .max_by { |_, tracks| tracks.size }&.first
          artist_id = artist&.first
          unless artist_id
            played = music_songs_without_podcasts(items(user_id, token, limit: 100, IncludeItemTypes: "Audio", SortBy: "PlayCount", SortOrder: "Descending", EnableUserData: true, Fields: fields), podcast_ids)
            artist_id = played.first&.dig("AlbumArtists", 0, "Id")
          end
          artist_id ? music_songs_without_podcasts(items(user_id, token, limit: 200, IncludeItemTypes: "Audio", ArtistIds: artist_id, SortBy: "Random", EnableUserData: true, Fields: fields), podcast_ids) : []
        when "all_time_top"
          music_collection_response(user_id, token, parameters.merge(limit: 100), IncludeItemTypes: "Audio", SortBy: "PlayCount", SortOrder: "Descending", EnableUserData: true) { |items, p_ids| music_songs_without_podcasts(items, p_ids).select { |item| item.dig("UserData", "PlayCount").to_i.positive? } }
        else
          []
        end
      end

      def recommendation_tracks_by_ids(item_ids)
        return [] if item_ids.empty?

        session = authentication
        user_id = session.fetch("User").fetch("Id")
        token = session.fetch("AccessToken")
        podcast_view = podcast_library(user_id, token)
        podcast_ids = podcast_view ? podcast_album_ids(user_id, token, podcast_view) : []

        raw_tracks = item_ids.each_slice(50).flat_map do |slice|
          items(user_id, token, limit: slice.size, IncludeItemTypes: "Audio", Ids: slice.join(","), EnableUserData: true, Fields: "Genres,AlbumArtists,AlbumPrimaryImageTag,RunTimeTicks")
        end

        tracks = music_songs_without_podcasts(raw_tracks, podcast_ids)
        tracks.sort_by { |track| item_ids.index(track["Id"]) || item_ids.size }
      rescue StandardError
        []
      end

      def monthly_top_tracks(period_date)
        session = authentication
        user_id = session.fetch("User").fetch("Id")
        token = session.fetch("AccessToken")
        start_time = period_date.beginning_of_month.beginning_of_day
        end_time = period_date.end_of_day
        plays = activity_entries(token).filter_map do |entry|
          next unless entry["UserId"] == user_id && entry["Type"] == "AudioPlayback"

          played_at = Time.zone.parse(entry["Date"].to_s)
          next unless played_at.between?(start_time, end_time)

          playback_descriptor(entry["Name"])
        rescue ArgumentError
          nil
        end
        ranked_tracks = plays.tally.sort_by { |descriptor, count| [ -count, descriptor ] }.map(&:first)
        return [] if ranked_tracks.empty?

        podcast_view = podcast_library(user_id, token)
        podcast_ids = podcast_view ? podcast_album_ids(user_id, token, podcast_view) : []
        ranked_tracks.filter_map { |descriptor| find_music_track(user_id, token, descriptor, podcast_ids) }.first(20)
      end

      def instant_mix(item_id, limit: 12)
        session = authentication
        user_id = session.fetch("User").fetch("Id")
        token = session.fetch("AccessToken")
        items = get(
          "Songs/#{item_id}/InstantMix",
          token,
          UserId: user_id,
          Limit: limit,
          EnableImages: true,
          EnableUserData: true,
          Fields: "AlbumArtists,RunTimeTicks,AlbumPrimaryImageTag"
        ).fetch("Items", [])

        PlaybackQueueResponseData.new(items: items.select { |item| item["Type"] == "Audio" }, access_token: current_access_token(token))
      end

      def all_track_ids
        session = authentication
        user_id = session.fetch("User").fetch("Id")
        token = session.fetch("AccessToken")
        podcast_view = podcast_library(user_id, token)
        podcast_ids = podcast_view ? podcast_album_ids(user_id, token, podcast_view) : []

        raw_tracks = all_items(user_id, token, sort_order: "Ascending", IncludeItemTypes: "Audio", Recursive: true)
        music_songs_without_podcasts(raw_tracks, podcast_ids).map { |item| item["Id"] }
      rescue StandardError
        []
      end

      def sonic_graph_track_ids_for_artists(artist_names)
        session = authentication
        user_id = session.fetch("User").fetch("Id")
        token = session.fetch("AccessToken")
        artist_ids = artist_names.filter_map do |artist_name|
          get("Artists", token, UserId: user_id, SearchTerm: artist_name, Limit: 10).fetch("Items", [])
            .find { |artist| artist["Name"].to_s.casecmp?(artist_name) }
            &.fetch("Id")
        end
        return [] if artist_ids.empty?

        podcast_view = podcast_library(user_id, token)
        podcast_ids = podcast_view ? podcast_album_ids(user_id, token, podcast_view) : []
        tracks = artist_ids.flat_map do |artist_id|
          all_items(user_id, token, sort_order: "Ascending", IncludeItemTypes: "Audio", ArtistIds: artist_id)
        end
        music_songs_without_podcasts(tracks, podcast_ids).map { |track| track["Id"] }.uniq
      rescue StandardError
        []
      end

      def similar_tracks_for(item_id, limit: 20)
        session = authentication
        token = session.fetch("AccessToken")
        user_id = session.fetch("User").fetch("Id")
        items = get("Items/#{item_id}/Similar", token, UserId: user_id, Limit: limit, IncludeItemTypes: "Audio").fetch("Items", [])
        items.each_with_index.map do |item, index|
          rank_distance = (0.05 + (index * 0.045)).round(3)
          { id: item["Id"], distance: rank_distance }
        end
      rescue StandardError
        []
      end

      def lyrics(item_id)
        session = authentication
        token = session.fetch("AccessToken")
        uri = URI.parse("#{base_url}/Audio/#{item_id}/Lyrics")
        response = perform(Net::HTTP::Get.new(uri, authorization_headers(token)))

        return LyricsResponseData.new(lines: [], access_token: current_access_token(token), available: false) if response.code == "404"

        ensure_success!(response)
        payload = JSON.parse(response.body)
        LyricsResponseData.new(lines: payload.fetch("Lyrics", []), access_token: current_access_token(token), available: true)
      rescue JSON::ParserError, KeyError
        raise ConnectionError, "The server returned an unexpected response."
      rescue Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED
        raise ConnectionError, "Could not reach the server. Check the address and try again."
      rescue OpenSSL::SSL::SSLError
        raise ConnectionError, "Could not establish a secure connection to the server."
      end

      def update_favorite(item_id:, favorite:)
        session = authentication
        token = session.fetch("AccessToken")
        request_class = favorite ? Net::HTTP::Post : Net::HTTP::Delete
        request = request_class.new(URI.parse("#{base_url}/UserFavoriteItems/#{item_id}"), authorization_headers(token))
        ensure_success!(perform(request))
      rescue Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED
        raise ConnectionError, "Could not reach the server. Check the address and try again."
      end

      def playlists
        session = authentication
        get("Users/#{session.dig("User", "Id")}/Items", session.fetch("AccessToken"), Recursive: true, IncludeItemTypes: "Playlist", SortBy: "SortName", EnableImages: true).fetch("Items", [])
      end

      def create_playlist(name)
        session = authentication
        token = session.fetch("AccessToken")
        uri = URI.parse("#{base_url}/Playlists")
        request = Net::HTTP::Post.new(uri, authorization_headers(token).merge("Content-Type" => "application/json"))
        request.body = { Name: name, UserId: session.dig("User", "Id"), MediaType: "Audio" }.to_json
        ensure_success!(response = perform(request))
        JSON.parse(response.body).fetch("Id")
      end

      def artist_track_ids(artist_id)
        session = authentication
        user_id = session.fetch("User").fetch("Id")
        token = session.fetch("AccessToken")
        all_items(user_id, token, sort_order: "Ascending", IncludeItemTypes: "Audio", ArtistIds: artist_id).map { |item| item["Id"] }
      end

      def add_to_playlist(playlist_id:, item_ids: nil, item_id: nil)
        session = authentication
        token = session.fetch("AccessToken")
        uri = URI.parse("#{base_url}/Playlists/#{playlist_id}/Items")
        uri.query = URI.encode_www_form(Ids: Array(item_ids || item_id).join(","), UserId: session.dig("User", "Id"))
        ensure_success!(perform(Net::HTTP::Post.new(uri, authorization_headers(token))))
      end

      def delete_playlist(playlist_id:)
        session = authentication
        uri = URI.parse("#{base_url}/Items/#{playlist_id}")
        ensure_success!(perform(Net::HTTP::Delete.new(uri, authorization_headers(session.fetch("AccessToken")))))
      end

      def remove_from_playlist(playlist_id:, entry_id:)
        session = authentication
        uri = URI.parse("#{base_url}/Playlists/#{playlist_id}/Items")
        uri.query = URI.encode_www_form(EntryIds: entry_id)
        ensure_success!(perform(Net::HTTP::Delete.new(uri, authorization_headers(session.fetch("AccessToken")))))
      end

      def playlist_users(playlist_id, token: nil)
        token ||= authentication.fetch("AccessToken")
        data = get("Playlists/#{playlist_id}/Users", token)
        data.is_a?(Array) ? data : data.fetch("Users", [])
      end

      def share_playlist(playlist_id:, user_id:, can_edit: true)
        session = authentication
        token = session.fetch("AccessToken")
        json_headers = authorization_headers(token).merge("Content-Type" => "application/json")

        current_users = playlist_users(playlist_id, token: token)
        user_entry = current_users.find { |u| (u["UserId"] || u["Id"]) == user_id }
        updated_users = if user_entry
          current_users.map do |u|
            uid = u["UserId"] || u["Id"]
            uid == user_id ? { UserId: user_id, CanEdit: can_edit } : { UserId: uid, CanEdit: u["CanEdit"] != false }
          end
        else
          current_users.map { |u| { UserId: (u["UserId"] || u["Id"]), CanEdit: u["CanEdit"] != false } } + [ { UserId: user_id, CanEdit: can_edit } ]
        end

        playlist_uri = URI.parse("#{base_url}/Playlists/#{playlist_id}")
        playlist_request = Net::HTTP::Post.new(playlist_uri, json_headers)
        playlist_request.body = JSON.generate(Users: updated_users, IsPublic: false)
        ensure_success!(perform(playlist_request))

        begin
          user_uri = URI.parse("#{base_url}/Playlists/#{playlist_id}/Users/#{user_id}")
          user_request = Net::HTTP::Post.new(user_uri, json_headers)
          user_request.body = JSON.generate(CanEdit: can_edit)
          perform(user_request)
        rescue StandardError
          nil
        end

        true
      end

      def unshare_playlist(playlist_id:, user_id:)
        session = authentication
        token = session.fetch("AccessToken")
        json_headers = authorization_headers(token).merge("Content-Type" => "application/json")

        current_users = playlist_users(playlist_id, token: token)
        remaining_users = current_users.reject { |u| (u["UserId"] || u["Id"]) == user_id }.map do |u|
          { UserId: (u["UserId"] || u["Id"]), CanEdit: u["CanEdit"] != false }
        end

        playlist_uri = URI.parse("#{base_url}/Playlists/#{playlist_id}")
        playlist_request = Net::HTTP::Post.new(playlist_uri, json_headers)
        playlist_request.body = JSON.generate(Users: remaining_users, IsPublic: false)
        ensure_success!(perform(playlist_request))

        begin
          user_uri = URI.parse("#{base_url}/Playlists/#{playlist_id}/Users/#{user_id}")
          delete_request = Net::HTTP::Delete.new(user_uri, authorization_headers(token))
          perform(delete_request)
        rescue StandardError
          nil
        end

        true
      end

      def stream_audio(item_id:, range:, access_token: nil)
        session = authentication unless access_token
        token = access_token || session.fetch("AccessToken")
        uri = URI.parse("#{base_url}/Audio/#{item_id}/stream")
        parameters = { Static: true }
        parameters[:UserId] = session.fetch("User").fetch("Id") if session
        uri.query = URI.encode_www_form(parameters)
        headers = authorization_headers(token)
        headers["Range"] = range if range.present?
        stream(Net::HTTP::Get.new(uri, headers)) do |response|
          ensure_success!(response)
          yield AudioStreamResponseData.new(
            body: nil,
            accept_ranges: response["Accept-Ranges"],
            content_type: response["Content-Type"] || "audio/mpeg",
            content_length: response["Content-Length"],
            content_range: response["Content-Range"],
            status: response.code.to_i
          )
          response.read_body { |chunk| yield chunk }
        end
      end

      def report_playback(event:, item_id:, position_ticks:, paused:, duration_ticks: 0, access_token: nil)
        token = access_token || authentication.fetch("AccessToken")
        response = perform(playback_report_request(event, item_id, position_ticks, paused, token))

        ensure_success!(response)
        PlaybackReportResponseData.new(access_token: current_access_token(token))
      rescue Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED
        raise ConnectionError, "Could not reach the server. Check the address and try again."
      rescue OpenSSL::SSL::SSLError
        raise ConnectionError, "Could not establish a secure connection to the server."
      end

      def update_playback_position(item_id:, position_ticks:, access_token: nil)
        token = access_token || authentication.fetch("AccessToken")
        uri = URI.parse("#{base_url}/UserItems/#{item_id}/UserData")
        response = perform(
          Net::HTTP::Post.new(uri, authorization_headers(token).merge("Content-Type" => "application/json")).tap do |request|
            request.body = { PlaybackPositionTicks: position_ticks, Played: false }.to_json
          end
        )

        ensure_success!(response)
        PlaybackReportResponseData.new(access_token: current_access_token(token))
      rescue Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED
        raise ConnectionError, "Could not reach the server. Check the address and try again."
      rescue OpenSSL::SSL::SSLError
        raise ConnectionError, "Could not establish a secure connection to the server."
      end

      private

      def authentication
        if access_token.present?
          return { "User" => @resolved_user, "AccessToken" => access_token } if @resolved_user
          return { "User" => @resolved_user = { "Id" => remote_user_id, "Name" => username }, "AccessToken" => access_token } if remote_user_id.present? && username.present?

          user = get("Users/Me", access_token)
          @resolved_user = user
          @on_user_resolved&.call(user["Id"]) if user["Id"].present?
          return { "User" => user, "AccessToken" => current_access_token(access_token) }
        end

        session = raw_authenticate_by_name
        @resolved_user = session["User"]
        @on_user_resolved&.call(@resolved_user["Id"]) if @resolved_user&.dig("Id").present?
        session
      rescue Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED
        raise ConnectionError, "Could not reach the server. Check the address and try again."
      rescue OpenSSL::SSL::SSLError
        raise ConnectionError, "Could not establish a secure connection to the server."
      end

      def items(user_id, token, limit: 8, sort_order: "Descending", **parameters)
        requested_fields = parameters.delete(:Fields)
        get(
          "Users/#{user_id}/Items",
          token,
          **parameters.merge(
            Recursive: true,
            Limit: limit,
            SortOrder: sort_order,
            EnableImages: true,
            EnableImageTypes: "Primary",
            ImageTypeLimit: 1,
            Fields: [ "DateCreated,PrimaryImageAspectRatio,ParentId", requested_fields ].compact.join(",")
          )
        ).fetch("Items", [])
      end

      def activity_entries(token)
        entries = []
        start_index = 0

        loop do
          response = get("System/ActivityLog/Entries", token, StartIndex: start_index, Limit: 100)
          page = response.fetch("Items", [])
          entries.concat(page)
          break if page.size < 100

          start_index += page.size
        end

        entries
      end

      def playback_descriptor(name)
        match = name.to_s.match(/\bis playing (.+?) on .+\z/)
        artist, title = match&.captures&.first&.split(" - ", 2)
        return unless artist.present? && title.present?

        [ artist, title ]
      end

      def find_music_track(user_id, token, descriptor, podcast_ids)
        artist, title = descriptor
        candidates = music_songs_without_podcasts(
          items(user_id, token, limit: 50, IncludeItemTypes: "Audio", SearchTerm: title, EnableUserData: true, Fields: "Genres,AlbumArtists,AlbumPrimaryImageTag,RunTimeTicks"),
          podcast_ids
        )
        candidates.find do |track|
          track["Name"].to_s.casecmp?(title) && [ track["AlbumArtist"], *track["Artists"] ].compact.any? { |name| name.casecmp?(artist) }
        end
      end

      def all_items(user_id, token, sort_order:, **parameters)
        start_index = 0
        all_items = []

        loop do
          response = get(
            "Users/#{user_id}/Items",
            token,
            **parameters.merge(Recursive: true, Limit: 100, StartIndex: start_index, SortOrder: sort_order)
          )
          page = response.fetch("Items", [])
          all_items.concat(page)
          break if page.empty? || all_items.size >= response.fetch("TotalRecordCount", 0)

          start_index += page.size
        end

        all_items.sort_by do |item|
          [ item["ParentIndexNumber"] || 1, item["IndexNumber"] || Float::INFINITY, item["Name"] ]
        end
      end

      def playlist_items(playlist_id, user_id, token)
        get("Playlists/#{playlist_id}/Items", token, UserId: user_id, Limit: 1_000, EnableImages: true, EnableUserData: true, Fields: "AlbumArtists,RunTimeTicks,AlbumPrimaryImageTag").fetch("Items", [])
      end

      def playlist_details(item, user_id, token)
        LibraryItemDetailsResponseData.new(
          details: { item: item, album: item, tracks: playlist_items(item.fetch("Id"), user_id, token), other_albums: [], similar_albums: [], kind: :playlist },
          access_token: current_access_token(token)
        )
      end

      def artist_albums(user_id, token, artist_id)
        albums = []
        start_index = 0

        loop do
          response = get(
            "Users/#{user_id}/Items",
            token,
            AlbumArtistIds: artist_id,
            IncludeItemTypes: "MusicAlbum",
            SortBy: "PremiereDate",
            SortOrder: "Descending",
            Recursive: true,
            Limit: 100,
            StartIndex: start_index,
            Fields: "PremiereDate,ProductionYear,DateCreated"
          )
          page = response.fetch("Items", [])
          albums.concat(page)
          break if page.empty? || albums.size >= response.fetch("TotalRecordCount", 0)

          start_index += page.size
        end

        albums.sort_by { |album| [ album["PremiereDate"].to_s, album["ProductionYear"].to_s, album["DateCreated"].to_s, album["Name"].to_s ] }.reverse
      end

      def podcast_items(user_id, token, podcast_library: nil, **parameters)
        podcast_library ||= podcast_library(user_id, token)
        return { "Items" => [], "TotalRecordCount" => 0 } unless podcast_library

        get(
          "Users/#{user_id}/Items",
          token,
          **{ ParentId: podcast_library.fetch("Id"), Recursive: true, IncludeItemTypes: "Audio", SortBy: "DateCreated", SortOrder: "Descending" }.merge(parameters)
        )
      end

      def podcast_shows(user_id, token, **parameters)
        podcast_library = podcast_library(user_id, token)
        return { "Items" => [], "TotalRecordCount" => 0 } unless podcast_library

        get(
          "Users/#{user_id}/Items",
          token,
          **{ ParentId: podcast_library.fetch("Id"), Recursive: true, IncludeItemTypes: "MusicAlbum", SortBy: "SortName" }.merge(parameters)
        )
      end

      def item_ancestors(item_id, token)
        response = get("Items/#{item_id}/Ancestors", token)
        response.is_a?(Array) ? response : response.fetch("Items", [])
      end

      def resume_items(user_id, token, **parameters)
        get(
          "Users/#{user_id}/Items/Resume",
          token,
          **parameters.merge(
            Limit: 8,
            EnableImages: true,
            EnableImageTypes: "Primary",
            ImageTypeLimit: 1,
            Fields: "DateCreated,PrimaryImageAspectRatio,ParentId"
          )
        ).fetch("Items", [])
      end

      def podcast_library(user_id, token)
        get("Users/#{user_id}/Views", token).fetch("Items", []).find do |library|
          library.fetch("Name", "").match?(/podcast/i)
        end
      end

      def media_kind(item, user_id, token, podcast_library)
        return :audiobook if item["Type"] == "AudioBook"
        return :music unless item["Type"] == "Audio" && podcast_library

        item_ancestors(item.fetch("Id"), token).pluck("Id").include?(podcast_library.fetch("Id")) ? :podcast : :music
      end

      def non_music_item_details(item, user_id, token, kind)
        tracks = if kind == :podcast && item["Type"] == "MusicAlbum"
          optional_items { all_items(user_id, token, ParentId: item.fetch("Id"), IncludeItemTypes: "Audio", SortBy: "PremiereDate,IndexNumber", sort_order: "Descending") }
        else
          []
        end

        LibraryItemDetailsResponseData.new(
          details: {
            item: item,
            album: item,
            kind: kind,
            chapters: kind == :audiobook ? optional_items { get("Items/#{item.fetch("Id")}/Chapters", token).fetch("Items", []) } : [],
            tracks: tracks,
            other_albums: [],
            similar_albums: []
          },
          access_token: current_access_token(token)
        )
      end

      def podcast_album_ids(user_id, token, podcast_library)
        get(
          "Users/#{user_id}/Items",
          token,
          ParentId: podcast_library.fetch("Id"),
          Recursive: true,
          IncludeItemTypes: "MusicAlbum",
          Fields: "ParentId",
          Limit: 1_000
        ).fetch("Items", []).pluck("Id")
      end

      def music_albums_without_podcasts(albums, podcast_library, podcast_album_ids)
        return albums unless podcast_library

        albums.reject { |album| album["ParentId"] == podcast_library["Id"] || podcast_album_ids.include?(album["Id"]) }
      end

      def music_songs_without_podcasts(songs, podcast_album_ids)
        songs.reject { |song| podcast_album_ids.include?(song["AlbumId"]) }
      end

      def favorite_tracks_collection(user_id, token)
        podcast_view = podcast_library(user_id, token)
        podcast_ids = podcast_view ? podcast_album_ids(user_id, token, podcast_view) : []
        tracks = music_songs_without_podcasts(
          all_items(
            user_id, token,
            IncludeItemTypes: "Audio",
            IsFavorite: true,
            SortBy: "SortName",
            EnableImages: true,
            EnableUserData: true,
            sort_order: "Ascending"
          ),
          podcast_ids
        ).sort_by { |track| track["SortName"].presence || track["Name"].to_s }

        { "Items" => tracks, "TotalRecordCount" => tracks.size }
      end

      def music_collection_response(user_id, token, parameters, **collection_parameters)
        podcast_view = podcast_library(user_id, token)
        podcast_ids = podcast_view ? podcast_album_ids(user_id, token, podcast_view) : []
        response = get("Users/#{user_id}/Items", token, **parameters.merge(Recursive: true, **collection_parameters))
        response["Items"] = yield(response.fetch("Items", []), podcast_ids, podcast_view)
        response["TotalRecordCount"] = response.fetch("TotalRecordCount", response["Items"].size)
        response
      end

      def recently_played_collection(user_id, token, page:, query:)
        podcast_view = podcast_library(user_id, token)
        podcast_ids = podcast_view ? podcast_album_ids(user_id, token, podcast_view) : []
        recent_items = []
        start_index = 0

        loop do
          response = get(
            "Users/#{user_id}/Items",
            token,
            UserId: user_id,
            Recursive: true,
            Limit: 100,
            StartIndex: start_index,
            SearchTerm: query,
            IncludeItemTypes: "Audio",
            SortBy: "DatePlayed",
            SortOrder: "Descending",
            EnableImages: true,
            EnableUserData: true
          ).compact
          items = response.fetch("Items", [])
          recent_items.concat(recently_played_music(items, podcast_ids))
          oldest_played_at = items.filter_map { |item| playback_time(item) }.last

          break if items.size < 100 || (oldest_played_at && oldest_played_at < 6.hours.ago)

          start_index += items.size
        end

        start = (page - 1) * Library::Pagination::PAGE_SIZE
        { "Items" => recent_items.slice(start, Library::Pagination::PAGE_SIZE) || [], "TotalRecordCount" => recent_items.size }
      end

      def recently_played_music(items, podcast_album_ids)
        cutoff = 6.hours.ago
        music_songs_without_podcasts(items, podcast_album_ids).select do |item|
          played_at = playback_time(item)
          played_at.nil? || played_at >= cutoff
        end
      end

      def playback_time(item)
        value = item&.dig("UserData", "LastPlayedDate") || item&.fetch("DatePlayed", nil)
        Time.zone.parse(value.to_s) if value.present?
      rescue ArgumentError
        nil
      end

      def personalized_genres(most_played_songs, recently_played_songs)
        genre_scores = Hash.new(0)
        most_played_songs.each do |song|
          add_genre_scores(genre_scores, song, [ song.dig("UserData", "PlayCount").to_i, 1 ].max)
        end
        recently_played_songs.each { |song| add_genre_scores(genre_scores, song, 1) }

        genre_scores.sort_by { |genre, score| [ -score, genre ] }.first(4).map { |genre, _| { "Name" => genre } }
      end

      def add_genre_scores(genre_scores, item, weight)
        item.fetch("Genres", []).flat_map { |genre| genre.split(";") }.map(&:strip).reject(&:blank?).each do |genre|
          genre_scores[genre] += weight
        end
      end

      def played_items(items)
        items.select { |item| item.dig("UserData", "PlayCount").to_i.positive? }.first(8)
      end

      def get(path, token, **parameters)
        uri = URI.parse("#{base_url}/#{path}")
        uri.query = URI.encode_www_form(parameters)
        headers = token.present? ? authorization_headers(token) : {}
        response = perform(Net::HTTP::Get.new(uri, headers))

        ensure_success!(response)
        JSON.parse(response.body)
      rescue JSON::ParserError, KeyError
        raise ConnectionError, "The server returned an unexpected response."
      end

      def playback_report_request(event, item_id, position_ticks, paused, token)
        path = case event
        when "started" then "Sessions/Playing"
        when "progress" then "Sessions/Playing/Progress"
        when "stopped" then "Sessions/Playing/Stopped"
        else raise ArgumentError, "Unsupported playback event"
        end
        uri = URI.parse("#{base_url}/#{path}")
        Net::HTTP::Post.new(uri, authorization_headers(token).merge("Content-Type" => "application/json")).tap do |request|
          request.body = {
            ItemId: item_id,
            PositionTicks: position_ticks,
            CanSeek: true,
            IsPaused: paused,
            PlayMethod: "DirectPlay"
          }.to_json
        end
      end

      def optional_items
        yield
      rescue ConnectionError
        []
      end

      public

      def artwork(item_id:, tag:, access_token: nil)
        token = access_token.presence || authentication.fetch("AccessToken")
        parameters = tag.present? ? { tag: tag } : {}
        uri = URI.parse("#{base_url}/Items/#{item_id}/Images/Primary")
        uri.query = URI.encode_www_form(parameters) if parameters.any?
        response = perform(Net::HTTP::Get.new(uri, authorization_headers(token)))

        ensure_success!(response)
        ArtworkResponseData.new(body: response.body, content_type: response["Content-Type"] || "image/jpeg")
      end

      private

      def current_access_token(fallback = nil)
        @access_token.presence || fallback
      end

      def perform(http_request, max_retries: 2)
        response = execute_http_request(http_request, max_retries: max_retries)

        if response.code == "401" && can_reauthenticate?(http_request)
          new_token = reauthenticate!
          retried_request = clone_request_with_token(http_request, new_token)
          response = execute_http_request(retried_request, max_retries: 0)
        end

        response
      end

      def execute_http_request(http_request, max_retries: 2)
        retries = 0
        begin
          http.start(http_request.uri.host, http_request.uri.port, use_ssl: http_request.uri.scheme == "https", open_timeout: 5, read_timeout: 10) do |connection|
            connection.request(http_request)
          end
        rescue Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED, Errno::ETIMEDOUT, Timeout::Error => error
          if retries < max_retries
            retries += 1
            sleep(0.5 * retries)
            retry
          end
          raise ConnectionError, "Connection failed: #{error.message}"
        end
      end

      def stream(http_request)
        attempted_reauth = false
        http.start(http_request.uri.host, http_request.uri.port, use_ssl: http_request.uri.scheme == "https", open_timeout: 5, read_timeout: 10) do |connection|
          connection.request(http_request) do |response|
            if response.code == "401" && can_reauthenticate?(http_request)
              attempted_reauth = true
              break
            end
            yield response
          end
        end

        return unless attempted_reauth

        new_token = reauthenticate!
        retried_request = clone_request_with_token(http_request, new_token)
        http.start(retried_request.uri.host, retried_request.uri.port, use_ssl: retried_request.uri.scheme == "https", open_timeout: 5, read_timeout: 10) do |connection|
          connection.request(retried_request) { |response| yield response }
        end
      rescue Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED, Errno::ETIMEDOUT, Timeout::Error, OpenSSL::SSL::SSLError, Errno::EHOSTUNREACH, Errno::ECONNRESET => error
        raise ConnectionError, "Connection failed: #{error.message}"
      end

      def clone_request_with_token(http_request, new_token)
        retried_request = http_request.class.new(http_request.path)
        retried_request.instance_variable_set(:@uri, http_request.uri) if http_request.uri
        http_request.each_header { |key, value| retried_request[key] = value }
        retried_request.body = http_request.body if http_request.body
        retried_request["Authorization"] = authorization_header(new_token)
        retried_request
      end

      def can_reauthenticate?(http_request = nil)
        @username.present? && @password.present? && !@reauth_attempted && !authentication_request?(http_request)
      end

      def authentication_request?(http_request)
        return false if http_request.nil?

        path = http_request.uri.path
        path.end_with?("/Users/AuthenticateByName", "/Users/AuthenticateWithQuickConnect", "/QuickConnect/Initiate", "/QuickConnect/Connect")
      end

      def reauthenticate!
        @reauth_attempted = true
        @access_token = nil
        @resolved_user = nil
        session = raw_authenticate_by_name
        @access_token = session.fetch("AccessToken")
        @resolved_user = session["User"]
        @on_token_refreshed&.call(@access_token)
        @on_user_resolved&.call(@resolved_user["Id"]) if @resolved_user&.dig("Id").present?
        @access_token
      end

      def raw_authenticate_by_name
        response = execute_http_request(request, max_retries: 0)
        raise AuthenticationError, "Session expired." if response.code == "401"

        ensure_success!(response)
        JSON.parse(response.body)
      rescue JSON::ParserError, KeyError
        raise ConnectionError, "The server returned an unexpected response."
      end

      def ensure_success!(response)
        raise AuthenticationError, "Session expired." if response.code == "401"
        raise ConnectionError, "The server returned HTTP #{response.code}." unless response.is_a?(Net::HTTPSuccess)
      end

      def endpoint
        @endpoint ||= URI.parse("#{base_url}/Users/AuthenticateByName")
      end

      public

      def initiate_quick_connect
        response = perform(Net::HTTP::Post.new(URI.parse("#{base_url}/QuickConnect/Initiate"), "Authorization" => authorization_header))
        ensure_success!(response)
        JSON.parse(response.body)
      rescue JSON::ParserError
        raise ConnectionError, "The server returned an unexpected response."
      end

      def quick_connect_state(secret)
        get("QuickConnect/Connect", nil, secret: secret)
      end

      def authenticate_with_quick_connect(secret)
        request = Net::HTTP::Post.new(URI.parse("#{base_url}/Users/AuthenticateWithQuickConnect"), "Content-Type" => "application/json", "Authorization" => authorization_header)
        request.body = { Secret: secret }.to_json
        response = perform(request)
        raise AuthenticationError, "Session expired." if response.code == "401"
        ensure_success!(response)
        session = JSON.parse(response.body)
        @resolved_user = session["User"]
        @on_user_resolved&.call(@resolved_user["Id"]) if @resolved_user&.dig("Id").present?
        session
      rescue JSON::ParserError
        raise ConnectionError, "The server returned an unexpected response."
      end

      def request
        Net::HTTP::Post.new(
          endpoint,
          {
            "Content-Type" => "application/json",
            "Authorization" => authorization_header
          }
        ).tap { |post| post.body = { Username: username, Pw: password }.to_json }
      end

      def authorization_header(token = nil)
        token_value = if token.present?
          (@reauth_attempted && @access_token.present?) ? @access_token : token
        end
        device_id_value = @device_id.presence || default_device_id
        values = "Client=\"Sonzra\", Device=\"Sonzra\", DeviceId=\"#{device_id_value}\", Version=\"1.0.0\""
        values += ", Token=\"#{token_value}\"" if token_value.present?
        "MediaBrowser #{values}"
      end

      def default_device_id
        instance_id = ENV["JELLYFIN_CLIENT_ID"].presence || ENV["SONZRA_INSTANCE_ID"].presence
        instance_id.present? ? "#{instance_id}-web" : "sonzra-web"
      end

      def authorization_headers(token)
        { "Authorization" => authorization_header(token) }
      end
    end
  end
end
