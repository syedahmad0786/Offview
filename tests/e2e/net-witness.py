#!/usr/bin/env python3
# Outside witness for one network namespace. Records DNS names and connections
# on the host side of a veth until told to stop. The file is complete when this
# process exits; it does not depend on Chrome closing a log.
import json
import os
import socket
import struct
import sys
import time

ETH_P_ALL = 0x0003
STOP = sys.argv[1]
IFACE = sys.argv[2]
OUT = sys.argv[3]


def u16(b, i):
    return struct.unpack_from('!H', b, i)[0]


def u32(b, i):
    return struct.unpack_from('!I', b, i)[0]


def ipv4(b, i):
    return socket.inet_ntoa(b[i:i + 4])


def dns_name(data, offset):
    labels = []
    seen = 0
    while offset < len(data) and seen < 20:
        n = data[offset]
        if n == 0:
            return '.'.join(labels), offset + 1
        if n & 0xC0 == 0xC0 and offset + 1 < len(data):
            pointer = ((n & 0x3F) << 8) | data[offset + 1]
            rest, _ = dns_name(data, pointer)
            if rest:
                labels.append(rest)
            return '.'.join(labels), offset + 2
        offset += 1
        labels.append(data[offset:offset + n].decode('ascii', 'replace'))
        offset += n
        seen += 1
    return '.'.join(labels), offset


def sni(payload):
    if len(payload) < 5 or payload[0] != 22:
        return ''
    # Handshake, then ClientHello, then server name extension.
    try:
        rec_len = u16(payload, 3)
        body = payload[5:5 + rec_len]
        if not body or body[0] != 1:
            return ''
        i = 1 + 3 + 2 + 32
        if i >= len(body):
            return ''
        sid = body[i]
        i += 1 + sid
        if i + 2 > len(body):
            return ''
        ciphers = u16(body, i)
        i += 2 + ciphers
        if i >= len(body):
            return ''
        comp = body[i]
        i += 1 + comp
        if i + 2 > len(body):
            return ''
        ext_len = u16(body, i)
        i += 2
        end = min(len(body), i + ext_len)
        while i + 4 <= end:
            etype = u16(body, i)
            elen = u16(body, i + 2)
            i += 4
            if etype == 0 and i + 5 <= end:
                name_len = u16(body, i + 3)
                return body[i + 5:i + 5 + name_len].decode('ascii', 'replace')
            i += elen
    except Exception:
        return ''
    return ''


def emit(out, row):
    out.write(json.dumps(row) + '\n')
    out.flush()


def parse(frame, out, now):
    if len(frame) < 14:
        return
    eth = u16(frame, 12)
    off = 14
    if eth == 0x8100 and len(frame) >= 18:
        eth = u16(frame, 16)
        off = 18
    if eth == 0x0800 and len(frame) >= off + 20:
        ihl = (frame[off] & 0x0F) * 4
        proto = frame[off + 9]
        src = ipv4(frame, off + 12)
        dst = ipv4(frame, off + 16)
        if src.startswith('10.200.0.') and dst.startswith('10.200.0.'):
            return
        if not src.startswith('10.200.0.'):
            return
        pkt = frame[off + ihl:]
        if proto == 6 and len(pkt) >= 20:
            sport, dport = u16(pkt, 0), u16(pkt, 2)
            flags = pkt[13]
            data_off = (pkt[12] >> 4) * 4
            if flags & 0x02 and not flags & 0x10:
                name = sni(pkt[data_off:])
                emit(out, {'t': now, 'kind': 'conn', 'proto': 'tcp', 'ip': dst, 'port': dport, 'name': name})
            elif flags & 0x18 and dport == 443:
                name = sni(pkt[data_off:])
                if name:
                    emit(out, {'t': now, 'kind': 'sni', 'proto': 'tcp', 'ip': dst, 'port': dport, 'name': name})
        elif proto == 17 and len(pkt) >= 8:
            sport, dport = u16(pkt, 0), u16(pkt, 2)
            payload = pkt[8:]
            if dport == 53 and len(payload) >= 12:
                name, _ = dns_name(payload, 12)
                if name:
                    emit(out, {'t': now, 'kind': 'dns', 'proto': 'udp', 'ip': dst, 'port': 53, 'name': name})
            else:
                emit(out, {'t': now, 'kind': 'conn', 'proto': 'udp', 'ip': dst, 'port': dport, 'name': ''})
    elif eth == 0x0806:
        return


def main():
    sock = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ETH_P_ALL))
    sock.bind((IFACE, 0))
    sock.settimeout(0.5)
    os.makedirs(os.path.dirname(OUT) or '.', exist_ok=True)
    with open(OUT, 'w') as out:
        emit(out, {'t': time.time(), 'kind': 'start', 'name': IFACE, 'ip': '', 'port': 0})
        while not (STOP and os.path.exists(STOP)):
            try:
                frame = sock.recv(65535)
            except socket.timeout:
                continue
            except Exception as e:
                emit(out, {'t': time.time(), 'kind': 'error', 'name': str(e), 'ip': '', 'port': 0})
                break
            parse(frame, out, time.time())
        emit(out, {'t': time.time(), 'kind': 'stop', 'name': IFACE, 'ip': '', 'port': 0})


if __name__ == '__main__':
    main()
