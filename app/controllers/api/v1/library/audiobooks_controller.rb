module Api
  module V1
    module Library
      class AudiobooksController < BaseController
        def index
          return render json: { error: "No server connection found" }, status: :unprocessable_entity unless current_connection

          page = [ params[:page].to_i, 1 ].max
          service = ServerConnections::FetchLibraryCollection.new(
            current_connection,
            :audiobooks,
            user: current_user,
            page: page,
            query: params[:q].presence,
            genre: params[:genre].presence,
            letter: params[:letter].presence,
            access_token: server_access_token(current_connection),
            device_id: client_device_id
          )
          result = service.call

          return render_service_error(result) unless result.success?

          store_server_access_token(current_connection, result.access_token)
          clear_connection_alert(current_connection)

          audiobooks = result.items.map do |item|
            ticks = item["RunTimeTicks"].to_i
            duration_seconds = ticks.positive? ? (ticks.to_f / 10_000_000).round : 0
            position_ticks = item.dig("UserData", "PlaybackPositionTicks").to_i
            position_seconds = position_ticks.positive? ? (position_ticks.to_f / 10_000_000).round(1) : 0
            progress_percent = duration_seconds.positive? ? ((position_seconds / duration_seconds) * 100).round : 0
            year = item["ProductionYear"]&.to_s.presence || item["PremiereDate"]&.to_s&.slice(0, 4)

            {
              id: item["Id"].to_s,
              name: item["Name"],
              author: item["AlbumArtist"] || item["Artists"]&.join(", ") || "Unknown author",
              narrator: item["Narrator"],
              year: year,
              duration_seconds: duration_seconds,
              playback_position_seconds: position_seconds,
              progressPercent: progress_percent,
              artwork_url: artwork_url_for(current_connection, item["Id"]),
              stream_url: audio_stream_url(current_connection, item["Id"]),
              chapters: Array(item["Chapters"] || item["chapters"]),
              server_connection_id: current_connection.id
            }
          end

          render json: audiobooks
        end
      end
    end
  end
end
