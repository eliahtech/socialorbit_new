# Going live on YouTube, Facebook and TikTok at once

You stream **once** from OBS (or a phone encoder). The SocialOrbit **relay** receives that single stream and forwards it,
unchanged, to every platform you selected.

```
OBS / phone  --RTMP-->  relay (MediaMTX + ffmpeg, your server)  --RTMP-->  YouTube
                              ^                                  --RTMPS->  Facebook Page
                              | control + events (HTTPS)        --RTMP-->  TikTok
                        SocialOrbit API (Vercel)  --creates the YouTube and Facebook broadcasts for you
```

**Why a relay?** Vercel runs short request/response functions. It cannot accept a continuous video stream, so the relay is
a small always-on service. The upside: you upload your video once (for example 6 Mbps), and the relay uploads the copies.

## What each platform requires

| Platform | How the live is created | What you need |
|---|---|---|
| **YouTube** | Automatically, through the YouTube Live Streaming API | A channel with live streaming **enabled** (YouTube Studio -> Go live; first-time activation can take up to 24 hours). The `youtube.force-ssl` permission (reconnect YouTube after adding it). It is a sensitive scope, so public use needs Google verification (see DEPLOYMENT.md). Each live uses roughly 200 API quota units. |
| **Facebook** | Automatically, through the Live Video API | A Page you manage, the `publish_video` permission, and Meta app review for that permission outside development mode. |
| **TikTok** | **Manual.** TikTok has no API that lets apps start a live. | In TikTok LIVE Studio (or the LIVE Center on tiktok.com) choose to go live with streaming software, then paste the **Server URL** and **Stream Key** into SocialOrbit. They change every time. The account must be eligible for LIVE, and TikTok sets those rules (for example a minimum follower count), so check TikTok's current requirements. |

## 1. Deploy the relay

Requirements: a small Linux server with Docker, a public TCP port **1935** (RTMP), and HTTPS for the control API.
Bandwidth matters: with three destinations the server uploads about three times your stream bitrate
(a 6 Mbps stream is roughly 8 GB per hour of outgoing traffic), so pick a plan with generous transfer.

```bash
cd apps/relay
cp .env.example .env            # fill in the three secrets and your site URL
# edit Caddyfile: your control-API hostname
docker compose up -d --build
```

Without compose: `docker build -f apps/relay/Dockerfile -t socialorbit-relay .` from the repository root, run it with
`-p 1935:1935 -p 8080:8080 --env-file apps/relay/.env`, and put any HTTPS reverse proxy in front of port 8080.
Railway and Fly can host the same image; they need a TCP service for port 1935 and an HTTPS service for 8080.

Check it: `https://relay.example.com/healthz` should answer `{"ok":true,...}`.

**Security notes**
- Only ports 1935 (RTMP) and your HTTPS port should be public. The media server's API and the auth hook listen on loopback only.
- A broadcaster can publish only to a stream key that SocialOrbit registered for one session, and the key stops working when the session ends.
- Destination addresses are validated (real public hosts only; `localhost`, private ranges and unusual IP spellings are refused). As defence in depth, run the relay where it cannot reach your private network.
- Stream keys and platform stream addresses are encrypted at rest in your database and are redacted from relay logs.

## 2. Configure SocialOrbit (Vercel environment variables)

| Variable | Value |
|---|---|
| `RELAY_URL` | `https://relay.example.com` (must be https) |
| `RELAY_API_TOKEN` | the same value as on the relay (32+ characters) |
| `RELAY_WEBHOOK_SECRET` | the same value as on the relay (32+ characters) |
| `RELAY_INGEST_URL` | `rtmp://live.example.com/live` (what you type into OBS as "Server") |
| `GOOGLE_SCOPES` | add `https://www.googleapis.com/auth/youtube.force-ssl` |
| `FACEBOOK_SCOPES` | add `publish_video` |

Then run migration `008_live_streaming.sql`, redeploy, and **disconnect and reconnect** YouTube and Facebook so they grant the new
permissions. In the Google Cloud console add `youtube.force-ssl` under Data Access, and add `publish_video` to your Meta app.

## 3. Go live

1. Open **Go Live**, enter a title, pick your YouTube channel and/or Facebook Page, and tick TikTok if you want it (paste the values from TikTok LIVE Studio).
2. Click **Create live stream**. SocialOrbit creates the YouTube and Facebook broadcasts and shows you a **Server** and **Stream key**.
3. In OBS: Settings -> Stream -> Service **Custom...**, paste both, then **Start Streaming**.
   Use the **x264 (H.264)** video encoder, **AAC** audio, a **2 second keyframe interval**, and a bitrate every platform accepts (about 4,500 to 6,000 kbps for 1080p30).
4. Within a few seconds each platform shows "live". The page shows per-platform status and a link to each broadcast.
5. Click **End live** when you are done (or just stop OBS: the relay waits 20 seconds for a reconnect, then ends the session).

## What it does not do (yet)

- **No transcoding.** Streams are copied as is, so the encoder must send H.264 video and AAC audio. This keeps the relay cheap but means you cannot change bitrate or resolution per platform.
- **No camera-in-browser mode.** You need an encoder (OBS, Streamlabs, or a phone app such as Larix Broadcaster). Browser streaming via WebRTC is possible with this design but not built.
- **One active live per workspace**, and the relay accepts up to `MAX_SESSIONS` (default 5) at once.
- **A relay restart ends active lives.** Sessions are held in memory; start a new one. Anything left "active" is closed automatically after 24 hours by the daily maintenance job.
- **Not verified against the real platforms.** The relay and fan-out are tested with real ffmpeg and real RTMP listeners, and the API with mocked platform responses, but no live has been run against live YouTube, Facebook or TikTok servers, and the relay's Docker image has not been built here. Do a private test live (YouTube "Private", a test Page) before announcing a real one.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| "Live streaming is not set up on this server" | The `RELAY_*` variables are missing or weak (tokens need 32+ characters, `RELAY_URL` must be https). |
| "The live relay is unreachable" | Relay not running, wrong `RELAY_URL`, or no HTTPS in front of port 8080. |
| "Live streaming is not enabled on this YouTube channel" | Enable it in YouTube Studio; first activation can take up to 24 hours. |
| "Reconnect ... to allow going live" | The account was connected before the new permission existed. Disconnect and reconnect it. |
| Facebook error 200 or 10 | `publish_video` is not approved for your Meta app, or the Page role is missing. |
| A platform shows "failed" while the others are live | That platform rejected the stream (expired or reused key, or unsupported codec). TikTok keys are single-use: get a new one. |
| OBS says it cannot connect | Port 1935 is not reachable from your network, or the stream key was copied with a space. |
