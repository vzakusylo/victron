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

## Start Grafana on omarchy

Create a separate **read-only** token for the bucket in the InfluxDB UI. On omarchy, put it in `~/.config/influxdb-gx/credentials.env` as `INFLUX_GRAFANA_READ_TOKEN`, then run this from `tools/grafana`. The helper never prints the token, rejects values matching the GX write or admin token in the credentials file, and writes the Git-ignored `.env` with mode `600`. It defaults to org `home` and bucket `gx`; set `INFLUX_ORG`, `INFLUX_BUCKET`, or `CREDS` to override them.

```sh
INFLUX_URL='http://<INFLUX_LAN_HOST>:8086' ./write-env.sh
docker compose up -d
```

If Grafana cannot reach InfluxDB running on the Docker host and UFW is blocking the connection, the owner can allow TCP 8086 from Docker's private address range:

```sh
sudo ufw allow from 172.16.0.0/12 to any port 8086 proto tcp
```

Grafana binds to `127.0.0.1:3001` on omarchy by default. From your PC, open an SSH tunnel:

```sh
ssh -N -L 127.0.0.1:3001:127.0.0.1:3001 <SSH_USER>@<OMARCHY_SSH_HOST>
```

Open `http://127.0.0.1:3001` on your PC and select **GX telemetry**. Change the initial Grafana admin password when prompted. To opt out of loopback binding, set `GRAFANA_BIND` in `.env` to a trusted, firewalled interface address. Grafana queries InfluxDB using Flux and does not access the GX. The budget panel plots the last reported used Wh and allowance for each hour; it stays empty when the planner is disabled. The ESS panel shows the controller's desired value, not a device readback.

The unit tests exercise the write request with synthetic values and check the provisioned dashboard against those measurements. An isolated Test GX smoke test wrote and queried synthetic temperature, electrical and hour-budget data in a throwaway InfluxDB 2.9.1 container. Regular scenario runs leave the writer unconfigured. The Rooms scenario separately verifies virtual temperature registration on the simulated GX bus.
