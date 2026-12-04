//! `Host` policy (WP-P1R finding 12).
//!
//! The runtime never uses `Host` (or an absolute-form request target) for routing, and signed
//! requests ignore it: the signature covers method, path and body, a browser cannot produce one,
//! and the host SDK may name the runtime however its deployment does.
//!
//! The unauthenticated health route checks it. A page that rebinds its own DNS name to the
//! runtime's address (on a developer machine, `127.0.0.1:7171` is reachable from any browser
//! tab) sends its own name as `Host`, so refusing unexpected names keeps such pages from reading
//! health. Accepted without configuration: IP literals, `localhost` and `*.localhost`, and
//! single-label names (compose and Docker service names such as `runtime`), which public DNS,
//! and so a rebinding attacker, cannot serve. Other names, such as a Kubernetes service FQDN,
//! must be listed in [`ApiOptions::allowed_hosts`](super::ApiOptions).

use std::net::IpAddr;

use hyper::header::HOST;
use hyper::{HeaderMap, Uri};

/// Whether the request's `Host` (and the target's authority, if it has one) is acceptable for
/// an unauthenticated route. A missing `Host` is refused.
pub(crate) fn allowed(headers: &HeaderMap, uri: &Uri, extra: &[String]) -> bool {
    let mut hosts = headers.get_all(HOST).iter();
    let (Some(host), None) = (hosts.next(), hosts.next()) else {
        return false;
    };
    let Ok(host) = host.to_str() else {
        return false;
    };
    name_allowed(host, extra)
        && uri
            .authority()
            .is_none_or(|authority| name_allowed(authority.as_str(), extra))
}

/// `authority` is `host[:port]`; the port is ignored.
fn name_allowed(authority: &str, extra: &[String]) -> bool {
    let host = strip_port(authority).to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    let literal = host.trim_start_matches('[').trim_end_matches(']');
    if literal.parse::<IpAddr>().is_ok() {
        return true;
    }
    let host = host.trim_end_matches('.');
    host == "localhost"
        || host.ends_with(".localhost")
        || !host.contains('.')
        || extra.iter().any(|name| name.eq_ignore_ascii_case(host))
}

fn strip_port(authority: &str) -> &str {
    if authority.starts_with('[') {
        // `[v6]` or `[v6]:port`: keep the brackets, drop the port.
        return authority
            .find(']')
            .map_or(authority, |end| &authority[..=end]);
    }
    match authority.rsplit_once(':') {
        Some((host, port)) if port.bytes().all(|b| b.is_ascii_digit()) => host,
        _ => authority,
    }
}

/// Parses `EACHFORM_RUNTIME_ALLOWED_HOSTS`: comma-separated host names (no ports).
///
/// # Errors
///
/// An entry is empty or not a plain DNS name.
pub fn parse_allowed_hosts(spec: &str) -> Result<Vec<String>, String> {
    if spec.is_empty() {
        return Ok(Vec::new());
    }
    spec.split(',')
        .map(|entry| {
            let valid = entry.len() <= 253
                && entry.split('.').all(|label| {
                    !label.is_empty()
                        && label.len() <= 63
                        && label
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                });
            if valid {
                Ok(entry.to_ascii_lowercase())
            } else {
                Err(format!("`{entry}` is not a host name"))
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use hyper::header::HeaderValue;

    use super::*;

    fn check(host: Option<&str>, target: &str, extra: &[String]) -> bool {
        let mut headers = HeaderMap::new();
        if let Some(host) = host {
            headers.insert(HOST, HeaderValue::from_str(host).unwrap());
        }
        allowed(&headers, &target.parse().unwrap(), extra)
    }

    #[test]
    fn accepts_addresses_local_and_single_label_names() {
        for host in [
            "127.0.0.1:7171",
            "127.0.0.1",
            "[::1]:7171",
            "[::1]",
            "10.1.2.3",
            "localhost:7171",
            "LOCALHOST",
            "app.localhost",
            "runtime",
            "runtime:7171",
        ] {
            assert!(check(Some(host), "/v1/health", &[]), "{host}");
        }
    }

    #[test]
    fn refuses_other_names_unless_configured() {
        let extra = vec!["runtime.eachform.svc.cluster.local".to_owned()];
        for host in [
            "evil.test",
            "evil.test:7171",
            "127.0.0.1.nip.io",
            "localhost.evil.test",
            "runtime.eachform.svc.cluster.local",
            "",
        ] {
            assert!(!check(Some(host), "/v1/health", &[]), "{host}");
        }
        assert!(!check(None, "/v1/health", &[]));
        assert!(check(
            Some("Runtime.Eachform.svc.cluster.local:7171"),
            "/v1/health",
            &extra
        ));
        // An absolute-form target is checked as well.
        assert!(!check(Some("runtime"), "http://evil.test/v1/health", &[]));
        assert!(check(
            Some("runtime"),
            "http://127.0.0.1:7171/v1/health",
            &[]
        ));
    }

    #[test]
    fn parses_the_allowed_hosts_variable() {
        assert_eq!(parse_allowed_hosts(""), Ok(Vec::new()));
        assert_eq!(
            parse_allowed_hosts("Runtime.example,b-2.internal"),
            Ok(vec![
                "runtime.example".to_owned(),
                "b-2.internal".to_owned()
            ])
        );
        for bad in ["a,,b", "a b", "a:7171", "*.example", "a..b"] {
            assert!(parse_allowed_hosts(bad).is_err(), "{bad}");
        }
    }
}
