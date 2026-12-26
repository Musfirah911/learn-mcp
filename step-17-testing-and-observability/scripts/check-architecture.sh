#!/usr/bin/env bash
# Checks the boundaries in ARCHITECTURE.md by searching the source. Runs in Git Bash and on Ubuntu.
# Keep this file's line endings as LF. Exit 0: every rule passed. Exit 1: a rule failed, or a check
# could not be done (missing folder or file, failed search, a search that covered no files).
#
# Rules (the numbers match ARCHITECTURE.md; 6 is logging):
#   1 database     only src/db/client.ts imports a driver, runs BEGIN/COMMIT/ROLLBACK, sets
#                  app.tenant_id or uses withClient
#   2 names        only src/tenant/keys.ts builds "org:" strings; only src/state/stub.ts looks up a
#                  Durable Object; "server:limits" only in stub.ts
#   3 secrets      each secret is read only where ARCHITECTURE.md says; every name in
#                  .dev.vars.example is on the list below. .dev.vars and .env files are never read.
#   4 imports      the five folder boundaries
#   5 tool input   no company or user ID field in src/tools/ or src/events/schema.ts
#   6 logging      only src/tenant/tool.ts registers tools and writes tool_call; only three files
#                  call console
#
# WHAT THIS CANNOT CATCH
#   General
#     - Lines that are only a comment are skipped.
#     - Anything split over several lines, or built from pieces at run time.
#   1 database
#     - BEGIN, COMMIT or ROLLBACK that doesn't start a quoted string (for example inside a longer
#       SQL text), or a driver that isn't pg, postgres or @neondatabase/serverless.
#   2 names
#     - A key held in a variable can't be traced back to keys.ts.
#   3 secrets
#     - A secret read under another name, such as env[name].
#     - A secret passed on to another file after it is read.
#     - A new secret is covered only once it is on the list. A name added only to
#       cloudflare.config.ts or .env.example, not to .dev.vars.example, is not noticed.
#   4 imports
#     - An import whose path is built at run time, or written as a path alias (only relative
#       paths are followed).
#     - In widgets/shared/types.ts, an import from src/ must be on one line starting with
#       "import type" or "export type", or it fails.
#   5 tool input
#     - A field under another name (such as owner), written in shorthand ({ orgId }), or in a
#       schema defined in another folder and imported. Backstops: z.strictObject refuses extra
#       fields, and test/tenancy/access.test.ts checks tools/list.
#   6 logging
#     - safeConsole is open to every file, so a tool call logged under another event name, or
#       arguments put in a log line, are not noticed. Backstop: test/security-secrets.test.ts.

set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || { echo "FAIL [setup] cannot enter the step folder"; exit 1; }

failed=0
fail() { echo "FAIL [$1] $2"; failed=1; }
die() { echo "FAIL [$1] $2"; echo "Architecture check could not run."; exit 1; }

for dir in src src/tools src/db src/tenant src/state src/events src/widgets widgets widgets/shared; do
  [ -d "$dir" ] || die setup "folder is missing: $dir"
done
for file in src/db/client.ts src/tenant/keys.ts src/state/stub.ts src/auth/auth.ts src/tenant/tool.ts \
  src/tenant/router.ts src/server.ts src/events/schema.ts src/widgets/resources.ts src/audit.ts \
  src/observability.ts widgets/shared/types.ts widgets/shared/errors.ts widgets/vite.config.ts .dev.vars.example; do
  [ -f "$file" ] || die setup "file is missing: $file"
done

# files_in NAME FOLDER...: fills FILES with the source files under the folders.
files_in() {
  local name=$1 out dir
  shift
  FILES=()
  for dir in "$@"; do
    out=$(find "$dir" \( -name node_modules -o -name dist \) -prune -o -type f \
      \( -name '*.ts' -o -name '*.tsx' -o -name '*.mts' -o -name '*.js' -o -name '*.jsx' -o -name '*.mjs' \) -print) ||
      die "$name" "listing files failed in $dir"
    [ -n "$out" ] || die "$name" "the search covers no files in $dir"
    while IFS= read -r line; do FILES+=("$line"); done <<<"$out"
  done
}

# search PATTERN NAME: prints file:line:text for matching code lines in FILES.
search() {
  local out status
  out=$(grep -nHE -e "$1" -- "${FILES[@]}")
  status=$?
  [ "$status" -le 1 ] || die "$2" "the search failed (grep exit $status)"
  [ -n "$out" ] || return 0
  awk '{
    text = $0; sub(/^[^:]*:[0-9]+:[ \t]*/, "", text); sub(/\r$/, "", text)
    if (text ~ /^\/\//) next
    if (text ~ /^(\*|\/\*)/ && (index(text, "*/") == 0 || text ~ /\*\/$/)) next
    print
  }' <<<"$out" || die "$2" "filtering the search failed"
}

# forbid NAME PATTERN [ALLOWED_FILE...]: every match outside the allowed files is a failure.
forbid() {
  local name=$1 pattern=$2 hits hit file allowed skip
  shift 2
  hits=$(search "$pattern" "$name") || { echo "$hits"; exit 1; }
  [ -n "$hits" ] || return 0
  while IFS= read -r hit; do
    file=${hit%%:*}
    skip=0
    for allowed in "$@"; do [ "$file" = "$allowed" ] && skip=1; done
    [ "$skip" = 1 ] || fail "$name" "${hit%$'\r'}"
  done <<<"$hits"
}

q="[\"'\`]" # any quote

files_in "1 database" src widgets
forbid "1 database: driver import" "(from|import|require)[[:space:]]*\(?[[:space:]]*$q(pg|pg-[a-z-]+|postgres|@neondatabase/serverless)(/[^\"']*)?$q" src/db/client.ts
forbid "1 database: transaction" "$q[[:space:]]*([Bb][Ee][Gg][Ii][Nn]|COMMIT|ROLLBACK|START TRANSACTION)([[:space:];\"'\`]|\$)" src/db/client.ts
forbid "1 database: sets the company" "app\.tenant_id" src/db/client.ts
forbid "1 database: withClient" "\bwithClient\b" src/db/client.ts

files_in "2 names" src widgets
forbid "2 names: builds an org: name" "${q}org:|\[[[:space:]]*${q}org$q" src/tenant/keys.ts
forbid "2 names: looks up a Durable Object" "\.(getByName|idFromName|idFromString|newUniqueId)\b|USER_STATE\.get\b" src/state/stub.ts
forbid "2 names: server:limits" "${q}server:limits$q" src/state/stub.ts

# A secret read as env.NAME, env["NAME"] or const { NAME } = env.
reads() { echo "(\.|\[[\"'])$1\b|\{[^}]*\b$1\b[^}]*\}[[:space:]]*="; }

files_in "3 secrets" src widgets
forbid "3 secrets: BETTER_AUTH_SECRET" "$(reads BETTER_AUTH_SECRET)" src/auth/auth.ts
forbid "3 secrets: REQUEST_STATE_SECRET" "$(reads REQUEST_STATE_SECRET)" src/tenant/tool.ts
forbid "3 secrets: connectionString" "$(reads connectionString)" src/tenant/router.ts src/db/client.ts
forbid "3 secrets: evals-only secret" "\b(ANTHROPIC_API_KEY|EVAL_MCP_TOKEN)\b"
forbid "3 secrets: process.env" "process(\.env\b|\[${q}env)" widgets/vite.config.ts

# Every name in .dev.vars.example. BETTER_AUTH_URL is not a secret.
KNOWN="BETTER_AUTH_SECRET REQUEST_STATE_SECRET BETTER_AUTH_URL ANTHROPIC_API_KEY EVAL_MCP_TOKEN"
names=$(awk '/^[ \t]*(export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*[ \t]*=/ {
  line = $0; sub(/^[ \t]*(export[ \t]+)?/, "", line); sub(/[ \t]*=.*/, "", line); print NR ":" line
}' .dev.vars.example) || die "3 secrets" "reading .dev.vars.example failed"
[ -n "$names" ] || die "3 secrets" ".dev.vars.example has no names, so the search covers nothing"
while IFS=: read -r number name; do
  case " $KNOWN " in
    *" $name "*) ;;
    *) fail "3 secrets: unlisted name" ".dev.vars.example:$number: $name is not on the script's list" ;;
  esac
done <<<"$names"

files_in "4 imports" src widgets
imports=$(search "(\bfrom|\bimport|\brequire)[[:space:]]*\(?[[:space:]]*[\"']\.\.?/[^\"']*[\"']" "4 imports") || { echo "$imports"; exit 1; }
[ -n "$imports" ] || die "4 imports" "no relative imports found, so the search is wrong"
broken=$(awk '
  # Joins the importing folder and a relative path, dropping "." and "..".
  function resolve(file, spec,    parts, n, i, out, depth, path) {
    path = file; sub(/\/[^\/]*$/, "", path)
    n = split(path "/" spec, parts, "/"); depth = 0
    for (i = 1; i <= n; i++) {
      if (parts[i] == "." || parts[i] == "") continue
      if (parts[i] == "..") { if (depth > 0) depth--; continue }
      out[++depth] = parts[i]
    }
    path = out[1]
    for (i = 2; i <= depth; i++) path = path "/" out[i]
    return path
  }
  function report(rule) { print "FAIL [4 imports: " rule "] " $0 }
  {
    sub(/\r$/, "")
    file = $0; sub(/:.*/, "", file)
    text = $0; sub(/^[^:]*:[0-9]+:/, "", text)
    rest = text
    while (match(rest, /(from|import|require)[ \t]*\(?[ \t]*["\047]\.\.?\/[^"\047]*["\047]/)) {
      spec = substr(rest, RSTART, RLENGTH); rest = substr(rest, RSTART + RLENGTH)
      sub(/^[^"\047]*["\047]/, "", spec); sub(/["\047]$/, "", spec)
      target = resolve(file, spec); sub(/\?.*$/, "", target); sub(/\.(ts|tsx|js)$/, "", target)

      if (file ~ /^src\// && target ~ /^widgets(\/|$)/ &&
          !(file == "src/widgets/resources.ts" && target ~ /^widgets\/dist\//)) report("src/ imports widgets/")
      if (file ~ /^widgets\// && target ~ /^src(\/|$)/ &&
          !(file == "widgets/shared/types.ts" && text ~ /^[ \t]*(import|export)[ \t]+type[ \t]/)) report("widgets/ imports src/")
      if (target ~ /^src\/tools(\/|$)/ && file !~ /^src\/tools\// && file != "src/server.ts" &&
          target !~ /^src\/tools\/(errors|rate-limit|untrusted|validation)$/) report("imports a tool file")
      if (target == "src/tenant/router" && file != "src/db/client.ts") report("imports the tenant router")
      if (target ~ /^(scripts|db|evals|test)(\/|$)/) report("imports scripts/, db/, evals/ or test/")
    }
  }
' <<<"$imports") || die "4 imports" "checking the imports failed"
if [ -n "$broken" ]; then echo "$broken"; failed=1; fi

files_in "5 tool input" src/tools
FILES+=(src/events/schema.ts)
forbid "5 tool input: company or user ID field" "\b(org|user|company|tenant|organization)(Id|_id)\b[\"']?[[:space:]]*\??:"

files_in "6 logging" src widgets
forbid "6 logging: registers a tool" "\b(registerTool|registerAppTool)\b" src/tenant/tool.ts
forbid "6 logging: writes tool_call" "${q}tool_call$q" src/tenant/tool.ts
forbid "6 logging: console" "\bconsole[[:space:]]*(\.|\?\.|\[)" src/observability.ts src/audit.ts widgets/shared/errors.ts

if [ "$failed" != 0 ]; then
  echo "Architecture check FAILED. See ARCHITECTURE.md."
  exit 1
fi
echo "Architecture check passed: all six rules (${#FILES[@]} source files in the last search)."
