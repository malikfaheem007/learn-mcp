#!/usr/bin/env bash
# Checks the rules in ARCHITECTURE.md by searching the source (step 17).
# Run it from anywhere: `bash scripts/check-architecture.sh`. CI runs it on
# every push. It prints every break as
#   FAIL [rule N] file:line: the line
# and exits with 1 if there is any. It also fails, never passes, if a folder
# or file it checks is missing, if a search itself fails, or if a rule's own
# search no longer finds the code it is about (so a rename can't make a rule
# pass silently).
#
# What a text search CANNOT catch (tests cover these instead):
# - Indirect code. A key or Durable Object name built on one line and used on
#   another (`const n = "org:" + id; ...getByName(n)`), `env[name]` with a
#   computed name, a module loaded by a computed path, or the driver reached
#   through a re-export from another file.
# - A secret copied into another variable and passed around, or a secret
#   with a name not listed in rule 4.
# - A tool field that carries a company or user under another name
#   (`customer_org`, `owner`): test/tenant.test.ts checks every listed
#   schema at run time.
# - Behaviour: that a transaction really sets the tenant, that row-level
#   security holds, that nothing secret reaches a log. Those are
#   test/db.test.ts, test/tenancy/ and test/secrets.test.ts.
# - Code outside src/ and widgets/ (scripts/ and test/ are free by design),
#   and generated code in widgets/dist and skills/dist.
# - Comments are skipped, so a rule broken inside a comment-looking line
#   (a line that starts with // or *) is missed.

set -u
cd "$(dirname "$0")/.." || { echo "FAIL [setup] can't find the step folder"; exit 1; }

failed=0
fail() { echo "FAIL $*"; failed=1; }

# The folders and files the rules name. A missing one fails the check,
# because a rule about a file that isn't there would pass by finding nothing.
for dir in src widgets scripts test; do
  [ -d "$dir" ] || fail "[setup] the folder $dir/ is missing"
done
for file in src/db.ts src/tenant.ts src/auth.ts src/confirm.ts ARCHITECTURE.md; do
  [ -f "$file" ] || fail "[setup] the file $file is missing"
done
if [ "$failed" -ne 0 ]; then
  echo "Architecture check FAILED: fix the setup first."
  exit 1
fi

# search REGEX PATH...: prints matching lines as file:line:text, comments
# dropped. grep exits 1 for "nothing found" (fine) and 2 for an error, which
# fails the check rather than passing it.
search() {
  local regex=$1
  shift
  local out status
  out=$(grep -rnE --include='*.ts' --include='*.tsx' --exclude-dir=node_modules --exclude-dir=dist -- "$regex" "$@" 2>&1)
  status=$?
  if [ "$status" -gt 1 ]; then
    fail "[setup] the search /$regex/ failed: $out"
    return
  fi
  # Drop comment lines: the text after file:line: starts with // or *.
  printf '%s\n' "$out" | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*)' | grep -v '^$' || true
}

# only_in RULE REGEX "ALLOWED FILES" PATH...: every match outside the allowed
# files is a break. The allowed files must still match at least once (the
# rule's search is up to date) unless ALLOWED is "-".
only_in() {
  local rule=$1 regex=$2 allowed=$3
  shift 3
  local hits line file found_allowed=0
  hits=$(search "$regex" "$@")
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    file=${line%%:*}
    if [ "$allowed" != "-" ] && [[ " $allowed " == *" $file "* ]]; then
      found_allowed=1
    else
      fail "[$rule] $line"
    fi
  done <<< "$hits"
  if [ "$allowed" != "-" ] && [ "$found_allowed" -eq 0 ]; then
    fail "[$rule] the search /$regex/ no longer finds anything in $allowed: update the rule or the script"
  fi
}

# Rule 1: only src/db.ts opens a transaction or sets the tenant.
only_in "rule 1" "new Client\(|[\"'\`](BEGIN|START TRANSACTION|COMMIT|ROLLBACK)\b|set_config\([[:space:]]*'app\.tenant_id'" "src/db.ts" src

# Rule 2: in src/, only src/db.ts imports the database driver.
only_in "rule 2" "from [\"']pg[\"']|require\([\"']pg[\"']\)|import\([\"']pg[\"']\)" "src/db.ts" src widgets

# Rule 3: KV keys and Durable Object names come only from the tenant helpers.
only_in "rule 3" "idFromName\(|idFromString\(|newUniqueId\(" "-" src
while IFS= read -r line; do
  [ -z "$line" ] && continue
  [[ "$line" == *"tenantObjectName("* ]] || fail "[rule 3] getByName without tenantObjectName: $line"
done <<< "$(search 'getByName\(' src)"
[ -n "$(search 'getByName\(' src)" ] || fail "[rule 3] the search /getByName\\(/ no longer finds anything in src/: update the rule or the script"
only_in "rule 3" "CACHE\.(get|put|delete|list)\([[:space:]]*[\"'\`]" "-" src
while IFS= read -r file; do
  [ -z "$file" ] && continue
  grep -q "tenantKey" "$file" || fail "[rule 3] $file uses env.CACHE but never tenantKey"
done <<< "$(search 'env\.CACHE\.' src | cut -d: -f1 | sort -u)"

# Rule 4: each secret is read in one place.
only_in "rule 4" "BETTER_AUTH_SECRET" "src/auth.ts src/auth.cli.ts" src widgets
only_in "rule 4" "CONFIRMATION_HMAC_KEY" "src/confirm.ts" src widgets
only_in "rule 4" "STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET" "src/stripe.ts" src widgets
only_in "rule 4" "\.connectionString\b" "src/db.ts" src widgets
only_in "rule 4" "ANTHROPIC_API_KEY|MCP_ACCESS_TOKEN" "-" src widgets

# Rule 5: folders import only in one direction.
only_in "rule 5" "from [\"']([^\"']*/)?src/|import\([\"']([^\"']*/)?src/" "-" widgets
only_in "rule 5" "from [\"'](\.\./)+(scripts|test|evals)/|import\([\"'](\.\./)+(scripts|test|evals)/" "-" src

# Rule 6: no tool takes a company or user ID.
only_in "rule 6" "\b(org_?id|orgId|user_?id|userId|company_?id|companyId|tenant_?id|tenantId)[[:space:]]*:[[:space:]]*z\." "src/tenant.ts" src

if [ "$failed" -ne 0 ]; then
  echo "Architecture check FAILED. The rules are in ARCHITECTURE.md."
  exit 1
fi
echo "Architecture check passed: 6 rules (ARCHITECTURE.md)."
