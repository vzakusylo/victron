# GX telemetry in Grafana

Node-RED batches temperatures, signed grid and battery power, battery state of charge, the controller's ESS setpoint, and (when the hour-budget planner emits a plan) the current hour's used and allowed Wh. It sends a batch at most every 10 seconds to an existing InfluxDB 2.x installation. It skips stale or invalid readings and drops a failed batch, waiting 60 seconds before trying again. The writer does not use MQTT or write back to the grid controller.

## Enable the GX writer

Create a token with **write-only** access to the telemetry bucket (`gx`). In the private `.node-red/settings-user.js`, before its existing export, set:

```js
process.env.VICTRON_INFLUX_URL = 'http://<INFLUX_LAN_HOST>:8086';
process.env.VICTRON_INFLUX_ORG = '<INFLUX_ORG>';
process.env.VICTRON_INFLUX_BUCKET = '<INFLUX_BUCKET>';
process.env.VICTRON_INFLUX_TOKEN = '<WRITE_ONLY_TOKEN>';
```

Run **Deploy Victron secrets** with the updated `SECRETFILE_SETTINGS_USER_JS`, following [the secret deployment procedure](../scripts/SECRETS.md). If any value is missing, the writer displays `not configured` and sends nothing. On the InfluxDB host, allow TCP 8086 only from the home LAN. This HTTP connection carries the token in plaintext; never expose it to the internet. InfluxDB backups are not set up.

For an owner-operated connectivity check from the GX, replace the placeholders and enter the write token at the hidden prompt. Expect `204`; this stores one probe point, not shown in Grafana.

```sh
read -r -s -p 'Influx write token: ' token
printf '\n'
printf 'Authorization: Token %s\n' "$token" | curl -sS -o /dev/null -w '%{http_code}\n' \
  --header @- --header 'Content-Type: text/plain; charset=utf-8' \
  --data-binary 'gx_writer_probe value=1' \
  'http://<INFLUX_LAN_HOST>:8086/api/v2/write?org=<URL_ENCODED_ORG>&bucket=<URL_ENCODED_BUCKET>&precision=s'
unset token
```

## Start Grafana on the PC

Create a separate **read-only** token for the bucket in the InfluxDB UI, not an administrator token. In `tools/grafana`, copy `.env.example` to `.env`; fill in the LAN URL, org, bucket (`gx`) and read token. Keep `.env` local and out of Git.

```powershell
Copy-Item .env.example .env
# Fill in .env before starting Grafana.
docker compose up -d
```

Open `http://127.0.0.1:3001` and the **GX telemetry** dashboard. Change the initial Grafana admin password when prompted. Grafana binds to loopback, queries InfluxDB using Flux, and does not access the GX. The budget panel plots the last reported used Wh and allowance for each hour; it stays empty when the planner is disabled. The ESS panel shows the controller's desired value, not a device readback.

The unit tests exercise the write request with synthetic values and check the provisioned dashboard against those measurements. An isolated Test GX smoke test wrote and queried synthetic temperature, electrical and hour-budget data in a throwaway InfluxDB 2.9.1 container. Regular scenario runs leave the writer unconfigured. The Rooms scenario separately verifies virtual temperature registration on the simulated GX bus.
