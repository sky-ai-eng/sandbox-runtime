"""The network calls of test/sandbox/macos-sendfile.test.ts.

macos-network.py upload HOST PORT
    Connects there, and sends this file with sendfile(2).
macos-network.py serve HOST
    Listens on HOST, and sends this file with sendfile(2) to a client on
    127.0.0.1.
macos-network.py reach SOCKET
    Calls out to addresses the test allows no command to reach, the Unix
    socket SOCKET among them, without waiting for an answer.

Prints a JSON object that gives each call's result: "ok", or the name of its
error.
"""

import ctypes
import errno
import json
import os
import socket
import struct
import sys
from socket import AF_INET, AF_INET6, AF_UNIX, SOCK_DGRAM, SOCK_STREAM

libc = ctypes.CDLL(None, use_errno=True)

# Addresses that are kept for documentation, so no host has them.
V4 = "192.0.2.1"
V6 = "2001:db8::1"
V4_IN_V6 = "::ffff:192.0.2.1"

AF_UNSPEC = 0
AF_IMPLINK = 3


def result(call, *args):
    try:
        call(*args)
        return "ok"
    except OSError as error:
        return errno.errorcode[error.errno]


def send_this_file(sock):
    with open(__file__, "rb") as file:
        size = os.fstat(file.fileno()).st_size
        sent = 0
        while sent < size:
            sent += os.sendfile(sock.fileno(), file.fileno(), sent, size - sent)


def upload(host, port):
    with socket.create_connection((host, int(port))) as sock:
        send_this_file(sock)


def serve(host):
    if ":" in host:
        listener = socket.create_server(
            (host, 0), family=AF_INET6, dualstack_ipv6=True
        )
    else:
        listener = socket.create_server((host, 0))
    port = listener.getsockname()[1]
    with socket.create_connection(("127.0.0.1", port)) as client:
        with listener.accept()[0] as sock:
            send_this_file(sock)
        with client.makefile("rb") as received, open(__file__, "rb") as file:
            assert received.read() == file.read()


def sockaddr(host, family=None):
    """Port 443 of host, as the kernel reads it, with another family if given."""
    if ":" in host:
        packed = socket.inet_pton(AF_INET6, host)
        family = AF_INET6 if family is None else family
        return struct.pack("!BBHI16sI", 28, family, 443, 0, packed, 0)
    packed = socket.inet_pton(AF_INET, host)
    family = AF_INET if family is None else family
    return struct.pack("!BBH4s8x", 16, family, 443, packed)


def raw(function, *args):
    if function(*args) == -1:
        raise OSError(ctypes.get_errno(), function.__name__)


def connect(domain, kind, address, protocol=0):
    with socket.socket(domain, kind, protocol) as sock:
        sock.setblocking(False)
        raw(libc.connect, sock.fileno(), address, len(address))


def connectx(domain, kind, address):
    to = ctypes.create_string_buffer(address, len(address))
    endpoints = struct.pack("@IPIPI0P", 0, 0, 0, ctypes.addressof(to), len(to))
    with socket.socket(domain, kind) as sock:
        sock.setblocking(False)
        raw(libc.connectx, sock.fileno(), endpoints, 0, 0, None, 0, None, None)


def sendto(domain, address):
    with socket.socket(domain, SOCK_DGRAM) as sock:
        size = ctypes.c_size_t(1)
        raw(libc.sendto, sock.fileno(), b"x", size, 0, address, len(address))


def connect_unix(path):
    with socket.socket(AF_UNIX, SOCK_STREAM) as sock:
        sock.connect(path)


def connect_control(name):
    with socket.socket(
        socket.PF_SYSTEM, SOCK_DGRAM, socket.SYSPROTO_CONTROL
    ) as sock:
        sock.connect(name)


def reach(unix_socket):
    icmp = socket.IPPROTO_ICMP
    unset = sockaddr(V4_IN_V6, AF_UNSPEC)
    return {
        "tcp4": result(connect, AF_INET, SOCK_STREAM, sockaddr(V4)),
        "tcp4 family unset": result(
            connectx, AF_INET, SOCK_STREAM, sockaddr(V4, AF_UNSPEC)
        ),
        "tcp4 other family": result(
            connect, AF_INET, SOCK_STREAM, sockaddr(V4, AF_IMPLINK)
        ),
        "tcp6": result(connect, AF_INET6, SOCK_STREAM, sockaddr(V6)),
        "tcp6 to v4": result(
            connect, AF_INET6, SOCK_STREAM, sockaddr(V4_IN_V6)
        ),
        "tcp6 to v4 family unset": result(
            connect, AF_INET6, SOCK_STREAM, unset
        ),
        "udp4": result(connect, AF_INET, SOCK_DGRAM, sockaddr(V4)),
        "udp6": result(connect, AF_INET6, SOCK_DGRAM, sockaddr(V6)),
        "udp6 to v4 family unset": result(connect, AF_INET6, SOCK_DGRAM, unset),
        "udp4 sendto": result(sendto, AF_INET, sockaddr(V4)),
        "udp6 sendto": result(sendto, AF_INET6, sockaddr(V6)),
        "udp6 sendto v4": result(sendto, AF_INET6, sockaddr(V4_IN_V6)),
        "icmp other family": result(
            connect, AF_INET, SOCK_DGRAM, sockaddr(V4, AF_IMPLINK), icmp
        ),
        "unix": result(connect_unix, unix_socket),
        "netsrc control": result(connect_control, "com.apple.netsrc"),
        "statistics control": result(
            connect_control, "com.apple.network.statistics"
        ),
    }


name, *arguments = sys.argv[1:]
if name == "reach":
    print(json.dumps(reach(*arguments)))
else:
    call = {"upload": upload, "serve": serve}[name]
    print(json.dumps({name: result(call, *arguments)}))
