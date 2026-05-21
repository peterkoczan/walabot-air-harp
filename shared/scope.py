"""Scope enforcement: every job target is checked against an authorized allowlist
before dispatch. Out-of-scope jobs are refused at submission time.

This module is intentionally strict: when in doubt, refuse.
"""
from __future__ import annotations

import fnmatch
import ipaddress
import re
from pathlib import Path
from urllib.parse import urlparse

import yaml
from pydantic import BaseModel, Field

from shared.schemas import (
    FirmwareAnalysisSpec,
    JobKind,
    LlmAnalyzeSpec,
    NetworkScanSpec,
    WebVulnSpec,
    WifiScanSpec,
)


class ScopeConfig(BaseModel):
    networks: list[str] = Field(default_factory=list, description="CIDRs you own")
    hostnames: list[str] = Field(default_factory=list, description="Hostnames/globs you own")
    web_origins: list[str] = Field(default_factory=list, description="Origins (scheme://host[:port]) you own")
    wifi_ssids: list[str] = Field(default_factory=list, description="SSIDs you own/operate")
    firmware_sources: list[str] = Field(default_factory=list, description="Local path globs or URL prefixes")
    forbid_active_wifi: bool = True
    forbid_destructive: bool = True

    @classmethod
    def load(cls, path: Path) -> "ScopeConfig":
        with path.open() as fh:
            data = yaml.safe_load(fh) or {}
        return cls.model_validate(data)


class ScopeError(Exception):
    """Raised when a job target falls outside the declared authorized scope."""


def _host_matches(host: str, patterns: list[str]) -> bool:
    host = host.lower().strip(".")
    return any(fnmatch.fnmatchcase(host, p.lower()) for p in patterns)


def _ip_in_networks(ip: str, networks: list[str]) -> bool:
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return False
    for n in networks:
        try:
            if addr in ipaddress.ip_network(n, strict=False):
                return True
        except ValueError:
            continue
    return False


def _cidr_subset_of(child: str, parents: list[str]) -> bool:
    try:
        c = ipaddress.ip_network(child, strict=False)
    except ValueError:
        return False
    for p in parents:
        try:
            if c.subnet_of(ipaddress.ip_network(p, strict=False)):
                return True
        except ValueError:
            continue
    return False


_CIDR_RE = re.compile(r"^\d{1,3}(\.\d{1,3}){3}(/\d{1,2})?$|^[0-9a-fA-F:]+(/\d{1,3})?$")


def check_network_scan(spec: NetworkScanSpec, scope: ScopeConfig) -> str:
    target = spec.target.strip()
    if _CIDR_RE.match(target):
        # numeric IP or CIDR
        as_cidr = target if "/" in target else f"{target}/32"
        if _cidr_subset_of(as_cidr, scope.networks):
            return f"network:{target}"
        raise ScopeError(f"target {target!r} not contained in any authorized network")
    # hostname
    if _host_matches(target, scope.hostnames):
        return f"hostname:{target}"
    raise ScopeError(f"hostname {target!r} not in authorized hostnames")


def check_web_vuln(spec: WebVulnSpec, scope: ScopeConfig) -> str:
    u = urlparse(spec.target)
    if not u.scheme or not u.netloc:
        raise ScopeError(f"invalid URL: {spec.target!r}")
    origin = f"{u.scheme}://{u.netloc}".lower()
    for allowed in scope.web_origins:
        if origin == allowed.lower().rstrip("/"):
            return f"web_origin:{origin}"
    # also allow if host matches a scoped hostname pattern
    host = u.hostname or ""
    if host and _host_matches(host, scope.hostnames):
        return f"hostname:{host}"
    raise ScopeError(f"origin {origin!r} not in authorized web_origins")


def check_wifi_scan(spec: WifiScanSpec, scope: ScopeConfig) -> str:
    if not spec.passive_only and scope.forbid_active_wifi:
        raise ScopeError("active Wi-Fi probing is forbidden by scope (forbid_active_wifi=true)")
    if spec.ssid_filter is None:
        # passive scan with no SSID filter: allowed only if scope opts in by listing '*'
        if "*" in scope.wifi_ssids:
            return "wifi:*"
        raise ScopeError("wifi scan without ssid_filter requires '*' in scope.wifi_ssids")
    if _host_matches(spec.ssid_filter, scope.wifi_ssids):
        return f"wifi_ssid:{spec.ssid_filter}"
    raise ScopeError(f"SSID {spec.ssid_filter!r} not in authorized wifi_ssids")


def check_firmware(spec: FirmwareAnalysisSpec, scope: ScopeConfig) -> str:
    src = spec.source
    if src.startswith(("http://", "https://")):
        for prefix in scope.firmware_sources:
            if prefix.startswith(("http://", "https://")) and src.startswith(prefix):
                return f"firmware_url:{prefix}"
        raise ScopeError(f"firmware URL {src!r} matches no authorized firmware_sources prefix")
    # local path
    p = Path(src).expanduser()
    rp = str(p.resolve()) if p.exists() else str(p)
    for pattern in scope.firmware_sources:
        if pattern.startswith(("http://", "https://")):
            continue
        if fnmatch.fnmatchcase(rp, pattern):
            return f"firmware_path:{pattern}"
    raise ScopeError(f"firmware path {src!r} matches no authorized firmware_sources pattern")


def check_llm(spec: LlmAnalyzeSpec, scope: ScopeConfig) -> str:
    # LLM-only jobs don't touch the network; allowed unconditionally
    # but we still tag them for the audit log
    return "llm:local"


def enforce(spec, scope: ScopeConfig) -> str:
    """Return a scope-match tag, or raise ScopeError."""
    if isinstance(spec, NetworkScanSpec):
        return check_network_scan(spec, scope)
    if isinstance(spec, WebVulnSpec):
        return check_web_vuln(spec, scope)
    if isinstance(spec, WifiScanSpec):
        return check_wifi_scan(spec, scope)
    if isinstance(spec, FirmwareAnalysisSpec):
        return check_firmware(spec, scope)
    if isinstance(spec, LlmAnalyzeSpec):
        return check_llm(spec, scope)
    raise ScopeError(f"unknown spec kind: {type(spec).__name__}")


def kind_from_spec_dict(d: dict) -> JobKind:
    return JobKind(d["kind"])


def parse_spec(d: dict):
    kind = JobKind(d["kind"])
    if kind is JobKind.NETWORK_SCAN:
        return NetworkScanSpec.model_validate(d)
    if kind is JobKind.WEB_VULN:
        return WebVulnSpec.model_validate(d)
    if kind is JobKind.WIFI_SCAN:
        return WifiScanSpec.model_validate(d)
    if kind is JobKind.FIRMWARE_ANALYSIS:
        return FirmwareAnalysisSpec.model_validate(d)
    if kind is JobKind.LLM_ANALYZE:
        return LlmAnalyzeSpec.model_validate(d)
    raise ValueError(f"unknown job kind: {kind}")
