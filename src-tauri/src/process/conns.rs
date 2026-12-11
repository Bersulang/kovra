//! The established TCP connections of the machine, with the process that owns each end: what `outbound` reads to tell
//! where a service's requests go.
//!
//! Windows: `GetExtendedTcpTable` with `TCP_TABLE_OWNER_PID_CONNECTIONS`, IPv4 and IPv6, read the same way as the
//! listeners in `scan.rs`. Other systems: not implemented yet, the list is empty there.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// One end of an established TCP connection, seen from the process that owns it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Conn {
    pub pid: u32,
    pub local_port: u16,
    pub remote_port: u16,
    /// The other end is on this machine: a loopback address (`127.0.0.0/8`, `::1`, `::ffff:127.x.x.x`), or the very address
    /// of the local end (a connection to one of the machine's own addresses).
    pub remote_loopback: bool,
}

/// A row of the table as the system gives it: ports still in network byte order in the low 16 bits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RawRow {
    pub pid: u32,
    pub state: u32,
    pub local_addr: IpAddr,
    pub local_port: u32,
    pub remote_addr: IpAddr,
    pub remote_port: u32,
}

/// `MIB_TCP_STATE_ESTAB`.
pub const STATE_ESTABLISHED: u32 = 5;

/// A port of the table: network byte order in the low 16 bits of a `u32`.
pub fn port_of(raw: u32) -> u16 {
    u16::from_be((raw & 0xffff) as u16)
}

/// An IPv4 address of the table (`dwLocalAddr` / `dwRemoteAddr`): its bytes in memory are in network order.
pub fn v4_of(raw: u32) -> IpAddr {
    IpAddr::V4(Ipv4Addr::from(raw.to_ne_bytes()))
}

pub fn v6_of(raw: [u8; 16]) -> IpAddr {
    IpAddr::V6(Ipv6Addr::from(raw))
}

/// A loopback address, an IPv4-mapped one included.
pub fn is_loopback(a: &IpAddr) -> bool {
    match a {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback()),
    }
}

/// The established connections among the rows. A connection to the machine's own (non-loopback) address has the same
/// address at both ends, so it counts as loopback too; the unspecified address never does.
pub fn rows_to_conns(rows: &[RawRow]) -> Vec<Conn> {
    rows.iter()
        .filter(|r| r.state == STATE_ESTABLISHED)
        .map(|r| Conn {
            pid: r.pid,
            local_port: port_of(r.local_port),
            remote_port: port_of(r.remote_port),
            remote_loopback: is_loopback(&r.remote_addr) || (r.remote_addr == r.local_addr && !r.remote_addr.is_unspecified()),
        })
        .filter(|c| c.local_port != 0 && c.remote_port != 0)
        .collect()
}

#[cfg(windows)]
mod imp {
    use super::{v4_of, v6_of, RawRow};
    use std::ffi::c_void;
    use windows_sys::Win32::NetworkManagement::IpHelper::{GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_CONNECTIONS};
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};

    fn table(family: u32) -> Vec<u8> {
        let mut size = 0u32;
        // SAFETY: the first call returns the needed size; the second fills a buffer of that size (retried when the table grew).
        unsafe {
            for _ in 0..4 {
                let mut buf = vec![0u8; size as usize];
                let rc = GetExtendedTcpTable(buf.as_mut_ptr() as *mut c_void, &mut size, 0, family, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
                match rc {
                    0 => return buf,
                    122 => size += 4096, // ERROR_INSUFFICIENT_BUFFER: asked again with the size the call reported (plus room)
                    _ => return vec![],
                }
            }
        }
        vec![]
    }

    /// The rows of one table: a `u32` count, then the rows.
    fn rows<T: Copy>(buf: &[u8], mut f: impl FnMut(T)) {
        if buf.len() < 4 {
            return;
        }
        let n = u32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
        let size = std::mem::size_of::<T>();
        for i in 0..n.min((buf.len() - 4) / size) {
            // SAFETY: the index is inside the buffer the call filled; the row is plain data (unaligned read).
            f(unsafe { std::ptr::read_unaligned(buf.as_ptr().add(4 + i * size) as *const T) });
        }
    }

    pub fn raw_rows() -> Vec<RawRow> {
        let mut out = vec![];
        rows(&table(u32::from(AF_INET)), |r: MIB_TCPROW_OWNER_PID| {
            out.push(RawRow { pid: r.dwOwningPid, state: r.dwState, local_addr: v4_of(r.dwLocalAddr), local_port: r.dwLocalPort, remote_addr: v4_of(r.dwRemoteAddr), remote_port: r.dwRemotePort });
        });
        rows(&table(u32::from(AF_INET6)), |r: MIB_TCP6ROW_OWNER_PID| {
            out.push(RawRow { pid: r.dwOwningPid, state: r.dwState, local_addr: v6_of(r.ucLocalAddr), local_port: r.dwLocalPort, remote_addr: v6_of(r.ucRemoteAddr), remote_port: r.dwRemotePort });
        });
        out
    }
}

#[cfg(not(windows))]
mod imp {
    use super::RawRow;

    // Not implemented yet on macOS and other systems: no connections are reported.
    pub fn raw_rows() -> Vec<RawRow> {
        vec![]
    }
}

/// The established TCP connections (IPv4 and IPv6) of every process.
pub fn connections() -> Vec<Conn> {
    rows_to_conns(&imp::raw_rows())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(state: u32, local: IpAddr, lport: u16, remote: IpAddr, rport: u16) -> RawRow {
        // ports as the table holds them: network order in the low 16 bits
        let raw = |p: u16| u32::from(p.to_be());
        RawRow { pid: 42, state, local_addr: local, local_port: raw(lport), remote_addr: remote, remote_port: raw(rport) }
    }

    #[test]
    fn ports_and_v4_addresses_are_read_in_network_order() {
        assert_eq!(port_of(u32::from(8101u16.to_be())), 8101);
        assert_eq!(port_of(u32::from(8101u16.to_be()) | 0xabcd_0000), 8101, "the high bits are not part of the port");
        let raw = u32::from_ne_bytes([127, 0, 0, 1]);
        assert_eq!(v4_of(raw), IpAddr::V4(Ipv4Addr::LOCALHOST));
    }

    #[test]
    fn only_established_rows_become_connections() {
        let lo: IpAddr = "127.0.0.1".parse().unwrap();
        let rows = [row(STATE_ESTABLISHED, lo, 50000, lo, 8101), row(2, lo, 8101, "0.0.0.0".parse().unwrap(), 0), row(11, lo, 50001, lo, 8101)];
        let c = rows_to_conns(&rows);
        assert_eq!(c, vec![Conn { pid: 42, local_port: 50000, remote_port: 8101, remote_loopback: true }]);
    }

    #[test]
    fn loopback_is_127_8_and_v6_one_and_mapped_and_the_own_address() {
        let e = STATE_ESTABLISHED;
        let lan: IpAddr = "192.168.1.5".parse().unwrap();
        let cases: [(IpAddr, IpAddr, bool); 8] = [
            (lan, "127.0.0.1".parse().unwrap(), true),
            (lan, "127.3.2.1".parse().unwrap(), true),
            ("::1".parse().unwrap(), "::1".parse().unwrap(), true),
            ("::1".parse().unwrap(), "::ffff:127.0.0.1".parse().unwrap(), true),
            (lan, lan, true),
            (lan, "192.168.1.9".parse().unwrap(), false),
            ("::".parse().unwrap(), "::".parse().unwrap(), false),
            ("10.0.0.2".parse().unwrap(), "93.184.216.34".parse().unwrap(), false),
        ];
        for (local, remote, want) in cases {
            let c = rows_to_conns(&[row(e, local, 50000, remote, 443)]);
            assert_eq!(c[0].remote_loopback, want, "{local} -> {remote}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_connection_of_this_process_is_found_at_both_ends() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let c = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        let (_s, _) = l.accept().unwrap();
        let local = c.local_addr().unwrap().port();
        let me = std::process::id();
        let all = connections();
        assert!(all.iter().any(|x| x.pid == me && x.local_port == local && x.remote_port == port && x.remote_loopback), "client end");
        assert!(all.iter().any(|x| x.pid == me && x.local_port == port && x.remote_port == local && x.remote_loopback), "server end");
    }
}
