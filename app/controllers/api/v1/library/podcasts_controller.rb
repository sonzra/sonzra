module Api
  module V1
    module Library
      class PodcastsController < BaseController
        def index
          return render json: { error: "No server connection found" }, status: :unprocessable_entity unless current_connection

          page = [ params[:page].to_i, 1 ].max
          service = ServerConnections::FetchLibraryCollection.new(
            current_connection,
            :podcasts,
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

          podcasts = result.items.map do |item|
            episodes = Array(item["episodes"] || item["Items"]).map do |ep|
              ep_ticks = ep["RunTimeTicks"].to_i
              {
                id: ep["Id"].to_s,
                name: ep["Name"],
                description: ep["Overview"],
                publish_date: ep["PremiereDate"]&.to_s&.slice(0, 10),
                duration_seconds: ep_ticks.positive? ? (ep_ticks.to_f / 10_000_000).round : 0,
                stream_url: audio_stream_url(current_connection, ep["Id"]),
                artwork_url: artwork_url_for(current_connection, ep["Id"])
              }
            end

            {
              id: item["Id"].to_s,
              name: item["Name"],
              author: item["AlbumArtist"] || item["Artists"]&.join(", ") || "Unknown creator",
              description: item["Overview"],
              artwork_url: artwork_url_for(current_connection, item["Id"]),
              episode_count: item["ChildCount"] || episodes.size,
              episodes: episodes,
              server_connection_id: current_connection.id
            }
          end

          render json: podcasts
        end
      end
    end
  end
end
