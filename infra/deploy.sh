#!/bin/bash
# Builds and (re)starts Sentinel Lite on the EC2 instance. Run as root.
#
# First boot: called by the instance user data (infra/template.yaml).
# Later:      re-run from a Session Manager shell to deploy another ref:
#               sudo bash /opt/sentinel/app/infra/deploy.sh <git-ref>
#
# Configuration comes from /etc/sentinel/sentinel.env, written by the user
# data from CloudFormation outputs. No secret is stored in that file: the API
# key is read from Secrets Manager by the services at start-up.
set -euxo pipefail
export HOME=/root

APP_DIR=/opt/sentinel/app
ENV_FILE=/etc/sentinel/sentinel.env
LOG_DIR=/var/log/sentinel
CW_CONFIG=/opt/aws/amazon-cloudwatch-agent/etc/sentinel-agent.json

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

# ---- 1. Packages: Node.js 22 and the CloudWatch agent ----
dnf install -y nodejs22 nodejs22-npm amazon-cloudwatch-agent
NODE_BIN=$(command -v node-22 || command -v node)
NPM_BIN=$(command -v npm-22 || command -v npm)
# npm scripts and tool shebangs call plain "node"; make sure it resolves to Node.js 22.
command -v node >/dev/null || ln -s "$NODE_BIN" /usr/local/bin/node
command -v npm >/dev/null || ln -s "$NPM_BIN" /usr/local/bin/npm
"$NODE_BIN" --version

# ---- 2. Swap (1 GiB) as a safety margin for npm ci and tsc on small instances ----
if ! swapon --show | grep -q /swapfile; then
  if [ ! -f /swapfile ]; then
    dd if=/dev/zero of=/swapfile bs=1M count=1024
    chmod 600 /swapfile
    mkswap /swapfile
  fi
  swapon /swapfile
fi

# ---- 3. Code at the requested ref ----
TARGET_REF="${1:-$GIT_REF}"
git config --global --add safe.directory "$APP_DIR"
git -C "$APP_DIR" fetch --tags --force origin
git -C "$APP_DIR" checkout --force "$TARGET_REF"
sed -i "s|^GIT_REF=.*|GIT_REF=$TARGET_REF|" "$ENV_FILE"

# ---- 4. Build (plain tsc; build-info.json records the commit) ----
cd "$APP_DIR"
"$NPM_BIN" ci --no-audit --no-fund
"$NPM_BIN" run build

# ---- 5. Service user and log files ----
id sentinel >/dev/null 2>&1 || useradd --system --no-create-home --shell /sbin/nologin sentinel
mkdir -p "$LOG_DIR"
touch "$LOG_DIR/api.log" "$LOG_DIR/scorer.log" "$LOG_DIR/probe.log"
chown -R sentinel:sentinel "$LOG_DIR"
chown -R sentinel:sentinel "$APP_DIR"
chmod 640 "$ENV_FILE"
chgrp sentinel "$ENV_FILE"

# ---- 6. systemd units: restart on failure and on reboot ----
write_unit() {
  local name=$1 entry=$2
  cat > "/etc/systemd/system/sentinel-$name.service" <<EOF
[Unit]
Description=Sentinel Lite $name
After=network-online.target
Wants=network-online.target

[Service]
User=sentinel
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN $APP_DIR/$entry
Restart=always
RestartSec=3
StandardOutput=append:$LOG_DIR/$name.log
StandardError=append:$LOG_DIR/$name.log

[Install]
WantedBy=multi-user.target
EOF
}
write_unit scorer dist/src/scorer/main.js
write_unit api dist/src/api/main.js
write_unit probe dist/src/probe/main.js

# ---- 7. CloudWatch agent: ship service logs and the bootstrap log ----
cat > "$CW_CONFIG" <<EOF
{
  "agent": { "run_as_user": "root" },
  "logs": {
    "logs_collected": {
      "files": {
        "collect_list": [
          { "file_path": "$LOG_DIR/api.log", "log_group_name": "$API_LOG_GROUP", "log_stream_name": "{instance_id}" },
          { "file_path": "$LOG_DIR/scorer.log", "log_group_name": "$SCORER_LOG_GROUP", "log_stream_name": "{instance_id}" },
          { "file_path": "$LOG_DIR/probe.log", "log_group_name": "$PROBE_LOG_GROUP", "log_stream_name": "{instance_id}" },
          { "file_path": "/var/log/cloud-init-output.log", "log_group_name": "$BOOTSTRAP_LOG_GROUP", "log_stream_name": "{instance_id}" }
        ]
      }
    }
  }
}
EOF
/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -c "file:$CW_CONFIG" -s

# ---- 8. Start the services ----
systemctl daemon-reload
systemctl enable sentinel-scorer sentinel-api sentinel-probe
systemctl restart sentinel-scorer
systemctl restart sentinel-api
systemctl restart sentinel-probe

# ---- 9. Sample CSV for the AWS-side import (10,000 seeded rows) ----
# The AWS CLI ships with Amazon Linux 2023; it uses the instance role.
SAMPLE=/tmp/sample-10k.csv
"$NODE_BIN" scripts/generate-csv.mjs --rows 10000 --seed 42 --out "$SAMPLE"
aws s3 cp "$SAMPLE" "s3://$BUCKET_NAME/imports/sample-10k.csv" --region "$AWS_REGION"

# ---- 10. Wait for both services to answer /health ----
for port in 3000 3001; do
  for i in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:$port/health" >/dev/null; then echo "port $port healthy"; break; fi
    sleep 2
    if [ "$i" = 30 ]; then echo "port $port did not become healthy"; exit 1; fi
  done
done
echo "SENTINEL DEPLOY OK $(git -C "$APP_DIR" rev-parse HEAD)"
