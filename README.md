# DraftMyListing

Turns a few photos into a scheduled eBay auction, from a chat with Claude or
ChatGPT. A custom MCP server for one household, hosted on a Synology NAS.

**Status:** prototype, tested against a stand-in for eBay. An assistant can draft
an item from photos, price it, take the photos through a one-time link, and have
eBay check it. Creating real listings is switched off until a scheduled auction
and a safe cancel are proven live (see
[`docs/implementation-plan.md`](docs/implementation-plan.md)).

## Run it locally

Needs Node 24 and npm.

```sh
npm ci
npm run check          # format, lint, type check, tests
```

To start the server, create a settings file outside the repo from
[`.env.example`](.env.example) (at least `DRAFTMYLISTING_PUBLIC_URL`,
`DRAFTMYLISTING_HOUSEHOLD_PASSWORD`, `DRAFTMYLISTING_DATA_DIR`), then:

```sh
DRAFTMYLISTING_ENV_FILE=/path/to/runtime.env npm start
```

The MCP endpoint is `<public URL>/mcp`. `npm run dml -- health` checks a running
server and the eBay connection.

## Check with the real eBay first

Before deploying, have eBay check a sample auction with the real keys. This
uploads one photo to eBay's picture hosting and never creates a listing. It
needs Node 24 but no `npm ci`:

```powershell
node src\cli\check-ebay.ts C:\Sidecar\draftmylisting\runtime.env C:\path\to\photo.jpg
```

## Deploy to the NAS

From the Windows workstation, with the NAS SSH key at `%USERPROFILE%\.ssh\nas_key`
(the same key and `DockerDeploy` user as job-agent) and the NAS address and SSH
port in `C:\Sidecar\nas-ssh\.config`, as two lines: `Host <address>` and
`Port <number>`. `-NasHost` and `-SshPort` override the file.

1. **Settings file.** Copy [`.env.example`](.env.example) to a file **outside the
   repo**, `C:\Sidecar\draftmylisting\runtime.env`, and fill in
   at least `DRAFTMYLISTING_PUBLIC_URL` (the `https://…:1519` address from step 3),
   `DRAFTMYLISTING_HOUSEHOLD_PASSWORD` (12+ characters) and the `EBAY_*`
   production keys. Add your `DRAFTMYLISTING_POSTAL_CODE`, and leave
   `DRAFTMYLISTING_CREATE_LISTINGS=off` for practice mode. Leave `DRAFTMYLISTING_DATA_DIR` empty; the container sets it.
2. **Deploy** the committed code, uploading the settings the first time or
   whenever they change:

   ```powershell
   .\scripts\deploy-synology.ps1 -SettingsFile C:\Sidecar\draftmylisting\runtime.env
   .\scripts\deploy-synology.ps1      # later deploys
   ```

   Everything on the NAS stays on volume 2. The code goes in
   `/volume2/docker/draftmylisting/app` and data in
   `/volume2/docker/draftmylisting/data` (owner-only). The settings go in
   `/volume2/Sidecar/draftmylisting` (owner-only), outside every shared folder.
   The NAS side ([`scripts/install-on-nas.sh`](scripts/install-on-nas.sh)) checks
   the settings before replacing the code, starts the container as the deploy
   user, waits for its health check, then prunes untagged Docker images. Uploads
   are removed whether the deploy passes or fails.
3. **Public address (once, in DSM).** Control Panel → Login Portal → Advanced →
   Reverse Proxy → Create: source `HTTPS`, a new subdomain on your DDNS domain,
   port `1519`; destination `HTTP`, `localhost`, port `8430`. Assign a
   certificate that covers the subdomain. Do **not** proxy port 8431: that is the
   private health check.

Admin commands on the NAS: `sudo docker exec draftmylisting dml health`.

## Documents

Requirements, architecture, UX and the plan are in [`docs/`](docs/); start with
[`AGENTS.md`](AGENTS.md) for the map.

## License

MIT, © DPSystems, LLC. See [`LICENSE`](LICENSE).
