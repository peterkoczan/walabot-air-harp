from __future__ import annotations

from typing import Awaitable, Callable

from shared.schemas import WifiScanSpec


async def wifi_scan(
    spec: WifiScanSpec,
    *,
    on_progress: Callable[[str], Awaitable[None]],
) -> dict:
    """Passive-only Wi-Fi capture.

    Intentionally a stub: production use requires monitor-mode interface setup
    and ideally airodump-ng/kismet running as root. The scope check already
    refuses active probing; this function additionally hard-fails if
    spec.passive_only is False.

    For initial bring-up we use `iw dev <iface> scan` which is non-injective
    but issues active probe requests — so we refuse it here and ask the user
    to switch to a real passive workflow (kismet, airodump --passive) before
    enabling this capability in production.
    """
    if not spec.passive_only:
        raise RuntimeError("wifi worker refuses active probing")
    await on_progress(
        "wifi_scan handler is a stub. "
        "Enable a passive capture pipeline (kismet or airodump-ng in monitor "
        "mode) and replace this handler before relying on it."
    )
    return {
        "tool": "wifi_stub",
        "interface": spec.interface,
        "ssid_filter": spec.ssid_filter,
        "duration_seconds": spec.duration_seconds,
        "note": "no capture performed — handler not implemented",
    }
