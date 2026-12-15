# shellcheck shell=bash
# The analyzer's scripts/local-env.sh at v2.0.0, reduced to the function piSettings calls.

wsa_load_local_env() {
    local file="${WSA_LOCAL_ENV:-$REPO/local.env}" var val
    for var in QNX_SDP_DIR QNX_CONFIG_DIR WSA_QNX_DEMO_EULA; do
        val="${!var:-}"
        case "$val" in
            ''|/*) ;;
            *) printf -v "$var" '%s/%s' "$PWD" "$val" ;;
        esac
    done
    WSA_LOCAL_ENV_DIR="$REPO"
    if [ -f "$file" ]; then
        WSA_LOCAL_ENV_DIR="$(cd "$(dirname "$file")" && pwd)"
        # shellcheck source=/dev/null
        . "$file"
    elif [ -n "${WSA_LOCAL_ENV:-}" ]; then
        echo "error: WSA_LOCAL_ENV=$WSA_LOCAL_ENV doesn't exist" >&2
        exit 1
    fi
}
