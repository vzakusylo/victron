//! Node 26: Shell scripts for packing and mailing data.
function backupTimeoutFallback() {
    const [seconds, command, ...args] = process.argv.slice(1);
    // Tar and rsync can start helpers; signal the entire child process group.
    const child = require('child_process').spawn(command, args, { detached: true, stdio: 'inherit' });
    const signalGroup = signal => {
        if (!child.pid) return;
        try {
            process.kill(-child.pid, signal);
        } catch (error) {
            if (error.code !== 'ESRCH') throw error;
        }
    };
    let stopping = false;
    const stop = status => {
        if (stopping) return;
        stopping = true;
        clearTimeout(timer);
        signalGroup('SIGTERM');
        setTimeout(() => {
            signalGroup('SIGKILL');
            process.exitCode = status;
        }, 5000);
    };
    const timer = setTimeout(() => stop(124), Number(seconds) * 1000);
    for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
        process.on(signal, () => stop(143));
    }
    child.on('error', error => {
        console.error(error.message);
        process.exitCode = error.code === 'ENOENT' ? 127 : 126;
    });
    child.on('close', (code, signal) => {
        if (stopping) return;
        clearTimeout(timer);
        if (code !== null && code >= 0) process.exitCode = code;
        else if (signal) process.exitCode = 128 + require('os').constants.signals[signal];
    });
}

function backupTimeoutLines() {
    return [
        'if command -v timeout >/dev/null 2>&1 && timeout -k 5 1 true >/dev/null 2>&1; then',
        '  timeout -k 5 "$LEFT" "$@"',
        'elif command -v busybox >/dev/null 2>&1 && busybox timeout -k 5 1 true >/dev/null 2>&1; then',
        '  busybox timeout -k 5 "$LEFT" "$@"',
        'else',
        '  node -e ' + shellQuote('(' + backupTimeoutFallback.toString() + ')()') + ' -- "$LEFT" "$@"',
        'fi'
    ];
}

function datedMailPacking(dayList, osloDays, period) {
    return [
        'uptime_seconds() { read -r UP REST < /proc/uptime && printf "%s\\n" "${UP%%.*}"; }',
        'START=$(uptime_seconds) || fail "Could not read the archive clock"',
        'BUDGET=' + MAIL_PACK_SECONDS,
        'DEADLINE=$((START + BUDGET))',
        'bounded() {',
        '  NOW=$(uptime_seconds) || { echo "Could not read the archive clock" >&2; return 125; }',
        '  LEFT=$((DEADLINE - NOW))',
        '  [ "$LEFT" -gt 0 ] || return 124',
        ...backupTimeoutLines().map(line => '  ' + line),
        '}',
        'command_failed() {',
        '  DETAIL=$(tail -c 512 "$E" | tail -n 1 | tr "\\r\\t" "  ")',
        '  fail "$2 (exit $1)${DETAIL:+: $DETAIL}"',
        '}',
        'check_timeout() {',
        '  case "$1" in',
        '    124) fail "Data archive interrupted: $2 timed out after $BUDGET s (archive time budget)" ;;',
        '    137) command_failed "$1" "Data archive interrupted (SIGKILL or timed out after $BUDGET s): $2" ;;',
        '    143) command_failed "$1" "Data archive interrupted (SIGTERM): $2" ;;',
        '    125|126|127) command_failed "$1" "Could not run $2" ;;',
        '  esac',
        '}',
        'CORE="$L"; OPT=""; LEFT_OUT=""',
        'AIR=""; TEMP=""; EVENTS=""; CATALOG=""',
        'for d in ' + dayList.join(' ') + '; do',
        '  f="$G/air/$d.csv"; if [ -f "$f" ]; then AIR="$AIR $f"; elif [ -f "$f.gz" ]; then AIR="$AIR $f.gz"; fi',
        '  f="$G/sensor-events/$d.jsonl"; if [ -f "$f" ]; then EVENTS="$EVENTS $f"; elif [ -f "$f.gz" ]; then EVENTS="$EVENTS $f.gz"; fi',
        'done',
        'for d in ' + osloDays.join(' ') + '; do',
        '  f="$G/temperatures/$d.jsonl"; [ ! -f "$f" ] || TEMP="$TEMP $f"',
        'done',
        '[ ! -f "$G/temperatures/catalog.json" ] || CATALOG="$G/temperatures/catalog.json"',
        '[ -n "$CORE$AIR$TEMP$EVENTS$CATALOG" ] || fail "No data files found for ' + period + '"',
        'pack() {',
        '  # Accept the recorder changing a file during packing, as long as tar is readable.',
        '  LC_ALL=C bounded tar -czf "$T" "$@" 2>"$E"; RC=$?; check_timeout "$RC" "archive packing (tar)"',
        '  if [ "$RC" -ne 0 ]; then',
        '    [ "$RC" -eq 1 ] && [ -s "$T" ] && grep -q "^tar: .*: file changed as we read it$" "$E" &&',
        '      ! grep -qv "^tar: .*: file changed as we read it$" "$E" || command_failed "$RC" "Archive packing failed (tar)"',
        '  fi',
        '  bounded tar -tzf "$T" >/dev/null 2>"$E"; RC=$?; check_timeout "$RC" "archive verification (tar)"',
        '  [ "$RC" -eq 0 ] || command_failed "$RC" "Archive verification failed (tar)"',
        '  SZ=$(wc -c < "$T") || fail "Could not read the data archive size"',
        '}',
        'fits() { [ "$SZ" -le ' + MAIL_MAX_BYTES + ' ]; }',
        'if [ -n "$CORE" ]; then',
        '  pack $CORE',
        '  fits || fail "Core data alone is too large for e-mail: $SZ bytes (max 18 MiB). Use a shorter period or download a full backup."',
        'fi',
        'OPT="$EVENTS $TEMP $CATALOG $AIR"',
        'pack_selected() {',
        '  set -- $CORE $OPT',
        '  [ "$#" -gt 0 ] || fail "No data files fit the 18 MiB e-mail limit"',
        '  pack "$@"',
        '}',
        'if [ -n "$EVENTS$TEMP$CATALOG$AIR" ]; then pack_selected; fi',
        // Use compressed sizes to pick a batch; only the full archive can prove it fits.
        'largest_first() {',
        '  for f do printf "%s %s\\n" "$(wc -c < "$f")" "$f"; done | LC_ALL=C sort -k1,1nr -k2,2 | awk \'{print $2}\'',
        '}',
        'omit() {',
        '  KEPT=""; for p in $OPT; do [ "$p" = "$1" ] || KEPT="$KEPT $p"; done; OPT="$KEPT"',
        '  LEFT_OUT="$LEFT_OUT ${1#"$G/"}"',
        '}',
        'omit_optional() {',
        '  f="$1"',
        '    omit "$f"',
        '    case "$f" in "$G"/temperatures/*.jsonl)',
        '      # Keep the shared catalogue only while at least one selected temperature day remains.',
        '      case "$OPT" in *" $G/temperatures/"*.jsonl*) ;; *) [ -z "$CATALOG" ] || omit "$CATALOG";; esac ;;',
        '    esac',
        '}',
        'drop_until_fits() {',
        '  if fits || [ "$#" -eq 0 ]; then return; fi',
        '  set -- $(largest_first "$@")',
        '  NEED=$((SZ - ' + MAIL_MAX_BYTES + '))',
        '  NL=$(printf "\\nx"); NL=${NL%x}',
        '  while [ "$#" -gt 0 ] && [ "$NEED" -gt 0 ]; do',
        // Time gzip directly and capture its status on fd 3, outside the byte-counting pipe.
        '    EST=$( { { bounded gzip -c "$1" 2>"$E"; printf "%s\\n" "$?" >&3; } | wc -c; } 3>&1 )',
        '    RC=${EST%%"$NL"*}; EST=${EST#*"$NL"}; check_timeout "$RC" "archive size estimation (gzip)"',
        '    [ "$RC" = 0 ] && [ -n "$EST" ] || command_failed "$RC" "Could not estimate the compressed archive size (gzip)"',
        '    NEED=$((NEED - EST))',
        '    omit_optional "$1"',
        '    shift',
        '  done',
        '  pack_selected',
        '  if fits || [ "$#" -eq 0 ]; then return; fi',
        // If the estimate came up short, retry one file at a time, then drop the rest of the set.
        '  TRY=0',
        '  while [ "$#" -gt 0 ] && [ "$TRY" -lt ' + DROP_RETRIES + ' ]; do',
        '    omit_optional "$1"; shift; TRY=$((TRY + 1))',
        '    pack_selected',
        '    if fits; then return; fi',
        '  done',
        '  for item do omit_optional "$item"; done',
        '  [ "$#" -eq 0 ] || pack_selected',
        '}',
        'drop_until_fits $EVENTS',
        'drop_until_fits ${TEMP:-$CATALOG}',
        'drop_until_fits $AIR'
    ];
}

// Packs the dated logs (0 = all of grid-control-logs) and mails them.
function buildMailScript(days, auto, nowTs) {
    const dayList = [];
    const months = [];
    for (let k = days; days > 0 && k >= 0; k -= 1) {
        const d = new Date(nowTs - k * 24 * 3600 * 1000).toISOString();
        dayList.push(d.slice(0, 10));
        if (months.indexOf(d.slice(0, 7)) < 0) {
            months.push(d.slice(0, 7));
        }
    }
    const stamp = new Date(nowTs).toISOString().replace(/[-:]/g, '').slice(0, 13).replace('T', '-');
    const period = days > 0 ? dayList[0] + ' … ' + dayList[dayList.length - 1] + ' (UTC days)' : 'all history';
    const name = 'grid-data-' + stamp + (days > 0 ? '-' + days + 'd' : '-all') + '.tar.gz';
    const mail = {
        subject: 'Cerbo GX data archive: ' + (days > 0 ? 'last ' + days + ' days' : 'all history') + ' (' + zoneText(nowTs).slice(4, 14) + ')',
        text: [
            (auto ? 'Weekly' : 'Requested') + ' archive of the energy and heating data of the Cerbo GX.',
            'Period: ' + period + '.',
            '',
            'Contents (grid-control-logs/):',
            '- energy-YYYY-MM.csv: energy history per hour (grid, battery, PV, tariff tier)',
            '- heatpump/YYYY-MM-DD/HH.csv(.gz): heat pump recorder, values per change',
            '- automations/YYYY-MM-DD.jsonl: automation log (heat pump rules, DHW controller, errors)',
            '- grid-control-YYYY-MM-DD.log, heatpump-YYYY-MM-DD.log, energy-YYYY-MM-DD.log: daily logs where present',
            ...(days > 0 ? [
                '- air/YYYY-MM-DD.csv: air readings (same UTC dates as the core logs)',
                '- temperatures/YYYY-MM-DD.jsonl and temperatures/catalog.json: sensor readings and catalogue (Europe/Oslo dates)',
                '- sensor-events/YYYY-MM-DD.jsonl: sensor events (same UTC dates as the core logs)'
            ] : []),
            '',
            'This is a data copy only. A full device backup (settings, flows, drivers) is made on the Backup tab.'
        ].join('\n')
    };
    const lines = [
        'G="grid-control-logs"',
        'cd "' + LOGS_PARENT + '" || fail "Cannot open ' + LOGS_PARENT + '"',
        '[ -d "$G" ] || fail "No data files found for ' + period + '"',
        // Only sweep shared temp paths while holding the archive lock.
        'if command -v flock >/dev/null 2>&1; then',
        '  exec 9<"$G" || fail "Cannot open the data archive lock"',
        '  flock -n -x 9 || fail "Another data archive mail is running; try again when it has finished"',
        '  rm -f /tmp/grid-data-*.tar.gz /tmp/grid-data-mail.json || fail "Cannot clean up old mail files"',
        '  for D in /tmp/grid-data-mail.*; do',
        '    [ -d "$D" ] && [ ! -L "$D" ] || continue',
        '    rm -f "$D"/grid-data-*.tar.gz "$D/mail.json" "$D/mail-result.json" "$D/mail-stderr" || fail "Cannot clean up old mail staging files"',
        '    rmdir "$D" 2>/dev/null || :',
        '  done',
        'else',
        '  echo "@@LOG flock unavailable; skipping stale mail sweep"',
        'fi',
        'W=$(mktemp -d /tmp/grid-data-mail.XXXXXX) || fail "Cannot create mail staging directory"',
        'T="$W/' + name + '"; M="$W/mail.json"; A="$W/mail-result.json"; E="$W/mail-stderr"',
        'trap \'rm -f "$T" "$M" "$A" "$E"; rmdir "$W"\' EXIT',
        'report_mail() {',
        '  printf "@@MAIL %s\\n" "$MAIL_RESULT"',
        '  echo "@@MAILNAME ' + name + '"',
        '  list_backups',
        '}',
        // The sender writes its receipt directly; a pending signal can run before the next shell command.
        'read_mail_result() { [ -f "$A" ] && IFS= read -r MAIL_RESULT < "$A"; }',
        'mail_interrupted() {',
        '  trap "" HUP INT TERM',
        '  if read_mail_result && [ "$MAIL_RESULT" = \'{"ok":true}\' ]; then report_mail; exit 0; fi',
        '  echo "@@ERROR Data archive interrupted (stopped or timed out)"',
        '  list_backups',
        '  exit 1',
        '}',
        'trap mail_interrupted HUP INT TERM',
        'L=""',
        'addm() { [ -e "$1" ] && L="$L $1"; return 0; }'
    ];
    if (days > 0) {
        const oslo = zoneParts(nowTs);
        const osloDays = dayList.map((_, i) => new Date(Date.UTC(oslo.y, oslo.mo, oslo.d - days + i)).toISOString().slice(0, 10));
        lines.push('for d in ' + dayList.join(' ') + '; do addm "$G/heatpump/$d"; f="$G/automations/$d.jsonl"; if [ -f "$f" ]; then addm "$f"; else addm "$f.gz"; fi; addm "$G/energy-$d.log"; addm "$G/grid-control-$d.log"; addm "$G/heatpump-$d.log"; done');
        lines.push('for m in ' + months.join(' ') + '; do addm "$G/energy-$m.csv"; done');
        lines.push(...datedMailPacking(dayList, osloDays, period),
            'fits || fail "Data archive still exceeds the 18 MiB e-mail limit"');
    }
    else {
        lines.push(
            'addm "$G"',
            '[ -n "$L" ] || fail "No data files found for ' + period + '"',
            // The recorder may append to the current hour while tar reads it.
            'tar -czf "$T" $L 2>/dev/null; tar -tzf "$T" >/dev/null 2>&1 || { rm -f "$T"; fail "Data archive could not be created"; }',
            'SZ=$(wc -c < "$T")'
        );
    }
    if (days > 0) {
        lines.push(
            'FILES=$(bounded tar -tzf "$T" 2>"$E"); RC=$?; check_timeout "$RC" "archive listing (tar)"',
            '  [ "$RC" -eq 0 ] || command_failed "$RC" "Could not list the data archive (tar)"',
            'echo "@@MAILSIZE $SZ"; echo "@@MAILFILES $(printf "%s\\n" "$FILES" | grep -c -v /$)"'
        );
    }
    else {
        lines.push('echo "@@MAILSIZE $SZ"; echo "@@MAILFILES $(tar -tzf "$T" | grep -c -v /$)"');
    }
    if (days === 0) {
        lines.push('[ "$SZ" -le ' + MAIL_MAX_BYTES + ' ] || { rm -f "$T"; fail "Data archive is too large for e-mail: $SZ bytes. Use a shorter period or the Download of a full backup."; }');
    }
    if (days > 0) {
        // The text field is last. Omitted paths consist only of fixed set names and ISO dates.
        lines.push(
            '{',
            '  printf \'%s\' ' + shellQuote(JSON.stringify(mail).slice(0, -2)),
            '  if [ -n "$LEFT_OUT" ]; then',
            '    printf \'%s\' \'\\n\\nLeft out to fit the 18 MiB e-mail limit (set/file):\'',
            '    for f in $LEFT_OUT; do printf \'%s%s\' \'\\n- \' "$f"; done',
            '  fi',
            '  printf \'"}\\n\'',
            '} > "$M" || fail "Cannot write data archive mail"'
        );
    }
    else {
        lines.push("cat > \"$M\" <<'GRID_MAIL_EOF'", JSON.stringify(mail), 'GRID_MAIL_EOF');
    }
    if (days > 0) lines.push('BUDGET=' + MAIL_SEND_SECONDS, 'DEADLINE=$((START + BUDGET))');
    lines.push(
        '( ' + (days > 0 ? 'bounded ' : '') + 'node ' + MAIL_TOOL + ' --file "$M" --attach "$T" > "$A" 2> "$E" )',
        'RC=$?',
        'trap "" HUP INT TERM',
        'read_mail_result || MAIL_RESULT=""',
        ...(days > 0 ? [
            '[ "$MAIL_RESULT" = \'{"ok":true}\' ] || check_timeout "$RC" "archive delivery (node)"',
            '[ -n "$MAIL_RESULT" ] || command_failed "$RC" "Archive delivery returned no receipt (node)"'
        ] : ['if [ -z "$MAIL_RESULT" ] && [ -s "$E" ]; then printf "@@ERROR %s\\n" "$(tail -n 1 "$E")"; fi']),
        'report_mail'
    );
    return scriptPrelude() + '\n' + lines.join('\n');
}
