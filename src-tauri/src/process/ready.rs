//! TCP readiness probing.

use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;
use tokio::net::TcpStream;

const PROBE_TIMEOUT: Duration = Duration::from_millis(300);

async fn can_connect(addr: SocketAddr) -> bool {
    matches!(tokio::time::timeout(PROBE_TIMEOUT, TcpStream::connect(addr)).await, Ok(Ok(_)))
}

/// True when `127.0.0.1:port` or `[::1]:port` accepts a connection.
pub async fn port_open(port: u16) -> bool {
    can_connect(SocketAddr::from((Ipv4Addr::LOCALHOST, port))).await
        || can_connect(SocketAddr::from((Ipv6Addr::LOCALHOST, port))).await
}

/// Blocking check used before a service starts: something already listens on `port`, or the port
/// cannot be bound on the loopback address.
pub fn port_in_use(port: u16) -> bool {
    use std::io::ErrorKind;
    use std::net::{TcpListener, TcpStream};
    let t = Duration::from_millis(150);
    if TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, port)), t).is_ok()
        || TcpStream::connect_timeout(&SocketAddr::from((Ipv6Addr::LOCALHOST, port)), t).is_ok()
    {
        return true;
    }
    if TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_err() {
        return true;
    }
    matches!(TcpListener::bind((Ipv6Addr::LOCALHOST, port)), Err(e) if e.kind() == ErrorKind::AddrInUse)
}

/// The program that listens on `port`, as (process id, image name). Only known on Windows; `None` when nothing listens there
/// or the system does not say.
pub fn listener_of(port: u16) -> Option<(u32, String)> {
    let pid = super::scan::listeners().into_iter().find(|l| l.port == port)?.pid;
    let name = super::procs::snapshot().into_iter().find(|p| p.pid == pid).map(|p| p.name).unwrap_or_default();
    Some((pid, name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn the_listener_of_a_port_is_this_process() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let (pid, name) = listener_of(port).expect("listener");
        assert_eq!(pid, std::process::id());
        assert!(!name.is_empty());
        drop(l);
        assert_eq!(listener_of(port), None);
    }

    #[tokio::test]
    async fn detects_listening_port() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        assert!(port_open(port).await);
        drop(l);
        assert!(!port_open(port).await);
    }
}
