require "test_helper"

module Api
  module V1
    module Library
      class AudiobooksControllerTest < ActionDispatch::IntegrationTest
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

          get api_v1_library_audiobooks_url

          assert_response :unauthorized
        end

        test "returns serialized audiobooks" do
          fake_client = Object.new
          fake_client.define_singleton_method(:library_collection) do |_collection, **_opts|
            FakeResponse.new(
              content: [
                {
                  "Id" => "ab-1",
                  "Name" => "Dune",
                  "AlbumArtist" => "Frank Herbert",
                  "Narrator" => "Scott Brick",
                  "ProductionYear" => 1965,
                  "RunTimeTicks" => 10_000_000_000,
                  "UserData" => { "PlaybackPositionTicks" => 2_500_000_000 },
                  "Chapters" => [ { "Name" => "Chapter 1", "StartPositionTicks" => 0 } ]
                }
              ],
              total: 1,
              access_token: "tok-1"
            )
          end

          with_stubbed_client(fake_client) do
            get api_v1_library_audiobooks_url
          end

          assert_response :success
          body = JSON.parse(response.body)
          assert_equal 1, body.size

          book = body.first
          assert_equal "ab-1", book["id"]
          assert_equal "Dune", book["name"]
          assert_equal "Frank Herbert", book["author"]
          assert_equal "Scott Brick", book["narrator"]
          assert_equal "1965", book["year"]
          assert_equal 1000, book["duration_seconds"]
          assert_equal 250.0, book["playback_position_seconds"]
          assert_equal 25, book["progressPercent"]
          assert_equal "/server_connections/#{@server_connection.id}/artwork/ab-1", book["artwork_url"]
          assert_equal "/server_connections/#{@server_connection.id}/audio/ab-1", book["stream_url"]
          assert_equal [ { "Name" => "Chapter 1", "StartPositionTicks" => 0 } ], book["chapters"]
          assert_equal @server_connection.id, book["server_connection_id"]
        end

        test "forwards filtering parameters" do
          captured = nil
          fake_client = Object.new
          fake_client.define_singleton_method(:library_collection) do |collection, **opts|
            captured = { collection:, opts: }
            FakeResponse.new(content: [], total: 0, access_token: "tok-1")
          end

          with_stubbed_client(fake_client) do
            get api_v1_library_audiobooks_url, params: { page: 3, q: "dune", genre: "Sci-Fi", letter: "D" }
          end

          assert_response :success
          assert_equal :audiobooks, captured[:collection]
          assert_equal 3, captured[:opts][:page]
          assert_equal "dune", captured[:opts][:query]
          assert_equal "Sci-Fi", captured[:opts][:genre]
          assert_equal "D", captured[:opts][:letter]
        end

        test "returns 422 when user has no server connection" do
          @server_connection.destroy!

          get api_v1_library_audiobooks_url

          assert_response :unprocessable_entity
          assert_equal "No server connection found", JSON.parse(response.body)["error"]
        end

        test "returns 502 when media server connection fails" do
          fake_client = Object.new
          fake_client.define_singleton_method(:library_collection) do |_collection, **_opts|
            raise Integrations::ConnectionError, "Media server unreachable"
          end

          with_stubbed_client(fake_client) do
            get api_v1_library_audiobooks_url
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
