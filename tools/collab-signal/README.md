# collab-signal

The signalling relay for `?collab=webrtc` rooms. Browsers use it to find each other and to exchange
the connection details they need for a direct link. After that nothing goes through it.

It is one file with one dependency (`ws`). It keeps who is in which room in memory and stores
nothing. What it passes on is encrypted in the browser with a key it does not have
([docs/collab.md](../../docs/collab.md#what-the-signalling-server-can-see-and-do)).

## On your own machine

```bash
pnpm run collab:signal
```

Then, in another terminal, start the app. `pnpm run dev:fast` uses `ws://localhost:8787` unless
`VITE_COLLAB_SIGNAL_URL` says otherwise. Open the app with `?collab=webrtc` and press **SHARE**.

## Next to storage.noahcohn.com

1. Copy this directory to the server and install its dependency:

   ```bash
   npm install --omit=dev
   ```

2. Run it as a service, `/etc/systemd/system/collab-signal.service`. `HYPHON_SIGNAL_ORIGINS` is the
   address people open the app at (scheme and host, no path; commas between several). Without it,
   only pages on the same machine may connect.

   ```ini
   [Unit]
   Description=Hyphon collab signalling
   After=network.target

   [Service]
   ExecStart=/usr/bin/node /opt/collab-signal/server.mjs
   Environment=PORT=8787 HYPHON_SIGNAL_ORIGINS=https://app.example.com
   DynamicUser=yes
   ProtectSystem=strict
   ProtectHome=yes
   NoNewPrivileges=yes
   MemoryMax=256M
   Restart=always

   [Install]
   WantedBy=multi-user.target
   ```

3. Put it behind the nginx that already has the certificate. Access logs would record addresses, so
   they are off here:

   ```nginx
   # in http { }
   limit_conn_zone $binary_remote_addr zone=collab:1m;

   # in the server { } for storage.noahcohn.com
   location = /collab-signal {
       proxy_pass http://127.0.0.1:8787/;
       proxy_http_version 1.1;
       proxy_set_header Upgrade $http_upgrade;
       proxy_set_header Connection "upgrade";
       proxy_read_timeout 90s;
       limit_conn collab 20;
       access_log off;
   }
   ```

4. Build the app with the address:

   ```bash
   VITE_COLLAB_SIGNAL_URL=wss://storage.noahcohn.com/collab-signal pnpm run build
   ```

`GET /healthz` on the port answers `ok`. A restart is harmless: people who are connected stay
connected, and their browsers join the relay again by themselves.

## Limits

8 people in a room, 2,000 sockets, 24 KB for one message, 20 messages and 16 KB per second for each
socket (bursts of 400 and 1 MB). A socket that sends anything else than the protocol is closed.
Nothing is logged but the line at the start.
