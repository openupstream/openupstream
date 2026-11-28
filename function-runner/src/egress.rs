//! Which addresses a function may reach on its own. The runner itself must
//! reach Garage and every Project's Services, so its NetworkPolicy cannot keep
//! one Project's function away from another Project's Service: this check
//! does. A function reaches only public unicast addresses, and its Project's
//! own origins by name (`send.rs`). The address is checked after the DNS
//! lookup and the connection goes to exactly that address, so a name that
//! resolves to a private address (DNS rebinding) is refused too. The
//! cluster nodes' own addresses are public where a provider gives nodes a
//! public IP, so they are refused too, but on 80 and 443, the ingress:
//! their API server, kubelet and etcd ports must stay out of reach, as for
//! a Service (decision 105).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

/// Ports of a node that a function may reach: the ingress.
const NODE_PORTS: [u16; 2] = [80, 443];

/// Whether a function may connect to this address and port.
pub fn may_connect(address: SocketAddr, node_addresses: &[IpAddr]) -> bool {
    let ip = canonical(address.ip());
    is_public(ip) && (!node_addresses.iter().any(|node| canonical(*node) == ip) || NODE_PORTS.contains(&address.port()))
}

/// An IPv4-mapped IPv6 address as the IPv4 address it is.
fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        IpAddr::V4(_) => ip,
    }
}

/// Whether a function may connect to this address.
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    let blocked = a == 0                       // this network
        || a == 10                             // private
        || a == 127                            // loopback
        || (a == 100 && (64..128).contains(&b)) // shared address space (CGNAT, Tailscale)
        || (a == 169 && b == 254)              // link-local (cloud metadata)
        || (a == 172 && (16..32).contains(&b)) // private
        || (a == 192 && b == 0 && c == 0)      // IETF protocol assignments
        || (a == 192 && b == 0 && c == 2)      // documentation
        || (a == 192 && b == 88 && c == 99)    // 6to4 relay anycast
        || (a == 192 && b == 168)              // private
        || (a == 198 && (b == 18 || b == 19))  // benchmarking
        || (a == 198 && b == 51 && c == 100)   // documentation
        || (a == 203 && b == 0 && c == 113)    // documentation
        || a >= 224; //                           multicast, reserved, broadcast
    !blocked
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    let segments = ip.segments();
    let embedded_v4 = |high: u16, low: u16| Ipv4Addr::from(((high as u32) << 16) | low as u32);
    match segments {
        // IPv4-mapped (::ffff:a.b.c.d) and the NAT64 well-known prefix
        // (64:ff9b::a.b.c.d) lead to the embedded IPv4 address.
        [0, 0, 0, 0, 0, 0xffff, high, low] | [0x64, 0xff9b, 0, 0, 0, 0, high, low] => {
            is_public_v4(embedded_v4(high, low))
        }
        // 6to4 (2002:a.b.c.d::/48) as well.
        [0x2002, high, low, ..] => is_public_v4(embedded_v4(high, low)),
        _ => {
            let global_unicast = segments[0] & 0xe000 == 0x2000; // 2000::/3
            let teredo = segments[0] == 0x2001 && segments[1] == 0; // 2001::/32
            let documentation = segments[0] == 0x2001 && segments[1] == 0x0db8; // 2001:db8::/32
            let benchmarking = segments[0] == 0x2001 && segments[1] == 0x0002 && segments[2] == 0; // 2001:2::/48
            let orchid = segments[0] == 0x2001 && (0x10..0x40).contains(&segments[1]); // 2001:10::/28, 2001:20::/28
            let documentation_2 = segments[0] == 0x3fff && segments[1] < 0x1000; // 3fff::/20
            global_unicast && !teredo && !documentation && !benchmarking && !orchid && !documentation_2
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn public(address: &str) -> bool {
        is_public(address.parse().unwrap())
    }

    #[test]
    fn allows_public_addresses() {
        for address in ["1.1.1.1", "8.8.8.8", "195.201.10.1", "2a01:4f8::1", "2606:4700::1111", "::ffff:1.1.1.1"] {
            assert!(public(address), "{address}");
        }
    }

    #[test]
    fn refuses_private_and_special_addresses() {
        for address in [
            "0.0.0.0", "10.42.0.5", "127.0.0.1", "100.64.0.1", "100.100.100.100", "169.254.169.254",
            "172.16.0.1", "172.31.255.255", "192.168.178.59", "192.0.2.1", "198.18.0.1", "224.0.0.1",
            "255.255.255.255", "::", "::1", "fd2c:43f4:8090::1", "fe80::1", "ff02::1", "2001:db8::1",
            "2001::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "64:ff9b::a00:1", "2002:c0a8:0101::1",
            "3fff::1",
        ] {
            assert!(!public(address), "{address}");
        }
    }

    #[test]
    fn keeps_functions_off_the_nodes_but_for_the_ingress() {
        let nodes: Vec<IpAddr> = vec!["195.201.10.1".parse().unwrap(), "2a01:4f8::1".parse().unwrap()];
        let may = |address: &str| may_connect(address.parse().unwrap(), &nodes);
        assert!(may("195.201.10.1:443") && may("195.201.10.1:80") && may("[2a01:4f8::1]:443"));
        assert!(!may("195.201.10.1:6443") && !may("195.201.10.1:10250") && !may("[2a01:4f8::1]:2379"));
        assert!(!may("[::ffff:195.201.10.1]:6443"), "the mapped form is the same node");
        assert!(may("195.201.10.2:6443"), "another public host, any port");
        assert!(!may("10.0.0.1:443"), "a private address on any port");
    }

    #[test]
    fn treats_the_edges_of_private_ranges_right() {
        assert!(public("172.15.255.255"));
        assert!(public("172.32.0.0"));
        assert!(public("100.63.255.255"));
        assert!(public("100.128.0.0"));
        assert!(public("2002:0101:0101::1")); // 6to4 of 1.1.1.1
    }
}
