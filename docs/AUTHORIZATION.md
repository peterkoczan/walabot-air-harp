# Authorization

This system is designed for testing **systems you own or have written
authorization to test**. Before submitting any job, complete the
declaration below for each in-scope target and commit it (privately).

## Scope declaration template

For each system in `config/scope.local.yml`, record here who authorized
testing and when:

| Target (CIDR / host / SSID / firmware) | Owner | Authorization | Date | Notes |
|---|---|---|---|---|
| 192.168.1.0/24 | self | own LAN | 2026-05-21 | home subnet |
| router.lan | self | own device | 2026-05-21 | OpenWrt 23.05 |
| MyHomeWifi | self | own AP | 2026-05-21 | passive scans only |

## Rules I follow

1. **No third-party systems** — even if a friend casually says "yeah scan it,"
   I want it in writing in this table before adding it to scope. Verbal
   agreements rot.
2. **Public-facing services I run are still my services.** They go in scope.
   Anyone else's public service does not, even if it "looks like a CTF".
3. **CTFs and labs** get their own scope file, not merged with the home file.
4. **Wi-Fi**: passive captures only by default. If I ever flip
   `forbid_active_wifi: false`, document the reason here and revert after the
   test.
5. **Findings stay private** unless I'm the sole owner. For multi-stakeholder
   systems (e.g. landlord's router on shared internet) I disclose to the
   owner before publishing anywhere.

## Audit trail

Every submitted job is written to the `audit_log` table with:
- timestamp,
- operator (token used),
- job kind,
- scope match tag,
- whether it was accepted or refused.

Refused-out-of-scope events are kept indefinitely so I can review near-misses.
Run:

```bash
sqlite3 /var/lib/csipi/csipi.sqlite3 \
  "SELECT ts, event, job_id, detail FROM audit_log WHERE event = 'refused_out_of_scope' ORDER BY ts DESC LIMIT 20;"
```
