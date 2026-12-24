#!/bin/sh
# CPU / memory / swap readout for the tab bar's right side (ui.tab_bar_right in config.toml).
# Herdr keeps only the last line and strips escape sequences, so this is plain text.
set -u

cache="${XDG_CACHE_HOME:-$HOME/.cache}/herdr"
state="$cache/cpu.state"
icon_cpu=$(printf '\357\213\233')   # nf-fa-microchip U+F2DB
icon_mem=$(printf '\357\224\270')   # nf-fa-memory    U+F538
icon_swap=$(printf '\357\203\254')  # nf-fa-exchange  U+F0EC

# "<total> <idle+iowait>" of the first line of /proc/stat.
sample() {
    awk '/^cpu / { t = 0; for (i = 2; i <= NF; i++) t += $i; print t, $5 + $6 }' /proc/stat
}

cpu_pct() {
    prev=""
    [ -r "$state" ] && prev=$(cat "$state" 2>/dev/null)
    now=$(sample)
    if [ -z "$prev" ]; then          # cold start: sample a short window now
        sleep 0.2
        prev=$now
        now=$(sample)
    fi
    mkdir -p "$cache" 2>/dev/null
    printf '%s\n' "$now" >"$state" 2>/dev/null
    set -- $prev $now                # prev_total prev_idle now_total now_idle
    [ $# -eq 4 ] || { echo 0; return; }
    awk -v t0="$1" -v i0="$2" -v t1="$3" -v i1="$4" 'BEGIN {
        dt = t1 - t0
        if (dt <= 0) { print 0; exit }
        printf "%d", 100 * (dt - (i1 - i0)) / dt + 0.5
    }'
}

mem_pct() {
    awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END {
        if (t > 0) printf "%d", 100 * (t - a) / t + 0.5
        else print 0
    }' /proc/meminfo
}

swap_pct() {
    awk '/^SwapTotal:/ { t = $2 } /^SwapFree:/ { f = $2 } END {
        if (t > 0) printf "%d", 100 * (t - f) / t + 0.5
        else print 0
    }' /proc/meminfo
}

[ -r /proc/stat ] && [ -r /proc/meminfo ] || exit 0
printf '%s %2d%%  %s %2d%%  %s %2d%%\n' "$icon_cpu" "$(cpu_pct)" "$icon_mem" "$(mem_pct)" "$icon_swap" "$(swap_pct)"
