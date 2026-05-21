from __future__ import annotations

import pytest

from shared.schemas import (
    FirmwareAnalysisSpec,
    NetworkScanSpec,
    WebVulnSpec,
    WifiScanSpec,
)
from shared.scope import ScopeConfig, ScopeError, enforce


@pytest.fixture
def scope() -> ScopeConfig:
    return ScopeConfig(
        networks=["192.168.1.0/24", "10.42.0.0/16"],
        hostnames=["*.lan", "router.home"],
        web_origins=["https://router.lan", "http://192.168.1.10:8080"],
        wifi_ssids=["MyHomeWifi"],
        firmware_sources=["/home/peter/firmware/*", "https://downloads.example.com/myrouter/"],
        forbid_active_wifi=True,
    )


# --- network ----------------------------------------------------------------

def test_network_ip_in_scope(scope):
    assert enforce(NetworkScanSpec(target="192.168.1.42"), scope) == "network:192.168.1.42"


def test_network_cidr_subset(scope):
    assert enforce(NetworkScanSpec(target="192.168.1.0/28"), scope).startswith("network:")


def test_network_ip_out_of_scope(scope):
    with pytest.raises(ScopeError):
        enforce(NetworkScanSpec(target="8.8.8.8"), scope)


def test_network_cidr_too_wide(scope):
    with pytest.raises(ScopeError):
        # superset of authorized — must fail
        enforce(NetworkScanSpec(target="192.168.0.0/16"), scope)


def test_network_hostname_glob(scope):
    assert enforce(NetworkScanSpec(target="pi.lan"), scope) == "hostname:pi.lan"
    assert enforce(NetworkScanSpec(target="router.home"), scope) == "hostname:router.home"


def test_network_hostname_out_of_scope(scope):
    with pytest.raises(ScopeError):
        enforce(NetworkScanSpec(target="example.com"), scope)


# --- web --------------------------------------------------------------------

def test_web_origin_exact(scope):
    assert enforce(WebVulnSpec(target="https://router.lan/admin"), scope).startswith("web_origin:")


def test_web_origin_with_port(scope):
    assert enforce(WebVulnSpec(target="http://192.168.1.10:8080/foo"), scope).startswith("web_origin:")


def test_web_origin_port_mismatch(scope):
    with pytest.raises(ScopeError):
        enforce(WebVulnSpec(target="http://192.168.1.10/foo"), scope)


def test_web_falls_through_to_hostname(scope):
    # http://pi.lan matches *.lan
    assert enforce(WebVulnSpec(target="http://pi.lan"), scope).startswith("hostname:")


def test_web_out_of_scope(scope):
    with pytest.raises(ScopeError):
        enforce(WebVulnSpec(target="https://example.com"), scope)


# --- wifi -------------------------------------------------------------------

def test_wifi_active_refused_when_forbidden(scope):
    spec = WifiScanSpec(interface="wlan1", ssid_filter="MyHomeWifi", passive_only=False)
    with pytest.raises(ScopeError):
        enforce(spec, scope)


def test_wifi_passive_in_scope(scope):
    spec = WifiScanSpec(interface="wlan1", ssid_filter="MyHomeWifi")
    assert enforce(spec, scope) == "wifi_ssid:MyHomeWifi"


def test_wifi_no_filter_without_wildcard(scope):
    spec = WifiScanSpec(interface="wlan1", ssid_filter=None)
    with pytest.raises(ScopeError):
        enforce(spec, scope)


def test_wifi_no_filter_with_wildcard():
    scope = ScopeConfig(wifi_ssids=["*"])
    spec = WifiScanSpec(interface="wlan1", ssid_filter=None)
    assert enforce(spec, scope) == "wifi:*"


def test_wifi_unknown_ssid(scope):
    spec = WifiScanSpec(interface="wlan1", ssid_filter="Starbucks")
    with pytest.raises(ScopeError):
        enforce(spec, scope)


# --- firmware ---------------------------------------------------------------

def test_firmware_url_prefix(scope):
    spec = FirmwareAnalysisSpec(source="https://downloads.example.com/myrouter/v2.bin")
    assert enforce(spec, scope).startswith("firmware_url:")


def test_firmware_url_wrong_host(scope):
    spec = FirmwareAnalysisSpec(source="https://attacker.example/payload.bin")
    with pytest.raises(ScopeError):
        enforce(spec, scope)


def test_firmware_path_glob(scope):
    spec = FirmwareAnalysisSpec(source="/home/peter/firmware/router.bin")
    assert enforce(spec, scope).startswith("firmware_path:")


def test_firmware_path_outside(scope):
    spec = FirmwareAnalysisSpec(source="/etc/passwd")
    with pytest.raises(ScopeError):
        enforce(spec, scope)
