use nexus_lens::database::Store;
use nexus_lens::lifecycle::BridgeLock;
use nexus_lens::live_stream::{CoreLiveRunner, LiveBridge};
use nexus_lens::nexus_ipc::RealNexusAuthority;
use nexus_lens::socket_server::{BridgeService, EventHub};
use nexus_lens::{Error, Result, worker};
use std::path::Path;
use std::sync::{Arc, Mutex};

fn main() -> Result<()> {
    let action = std::env::args().nth(1);
    match action.as_deref() {
        Some("on-disable" | "on-remove") => return Ok(()),
        Some("--plugin-worker" | "on-enable" | "on-upgrade") => {}
        _ => {
            return Err(Error::invalid(
                "expected a Nexus lifecycle or worker invocation",
            ));
        }
    }
    let home = std::env::var_os("NEXUS_HOME")
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Error::invalid("missing NEXUS_HOME"))?;
    let home_path = Path::new(&home);

    if action.as_deref() == Some("--plugin-worker") {
        // End any verified leftover process from a previous crash BEFORE opening lens.db or socket.
        let dir = home_path.join("lens-bridge");
        #[cfg(windows)]
        let socket_path = std::path::PathBuf::from(nexus_lens::windows_pipe::windows_pipe_name(home_path));
        #[cfg(not(windows))]
        let socket_path = dir.join("lens-bridge.sock");
        let endpoint_path = dir.join("lens-bridge-endpoint.json");
        let lock = BridgeLock::acquire(home_path, &socket_path, &endpoint_path)?;

        let store = Arc::new(Mutex::new(Store::open(home_path)?));
        let hub = EventHub::new();
        let live = LiveBridge::new_with_store(home_path, Arc::clone(&hub), Arc::clone(&store));
        let _core_live_runner = CoreLiveRunner::start(home_path, Arc::clone(&live));
        let authority = Arc::new(RealNexusAuthority::new(home_path));
        let sql_enabled = std::env::var("LENS_BRIDGE_ENABLE_SQL_PASSTHROUGH")
            .ok()
            .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
        let service = if sql_enabled {
            BridgeService::new_full(
                home_path,
                Arc::clone(&store),
                authority,
                Arc::clone(&hub),
                live,
            )
        } else {
            BridgeService::new_with_live(
                Arc::clone(&store),
                authority,
                Arc::clone(&hub),
                live,
            )
        };

        #[cfg(unix)]
        let _socket_server =
            nexus_lens::socket_server::SocketServer::start_with_lock(home_path, service, lock)?;
        #[cfg(windows)]
        let _socket_server =
            nexus_lens::windows_pipe::SocketServer::start_with_lock(home_path, service, lock)?;
        #[cfg(not(any(unix, windows)))]
        let _ = (service, lock);

        worker::run_shared(
            store,
            Some(hub),
            std::io::stdin().lock(),
            std::io::stdout().lock(),
        )
        .map_err(|e| Error::Unavailable(e.to_string()))?;
    } else {
        let _store = Store::open(home_path)?;
    }
    Ok(())
}
