"""Egress guard for server-side requests to a USER-SUPPLIED AI base URL.

The base URL of a "custom" provider is user input our server will POST to, so
every call goes through three gates:

1. ``check_provider_url``: https only, no userinfo, query or fragment.
2. ``resolve_provider``: resolve the host and refuse if ANY address is private,
   loopback, link-local, CGNAT, multicast, reserved or cloud metadata (IPv4 and
   IPv6, including the IPv6 forms that embed an IPv4 address).
3. ``ProviderTransport``: connect to the address that passed gate 2, never a
   second lookup. TLS still verifies the certificate against the HOSTNAME.
   Redirects are never followed; time and response size are bounded.

A self-hosting operator can admit their own network with
``AI_ALLOW_PRIVATE_BASE_URL=1``. The resolver is injectable, so tests need no
network.
"""
from __future__ import annotations

import http.client
import ipaddress
import socket
import ssl
import threading
import time
import urllib.parse
from collections.abc import Callable
from dataclasses import dataclass

MAX_URL_LEN = 2048

# Belt-and-braces on top of ``ipaddress.is_global``: ranges that are easy to
# misclassify across Python versions, or that matter specifically to clouds.
_EXTRA_BLOCKED = tuple(
    ipaddress.ip_network(n)
    for n in (
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",  # CGNAT, also used by private overlay networks
        "127.0.0.0/8",
        "169.254.0.0/16",  # link-local incl. 169.254.169.254 cloud metadata
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.168.0.0/16",
        "198.18.0.0/15",
        "224.0.0.0/4",
        "240.0.0.0/4",
        "255.255.255.255/32",
        "::/128",
        "::1/128",
        "fc00::/7",  # unique-local
        "fe80::/10",
        "ff00::/8",
        "fd00:ec2::254/128",  # AWS IMDS over IPv6
        "100::/64",
        "2001:db8::/32",
    )
)
_NAT64 = ipaddress.ip_network("64:ff9b::/96")


class EgressRefused(Exception):
    """The target is not allowed. ``str(e)`` is safe to show (it has no URL)."""


@dataclass(frozen=True)
class Target:
    scheme: str
    host: str  # lower-cased, IDNA-free (as typed)
    port: int
    path: str  # path + query, never empty


def is_blocked_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """True when ``ip`` is anything other than a public unicast address."""
    if isinstance(ip, ipaddress.IPv6Address):
        # Unwrap IPv6 forms that embed an IPv4 address: a public-looking v6
        # literal must not smuggle 127.0.0.1 / 10.x through.
        if ip.ipv4_mapped is not None:
            return is_blocked_ip(ip.ipv4_mapped)
        if ip.sixtofour is not None and is_blocked_ip(ip.sixtofour):
            return True
        if ip.teredo is not None and any(is_blocked_ip(a) for a in ip.teredo):
            return True
        if ip in _NAT64:
            return is_blocked_ip(ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF))
    if any(ip in net for net in _EXTRA_BLOCKED if net.version == ip.version):
        return True
    return not ip.is_global or ip.is_multicast or ip.is_reserved or ip.is_unspecified


def check_url(url: str) -> Target:
    """Validate an https URL's SHAPE (no DNS). Raises ``EgressRefused``."""
    url = (url or "").strip()
    if not url or len(url) > MAX_URL_LEN:
        raise EgressRefused("URL is empty or too long.")
    if any(c.isspace() or ord(c) < 32 for c in url):
        raise EgressRefused("URL contains whitespace or control characters.")
    try:
        p = urllib.parse.urlsplit(url)
        port = p.port or 443
    except ValueError:
        raise EgressRefused("URL is malformed.")
    host = (p.hostname or "").lower().rstrip(".")
    if not host:
        raise EgressRefused("URL has no host.")
    if "@" in p.netloc:
        raise EgressRefused("URLs with embedded credentials are not allowed.")
    if p.scheme.lower() != "https":
        raise EgressRefused("URL must use https.")
    # An IP literal is checked here too (no DNS needed for it).
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None and is_blocked_ip(literal):
        raise EgressRefused("URL points at a private or reserved address.")
    return Target("https", host, port, p.path or "/")


Resolver = Callable[[str, int], list[str]]


def system_resolver(host: str, port: int) -> list[str]:
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    out: list[str] = []
    for info in infos:
        addr = info[4][0]
        if addr not in out:
            out.append(addr)
    return out


# ---- custom AI provider base URLs ------------------------------------------------

# Never a model server, even where private targets are allowed: cloud metadata.
_METADATA = tuple(ipaddress.ip_network(n) for n in ("169.254.0.0/16", "fd00:ec2::254/128"))

# One wording for every refusal: telling "private" from "does not resolve" apart
# would answer questions about the internal network.
PROVIDER_URL_REFUSED = (
    "This base URL can't be used. It must be an https address on the public internet."
)


def check_provider_url(url: str, *, allow_private: bool = False) -> Target:
    """Shape check (no DNS) for a user-supplied AI base URL. ``allow_private``
    is the self-hosting operator's switch: it also admits http and LAN hosts."""
    url = (url or "").strip()
    if "#" in url or "?" in url or "\\" in url:
        raise EgressRefused(PROVIDER_URL_REFUSED)
    is_http = url[:7].lower() == "http://"
    if is_http and not allow_private:
        raise EgressRefused(PROVIDER_URL_REFUSED)
    try:
        # check_url only knows https: check the same authority under that scheme.
        t = check_url(f"https://{url[7:]}" if is_http else url)
        port = urllib.parse.urlsplit(url).port
    except (EgressRefused, ValueError):
        if not allow_private:
            raise EgressRefused(PROVIDER_URL_REFUSED)
        t, port = _private_literal(url)
    if not t.path.isascii() or not t.host.isascii():
        raise EgressRefused(PROVIDER_URL_REFUSED)
    scheme = "http" if is_http else "https"
    return Target(scheme, t.host, port or (80 if is_http else 443), t.path)


def _private_literal(url: str) -> tuple[Target, int | None]:
    """The operator allows LAN targets, and ``check_url`` refuses private IP
    literals. Re-check the shape with a placeholder host in its place."""
    try:
        p = urllib.parse.urlsplit(url)
        host, port = (p.hostname or "").lower(), p.port
        ipaddress.ip_address(host)
    except ValueError:
        raise EgressRefused(PROVIDER_URL_REFUSED)
    shape = check_url(f"https://placeholder.invalid{p.path}")
    if p.scheme.lower() not in ("http", "https") or "@" in p.netloc:
        raise EgressRefused(PROVIDER_URL_REFUSED)
    return Target("https", host, port or 443, shape.path), port


def resolve_provider(target: Target, resolver: Resolver, *, allow_private: bool) -> list[str]:
    """Every vetted address of the host. ONE refused address refuses them all."""
    try:
        ips = [ipaddress.ip_address(a.split("%", 1)[0])
               for a in resolver(target.host, target.port)]
    except (OSError, ValueError):  # UnicodeError is a ValueError
        ips = []

    def refused(ip) -> bool:
        ip = getattr(ip, "ipv4_mapped", None) or ip
        if any(ip in n for n in _METADATA if n.version == ip.version):
            return True
        return not allow_private and is_blocked_ip(ip)

    if not ips or any(refused(ip) for ip in ips):
        raise EgressRefused(PROVIDER_URL_REFUSED)
    return [str(ip) for ip in ips]


# ---- pinned HTTP(S) transport ----------------------------------------------------


@dataclass
class HttpResult:
    status: int
    latency_ms: int
    body: bytes = b""


class _PinnedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, host: str, ip: str, port: int, timeout: float) -> None:
        super().__init__(host, port, timeout=timeout)
        self._pinned_ip = ip

    def connect(self) -> None:  # noqa: D401 — http.client hook
        self.sock = socket.create_connection((self._pinned_ip, self.port), self.timeout)


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host: str, ip: str, port: int, timeout: float) -> None:
        self._ctx = ssl.create_default_context()  # verifies cert + hostname
        super().__init__(host, port, timeout=timeout, context=self._ctx)
        self._pinned_ip = ip

    def connect(self) -> None:
        raw = socket.create_connection((self._pinned_ip, self.port), self.timeout)
        # SNI + certificate hostname check use the NAME, the socket uses the IP.
        self.sock = self._ctx.wrap_socket(raw, server_hostname=self.host)


class ProviderUnreachable(Exception):
    """No usable answer. Deliberately carries no detail about why."""


class ResponseTooLarge(Exception):
    pass


class ProviderTransport:
    """POST to a user-supplied AI base URL: vetted address, pinned
    connection, limits sized for a model call. The socket timeout is an IDLE timeout (a model
    may think for minutes, a stream resets it), ``deadline_s`` bounds the whole
    call. Redirects are never followed."""

    def __init__(
        self,
        resolver: Resolver = system_resolver,
        *,
        allow_private: bool = False,
        connect_timeout_s: float = 10.0,
        deadline_s: float = 15 * 60,
        max_response_bytes: int = 32 * 1024 * 1024,
    ) -> None:
        self._resolver = resolver
        self._allow_private = allow_private
        self._connect_timeout = connect_timeout_s
        self._deadline = deadline_s
        self._cap = max_response_bytes

    def _connect(self, target: Target, idle_timeout_s: float) -> http.client.HTTPConnection:
        cls = _PinnedHTTPSConnection if target.scheme == "https" else _PinnedHTTPConnection
        last: OSError | None = None
        for ip in resolve_provider(target, self._resolver, allow_private=self._allow_private)[:4]:
            conn = cls(target.host, ip, target.port, self._connect_timeout)
            try:
                conn.connect()
                conn.sock.settimeout(idle_timeout_s)
                return conn
            except OSError as e:
                conn.close()
                last = e
        raise ProviderUnreachable() from last

    def post(
        self, url: str, headers: dict[str, str], body: bytes, *, idle_timeout_s: float
    ) -> HttpResult:
        target = check_provider_url(url, allow_private=self._allow_private)
        t0 = time.monotonic()
        conn = self._connect(target, idle_timeout_s)
        sock = conn.sock
        expired = threading.Event()

        def expire() -> None:
            expired.set()
            try:
                sock.shutdown(socket.SHUT_RDWR)  # wakes a blocked read
            except OSError:
                pass

        timer = threading.Timer(self._deadline, expire)
        timer.daemon = True
        timer.start()
        try:
            conn.request("POST", target.path, body=body, headers=headers)
            res = conn.getresponse()
            data = res.read(self._cap + 1)
            if expired.is_set():
                raise TimeoutError()
            if len(data) > self._cap:
                raise ResponseTooLarge()
            return HttpResult(res.status, int((time.monotonic() - t0) * 1000), data)
        except TimeoutError:
            raise
        except (OSError, http.client.HTTPException) as e:
            if expired.is_set():
                raise TimeoutError() from e
            raise ProviderUnreachable() from e
        finally:
            timer.cancel()
            conn.close()
