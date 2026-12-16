# Lookout cameras — view-only public feed plan

High Peak and West Mountain have Eseepro/EseeCloud PTZ cameras (web portal:
https://v.dvr163.com — the vendor cloud login; never link this publicly,
it is the control path) on Mobile
Citizen cell modems. Goal: the public DLAS page shows the view; nobody
outside net control can move or configure the cameras.

## Principle

The website never connects to a camera. A small computer at each site
pulls the feed on the local network and pushes *out* (cell modems are
behind carrier NAT, so nothing can connect in anyway):

- **Normal days:** one still JPEG per minute uploaded to a public URL.
  The page (`DLAS_CAMERAS` config in `../index.html`) shows it with an
  "Updated HH:MM" stamp and refreshes every 60 seconds. Bandwidth is
  negligible on the cell plan.
- **Severe weather:** the site box restreams live video to YouTube Live
  (RTMP push, e.g. via go2rtc/ffmpeg). Set `youtubeLiveId` in the page
  config and the card swaps the still for the live player. Clear it
  after the event. Continuous 720p is ~1.5–2.5 Mbps (500–800 GB/month),
  which is why live is event-only on a cell link.

PTZ control stays in the EseeCloud app / camera webpage for authorized
operators only. No port forwarding, no public camera login, ever.

## Step 1 — prove the local stream (do this first)

EseeCloud-family wired PTZ models usually speak RTSP/ONVIF locally, but
support varies by model and some are app-only.

1. In the EseeCloud app, open each camera's settings and enable
   RTSP/ONVIF if offered. Note the camera's LAN IP, username, password.
   Set a real password if it is still default/blank.
2. From a laptop on the same LAN, test in VLC (Media → Open Network
   Stream) the family's known paths, e.g.:
   - `rtsp://user:pass@CAMERA-IP:80/live/main`
   - `rtsp://user:pass@CAMERA-IP:554/ch01/0` (sub stream: `/ch01/1`)
   - go2rtc also has a native `eseecloud://user:pass@CAMERA-IP:80/livestream/12`
     source and a `bubble://` source for this family.
3. If a path answers: proceed. If nothing answers and the app has no
   RTSP/ONVIF switch, the camera is app-only — replace it with an
   RTSP-native PTZ before building anything else.

## Step 2 — site box

Per site: Raspberry Pi-class computer (~$60–80) + power supply, wired
or Wi-Fi to the same LAN as the camera and modem.

- Snapshot job (cron, every minute): ffmpeg grabs one frame from the
  RTSP sub stream, uploads JPEG to the public host (Cloudflare R2 /
  GitHub Pages repo / any static host), overwriting the same filename.
- Live job (manual or triggered): go2rtc or ffmpeg pushes RTMP to
  YouTube Live with the channel stream key; H.264 video + AAC audio
  (silent track is fine — YouTube requires an audio track).
- Watchdog: restart on failure, reboot nightly, report health by
  uploading a heartbeat file with the still.

## Step 3 — page wiring

In `../index.html`, `DLAS_CAMERAS` config:

```js
"high-peak":     { snapshotUrl: "https://…/high-peak.jpg", youtubeLiveId: null },
"west-mountain": { snapshotUrl: "https://…/west-mountain.jpg", youtubeLiveId: null },
```

During a live event set `youtubeLiveId` to the YouTube video ID; clear
it afterwards. That is the whole public surface — no camera address,
credentials, or control path ever reaches the page.
