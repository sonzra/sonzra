require "test_helper"

module Api
  module V1
    module Library
      class PlaylistsControllerTest < ActionDispatch::IntegrationTest
        FakeResponse = Struct.new(:content, :total, :access_token, keyword_init: true)

        setup do
          @user = users(:one)
          @server_connection = ServerConnection.create!(
            media_server: MediaServer.create!(name: "Home", provider: :jellyfin, base_url: "https://example.com"),
            username: "bruno",
            password: "secret",
            user: @user
          )
        end

        test "returns 401 when unauthenticated" do
          sign_out

          get api_v1_library_playlists_url

          assert_response :unauthorized
        end

        test "returns serialized playlists" do
          fake_client = Object.new
          fake_client.define_singleton_method(:supports?) { |_cap| false }
          fake_client.define_singleton_method(:library_collection) do |_collection, **_opts|
            FakeResponse.new(
              content: [
                {
                  "Id" => "pl-1",
                  "Name" => "Roadtrip Mix",
                  "ChildCount" => 12,
                  "RunTimeTicks" => 1_800_000_000,
                  "CollaborationStatus" => "collaborative",
                  "IsOwner" => true,
                  "collaborators" => [ { "id" => "u-2", "name" => "Alex" } ]
                },
                {
                  "Id" => "pl-2",
                  "Name" => "Shared Mix",
                  "SongCount" => 5,
                  "RunTimeTicks" => 600_000_000,
                  "CollaborationStatus" => "shared_with_me"
                }
              ],
              total: 2,
              access_token: "tok-1"
            )
          end

          with_stubbed_client(fake_client) do
            get api_v1_library_playlists_url
          end

          assert_response :success
          body = JSON.parse(response.body)
          assert_equal 2, body.size

          first = body.first
          assert_equal "pl-1", first["id"]
          assert_equal "Roadtrip Mix", first["name"]
          assert_equal 12, first["track_count"]
          assert_equal 180, first["duration_seconds"]
          assert_equal true, first["is_collaborative"]
          assert_equal false, first["is_shared_with_me"]
          assert_equal true, first["is_owner"]
          assert_equal [ { "id" => "u-2", "name" => "Alex" } ], first["collaborators"]
          assert_equal "/server_connections/#{@server_connection.id}/artwork/pl-1", first["artwork_url"]
          assert_equal @server_connection.id, first["server_connection_id"]

          second = body.second
          assert_equal "pl-2", second["id"]
          assert_equal 5, second["track_count"]
          assert_equal false, second["is_collaborative"]
          assert_equal true, second["is_shared_with_me"]
          assert_equal false, second["is_owner"]
        end

        test "forwards filtering parameters" do
          captured = nil
          fake_client = Object.new
          fake_client.define_singleton_method(:supports?) { |_cap| false }
          fake_client.define_singleton_method(:library_collection) do |collection, **opts|
            captured = { collection:, opts: }
            FakeResponse.new(content: [], total: 0, access_token: "tok-1")
          end

          with_stubbed_client(fake_client) do
            get api_v1_library_playlists_url, params: { page: 2, q: "road", letter: "R" }
          end

          assert_response :success
          assert_equal :playlists, captured[:collection]
          assert_equal 2, captured[:opts][:page]
          assert_equal "road", captured[:opts][:query]
          assert_equal "R", captured[:opts][:letter]
        end

        test "returns 422 when user has no server connection" do
          @server_connection.destroy!

          get api_v1_library_playlists_url

          assert_response :unprocessable_entity
          assert_equal "No server connection found", JSON.parse(response.body)["error"]
        end

        test "returns 502 when media server connection fails" do
          fake_client = Object.new
          fake_client.define_singleton_method(:library_collection) do |_collection, **_opts|
            raise Integrations::ConnectionError, "Media server unreachable"
          end

          with_stubbed_client(fake_client) do
            get api_v1_library_playlists_url
          end

          assert_response :bad_gateway
        end

        private

        def with_stubbed_client(client)
          original_for = Integrations::Client.method(:for)
          Integrations::Client.define_singleton_method(:for) { |*, **| client }
          yield
        ensure
          Integrations::Client.define_singleton_method(:for, original_for)
        end
      end
    end
  end
end
