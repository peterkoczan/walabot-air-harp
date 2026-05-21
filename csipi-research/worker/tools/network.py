from __future__ import annotations

import re
from typing import Awaitable, Callable

from shared.schemas import NetworkScanSpec

from .runner import run_capture


PORTS_PRESET = {
    "top100": "--top-ports 100",
    "top1000": "--top-ports 1000",
}


def _parse_ports(p: str) -> list[str]:
    if p in PORTS_PRESET:
        return PORTS_PRESET[p].split()
    if re.fullmatch(r"[0-9,\-\s]+", p):
        return ["-p", p.replace(" ", "")]
    raise ValueError(f"invalid ports spec: {p!r}")


SCAN_TYPE_FLAG = {
    "connect": "-sT",
    "syn": "-sS",       # requires root
    "udp": "-sU",       # requires root
}


async def network_scan(
    spec: NetworkScanSpec,
    *,
    on_progress: Callable[[str], Awaitable[None]],
) -> dict:
    argv = ["nmap", spec.target, SCAN_TYPE_FLAG[spec.scan_type], f"-{spec.timing}"]
    argv.extend(_parse_ports(spec.ports))
    if spec.service_detection:
        argv.extend(["-sV"])
    argv.extend(["-oX", "-"])  # XML output to stdout

    await on_progress(f"$ {' '.join(argv)}")

    async def line_cb(label: str, line: str) -> None:
        if label == "stderr" and line.strip():
            await on_progress(f"[err] {line}")

    rc, stdout, stderr = await run_capture(argv, timeout=900, on_line=line_cb)
    if rc != 0:
        raise RuntimeError(f"nmap exited {rc}: {stderr[-400:]}")

    hosts = _parse_nmap_xml(stdout)
    return {
        "tool": "nmap",
        "argv": argv,
        "hosts": hosts,
        "xml_bytes": len(stdout),
    }


def _parse_nmap_xml(xml_text: str) -> list[dict]:
    # tiny parser — avoid pulling in lxml on the Pi
    import xml.etree.ElementTree as ET
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return []
    out = []
    for host in root.findall("host"):
        state_el = host.find("status")
        if state_el is None or state_el.attrib.get("state") != "up":
            continue
        addrs = [a.attrib for a in host.findall("address")]
        ports = []
        for p in host.findall("./ports/port"):
            st = p.find("state")
            if st is None or st.attrib.get("state") != "open":
                continue
            svc = p.find("service")
            ports.append({
                "port": int(p.attrib["portid"]),
                "proto": p.attrib["protocol"],
                "service": svc.attrib.get("name") if svc is not None else None,
                "product": svc.attrib.get("product") if svc is not None else None,
                "version": svc.attrib.get("version") if svc is not None else None,
            })
        out.append({"addresses": addrs, "open_ports": ports})
    return out
