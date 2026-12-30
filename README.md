# Cosmos Archive

A self-hosted, read-only copy of your Cosmos saves, with an optional feed for [Hyperboard](https://github.com/rengwu/hyperboard).

One Cosmos account per installation. The service runs a dedicated Chromium profile, reads the signed-in **All elements** list and collection pages, stores metadata in SQLite and keeps the original files Cosmos serves alongside JPEG previews. It never writes back to Cosmos. This is an experimental browser integration. Site changes can interrupt sync.

## Run locally

Use Node 24 or later and a desktop session for the initial sign-in.

```sh
git clone https://github.com/rengwu/cosmos-archive.git
cd cosmos-archive
npm ci
npm run build
PLAYWRIGHT_SKIP_BROWSER_GC=1 ./node_modules/.bin/playwright install --no-shell chromium
umask 077
cp -n .env.example .env
```

Set a unique `ARCHIVE_PASSWORD` of at least 12 characters in the private .env file. This password protects the archive UI. Use a separate password from your Cosmos login.

```sh
npm start
```

Open [Cosmos Archive](http://127.0.0.1:4326), enter the archive password, then connect Cosmos. On a desktop, sign in directly in the new Chromium window. Inside Docker, sign in in the temporary browser view. When the Cosmos account menu becomes available the browser closes. A fresh headless process opens the same profile for the sync. The service never imports cookies from your main browser. Signing in again may be required when the provider expires the session.

## Docker and Unraid

Use Docker Compose on a trusted machine. With a clean checkout, create .env as above, configure `ARCHIVE_PASSWORD` and set `DATA_ROOT=/mnt/user/appdata/cosmos-archive` on Unraid. Use a new local appdata directory owned by UID and GID 1000, not a network share or an existing Chromium profile. Only one process may use it. For example, in an Unraid admin terminal with the repository as working directory, after preparing .env, run

```sh
install -d -m 700 -o 1000 -g 1000 /mnt/user/appdata/cosmos-archive
sh test/docker.sh
docker compose up -d --build
docker compose logs -f cosmos-archive
```

The smoke test builds the production image and uses a disposable Docker volume and synthetic cookies, with no external network at runtime. It exercises the API, profile isolation, two container replacements and the authenticated display handshake. It does not need a Cosmos login.

Compose binds host port 4326 on loopback by default. Use a private HTTPS reverse proxy for remote use. Set `PUBLIC_URL` to the exact external origin without a trailing slash. Forward WebSocket upgrades on `/browser` and preserve Origin and Range headers. If the proxy is another container, put it on a shared private Docker network and point it to the container's port 3000. Keep VNC, X11, browser debugging and data volumes private. Only port 3000 serves HTTP inside the container. The temporary desktop is equivalent to access to the archive user's account and container. Only allow the owner to use it.

Password mode is the default. For external authentication set `AUTH_MODE=proxy` and a random `PROXY_SECRET` of at least 32 characters. Have the proxy authenticate the single owner and **overwrite** `X-Archive-Proxy` with that secret on every UI request and WebSocket upgrade. Keep the upstream inaccessible from other clients. Never forward a client-supplied identity header. A read token remains required for the Hyperboard feed even in proxy mode.

After signing in, confirm the actual count and private and unfiled items. Recreate the container with `docker compose up -d --force-recreate`, then run **Sync now** and verify the same library. Test again after an idle day. Back up the entire data directory with the service stopped. It includes sensitive profile state, media and SQLite. To change accounts use a separate empty data directory.

## Sync and retention

- Default cadence is six hours. Change this in Settings or choose manual sync. An expired session pauses scheduled reads. Set `WEBHOOK_URL` to a trusted endpoint and `WEBHOOK_FORMAT=discord` for JSON or `ntfy` for plain text. An expiry sends one generic notification without library details.
- All saves includes unfiled and private saves. Exclude collections in Settings. Changes apply at the next successful sync. A save in an included and an excluded collection stays. Collaborator content absent from All elements is ignored.
- Each pass visits the library and collection lists. Only new or changed files need downloads. The site may withhold attachments or limit nested lists. An incomplete page, duplicate ID, wrong account, failed download or unsupported media host prevents publication. An observed removal triggers another library traversal before deletion. Counts are checked when provided. Empty lists require an explicit zero. The first-seen date is local.
- A successful refresh removes unsaved and excluded-only records and their unreferenced files. There is no archive trash. Hyperboard privately copies media when a user adds a note or tag. Such references become local to Hyperboard when removed upstream. Keep independent backups.
- The archive stores the file supplied by the Cosmos page. Source sites may have higher-resolution versions. Current limits are 150 MiB per image, 1 GiB per video and 30 MiB for video posters. Unexpected formats or missing data can stop a sync.

## Connect Hyperboard

Create a read-only token under Settings and copy it once. Configure `COSMOS_ARCHIVE_URL` on the Hyperboard server with the origin Hyperboard can reach, such as `http://127.0.0.1:4326` for native services or `http://cosmos-archive:3000` on a shared Docker network. Restart Hyperboard, open Settings, and connect Cosmos Archive using the token. Hyperboard polls independently. Refresh the Hyperboard source after an archive sync to see it immediately.

Bearer access covers the entire included archive, including private collections. `GET /v1/changes?cursor=0` returns changes, collections, expiry status, a cursor and a continuation flag. `GET /api/items/{id}/media/{index}` streams the original with Range support. Append `?preview=1` for JPEG. Replacing a token invalidates its predecessor. Never share the token or put it in a URL.

## Checks

Run `npm test` for the store, scheduler and HTTP checks. Run `npm run test:browser` to exercise the signed-in page reader against a local synthetic site and `npm run test:ui` for the archive’s own pages. Run `npm run test:cosmos` in a sibling Hyperboard checkout with its Playwright Chromium installed for the cross-service test. The tests use synthetic libraries and temporary storage. A live account and actual Unraid volume require separate validation.
