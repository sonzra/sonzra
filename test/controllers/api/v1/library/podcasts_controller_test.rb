require "test_helper"

module Api
  module V1
    module Library
      class PodcastsControllerTest < ActionDispatch::IntegrationTest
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

          get api_v1_library_podcasts_url

          assert_response :unauthorized
        end

        test "returns serialized podcasts with episodes" do
          fake_client = Object.new
          fake_client.define_singleton_method(:library_collection) do |_collection, **_opts|
            FakeResponse.new(
              content: [
                {
                  "Id" => "pod-1",
                  "Name" => "Syntax",
                  "AlbumArtist" => "Wes & Scott",
                  "Overview" => "Tasty web development treats",
                  "ChildCount" => 2,
                  "episodes" => [
                    {
                      "Id" => "ep-1",
                      "Name" => "Episode 1",
                      "Overview" => "Intro",
                      "PremiereDate" => "2026-01-15T10:00:00Z",
                      "RunTimeTicks" => 3_000_000_000
                    }
                  ]
                }
              ],
              total: 1,
              access_token: "tok-1"
            )
          end

          with_stubbed_client(fake_client) do
            get api_v1_library_podcasts_url
          end

          assert_response :success
          body = JSON.parse(response.body)
          assert_equal 1, body.size

          pod = body.first
          assert_equal "pod-1", pod["id"]
          assert_equal "Syntax", pod["name"]
          assert_equal "Wes & Scott", pod["author"]
          assert_equal "Tasty web development treats", pod["description"]
          assert_equal "/server_connections/#{@server_connection.id}/artwork/pod-1", pod["artwork_url"]
          assert_equal 2, pod["episode_count"]
          assert_equal @server_connection.id, pod["server_connection_id"]

          ep = pod["episodes"].first
          assert_equal "ep-1", ep["id"]
          assert_equal "Episode 1", ep["name"]
          assert_equal "Intro", ep["description"]
          assert_equal "2026-01-15", ep["publish_date"]
          assert_equal 300, ep["duration_seconds"]
          assert_equal "/server_connections/#{@server_connection.id}/audio/ep-1", ep["stream_url"]
          assert_equal "/server_connections/#{@server_connection.id}/artwork/ep-1", ep["artwork_url"]
        end

        test "forwards filtering parameters" do
          captured = nil
          fake_client = Object.new
          fake_client.define_singleton_method(:library_collection) do |collection, **opts|
            captured = { collection:, opts: }
            FakeResponse.new(content: [], total: 0, access_token: "tok-1")
          end

          with_stubbed_client(fake_client) do
            get api_v1_library_podcasts_url, params: { page: 2, q: "syntax", genre: "Tech", letter: "S" }
          end

          assert_response :success
          assert_equal :podcasts, captured[:collection]
          assert_equal 2, captured[:opts][:page]
          assert_equal "syntax", captured[:opts][:query]
          assert_equal "Tech", captured[:opts][:genre]
          assert_equal "S", captured[:opts][:letter]
        end

        test "returns 422 when user has no server connection" do
          @server_connection.destroy!

          get api_v1_library_podcasts_url

          assert_response :unprocessable_entity
          assert_equal "No server connection found", JSON.parse(response.body)["error"]
        end

        test "returns 502 when media server connection fails" do
          fake_client = Object.new
          fake_client.define_singleton_method(:library_collection) do |_collection, **_opts|
            raise Integrations::ConnectionError, "Media server unreachable"
          end

          with_stubbed_client(fake_client) do
            get api_v1_library_podcasts_url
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
