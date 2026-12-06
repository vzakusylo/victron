#!/usr/bin/env bash
# Write tools/grafana/.env for the Grafana stack on omarchy from the owner's InfluxDB credentials file.
# Reads INFLUX_GRAFANA_READ_TOKEN (read-only token for bucket `gx`) without ever printing it.
#
# Usage (on omarchy, in the repo's tools/grafana folder):
#   INFLUX_URL=http://influx.example.invalid:8086 ./write-env.sh
#
# The .env file is git-ignored and written with mode 600. Re-run to rotate the token.
set -euo pipefail
umask 077

CREDS="${CREDS:-$HOME/.config/influxdb-gx/credentials.env}"
OUT="${OUT:-$(dirname "$0")/.env}"
INFLUX_URL="${INFLUX_URL:?Set INFLUX_URL to the InfluxDB LAN URL}"
INFLUX_ORG="${INFLUX_ORG:-home}"
INFLUX_BUCKET="${INFLUX_BUCKET:-gx}"
GRAFANA_BIND="${GRAFANA_BIND:-127.0.0.1}"

[[ -r "$CREDS" ]] || { echo "Cannot read $CREDS" >&2; exit 1; }

# Read only the one key; no `source` of the whole file, so no other secret enters this shell.
read_key() {
  grep -E "^[[:space:]]*(export[[:space:]]+)?$1=" "$CREDS" | tail -n 1 \
    | sed -E "s/^[^=]*=//; s/[[:space:]]+$//; s/^[\"']//; s/[\"']$//" || true
}
token="$(read_key INFLUX_GRAFANA_READ_TOKEN)"

if [[ -z "$token" ]]; then
  echo "INFLUX_GRAFANA_READ_TOKEN not found in $CREDS." >&2
  echo "Create a READ token for bucket '$INFLUX_BUCKET' in the InfluxDB UI and add it there first." >&2
  exit 1
fi
if [[ "$token" =~ [[:space:]] ]]; then
  echo "INFLUX_GRAFANA_READ_TOKEN contains whitespace; fix the credentials file." >&2
  exit 1
fi

# Refuse the GX write token or the admin token by value (they must not be used for Grafana).
for other in INFLUX_GX_WRITE_TOKEN INFLUX_ADMIN_TOKEN; do
  v="$(read_key "$other")"
  if [[ -n "$v" && "$v" == "$token" ]]; then
    echo "INFLUX_GRAFANA_READ_TOKEN equals $other; use a separate read-only token." >&2
    exit 1
  fi
done
unset v

# Optional live check: the token must be able to read the bucket (HTTP 200 on a tiny Flux query).
if command -v curl >/dev/null; then
  code="$(printf 'Authorization: Token %s\n' "$token" | curl -s -o /dev/null -w '%{http_code}' -m 10 -X POST \
    "$INFLUX_URL/api/v2/query?org=$INFLUX_ORG" \
    -H @- -H 'Content-Type: application/vnd.flux' \
    --data "from(bucket:\"$INFLUX_BUCKET\") |> range(start:-1m) |> limit(n:1)" || true)"
  case "$code" in
    200) echo "Read token works for bucket '$INFLUX_BUCKET'." ;;
    401|403) echo "InfluxDB refused the read token (HTTP $code)." >&2; exit 1 ;;
    *) echo "Warning: could not verify the token (HTTP ${code:-none}); writing .env anyway." >&2 ;;
  esac
fi

tmp="$(mktemp "${OUT}.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
{
  echo "INFLUX_URL=$INFLUX_URL"
  echo "INFLUX_ORG=$INFLUX_ORG"
  echo "INFLUX_BUCKET=$INFLUX_BUCKET"
  echo "INFLUX_READ_TOKEN=$token"
  echo "GRAFANA_BIND=$GRAFANA_BIND"
} > "$tmp"
chmod 600 "$tmp"
mv "$tmp" "$OUT"
trap - EXIT
unset token
echo "Wrote $OUT (mode 600). Start Grafana with: docker compose up -d"
