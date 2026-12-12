use crate::models::WsEvent;
use crate::AppState;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::IntoResponse;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::broadcast::error::RecvError;

/// `GET /api/v1/ws` — Upgrades HTTP connection to real-time WebSocket telemetry stream.
pub async fn ws_telemetry_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_connection(socket, state))
}

async fn handle_ws_connection(socket: WebSocket, state: AppState) {
    // Subscribe before snapshotting so no transitional events are missed
    let mut event_rx = state.ws_tx.subscribe();
    let (mut ws_sender, mut ws_receiver) = socket.split();

    let stats = match state.current_platform_stats() {
        Ok(s) => s,
        Err(e) => {
            tracing::error!("Failed to build WelcomeSnapshot stats: {}", e);
            return;
        }
    };
    let recent_jobs = state.db.list_jobs(25).unwrap_or_default();

    let welcome = WsEvent::WelcomeSnapshot { stats, recent_jobs };
    if let Ok(payload_str) = serde_json::to_string(&welcome) {
        if ws_sender.send(Message::Text(payload_str)).await.is_err() {
            return;
        }
    }

    loop {
        tokio::select! {
            bcast = event_rx.recv() => {
                match bcast {
                    Ok(ev) => {
                        if let Ok(json_text) = serde_json::to_string(&ev) {
                            if ws_sender.send(Message::Text(json_text)).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(RecvError::Lagged(_)) => {
                        if let Ok(fresh_stats) = state.current_platform_stats() {
                            if let Ok(json_text) = serde_json::to_string(&WsEvent::StatsUpdated(fresh_stats)) {
                                if ws_sender.send(Message::Text(json_text)).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    Err(RecvError::Closed) => break,
                }
            }
            incoming = ws_receiver.next() => {
                match incoming {
                    Some(Ok(Message::Ping(payload))) => {
                        if ws_sender.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
}
