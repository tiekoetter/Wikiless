[English](README.md) | [中文](Chinese.md) | [فارسی](Persian.md) | [Русский](Russian.md)

# Wikiless

![hidden_dimension](https://github.com/user-attachments/assets/4093053d-a7c4-45aa-8860-ea0f64a841e9)


**Wikiless** is a free, open-source alternative Wikipedia front-end focused on privacy. The project aims to provide users with a more private and anonymous browsing experience by minimizing data collection and tracking.

### Features
- **Privacy-Focused:** Designed to enhance user privacy by limiting data tracking.
- **Open Source:** Available for anyone to contribute and improve.
- **Alternative Front-End:** Provides a different interface to access Wikipedia content.
- **Censorship-Resistant:** Provides another way to access Wikipedia in multiple blocked countries, Browse Wikipedia without VPN or socks.

## Installation

To run Wikiless, follow these steps:

```
https://github.com/tiekoetter/Wikiless/wiki
```

# Usage

Visit ```http://localhost:8180``` in your web browser to use Wikiless locally.

## Proxy configuration

`TRUST_PROXY` configures an inbound reverse proxy such as nginx or Caddy. It is
enabled by default for compatibility and trusts only `127.0.0.1` unless
`TRUST_PROXY_ADDRESS` is set. Configure that address to match the immediate
reverse-proxy hop so Express can identify each visitor correctly for local rate
limiting. Set `TRUST_PROXY=false` when Wikiless is exposed directly.

`WIKILESS_HTTP_PROXY` configures the outbound forward proxy used when Wikiless
fetches pages and media from Wikimedia. It does not affect visitor IP detection
or Wikiless's local rate limiter.

Example for an nginx deployment using an outbound rotating proxy:

```env
TRUST_PROXY=true
TRUST_PROXY_ADDRESS=127.0.0.1
WIKILESS_HTTP_PROXY=http://proxy.example:3128
WIKILESS_CONTACT_EMAIL=maintainer@example.com
```

## Theme

Pages follow the light or dark setting of the visitor's browser or device.
Visitors can pin either theme on the Preferences page. To pin a theme for
visitors who have not chosen one, set `THEME=dark` or `THEME=white`.
The Preferences page also offers Dracula in light, dark, and automatic
variants. Set `THEME=dracula-light`, `THEME=dracula-dark`, or
`THEME=dracula-auto` to make one the instance default.

## Instance branding and About page

Configure public instance details in `wikiless.config` or with these environment
variables. Defaults contain no operator promotion or deployment-specific notice;
Wikiless project identity and source attribution remain.

| Variable | Purpose | Default |
| --- | --- | --- |
| `WIKILESS_INSTANCE_NAME` | Name in the shared header and local page titles | `Wikiless` |
| `WIKILESS_OPERATOR_NAME` | Operator heading on the About page | Empty |
| `WIKILESS_SERVICES_URL` | Services link on the About page | Hidden |
| `WIKILESS_DONATION_URL` | Donation link on the About page | Hidden |
| `WIKILESS_FORUM_URL` | Forum link on the About page | Hidden |
| `WIKILESS_INSTANCE_NOTICE` | Plain-text About notice, e.g. bot-protection requirements | Empty |
| `WIKILESS_ABOUT_FILE` | Custom About HTML file, replacing the default content | Bundled About page |

Names and notices are escaped as text; links must be absolute HTTP(S) URLs.
A custom About file is trusted, operator-supplied HTML (a full document or a body
fragment), rendered inside the normal page shell. Its title and named metadata
are preserved; the default operator sections and version are not appended.
Relative file paths resolve from the process working directory. An unreadable
file produces an error rather than silently showing default content. The
`/about.html` and `/static/about.html` paths redirect to `/about`.

With Docker Compose, set these variables in your `.env` file. To use a custom
About file, also bind-mount it into the container and set `WIKILESS_ABOUT_FILE`
to its container path. Restart Wikiless after changing environment settings.
Keep source attribution and comply with the project's AGPL license when
deploying modified versions.

## Redis connection

`REDIS_URL` accepts a complete `redis://` or `rediss://` URL, a bare hostname
(optionally with a port), or an absolute Unix socket path. It defaults to
`redis://wikiless_redis`. `REDIS_HOST` remains a fallback for older deployments.
Alternatively, set `REDIS_SOCKET` to an absolute Unix socket path; it takes
precedence over `REDIS_URL`.

`REDIS_PASSWORD` supplies authentication; `REDIS_AUTH` is an alias used only when
`REDIS_PASSWORD` is unset. `REDIS_DB` optionally selects a non-negative integer
database, overriding a URL's database. When unset or empty, the URL's database is
preserved, or Redis uses database `0`.

```env
REDIS_URL=/run/redis/redis.sock
REDIS_DB=3
REDIS_AUTH=your-redis-password
```

The Wikiless process must have permission to access the socket. For containers,
mount the socket directory and use its container path. The bundled Compose
Redis service uses TCP by default; socket deployments need their own Redis
socket configuration. Compose forwards the same Redis variables from `.env`;
leave `REDIS_DB` unset or empty to preserve database selection in the URL.

## Media cache

Images, map tiles and PDFs fetched from Wikimedia are cached in the `media`
directory. By default the cache is emptied at startup and every 24 hours.
Set `CACHE_CONTROL_INTERVAL` to change the interval (in hours), or
`CACHE_CONTROL=false` to keep cached files until you remove them yourself.

# Contributing

Contributions are welcome! 

# License

This project is licensed under the GNU Affero General Public License v3.0.
