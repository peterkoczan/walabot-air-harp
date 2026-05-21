from __future__ import annotations

import shutil

import httpx

from shared.schemas import Capability

from .settings import WorkerSettings


def autodetect(settings: WorkerSettings) -> set[Capability]:
    caps: set[Capability] = set()

    def has(bin_name: str) -> bool:
        return shutil.which(bin_name) is not None

    if (settings.enable_nmap if settings.enable_nmap is not None else has("nmap")):
        caps.add(Capability.NMAP)
    if has("masscan"):
        caps.add(Capability.MASSCAN)
    if (settings.enable_nuclei if settings.enable_nuclei is not None else has("nuclei")):
        caps.add(Capability.NUCLEI)
    if has("nikto"):
        caps.add(Capability.NIKTO)
    if (settings.enable_binwalk if settings.enable_binwalk is not None else has("binwalk")):
        caps.add(Capability.BINWALK)
    if (settings.enable_radare2 if settings.enable_radare2 is not None else has("r2")):
        caps.add(Capability.RADARE2)
    # Wi-Fi passive: explicit opt-in only — needs root + a monitor-mode adapter
    if settings.enable_wifi_passive is True:
        caps.add(Capability.WIFI_PASSIVE)
    return caps


async def detect_ollama(settings: WorkerSettings) -> tuple[bool, list[str]]:
    if settings.enable_ollama is False:
        return False, []
    try:
        async with httpx.AsyncClient(timeout=2.0) as client:
            r = await client.get(f"{settings.ollama_url}/api/tags")
            r.raise_for_status()
            data = r.json()
            models = [m.get("name", "") for m in data.get("models", []) if m.get("name")]
            return True, models
    except Exception:
        return False, []
