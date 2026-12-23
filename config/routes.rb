Rails.application.routes.draw do
  resource :session
  resource :registration, only: %i[new create]
  namespace :admin do
    resource :registration_settings, only: %i[show update]
    resources :users, only: %i[index new create]
  end
  resources :passwords, param: :token
  root "home#index"
  get "offline_shell", to: "offline_shells#show", as: :offline_shell
  resources :offline_downloads, only: :index
  resources :notifications, only: %i[index update destroy] do
    collection do
      post :mark_all_read
    end
    patch :read, on: :member
  end
  resource :active_server_connection, only: :update
  resources :hidden_artists, only: %i[index create destroy]
  resources :hidden_genres, only: %i[index create destroy]
  resources :media_servers, only: %i[index destroy]
  resources :recommendation_collections, only: %i[index show] do
    post :events, on: :member
  end
  resources :track_shares, only: %i[create]
  get "home/content", to: "home#content", as: :home_content
  get "library/artists", to: "library#artists", as: :library_artists
  get "library/albums", to: "library#albums", as: :library_albums
  get "library/search", to: "library#search", as: :library_search
  get "favorites", to: "library#favorites", as: :favorites
  get "library/audiobooks", to: "library#audiobooks", as: :library_audiobooks
  get "library/podcasts", to: "library#podcasts", as: :library_podcasts
  get "library/playlists", to: "library#playlists", as: :library_playlists
  get "library/recently-played", to: "library#recently_played", as: :library_recently_played
  get "library/most-played-songs", to: "library#most_played_songs", as: :library_most_played_songs
  get "library/recently-added-albums", to: "library#recently_added_albums", as: :library_recently_added_albums
  get "library/genres", to: "library#genres", as: :library_genres
  match "server_connections/:server_connection_id/artwork/:item_id", to: "artwork#cors_preflight", via: :options
  get "server_connections/:server_connection_id/artwork/:item_id", to: "artwork#show", as: :artwork_server_connection
  match "server_connections/:server_connection_id/audio/:item_id", to: "playback#cors_preflight", via: :options
  get "server_connections/:server_connection_id/audio/:item_id", to: "playback#show", as: :audio_server_connection
  get "server_connections/:server_connection_id/lyrics/:item_id", to: "lyrics#show", as: :lyrics_server_connection
  post "server_connections/:server_connection_id/playback_reports/batch", to: "playback_reports#batch", as: :batch_playback_reports_server_connection
  post "server_connections/:server_connection_id/playback_reports", to: "playback_reports#create", as: :playback_reports_server_connection
  post "server_connections/:server_connection_id/resume_items/:item_id/reset", to: "resume_items#reset", as: :reset_resume_server_connection
  get "server_connections/:server_connection_id/playback_queues/:item_id", to: "playback_queues#show", as: :playback_queue_server_connection
  get "server_connections/:server_connection_id/radio_tracks/:item_id", to: "radio_tracks#show", as: :radio_tracks_server_connection
  get "sonic_graph", to: "sonic_graphs#index", as: :sonic_graph
  get "server_connections/:server_connection_id/sonic_graph/:item_id", to: "sonic_graphs#show", as: :sonic_graph_server_connection

  namespace :api do
    match "*path", to: "v1/base#cors_preflight", via: :options

    namespace :v1 do
      resource :sonic_graph, only: [] do
        get :status
        get :features
        post :resolve_paths
        post :edges
      end

      namespace :library do
        resources :artists, only: :index
        resources :albums, only: :index
        resources :playlists, only: :index
        resources :audiobooks, only: :index
        resources :podcasts, only: :index
        resources :items, only: :show
      end

      resources :playback_reports, only: :create
      resource :session, only: %i[create destroy show]
    end
  end
  get "server_connections/:server_connection_id/library_items/:id", to: "library_items#show", as: :library_item_server_connection
  patch "server_connections/:server_connection_id/favorites/:item_id", to: "favorites#update", as: :favorite_server_connection
  get "server_connections/:server_connection_id/playlists", to: "playlists#index", as: :playlists_server_connection
  post "server_connections/:server_connection_id/playlists", to: "playlists#create"
  delete "server_connections/:server_connection_id/playlists/:id", to: "playlists#destroy", as: :playlist_server_connection
  post "server_connections/:server_connection_id/playlists/:playlist_id/items", to: "playlists#add_item", as: :playlist_items_server_connection
  delete "server_connections/:server_connection_id/playlists/:playlist_id/items/:entry_id", to: "playlists#remove_item", as: :playlist_item_server_connection
  get "server_connections/:server_connection_id/playlists/:playlist_id/collaborators", to: "collaborative_playlists#index", as: :playlist_collaborators_server_connection
  post "server_connections/:server_connection_id/playlists/:playlist_id/collaborators", to: "collaborative_playlists#create", as: :share_playlist_server_connection
  delete "server_connections/:server_connection_id/playlists/:playlist_id/collaborators/:target_connection_id", to: "collaborative_playlists#destroy", as: :unshare_playlist_server_connection
  resources :server_connections do
    get :quick_connect, on: :collection
    post :start_quick_connect, on: :collection
    get :quick_connect_status, on: :collection
    post :test_connection, on: :member
    get :reconnect, on: :member
    patch :reconnect, on: :member
  end
  resource :player_preferences, only: :update
  get "up" => "rails/health#show", as: :rails_health_check
  get "manifest" => "rails/pwa#manifest", as: :pwa_manifest
  get "service-worker" => "rails/pwa#service_worker", as: :pwa_service_worker
end
