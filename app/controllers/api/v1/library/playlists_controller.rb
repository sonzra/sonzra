module Api
  module V1
    module Library
      class PlaylistsController < BaseController
        def index
          return render json: { error: "No server connection found" }, status: :unprocessable_entity unless current_connection

          page = [ params[:page].to_i, 1 ].max
          service = ServerConnections::FetchLibraryCollection.new(
            current_connection,
            :playlists,
            user: current_user,
            page: page,
            query: params[:q].presence,
            letter: params[:letter].presence,
            access_token: server_access_token(current_connection),
            device_id: client_device_id
          )
          result = service.call

          return render_service_error(result) unless result.success?

          store_server_access_token(current_connection, result.access_token)
          clear_connection_alert(current_connection)

          playlists = result.items.map do |item|
            ticks = item["RunTimeTicks"].to_i
            collab_status = item["CollaborationStatus"].to_s
            is_shared_with_me = collab_status == "shared_with_me"
            is_collaborative = collab_status == "collaborative" || item["IsSharedWithOthers"] == true

            {
              id: item["Id"].to_s,
              name: item["Name"],
              track_count: item["ChildCount"] || item["SongCount"] || 0,
              duration_seconds: ticks.positive? ? (ticks.to_f / 10_000_000).round : 0,
              is_collaborative: is_collaborative,
              is_shared_with_me: is_shared_with_me,
              is_owner: item.key?("IsOwner") ? item["IsOwner"] : !is_shared_with_me,
              collaborators: Array(item["collaborators"] || item["Collaborators"]),
              artwork_url: artwork_url_for(current_connection, item["Id"]),
              server_connection_id: current_connection.id
            }
          end

          render json: playlists
        end
      end
    end
  end
end
