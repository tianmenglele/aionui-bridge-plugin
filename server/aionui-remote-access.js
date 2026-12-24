'use strict';
/**
 * 5 层内核隔离 AionUi 手机 5G 安全远程访问模块（可通用分发，零硬编码个人配置）。
 *
 * 架构要点：
 * 1) 独立网络命名空间 aion_ns + /dev/net/tun + AF_PACKET cBPF + SOCK_RAW 桥接（不依赖 veth / xt_nat 内核模块）。
 * 2) 宿主机 INPUT 顶部双 DROP（目标 HTTPS 端口 + 80 ACME），宿主 ss 不监听、ufw 不落日志。
 * 3) Caddy 在 netns 内以低权限用户 aionproxy 运行（protocols h1 h2 + Alt-Svc "clear" + log output discard + mTLS 双向校验）。
 * 4) 专用受限账号 aiontunnel（ForceCommand /bin/false、禁止 TTY/TCP 转发、仅允许 StreamLocal Unix Socket 反向转发）。
 * 5) 私有 PKI 仅存 /root/aion-pki-private（0700），客户端 .p12 证书落盘在本机 $TAKT_HOME/aionui-remote/。
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync, execFile } = require('node:child_process');
const hostBridge = require('./host-bridge');

const DEFAULT_PORT = 24443;
const DEFAULT_LOCAL_PORT = 25808;
const DEFAULT_TUNNEL_USER = 'aiontunnel';
const DEFAULT_SOCK_PATH = '/run/aion-tunnel/aionui.sock';
const EXTERNAL_TASK_NAME = 'AionUi-Remote-Tunnel';

let _tunnelChild = null;
let _tunnelWanted = false;
let _tunnelRestartTimer = null;
let _tunnelBackoffMs = 5000;
let _tunnelLastError = '';
let _lastProbe = null;
let _externalTaskCache = { at: 0, value: null };
let _externalTaskInflight = null;

function getRemoteDataDir(cfgMod) {
  const cfg = cfgMod || hostBridge.getVpsContext().cfg;
  const base = (cfg && typeof cfg.resolveDataHome === 'function') ? cfg.resolveDataHome() : (cfg && cfg.TAKT_HOME ? cfg.TAKT_HOME : hostBridge.resolveDataHome());
  return path.join(base, 'aionui-remote');
}

function reservedPort(p) {
  return p === 22 || p === 80 || p === 443 || (p >= 3100 && p <= 3115) || p === 18766 || p === 18770;
}

function normalizePort(raw) {
  const p = Number(raw);
  if (!Number.isInteger(p) || p < 1024 || p > 65535 || reservedPort(p)) return DEFAULT_PORT;
  return p;
}

function normalizeLocalPort(raw) {
  const p = Number(raw);
  if (!Number.isInteger(p) || p < 1024 || p > 65535) return DEFAULT_LOCAL_PORT;
  return p;
}

function normalizeDomain(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
  if (!s || s.length > 253) return '';
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(s)) {
    return s;
  }
  return '';
}

function normalizeTunnelUser(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (/^[a-z_][a-z0-9_-]{0,31}$/.test(s)) return s;
  return DEFAULT_TUNNEL_USER;
}

function normalizeKeyPath(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/[\r\n\0]/g, '').slice(0, 260);
  return s;
}

function normalizeAionUiRemoteAccess(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: src.enabled === true,
    port: normalizePort(src.port),
    localPort: normalizeLocalPort(src.localPort),
    domain: normalizeDomain(src.domain),
    tunnelUser: normalizeTunnelUser(src.tunnelUser),
    keyPath: normalizeKeyPath(src.keyPath),
    acked: src.acked === true,
  };
}

function ipv4ToUint32Hex(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) throw new Error('无效的 IPv4 地址: ' + ip);
  let val = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) throw new Error('无效的 IPv4 地址: ' + ip);
    const n = Number(part);
    if (n < 0 || n > 255) throw new Error('无效的 IPv4 地址: ' + ip);
    val = ((val << 8) | n) >>> 0;
  }
  return '0x' + val.toString(16).padStart(8, '0').toUpperCase();
}

function generateSslipDomain(vpsIp, randToken) {
  const ip = String(vpsIp || '').trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
    throw new Error('仅支持 IPv4 地址自动生成 sslip.io 域名，如需 IPv6 请手动填写域名');
  }
  ipv4ToUint32Hex(ip);
  let label = String(randToken || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!label) {
    // 生成 12 位随机小写字母数字前缀，避免可预测域名暴露
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = crypto.randomBytes(12);
    for (let i = 0; i < 12; i++) label += alphabet[bytes[i] % alphabet.length];
  }
  label = label.slice(0, 24);
  if (!/^[a-z0-9]/.test(label)) label = 'a' + label;
  return `${label}.${ip.replace(/\./g, '-')}.sslip.io`;
}

function buildTunBridgeScript({ wanIf = 'eth0', wanIp = '0.0.0.0', port = DEFAULT_PORT, nsName = 'aion_ns' } = {}) {
  const safeIf = String(wanIf || 'eth0').replace(/[^a-zA-Z0-9_.:-]/g, '') || 'eth0';
  const safeNs = String(nsName || 'aion_ns').replace(/[^a-zA-Z0-9_-]/g, '') || 'aion_ns';
  const p = normalizePort(port);
  const safeIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(String(wanIp || '').trim()) ? String(wanIp).trim() : '127.0.0.1';
  const ipHex = ipv4ToUint32Hex(safeIp);
  return `#!/usr/bin/env python3
import ctypes
import errno
import fcntl
import os
import selectors
import signal
import socket
import struct
import subprocess
import sys

TUNSETIFF = 0x400454CA
IFF_TUN = 0x0001
IFF_NO_PI = 0x1000
CLONE_NEWNET = 0x40000000
SO_ATTACH_FILTER = 26
ETH_P_IP = 0x0800
PACKET_HOST = 0

NS = "${safeNs}"
TUN_HOST = "tun-aion-host"
TUN_NS = "tun-aion-ns"
HOST_CIDR = "10.200.250.1/30"
NS_CIDR = "10.200.250.2/30"
HOST_IP = "10.200.250.1"
NS_IP = "10.200.250.2"
WAN_IP = "${safeIp}"
NS_IP_BYTES = socket.inet_aton(NS_IP)
WAN_IP_BYTES = socket.inet_aton(WAN_IP)
SUBNET = "10.200.250.0/30"
WAN_IF = "${safeIf}"
TARGET_PORTS = (80, ${p})

running = True


class SockFilter(ctypes.Structure):
    _fields_ = [
        ("code", ctypes.c_ushort),
        ("jt", ctypes.c_ubyte),
        ("jf", ctypes.c_ubyte),
        ("k", ctypes.c_uint32),
    ]


class SockFprog(ctypes.Structure):
    _fields_ = [
        ("len", ctypes.c_ushort),
        ("filter", ctypes.POINTER(SockFilter)),
    ]


def on_signal(signum, frame):
    global running
    running = False


def run(cmd):
    subprocess.run(cmd, check=True)


def open_tun(ifname):
    fd = os.open("/dev/net/tun", os.O_RDWR)
    ifr = struct.pack("16sH", ifname.encode("ascii"), IFF_TUN | IFF_NO_PI)
    fcntl.ioctl(fd, TUNSETIFF, ifr)
    return fd


def ensure_iptables(table, chain, insert_first, *args):
    base = ["iptables"] + (["-t", table] if table else [])
    chk = subprocess.run(base + ["-C", chain, *args], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if chk.returncode != 0:
        if insert_first:
            run(base + ["-I", chain, "1", *args])
        else:
            run(base + ["-A", chain, *args])


def setns(ns_fd):
    libc = ctypes.CDLL("libc.so.6", use_errno=True)
    ret = libc.setns(ns_fd, CLONE_NEWNET)
    if ret != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))


def ones_comp_checksum(data: bytes) -> int:
    if len(data) & 1:
        data = data + b"\\x00"
    s = 0
    for i in range(0, len(data), 2):
        s += (data[i] << 8) + data[i + 1]
    while s >> 16:
        s = (s & 0xFFFF) + (s >> 16)
    return (~s) & 0xFFFF


def rewrite_ipv4_tcp(pkt: bytearray, new_src: bytes = None, new_dst: bytes = None):
    if len(pkt) < 20 or (pkt[0] >> 4) != 4 or pkt[9] != 6:
        return None
    ihl = (pkt[0] & 0x0F) * 4
    tot_len = struct.unpack("!H", pkt[2:4])[0]
    if ihl < 20 or tot_len < ihl + 20 or len(pkt) < tot_len:
        return None
    if len(pkt) > tot_len:
        pkt = pkt[:tot_len]

    if new_src is not None:
        pkt[12:16] = new_src
    if new_dst is not None:
        pkt[16:20] = new_dst

    pkt[10:12] = b"\\x00\\x00"
    ip_csum = ones_comp_checksum(bytes(pkt[:ihl]))
    pkt[10:12] = struct.pack("!H", ip_csum)

    tcp_len = tot_len - ihl
    pkt[ihl + 16 : ihl + 18] = b"\\x00\\x00"
    pseudo = bytes(pkt[12:20]) + struct.pack("!BBH", 0, 6, tcp_len)
    tcp_csum = ones_comp_checksum(pseudo + bytes(pkt[ihl:tot_len]))
    pkt[ihl + 16 : ihl + 18] = struct.pack("!H", tcp_csum)
    return bytes(pkt)


def attach_bpf(sock):
    insns = [
        (0x30, 0, 0, 9),           # 0: ip proto
        (0x15, 0, 9, 6),           # 1: tcp
        (0x20, 0, 0, 16),          # 2: dst ip
        (0x15, 0, 7, ${ipHex}),    # 3: dst == WAN_IP
        (0x28, 0, 0, 6),           # 4: flags + frag offset
        (0x45, 5, 0, 0x1FFF),      # 5: drop fragmented
        (0xB1, 0, 0, 0),           # 6: ldx = ihl
        (0x48, 0, 0, 2),           # 7: tcp dport
        (0x15, 1, 0, ${p}),        # 8: TARGET_PORT
        (0x15, 0, 1, 80),          # 9: ACME HTTP-01
        (0x06, 0, 0, 0x00040000),  # 10: pass
        (0x06, 0, 0, 0),           # 11: drop
    ]
    arr = (SockFilter * len(insns))(*[SockFilter(*i) for i in insns])
    fprog = SockFprog(len(insns), arr)
    sock.setsockopt(socket.SOL_SOCKET, SO_ATTACH_FILTER, bytes(fprog))


def write_nonblock(fd, data: bytes):
    try:
        os.write(fd, data)
    except OSError as e:
        if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK, errno.ENOBUFS, errno.EINTR, errno.EINVAL):
            raise


def main():
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    ns_list = subprocess.check_output(["ip", "netns", "list"], text=True).splitlines()
    if not any(line.split()[0] == NS for line in ns_list if line.strip()):
        run(["ip", "netns", "add", NS])

    host_tun_fd = open_tun(TUN_HOST)
    run(["ip", "addr", "replace", HOST_CIDR, "dev", TUN_HOST])
    run(["ip", "link", "set", TUN_HOST, "mtu", "1420", "up"])

    ensure_iptables(None, "INPUT", True, "-i", WAN_IF, "-p", "tcp", "--dport", "${p}", "-j", "DROP")
    ensure_iptables(None, "INPUT", True, "-i", WAN_IF, "-p", "tcp", "--dport", "80", "-j", "DROP")
    ensure_iptables("nat", "POSTROUTING", False, "-s", SUBNET, "-o", WAN_IF, "-j", "MASQUERADE")

    pkt_sock = socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, socket.htons(ETH_P_IP))
    pkt_sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 * 1024 * 1024)
    attach_bpf(pkt_sock)
    pkt_sock.bind((WAN_IF, ETH_P_IP))
    pkt_sock.setblocking(False)

    raw_sock = socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_RAW)
    raw_sock.setsockopt(socket.IPPROTO_IP, socket.IP_HDRINCL, 1)
    raw_sock.setblocking(False)

    ns_fd = os.open(f"/var/run/netns/{NS}", os.O_RDONLY)
    try:
        setns(ns_fd)
    finally:
        os.close(ns_fd)

    ns_tun_fd = open_tun(TUN_NS)
    run(["ip", "link", "set", "lo", "up"])
    run(["ip", "addr", "replace", NS_CIDR, "dev", TUN_NS])
    run(["ip", "link", "set", TUN_NS, "mtu", "65535", "up"])
    run(["ip", "route", "replace", "default", "via", HOST_IP, "advmss", "1360"])

    os.set_blocking(host_tun_fd, False)
    os.set_blocking(ns_tun_fd, False)

    sel = selectors.DefaultSelector()
    sel.register(pkt_sock, selectors.EVENT_READ, data="pkt")
    sel.register(host_tun_fd, selectors.EVENT_READ, data="host_tun")
    sel.register(ns_tun_fd, selectors.EVENT_READ, data="ns_tun")

    try:
        while running:
            for key, _ in sel.select(timeout=1.0):
                tag = key.data
                if tag == "pkt":
                    while running:
                        try:
                            data, addr = pkt_sock.recvfrom(65535)
                        except BlockingIOError:
                            break
                        if addr[2] != PACKET_HOST:
                            continue
                        rewritten = rewrite_ipv4_tcp(bytearray(data), new_dst=NS_IP_BYTES)
                        if rewritten is not None:
                            write_nonblock(ns_tun_fd, rewritten)
                elif tag == "host_tun":
                    while running:
                        try:
                            pkt = os.read(host_tun_fd, 65535)
                        except BlockingIOError:
                            break
                        except OSError as e:
                            if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                                break
                            raise
                        if not pkt:
                            break
                        write_nonblock(ns_tun_fd, pkt)
                elif tag == "ns_tun":
                    while running:
                        try:
                            pkt = os.read(ns_tun_fd, 65535)
                        except BlockingIOError:
                            break
                        except OSError as e:
                            if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                                break
                            raise
                        if not pkt:
                            break
                        if len(pkt) >= 20 and (pkt[0] >> 4) == 4 and pkt[9] == 6 and pkt[12:16] == NS_IP_BYTES:
                            ihl = (pkt[0] & 0x0F) * 4
                            if len(pkt) >= ihl + 4:
                                sport = struct.unpack("!H", pkt[ihl : ihl + 2])[0]
                                if sport in TARGET_PORTS:
                                    rewritten = rewrite_ipv4_tcp(bytearray(pkt), new_src=WAN_IP_BYTES)
                                    if rewritten is not None:
                                        dst_ip = socket.inet_ntoa(rewritten[16:20])
                                        try:
                                            raw_sock.sendto(rewritten, (dst_ip, 0))
                                        except OSError as e:
                                            if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK, errno.ENOBUFS, errno.EINTR):
                                                pass
                                    continue
                        write_nonblock(host_tun_fd, pkt)
    finally:
        sel.close()
        raw_sock.close()
        pkt_sock.close()
        os.close(ns_tun_fd)
        os.close(host_tun_fd)

    return 0


if __name__ == "__main__":
    sys.exit(main())
`;
}

function buildFirewallGuardScript({ wanIf = 'eth0', port = DEFAULT_PORT } = {}) {
  const safeIf = String(wanIf || 'eth0').replace(/[^a-zA-Z0-9_.:-]/g, '') || 'eth0';
  const p = normalizePort(port);
  return `#!/usr/bin/env bash
set -euo pipefail

WAN_IF="${safeIf}"
SUBNET="10.200.250.0/30"

ensure_top_drop() {
  local port="$1"
  local rules
  rules="$(iptables -S INPUT)"
  local drop_line
  drop_line="-A INPUT -i \${WAN_IF} -p tcp -m tcp --dport \${port} -j DROP"
  local idx_drop idx_log
  idx_drop="$(printf '%s\\n' "$rules" | awk -v pat="$drop_line" '$0 == pat { print NR; exit }')"
  idx_log="$(printf '%s\\n' "$rules" | awk '$0 ~ /^-A INPUT -j ufw-before-logging-input/ { print NR; exit }')"

  if [[ -n "$idx_drop" ]] && { [[ -z "$idx_log" ]] || (( idx_drop < idx_log )); }; then
    return 0
  fi

  while iptables -D INPUT -i "$WAN_IF" -p tcp --dport "$port" -j DROP 2>/dev/null; do
    :
  done
  iptables -I INPUT 1 -i "$WAN_IF" -p tcp --dport "$port" -j DROP
}

ensure_top_drop ${p}
ensure_top_drop 80

if ! iptables -t nat -C POSTROUTING -s "$SUBNET" -o "$WAN_IF" -j MASQUERADE 2>/dev/null; then
  iptables -t nat -A POSTROUTING -s "$SUBNET" -o "$WAN_IF" -j MASQUERADE
fi
`;
}

function buildCaddyfile({ domain, port = DEFAULT_PORT, localPort = DEFAULT_LOCAL_PORT, sockPath = DEFAULT_SOCK_PATH } = {}) {
  const dom = normalizeDomain(domain);
  if (!dom) throw new Error('无效的 HTTPS 域名');
  const p = normalizePort(port);
  const lp = normalizeLocalPort(localPort);
  const sock = String(sockPath || DEFAULT_SOCK_PATH).trim() || DEFAULT_SOCK_PATH;
  return `{
	https_port ${p}
	servers {
		protocols h1 h2
	}
	log {
		output discard
	}
}

https://${dom}:${p} {
	log {
		output discard
	}
	tls {
		client_auth {
			mode require_and_verify
			trusted_ca_cert_file /etc/aion-caddy/pki/client-ca.crt
		}
	}
	header {
		Alt-Svc "clear"
	}
	reverse_proxy unix/${sock} {
		header_up Host localhost:${lp}
		header_up -X-Forwarded-For
		header_up -X-Real-IP
		header_up -Forwarded
	}
}
`;
}

function buildVpsDeployScript({
  domain,
  port = DEFAULT_PORT,
  localPort = DEFAULT_LOCAL_PORT,
  tunnelUser = DEFAULT_TUNNEL_USER,
  tunnelPubKey,
  rotateCert = false,
} = {}) {
  const dom = normalizeDomain(domain);
  if (!dom) throw new Error('无效的 HTTPS 域名');
  const p = normalizePort(port);
  const lp = normalizeLocalPort(localPort);
  const tUser = normalizeTunnelUser(tunnelUser);
  const pub = String(tunnelPubKey || '').trim().replace(/[\r\n]/g, ' ');
  if (!pub) throw new Error('缺少隧道公钥');

  // 占位符由远端检测到的 WAN_IF / WAN_IP 实时替换，确保兼容任意用户的 eth0 / ens3 / enp1s0
  const tunBridgeTplB64 = Buffer.from(
    buildTunBridgeScript({ wanIf: '__WAN_IF__', wanIp: '127.0.0.1', port: p }),
    'utf8'
  ).toString('base64');
  const fwGuardTplB64 = Buffer.from(
    buildFirewallGuardScript({ wanIf: '__WAN_IF__', port: p }),
    'utf8'
  ).toString('base64');
  const caddyfileB64 = Buffer.from(
    buildCaddyfile({ domain: dom, port: p, localPort: lp }),
    'utf8'
  ).toString('base64');
  const pubB64 = Buffer.from(pub + '\n', 'utf8').toString('base64');

  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'SUDO=""',
    'if [ "$(id -u)" != "0" ]; then',
    '  if sudo -n true 2>/dev/null; then SUDO="sudo"; else echo "AION_ERR=NO_SUDO"; exit 0; fi',
    'fi',
    'for cmd in python3 openssl ip iptables systemctl curl; do',
    '  command -v "$cmd" >/dev/null 2>&1 || { echo "AION_ERR=MISSING_$cmd"; exit 0; }',
    'done',
    'WAN_IF="$(ip -4 route get 1.1.1.1 2>/dev/null | awk \'{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}\')"',
    'if [ -z "$WAN_IF" ]; then WAN_IF="$(ip -4 route show default 2>/dev/null | awk \'{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}\')"; fi',
    'WAN_IP="$(ip -4 -o addr show dev "$WAN_IF" 2>/dev/null | awk \'{print $4}\' | cut -d/ -f1 | head -n1)"',
    '[ -n "$WAN_IF" ] && [ -n "$WAN_IP" ] || { echo "AION_ERR=NO_WAN_IF"; exit 0; }',
    'if ! command -v caddy >/dev/null 2>&1 && [ ! -x /usr/local/bin/caddy ]; then',
    '  ARCH="$(uname -m)"',
    '  case "$ARCH" in',
    '    x86_64|amd64) CADDY_ARCH="amd64" ;;',
    '    aarch64|arm64) CADDY_ARCH="arm64" ;;',
    '    *) echo "AION_ERR=ARCH_UNSUPPORTED"; exit 0 ;;',
    '  esac',
    '  CADDY_VER="2.8.4"',
    '  TMP_TGZ="$(mktemp)"',
    '  curl -fsSL "https://github.com/caddyserver/caddy/releases/download/v${CADDY_VER}/caddy_${CADDY_VER}_linux_${CADDY_ARCH}.tar.gz" -o "$TMP_TGZ" || { rm -f "$TMP_TGZ"; echo "AION_ERR=CADDY_DOWNLOAD"; exit 0; }',
    '  $SUDO tar -xzf "$TMP_TGZ" -C /usr/local/bin caddy && $SUDO chmod 755 /usr/local/bin/caddy',
    '  rm -f "$TMP_TGZ"',
    'fi',
    'CADDY_BIN="$(command -v caddy 2>/dev/null || echo /usr/local/bin/caddy)"',
    `$SUDO id -u ${tUser} >/dev/null 2>&1 || $SUDO useradd -m -s /usr/sbin/nologin ${tUser}`,
    '$SUDO id -u aionproxy >/dev/null 2>&1 || $SUDO useradd -r -s /usr/sbin/nologin -M aionproxy',
    `$SUDO usermod -a -G ${tUser} aionproxy 2>/dev/null || true`,
    `$SUDO bash -c "printf 'd /run/aion-tunnel 0750 ${tUser} aionproxy -\\n' > /etc/tmpfiles.d/aion-tunnel.conf"`,
    '$SUDO systemd-tmpfiles --create /etc/tmpfiles.d/aion-tunnel.conf',
    `$SUDO mkdir -p /home/${tUser}/.ssh && $SUDO chmod 700 /home/${tUser}/.ssh`,
    `PUB_RAW="$(printf '%s' '${pubB64}' | base64 -d)"`,
    `AUTH_LINE="restrict,port-forwarding \${PUB_RAW}"`,
    `$SUDO bash -c "touch /home/${tUser}/.ssh/authorized_keys && grep -Fqx \\"$AUTH_LINE\\" /home/${tUser}/.ssh/authorized_keys || printf '%s\\n' \\"$AUTH_LINE\\" >> /home/${tUser}/.ssh/authorized_keys"`,
    `$SUDO chown -R ${tUser}:${tUser} /home/${tUser}/.ssh && $SUDO chmod 600 /home/${tUser}/.ssh/authorized_keys`,
    '$SUDO mkdir -p /etc/ssh/sshd_config.d',
    `$SUDO tee /etc/ssh/sshd_config.d/zz-99-aion-tunnel.conf >/dev/null <<'EOF'`,
    `Match User ${tUser}`,
    '    AllowTcpForwarding no',
    '    AllowStreamLocalForwarding remote',
    '    StreamLocalBindUnlink yes',
    '    StreamLocalBindMask 0117',
    '    PermitTTY no',
    '    X11Forwarding no',
    '    AllowAgentForwarding no',
    '    ForceCommand /bin/false',
    'EOF',
    '$SUDO sshd -t || { echo "AION_ERR=SSHD_CONFIG"; exit 0; }',
    '$SUDO systemctl reload ssh 2>/dev/null || $SUDO systemctl reload sshd 2>/dev/null || true',
    '$SUDO mkdir -p /etc/netns/aion_ns /etc/aion-caddy/pki /root/aion-pki-private',
    '$SUDO chmod 700 /root/aion-pki-private',
    '$SUDO chown root:aionproxy /etc/aion-caddy /etc/aion-caddy/pki && $SUDO chmod 750 /etc/aion-caddy /etc/aion-caddy/pki',
    '$SUDO tee /etc/netns/aion_ns/resolv.conf >/dev/null <<\'EOF\'',
    'nameserver 1.1.1.1',
    'nameserver 8.8.8.8',
    'EOF',
    `printf '%s' '${tunBridgeTplB64}' | base64 -d | python3 -c "import sys,socket,struct; s=sys.stdin.read(); s=s.replace('__WAN_IF__',sys.argv[1]).replace('127.0.0.1',sys.argv[2]).replace('0x7F000001', '0x%08X' % struct.unpack('!I', socket.inet_aton(sys.argv[2]))[0]); sys.stdout.write(s)" "$WAN_IF" "$WAN_IP" | $SUDO tee /usr/local/sbin/aion-tun-bridge.py >/dev/null`,
    '$SUDO chmod 755 /usr/local/sbin/aion-tun-bridge.py',
    `printf '%s' '${fwGuardTplB64}' | base64 -d | sed "s/__WAN_IF__/\${WAN_IF}/g" | $SUDO tee /usr/local/sbin/aion-ensure-firewall.sh >/dev/null`,
    '$SUDO chmod 755 /usr/local/sbin/aion-ensure-firewall.sh',
    `printf '%s' '${caddyfileB64}' | base64 -d | $SUDO tee /etc/aion-caddy/Caddyfile >/dev/null`,
    '$SUDO chown root:aionproxy /etc/aion-caddy/Caddyfile && $SUDO chmod 640 /etc/aion-caddy/Caddyfile',
    `ROTATE_CERT=${rotateCert ? 1 : 0}`,
    'if [ "$ROTATE_CERT" = "1" ] || ! $SUDO test -s /etc/aion-caddy/pki/client-ca.crt || ! $SUDO test -s /root/aion-pki-private/client-ca.key; then',
    '  PASS_P12="$(openssl rand -base64 18 | tr -dc "A-Za-z0-9" | head -c 16)"',
    '  $SUDO bash -c "',
    '    set -e',
    '    umask 077',
    '    cd /root/aion-pki-private',
    '    openssl genrsa -out client-ca.key 4096 2>/dev/null',
    '    openssl req -x509 -new -nodes -key client-ca.key -sha256 -days 1825 -subj \\"/CN=AionUi-Client-CA\\" -out /etc/aion-caddy/pki/client-ca.crt 2>/dev/null',
    '    chown root:aionproxy /etc/aion-caddy/pki/client-ca.crt && chmod 640 /etc/aion-caddy/pki/client-ca.crt',
    '    openssl genrsa -out client-phone.key 2048 2>/dev/null',
    '    openssl req -new -key client-phone.key -subj \\"/CN=aion-mobile-client\\" -out client-phone.csr 2>/dev/null',
    '    printf \\"extendedKeyUsage = clientAuth\\nkeyUsage = digitalSignature\\n\\" > client-ext.cnf',
    '    openssl x509 -req -in client-phone.csr -CA /etc/aion-caddy/pki/client-ca.crt -CAkey client-ca.key -CAcreateserial -out client-phone.crt -days 1095 -sha256 -extfile client-ext.cnf 2>/dev/null',
    '    openssl pkcs12 -export -out aion-client-modern.p12 -inkey client-phone.key -in client-phone.crt -certfile /etc/aion-caddy/pki/client-ca.crt -name \\"AionUi Mobile Access\\" -passout pass:\\"$PASS_P12\\" 2>/dev/null',
    '    if openssl pkcs12 -help 2>&1 | grep -q -- -legacy; then',
    '      openssl pkcs12 -export -legacy -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1 -out aion-client-legacy.p12 -inkey client-phone.key -in client-phone.crt -certfile /etc/aion-caddy/pki/client-ca.crt -name \\"AionUi Mobile Access Legacy\\" -passout pass:\\"$PASS_P12\\" 2>/dev/null',
    '    else',
    '      cp aion-client-modern.p12 aion-client-legacy.p12',
    '    fi',
    '  "',
    '  P12_MOD_B64="$($SUDO base64 -w0 /root/aion-pki-private/aion-client-modern.p12)"',
    '  P12_LEG_B64="$($SUDO base64 -w0 /root/aion-pki-private/aion-client-legacy.p12)"',
    '  CERT_FP="$($SUDO openssl x509 -in /root/aion-pki-private/client-phone.crt -noout -fingerprint -sha256 | cut -d= -f2)"',
    '  echo "AION_CERT_ISSUED=1"',
    '  echo "AION_P12_PASS=${PASS_P12}"',
    '  echo "AION_P12_MODERN_B64=${P12_MOD_B64}"',
    '  echo "AION_P12_LEGACY_B64=${P12_LEG_B64}"',
    '  echo "AION_CERT_FP=${CERT_FP}"',
    'fi',
    '$SUDO tee /etc/systemd/system/aion-netns.service >/dev/null <<\'EOF\'',
    '[Unit]',
    'Description=Isolated network namespace TUN bridge for AionUi remote proxy',
    'After=network-online.target ufw.service',
    'Wants=network-online.target',
    '[Service]',
    'Type=simple',
    'ExecStart=/usr/bin/python3 /usr/local/sbin/aion-tun-bridge.py',
    'ExecStartPost=/bin/bash -c \'for i in $(seq 1 30); do ip netns exec aion_ns ip link show tun-aion-ns >/dev/null 2>&1 && exit 0; sleep 0.2; done; exit 1\'',
    'Restart=always',
    'RestartSec=2',
    '[Install]',
    'WantedBy=multi-user.target',
    'EOF',
    '$SUDO tee /etc/systemd/system/aion-caddy.service >/dev/null <<\'EOF\'',
    '[Unit]',
    'Description=Isolated Caddy mTLS reverse proxy for AionUi',
    'After=aion-netns.service network-online.target',
    'Requires=aion-netns.service',
    'BindsTo=aion-netns.service',
    '[Service]',
    'Type=simple',
    'NetworkNamespacePath=/var/run/netns/aion_ns',
    'BindReadOnlyPaths=/etc/netns/aion_ns/resolv.conf:/etc/resolv.conf',
    'User=aionproxy',
    'Group=aionproxy',
    'AmbientCapabilities=CAP_NET_BIND_SERVICE',
    'CapabilityBoundingSet=CAP_NET_BIND_SERVICE',
    'NoNewPrivileges=true',
    `ExecStart=\${CADDY_BIN} run --config /etc/aion-caddy/Caddyfile --adapter caddyfile`,
    'Restart=always',
    'RestartSec=5',
    '[Install]',
    'WantedBy=multi-user.target',
    'EOF',
    '$SUDO tee /etc/systemd/system/aion-firewall-guard.service >/dev/null <<\'EOF\'',
    '[Unit]',
    'Description=Ensure isolated firewall rules for AionUi netns bridge',
    'After=network-online.target aion-netns.service',
    '[Service]',
    'Type=oneshot',
    'ExecStart=/usr/local/sbin/aion-ensure-firewall.sh',
    'EOF',
    '$SUDO tee /etc/systemd/system/aion-firewall-guard.timer >/dev/null <<\'EOF\'',
    '[Unit]',
    'Description=Periodic firewall guard for AionUi isolated tunnel',
    '[Timer]',
    'OnBootSec=15s',
    'OnUnitActiveSec=60s',
    'AccuracySec=15s',
    '[Install]',
    'WantedBy=timers.target',
    'EOF',
    '$SUDO systemctl daemon-reload',
    '$SUDO systemctl enable --now aion-netns.service aion-caddy.service aion-firewall-guard.timer',
    '$SUDO systemctl restart aion-netns.service aion-caddy.service',
    '$SUDO /usr/local/sbin/aion-ensure-firewall.sh',
    'sleep 1',
    '$SUDO systemctl is-active --quiet aion-netns.service || { echo "AION_ERR=NETNS_DOWN"; exit 0; }',
    '$SUDO systemctl is-active --quiet aion-caddy.service || { echo "AION_ERR=CADDY_DOWN"; exit 0; }',
    `echo "AION_DOMAIN=${dom}"`,
    `echo "AION_PORT=${p}"`,
    'echo "AION_WAN_IP=${WAN_IP}"',
    'echo "AION_OK=1"',
  ].join('\n') + '\n';
}

function resolveConn(vpsWizard) {
  const wiz = vpsWizard || hostBridge.getVpsContext().vpsWizard;
  if (!wiz) throw new Error('vps_host_required');
  const st = (wiz && wiz.loadState && wiz.loadState()) || {};
  const conn = st.connection || {};
  if (!conn.host || !conn.user) throw new Error('尚未配置 VPS 连接，请先完成配置向导');
  return { conn, state: st };
}

function findSshKeygenBin() {
  if (process.platform !== 'win32') return 'ssh-keygen';
  const sysDir = process.env.SystemRoot || 'C:\\Windows';
  const cand = path.join(sysDir, 'System32', 'OpenSSH', 'ssh-keygen.exe');
  if (fs.existsSync(cand)) return cand;
  return 'ssh-keygen';
}

function ensureLocalTunnelKey(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const keyPath = path.join(dataDir, 'id_ed25519_aion_tunnel');
  const pubPath = keyPath + '.pub';
  if (!fs.existsSync(keyPath) || !fs.existsSync(pubPath)) {
    try { if (fs.existsSync(keyPath)) fs.unlinkSync(keyPath); } catch { /* ignore */ }
    try { if (fs.existsSync(pubPath)) fs.unlinkSync(pubPath); } catch { /* ignore */ }
    const bin = findSshKeygenBin();
    const r = spawnSync(bin, ['-t', 'ed25519', '-N', '', '-C', 'claudebridge-aion-tunnel', '-f', keyPath], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    if (r.status !== 0 || !fs.existsSync(pubPath)) {
      throw new Error('生成专用隧道密钥失败：' + String(r.stderr || r.stdout || r.error?.message || '').trim().slice(0, 200));
    }
    if (process.platform !== 'win32') {
      try { fs.chmodSync(keyPath, 0o600); } catch { /* ignore */ }
    }
  }
  const pubKey = fs.readFileSync(pubPath, 'utf8').trim();
  return { keyPath, pubPath, pubKey };
}

function readCertMeta(dataDir) {
  const metaPath = path.join(dataDir, 'cert-meta.json');
  try {
    if (fs.existsSync(metaPath)) {
      const obj = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (obj && typeof obj === 'object') return obj;
    }
  } catch { /* ignore */ }
  return {};
}

function writeCertMeta(dataDir, meta) {
  fs.mkdirSync(dataDir, { recursive: true });
  const metaPath = path.join(dataDir, 'cert-meta.json');
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
}

function parseExternalTaskOutput(stdout, rStatus) {
  let exists = false;
  let running = false;
  let state = 'missing';
  const out = String(stdout || '');
  const m = out.match(/STATE=([A-Za-z]+)/);
  const rawState = m ? m[1].trim().toLowerCase() : 'missing';
  if (rStatus === 0 && rawState !== 'missing') {
    exists = true;
    state = rawState;
    running = rawState === 'running';
  }
  return { supported: true, exists, running, state, taskName: EXTERNAL_TASK_NAME };
}

function refreshExternalTaskStatusAsync(force = false) {
  if (process.platform !== 'win32') {
    return Promise.resolve({ supported: false, exists: false, running: false, state: 'unsupported', taskName: EXTERNAL_TASK_NAME });
  }
  const now = Date.now();
  if (!force && _externalTaskCache.value && (now - _externalTaskCache.at) < 15000) {
    return Promise.resolve(_externalTaskCache.value);
  }
  if (!force && _externalTaskInflight) return _externalTaskInflight;
  const startedAt = now;
  const cmd = `$t = Get-ScheduledTask -TaskName '${EXTERNAL_TASK_NAME}' -ErrorAction SilentlyContinue; if ($t) { Write-Output ('STATE=' + $t.State) } else { Write-Output 'STATE=MISSING' }`;
  const p = new Promise((resolve) => {
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      }, (err, stdout) => {
        const val = err
          ? { supported: true, exists: false, running: false, state: 'error', taskName: EXTERNAL_TASK_NAME }
          : parseExternalTaskOutput(stdout, 0);
        if (force || startedAt >= _externalTaskCache.at) {
          _externalTaskCache = { at: Date.now(), value: val };
        }
        if (!force && _externalTaskInflight === p) _externalTaskInflight = null;
        resolve(val);
      });
    } catch {
      const fallback = _externalTaskCache.value || { supported: true, exists: false, running: false, state: 'error', taskName: EXTERNAL_TASK_NAME };
      if (!_externalTaskCache.value) {
        _externalTaskCache = { at: Date.now(), value: fallback };
      }
      if (!force && _externalTaskInflight === p) _externalTaskInflight = null;
      resolve(fallback);
    }
  });
  if (!force) _externalTaskInflight = p;
  return p;
}

function getExternalTaskStatus(opts = false) {
  const forceRefresh = typeof opts === 'boolean' ? opts : Boolean(opts && opts.forceRefresh);
  const nonBlocking = typeof opts === 'object' && opts !== null && Boolean(opts.nonBlocking);
  if (process.platform !== 'win32') {
    return { supported: false, exists: false, running: false, state: 'unsupported', taskName: EXTERNAL_TASK_NAME };
  }
  const now = Date.now();
  if (!forceRefresh && _externalTaskCache.value) {
    if ((now - _externalTaskCache.at) >= 15000) {
      refreshExternalTaskStatusAsync().catch(() => {});
    }
    return _externalTaskCache.value;
  }
  if (!forceRefresh && nonBlocking) {
    refreshExternalTaskStatusAsync().catch(() => {});
    return { supported: true, exists: false, running: false, state: 'refreshing', refreshing: true, taskName: EXTERNAL_TASK_NAME };
  }
  let val;
  try {
    const cmd = `$t = Get-ScheduledTask -TaskName '${EXTERNAL_TASK_NAME}' -ErrorAction SilentlyContinue; if ($t) { Write-Output ('STATE=' + $t.State) } else { Write-Output 'STATE=MISSING' }`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    val = parseExternalTaskOutput(r && r.stdout, r ? r.status : 1);
  } catch {
    val = { supported: true, exists: false, running: false, state: 'error', taskName: EXTERNAL_TASK_NAME };
  }
  _externalTaskCache = { at: now, value: val };
  return val;
}

function parseCaddyfileDomainPort(text) {
  const src = String(text || '');
  const m = src.match(/https:\/\/([a-z0-9.-]+):(\d{2,5})\s*\{/i);
  if (!m) return { domain: '', port: 0 };
  return {
    domain: normalizeDomain(m[1]),
    port: normalizePort(Number(m[2])),
  };
}

async function probeRemoteStatus(ctx = {}) {
  const vpsCtx = hostBridge.getVpsContext(ctx);
  const sshExec = vpsCtx.sshExec;
  if (!sshExec) return { ok: false, error: 'vps_host_required' };
  const { conn } = resolveConn(vpsCtx.vpsWizard);
  const sh = [
    'set +e',
    'S_NETNS=$(systemctl is-active aion-netns.service 2>/dev/null || echo inactive)',
    'S_CADDY=$(systemctl is-active aion-caddy.service 2>/dev/null || echo inactive)',
    'S_TIMER=$(systemctl is-active aion-firewall-guard.timer 2>/dev/null || echo inactive)',
    'CADDY_TXT=""',
    'if [ -r /etc/aion-caddy/Caddyfile ]; then CADDY_TXT="$(cat /etc/aion-caddy/Caddyfile 2>/dev/null)"; elif sudo -n test -r /etc/aion-caddy/Caddyfile 2>/dev/null; then CADDY_TXT="$(sudo -n cat /etc/aion-caddy/Caddyfile 2>/dev/null)"; fi',
    'CADDY_B64="$(printf "%s" "$CADDY_TXT" | base64 -w0 2>/dev/null || true)"',
    'SOCK_OK=0',
    'if sudo -n test -S /run/aion-tunnel/aionui.sock 2>/dev/null || test -S /run/aion-tunnel/aionui.sock 2>/dev/null; then SOCK_OK=1; fi',
    'echo "AION_SVC netns=$S_NETNS caddy=$S_CADDY timer=$S_TIMER sock=$SOCK_OK"',
    'echo "AION_CADDY_B64=$CADDY_B64"',
  ].join('\n');
  const res = await sshExec.execCommand(conn, sh, { timeoutMs: 15000 });
  const out = String(res.stdout || '');
  const mSvc = out.match(/AION_SVC\s+netns=(\S+)\s+caddy=(\S+)\s+timer=(\S+)\s+sock=(\d+)/);
  const mCaddy = out.match(/AION_CADDY_B64=([A-Za-z0-9+/=]*)/);
  let caddyText = '';
  if (mCaddy && mCaddy[1]) {
    try { caddyText = Buffer.from(mCaddy[1], 'base64').toString('utf8'); } catch { /* ignore */ }
  }
  const parsed = parseCaddyfileDomainPort(caddyText);
  const netns = mSvc ? mSvc[1] : 'unknown';
  const caddy = mSvc ? mSvc[2] : 'unknown';
  const timer = mSvc ? mSvc[3] : 'unknown';
  const sockUp = !!(mSvc && mSvc[4] === '1');
  const deployed = netns === 'active' && caddy === 'active' && !!parsed.domain;
  _lastProbe = {
    at: new Date().toISOString(),
    deployed,
    services: { netns, caddy, timer },
    sockUp,
    domain: parsed.domain,
    port: parsed.port || DEFAULT_PORT,
  };
  return { ok: true, ..._lastProbe };
}

function killTunnelChild() {
  if (_tunnelRestartTimer) {
    clearTimeout(_tunnelRestartTimer);
    _tunnelRestartTimer = null;
  }
  const c = _tunnelChild;
  _tunnelChild = null;
  if (c) {
    try { c.kill(); } catch { /* ignore */ }
  }
}

function stopTunnel() {
  _tunnelWanted = false;
  killTunnelChild();
  return { ok: true, tunnelAlive: false };
}

async function spawnReverseSockTunnel(conn, remoteCfg, ctx = {}) {
  const platform = hostBridge.getVpsContext(ctx).platform;
  const ssh = (platform && typeof platform.findSsh === 'function' && platform.findSsh()) || 'ssh';
  const tUser = normalizeTunnelUser(remoteCfg.tunnelUser);
  const lp = normalizeLocalPort(remoteCfg.localPort);
  const port = Number(conn.port) || 22;
  const keyPath = remoteCfg.keyPath;
  if (!keyPath || !fs.existsSync(keyPath)) {
    throw new Error('缺少 AionUi 专用隧道私钥：' + (keyPath || '未生成'));
  }
  const args = [
    '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=20',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'IdentitiesOnly=yes',
    '-i', keyPath,
    '-p', String(port),
    '-R', `${DEFAULT_SOCK_PATH}:127.0.0.1:${lp}`,
    `${tUser}@${conn.host}`,
  ];
  const child = spawn(ssh, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let errBuf = '';
  if (child.stderr) {
    child.stderr.on('data', (d) => { errBuf = (errBuf + d.toString()).slice(-400); });
  }
  child.on('error', (e) => {
    _tunnelLastError = String(e && e.message ? e.message : e);
  });
  child.on('exit', (code) => {
    if (_tunnelChild !== child) return;
    _tunnelChild = null;
    _tunnelLastError = `AionUi 反向隧道退出 (code=${code})${errBuf ? '：' + errBuf.trim().slice(-200) : ''}`;
    if (!_tunnelWanted) return;
    _tunnelRestartTimer = setTimeout(() => {
      _tunnelRestartTimer = null;
      if (_tunnelWanted && !_tunnelChild) {
        refreshExternalTaskStatusAsync(true).then((ext) => {
          if (ext && ext.running) return;
          if (!_tunnelWanted || _tunnelChild) return;
          spawnReverseSockTunnel(conn, remoteCfg, ctx).catch((e) => {
            _tunnelLastError = String(e && e.message ? e.message : e);
          });
        }).catch(() => {});
      }
    }, _tunnelBackoffMs);
    if (_tunnelRestartTimer.unref) _tunnelRestartTimer.unref();
    _tunnelBackoffMs = Math.min(_tunnelBackoffMs * 2, 60000);
  });
  _tunnelChild = child;
  const stableTimer = setTimeout(() => {
    if (_tunnelChild === child) _tunnelBackoffMs = 5000;
  }, 30000);
  if (stableTimer.unref) stableTimer.unref();
  return child;
}

async function startTunnel(ctx = {}) {
  const vpsCtx = hostBridge.getVpsContext(ctx);
  const uiPrefs = vpsCtx.uiPrefs;
  const cfgMod = vpsCtx.cfg;
  const { conn } = resolveConn(vpsCtx.vpsWizard);
  const ext = await refreshExternalTaskStatusAsync(true);
  if (ext.running) {
    _tunnelLastError = '';
    return { ok: true, externalManaged: true, taskName: ext.taskName };
  }
  const pref = normalizeAionUiRemoteAccess(uiPrefs.load().aionuiRemoteAccess || {});
  if (!pref.keyPath) {
    pref.keyPath = path.join(getRemoteDataDir(cfgMod), 'id_ed25519_aion_tunnel');
  }
  killTunnelChild();
  _tunnelWanted = true;
  _tunnelLastError = '';
  _tunnelBackoffMs = 5000;
  const child = await spawnReverseSockTunnel(conn, pref, ctx);
  return { ok: true, pid: child.pid || null };
}

async function setupRemote(ctx = {}, opts = {}) {
  const vpsCtx = hostBridge.getVpsContext(ctx);
  const uiPrefs = vpsCtx.uiPrefs;
  const sshExec = vpsCtx.sshExec;
  const cfgMod = vpsCtx.cfg;
  if (!sshExec || !vpsCtx.vpsWizard) return { ok: false, error: 'vps_host_required' };
  const { conn } = resolveConn(vpsCtx.vpsWizard);

  const curPref = normalizeAionUiRemoteAccess(uiPrefs.load().aionuiRemoteAccess || {});
  const wantPort = opts.port != null && opts.port !== '' ? normalizePort(opts.port) : curPref.port;
  const wantLocalPort = opts.localPort != null && opts.localPort !== '' ? normalizeLocalPort(opts.localPort) : curPref.localPort;
  const tUser = normalizeTunnelUser(opts.tunnelUser || curPref.tunnelUser);

  // 若远端已完整部署且不是强制重部署/轮换证书，优先平滑接管而不动已有配置
  let probe = null;
  try {
    probe = await probeRemoteStatus(ctx);
  } catch { probe = null; }

  if ((opts.syncOnly || (probe && probe.deployed && !opts.forceRedeploy && !opts.rotateCert))) {
    if (probe && probe.deployed) {
      uiPrefs.save({
        aionuiRemoteAccess: {
          enabled: true,
          port: probe.port || wantPort,
          localPort: wantLocalPort,
          domain: probe.domain,
          tunnelUser: tUser,
          keyPath: curPref.keyPath,
          acked: true,
        },
      });
      const ext = await refreshExternalTaskStatusAsync(true);
      if (!ext.running && curPref.keyPath && fs.existsSync(curPref.keyPath) && !_tunnelChild) {
        try { await startTunnel(ctx); } catch { /* best effort */ }
      }
      return {
        ...getStatus(ctx),
        syncedExisting: true,
        note: '已检测并同步现有 VPS 5 层隔离远程访问配置，未改动现有证书与防火墙。',
      };
    }
    if (opts.syncOnly) {
      return { ...getStatus(ctx), syncedExisting: false, note: 'VPS 尚未部署隔离远程代理，可点「一键部署到 VPS」。' };
    }
  }

  const dataDir = getRemoteDataDir(cfgMod);
  const { keyPath, pubKey } = ensureLocalTunnelKey(dataDir);
  const domain = normalizeDomain(opts.domain)
    || curPref.domain
    || (probe && probe.domain)
    || generateSslipDomain(conn.host);

  const script = buildVpsDeployScript({
    domain,
    port: wantPort,
    localPort: wantLocalPort,
    tunnelUser: tUser,
    tunnelPubKey: pubKey,
    rotateCert: !!opts.rotateCert,
  });
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  const res = await sshExec.execCommand(conn, `printf '%s' '${b64}' | base64 -d | bash`, { timeoutMs: 180000 });
  const out = String(res.stdout || '');

  const errMatch = out.match(/AION_ERR=(\S+)/);
  if (errMatch) {
    const code = errMatch[1];
    const hintMap = {
      NO_SUDO: '当前 VPS SSH 账号没有免密 sudo 权限，无法创建 aion_ns 与 Caddy 隔离服务（需配置 sudo NOPASSWD 或使用 root）。',
      NO_WAN_IF: '未能自动识别 VPS 公网网卡/IP。',
      CADDY_DOWNLOAD: 'VPS 下载 Caddy 失败，请检查 VPS 出网连通性。',
      SSHD_CONFIG: 'sshd 配置校验未通过（/etc/ssh/sshd_config.d/zz-99-aion-tunnel.conf）。',
      NETNS_DOWN: 'aion-netns.service 启动失败，请检查 /usr/local/sbin/aion-tun-bridge.py 日志。',
      CADDY_DOWN: 'aion-caddy.service 启动失败，可能目标端口被占用或域名解析未就绪。',
    };
    throw new Error(hintMap[code] || ('VPS 部署失败：' + code));
  }
  if (!/AION_OK=1/.test(out)) {
    const tail = (out + ' ' + String(res.stderr || '')).trim().slice(-320);
    throw new Error('VPS 部署未返回完成标志：' + (tail || 'SSH 执行异常'));
  }

  if (/AION_CERT_ISSUED=1/.test(out)) {
    const pass = ((out.match(/AION_P12_PASS=(\S+)/) || [])[1] || '').trim();
    const modB64 = ((out.match(/AION_P12_MODERN_B64=([A-Za-z0-9+/=]+)/) || [])[1] || '').trim();
    const legB64 = ((out.match(/AION_P12_LEGACY_B64=([A-Za-z0-9+/=]+)/) || [])[1] || '').trim();
    const fp = ((out.match(/AION_CERT_FP=(\S+)/) || [])[1] || '').trim();
    fs.mkdirSync(dataDir, { recursive: true });
    if (modB64) fs.writeFileSync(path.join(dataDir, 'aion-client-modern.p12'), Buffer.from(modB64, 'base64'), { mode: 0o600 });
    if (legB64) fs.writeFileSync(path.join(dataDir, 'aion-client-legacy.p12'), Buffer.from(legB64, 'base64'), { mode: 0o600 });
    writeCertMeta(dataDir, {
      issuedAt: new Date().toISOString(),
      domain,
      port: wantPort,
      p12Password: pass,
      fingerprintSha256: fp,
    });
  }

  uiPrefs.save({
    aionuiRemoteAccess: {
      enabled: true,
      port: wantPort,
      localPort: wantLocalPort,
      domain,
      tunnelUser: tUser,
      keyPath,
      acked: true,
    },
  });

  try { await probeRemoteStatus(ctx); } catch { /* ignore */ }
  await startTunnel(ctx);

  return {
    ...getStatus(ctx),
    certIssued: /AION_CERT_ISSUED=1/.test(out),
    note: 'VPS 5 层隔离远程访问已部署并启动反向隧道；请下载 .p12 客户端证书导入手机后访问。',
  };
}

async function rotateClientCert(ctx = {}) {
  return setupRemote(ctx, { rotateCert: true, forceRedeploy: true });
}

async function setEnabled(ctx = {}, opts = {}) {
  const uiPrefs = hostBridge.getVpsContext(ctx).uiPrefs;
  const want = opts.enabled === true;
  const cur = normalizeAionUiRemoteAccess(uiPrefs.load().aionuiRemoteAccess || {});
  const port = opts.port != null && opts.port !== '' ? normalizePort(opts.port) : cur.port;
  const localPort = opts.localPort != null && opts.localPort !== '' ? normalizeLocalPort(opts.localPort) : cur.localPort;
  const domain = opts.domain != null ? normalizeDomain(opts.domain) : cur.domain;

  if (!want) {
    stopTunnel();
    uiPrefs.save({
      aionuiRemoteAccess: {
        ...cur,
        enabled: false,
        port,
        localPort,
        domain: domain || cur.domain,
      },
    });
    const ext = await refreshExternalTaskStatusAsync(true);
    return {
      ...getStatus(ctx),
      note: ext.running
        ? '已关闭云桥台托管隧道（注意：Windows 独立计划任务 AionUi-Remote-Tunnel 仍在运行）。'
        : '已停止 AionUi 手机远程反向隧道。',
    };
  }

  if (!domain && !(_lastProbe && _lastProbe.domain)) {
    return setupRemote(ctx, { port, localPort, domain, syncOnly: false });
  }
  uiPrefs.save({
    aionuiRemoteAccess: {
      ...cur,
      enabled: true,
      port,
      localPort,
      domain: domain || cur.domain,
      acked: true,
    },
  });
  const t = await startTunnel(ctx);
  return {
    ...getStatus(ctx),
    ...t,
    note: 'AionUi 手机远程隧道已开启。',
  };
}

async function runLeakAudit(ctx = {}) {
  const vpsCtx = hostBridge.getVpsContext(ctx);
  const sshExec = vpsCtx.sshExec;
  const uiPrefs = vpsCtx.uiPrefs;
  if (!sshExec || !vpsCtx.vpsWizard) return { ok: false, error: 'vps_host_required' };
  const { conn } = resolveConn(vpsCtx.vpsWizard);
  const pref = normalizeAionUiRemoteAccess(uiPrefs.load().aionuiRemoteAccess || {});
  const port = (_lastProbe && _lastProbe.port) || pref.port || DEFAULT_PORT;

  const sh = [
    'set +e',
    'UID_NOW="$(id -u)"',
    `HOST_PORT_LISTEN=$(ss -tlnH 2>/dev/null | grep -E ":${port}\\b" | wc -l | tr -d " ")`,
    'if [ "$UID_NOW" = "0" ]; then PKI_READABLE="skipped_root"; SOCK_READABLE="skipped_root"; else',
    '  if test -r /root/aion-pki-private 2>/dev/null; then PKI_READABLE="1"; else PKI_READABLE="0"; fi',
    '  if test -r /run/aion-tunnel/aionui.sock 2>/dev/null; then SOCK_READABLE="1"; else SOCK_READABLE="0"; fi',
    'fi',
    'S_NETNS=$(systemctl is-active aion-netns.service 2>/dev/null || echo inactive)',
    'S_CADDY=$(systemctl is-active aion-caddy.service 2>/dev/null || echo inactive)',
    'S_TIMER=$(systemctl is-active aion-firewall-guard.timer 2>/dev/null || echo inactive)',
    'CADDY_NOLOG=0',
    'if sudo -n grep -q "output discard" /etc/aion-caddy/Caddyfile 2>/dev/null || grep -q "output discard" /etc/aion-caddy/Caddyfile 2>/dev/null; then CADDY_NOLOG=1; fi',
    'echo "AUDIT uid=$UID_NOW listen=$HOST_PORT_LISTEN pki=$PKI_READABLE sock=$SOCK_READABLE netns=$S_NETNS caddy=$S_CADDY timer=$S_TIMER nolog=$CADDY_NOLOG"',
  ].join('\n');

  const res = await sshExec.execCommand(conn, sh, { timeoutMs: 15000 });
  const out = String(res.stdout || '');
  const m = out.match(/AUDIT\s+uid=(\S+)\s+listen=(\S+)\s+pki=(\S+)\s+sock=(\S+)\s+netns=(\S+)\s+caddy=(\S+)\s+timer=(\S+)\s+nolog=(\S+)/);
  if (!m) {
    throw new Error('防泄露自检未能解析 VPS 输出');
  }
  const checks = {
    hostNetnsClean: m[2] === '0',
    pkiPrivateHidden: m[3] === '0' || m[3] === 'skipped_root',
    pkiCheckRaw: m[3],
    socketIsolated: m[4] === '0' || m[4] === 'skipped_root',
    socketCheckRaw: m[4],
    servicesActive: m[5] === 'active' && m[6] === 'active' && m[7] === 'active',
    services: { netns: m[5], caddy: m[6], timer: m[7] },
    caddyLogsDisabled: m[8] === '1',
  };
  const ok = checks.hostNetnsClean && checks.pkiPrivateHidden && checks.socketIsolated && checks.servicesActive && checks.caddyLogsDisabled;
  return {
    ok,
    checkedAt: new Date().toISOString(),
    sshUser: conn.user,
    port,
    checks,
  };
}

function getP12FilePath(ctx = {}, variant = 'modern') {
  const v = String(variant || 'modern').trim().toLowerCase();
  if (v !== 'modern' && v !== 'legacy') {
    return { ok: false, exists: false, error: 'invalid variant' };
  }
  const dataDir = getRemoteDataDir(ctx.cfg);
  const filename = v === 'legacy' ? 'aion-client-legacy.p12' : 'aion-client-modern.p12';
  const filePath = path.join(dataDir, filename);
  return {
    ok: true,
    variant: v,
    filename,
    filePath,
    exists: fs.existsSync(filePath),
  };
}

function getStatus(ctx = {}, opts = {}) {
  const vpsCtx = hostBridge.getVpsContext(ctx);
  const uiPrefs = vpsCtx.uiPrefs;
  const cfgMod = vpsCtx.cfg;
  const pref = normalizeAionUiRemoteAccess(uiPrefs.load().aionuiRemoteAccess || {});
  const dataDir = getRemoteDataDir(cfgMod);
  const meta = readCertMeta(dataDir);
  const ext = getExternalTaskStatus({ nonBlocking: Boolean(opts && opts.nonBlocking) });
  const domain = pref.domain || (_lastProbe && _lastProbe.domain) || '';
  const port = pref.domain ? pref.port : ((_lastProbe && _lastProbe.port) || pref.port || DEFAULT_PORT);
  const hasModernP12 = fs.existsSync(path.join(dataDir, 'aion-client-modern.p12'));
  const hasLegacyP12 = fs.existsSync(path.join(dataDir, 'aion-client-legacy.p12'));
  const tunnelAlive = !!_tunnelChild || !!ext.running;
  const configured = !!domain || !!(_lastProbe && _lastProbe.deployed);
  return {
    ok: true,
    enabled: pref.enabled || !!ext.running,
    configured,
    port,
    defaultPort: DEFAULT_PORT,
    localPort: pref.localPort || DEFAULT_LOCAL_PORT,
    domain: domain || null,
    tunnelUser: pref.tunnelUser || DEFAULT_TUNNEL_USER,
    url: domain ? `https://${domain}:${port}/` : null,
    managedTunnelAlive: !!_tunnelChild,
    externalTask: ext,
    tunnelAlive,
    tunnelError: tunnelAlive ? '' : _tunnelLastError,
    hasModernP12,
    hasLegacyP12,
    p12Password: meta.p12Password || '',
    certIssuedAt: meta.issuedAt || null,
    certFingerprint: meta.fingerprintSha256 || null,
    remoteProbe: _lastProbe,
  };
}

async function resumeIfEnabled(ctx = {}) {
  if (process.env.CLAUDEBRIDGE_SKIP_BOOT_TUNNELS === '1') {
    return { ok: true, skipped: true, reason: 'env' };
  }
  const uiPrefs = hostBridge.getVpsContext(ctx).uiPrefs;
  const pref = normalizeAionUiRemoteAccess(uiPrefs.load().aionuiRemoteAccess || {});
  if (!pref.enabled || !pref.domain) {
    return { ok: true, skipped: true, reason: 'disabled' };
  }
  const ext = await refreshExternalTaskStatusAsync(true);
  if (ext.running || _tunnelChild) {
    return { ok: true, skipped: true, reason: 'already_running' };
  }
  try {
    return await startTunnel(ctx);
  } catch (e) {
    _tunnelLastError = String(e && e.message ? e.message : e);
    return { ok: false, error: _tunnelLastError };
  }
}

process.on('exit', () => {
  _tunnelWanted = false;
  killTunnelChild();
});

module.exports = {
  DEFAULT_PORT,
  DEFAULT_LOCAL_PORT,
  DEFAULT_TUNNEL_USER,
  DEFAULT_SOCK_PATH,
  EXTERNAL_TASK_NAME,
  getRemoteDataDir,
  reservedPort,
  normalizePort,
  normalizeLocalPort,
  normalizeDomain,
  normalizeTunnelUser,
  normalizeAionUiRemoteAccess,
  ipv4ToUint32Hex,
  generateSslipDomain,
  buildTunBridgeScript,
  buildFirewallGuardScript,
  buildCaddyfile,
  buildVpsDeployScript,
  ensureLocalTunnelKey,
  getExternalTaskStatus,
  refreshExternalTaskStatusAsync,
  probeRemoteStatus,
  setupRemote,
  rotateClientCert,
  setEnabled,
  startTunnel,
  stopTunnel,
  runLeakAudit,
  getP12FilePath,
  getStatus,
  resumeIfEnabled,
};
