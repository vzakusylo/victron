#!/usr/bin/env bash
set -u
umask 077
export LC_ALL=C
cd -- "${1:-$HOME/gx-backups}" || exit 1
exec 9>.join.lock
flock -n 9 || exit 1
shopt -s nullglob

regular() { [[ -f $1 && ! -L $1 ]]; }

matches() {
    local sum
    regular "$1" && [[ $(stat -c %s -- "$1") == "$2" ]] &&
        sum=$(sha256sum < "$1") && [[ ${sum%% *} == "$3" ]]
}

join_parts() (
    dir=$1
    manifest=$dir/MANIFEST
    [[ $(stat -c %s -- "$manifest") -le 512 ]] || return 1
    mapfile -t fields < "$manifest" || return 1
    [[ ${#fields[@]} == 5 ]] || return 1
    name=${fields[0]} bytes=${fields[1]} digest=${fields[2]} count=${fields[3]} size=${fields[4]}
    [[ $name =~ ^[A-Za-z0-9._-]+\.tar\.gz$ && $digest =~ ^[0-9a-f]{64}$ &&
        $bytes =~ ^(0|[1-9][0-9]{0,14})$ && $count =~ ^(0|[1-9][0-9]{0,8})$ &&
        $size == 1048576 && $dir == "parts-$name.$digest" ]] || return 1
    (( count == (bytes + size - 1) / size )) || return 1
    if matches "$name" "$bytes" "$digest"; then
        # A lost acknowledgement can cause a manifest-only replay after a successful join.
        rm -r -- "$dir"
        return
    fi
    [[ ! -e $name && ! -L $name ]] || return 1
    sums=$dir/SHA256SUMS
    regular "$sums" || return 1
    exec 3< "$sums" || return 1
    for ((i=0; i<count; i++)); do
        printf -v part 'part.%03d' "$i"
        regular "$dir/$part" || return 1
        IFS= read -r line <&3 || return 1
        [[ ${line:0:64} =~ ^[0-9a-f]{64}$ && ${line:64} == "  $part" ]] || return 1
        expected=$(( bytes - i * size ))
        (( expected <= size )) || expected=$size
        [[ $(stat -c %s -- "$dir/$part") == "$expected" ]] || return 1
    done
    line=
    if IFS= read -r line <&3 || [[ -n $line ]]; then return 1; fi
    exec 3<&-
    if (( count > 0 )); then (cd -- "$dir" && sha256sum -c --strict --status SHA256SUMS) || return 1; fi

    tmp=$(mktemp -- .join.XXXXXXXX) || return 1
    trap 'rm -f -- "$tmp"' EXIT
    for ((i=0; i<count; i++)); do
        printf -v part 'part.%03d' "$i"
        cat -- "$dir/$part" >> "$tmp" || return 1
    done
    matches "$tmp" "$bytes" "$digest" || return 1
    ln -T -- "$tmp" "$name" || return 1
    rm -r -- "$dir"
)

status=0
for dir in parts-*; do
    [[ -d $dir && ! -L $dir ]] && regular "$dir/MANIFEST" || continue
    if ! join_parts "$dir"; then
        # Never follow an uploaded marker symlink.
        marker=$(mktemp -- "$dir/.join-failed.XXXXXXXX") &&
            printf '%s\n' 'Join failed: check manifest, parts, disk space and destination.' > "$marker" &&
            mv -fT -- "$marker" "$dir/JOIN-FAILED"
        printf 'Join failed: %s\n' "$dir" >&2
        status=1
    fi
done
exit "$status"
