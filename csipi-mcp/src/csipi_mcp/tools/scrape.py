"""Web fetching tools: plain HTTPS (httpx) and JS-rendered (Playwright)."""

from __future__ import annotations

from typing import Any

import httpx
from fastmcp import FastMCP


def register(mcp: FastMCP) -> None:
    @mcp.tool()
    async def fetch_url(url: str, timeout: float = 30.0) -> dict[str, Any]:
        """Plain HTTPS GET with a real-browser User-Agent. No JS execution.

        Returns response status, headers, and decoded body. Use this first;
        only reach for `fetch_url_rendered` when the page needs JS to be
        readable.
        """
        headers = {
            "User-Agent": (
                "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 "
                "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
            )
        }
        async with httpx.AsyncClient(
            headers=headers, follow_redirects=True, timeout=timeout
        ) as client:
            r = await client.get(url)
        return {
            "url": str(r.url),
            "status_code": r.status_code,
            "headers": dict(r.headers),
            "body": r.text,
            "encoding": r.encoding,
        }

    @mcp.tool()
    async def fetch_url_rendered(
        url: str,
        wait_for: str | None = None,
        timeout: float = 30.0,
    ) -> dict[str, Any]:
        """Render a page in headless Chromium and return the post-JS HTML.

        Args:
            url: Page to load.
            wait_for: Optional CSS selector to wait for before snapshotting
                (e.g. "article" to wait for the main content to mount).
            timeout: Seconds to wait for navigation / selector.

        Returns the final URL after redirects, the rendered HTML, and the
        page title. Each call uses a fresh incognito context — no cookies
        persist between requests.
        """
        # Imported lazily so the server boots on Pis that haven't installed
        # the playwright browser yet (only fails when this tool is called).
        from playwright.async_api import async_playwright

        async with async_playwright() as pw:
            browser = await pw.chromium.launch(headless=True)
            try:
                context = await browser.new_context()
                page = await context.new_page()
                await page.goto(url, timeout=int(timeout * 1000), wait_until="load")
                if wait_for:
                    await page.wait_for_selector(wait_for, timeout=int(timeout * 1000))
                html = await page.content()
                title = await page.title()
                final_url = page.url
            finally:
                await browser.close()

        return {
            "url": final_url,
            "title": title,
            "html": html,
        }
