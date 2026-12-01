#!/bin/sh
set -eu
if [ "$#" -ne 1 ]; then
  echo "用法: $0 Mac局域网IP" >&2
  exit 2
fi
node_bin=$(command -v node)
src=$(CDPATH= cd "$(dirname "$0")" && pwd)
"$node_bin" - "$1" <<'JS'
const net = require('node:net');
const ip = process.argv[2];
if (Number(process.versions.node.split('.')[0]) < 20 || net.isIP(ip) !== 4 || ip.startsWith('127.')) {
  console.error('需要 Node.js 20+ 和 Mac 的 IPv4 局域网地址');
  process.exit(1);
}
JS
target="$HOME/Library/Application Support/MyTV/backend-node"
logs="$HOME/Library/Logs/MyTV"
plist="$HOME/Library/LaunchAgents/local.mytv.routes.plist"
domain="gui/$(id -u)"
backup="$plist.before-node"
umask 077
mkdir -p "$target/src" "$logs" "$HOME/Library/LaunchAgents" "$HOME/.config/mytv"
for file in server.js package.json; do install -m 0600 "$src/$file" "$target/$file"; done
for file in "$src"/src/*.js; do install -m 0600 "$file" "$target/src/"; done
install -m 0600 "$src/src/admin.html" "$target/src/admin.html"
"$node_bin" "$target/server.js" --bind "$1" --base-url "http://$1:18765" --check-config
if [ -f "$plist" ] && [ ! -f "$backup" ]; then cp -p "$plist" "$backup"; fi
"$node_bin" - "$plist.new" "$node_bin" "$target" "$logs" "$1" <<'JS'
const fs = require('node:fs');
const [plist, node, target, logs, ip] = process.argv.slice(2);
const xml = s => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const args = [node, target+'/server.js', '--bind', ip, '--base-url', 'http://'+ip+':18765'];
fs.writeFileSync(plist, '<?xml version="1.0" encoding="UTF-8"?>\n'.replace('\n','\n')+
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'+
  '<plist version="1.0"><dict><key>Label</key><string>local.mytv.routes</string>'+
  '<key>ProgramArguments</key><array>'+args.map(s=>'<string>'+xml(s)+'</string>').join('')+'</array>'+
  '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>'+
  '<key>StandardOutPath</key><string>'+xml(logs+'/backend.log')+'</string>'+
  '<key>StandardErrorPath</key><string>'+xml(logs+'/backend.log')+'</string></dict></plist>\n',
  {mode:0o600});
JS
# plutil validates generated XML before replacing the running job.
plutil -lint "$plist.new"
if launchctl print "$domain/local.mytv.routes" >/dev/null 2>&1; then
  launchctl bootout "$domain/local.mytv.routes"
fi
mv "$plist.new" "$plist"
rollback() {
  launchctl bootout "$domain/local.mytv.routes" >/dev/null 2>&1 || true
  if [ -f "$backup" ]; then
    cp -p "$backup" "$plist"
    count=0
    until launchctl bootstrap "$domain" "$plist"; do
      count=$((count + 1))
      [ "$count" -lt 6 ] || break
      sleep 1
    done
  fi
  echo "Node.js 服务启动失败，已尝试恢复原启动配置，请查看日志。" >&2
}
attempt=0
until launchctl bootstrap "$domain" "$plist"; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 6 ]; then
    rollback
    exit 1
  fi
  sleep 1
done
if ! "$node_bin" - "$1" <<'JS'
const http = require('node:http');
const ip = process.argv[2];
async function health() {
  for (let i=0;i<30;i++) {
    const ok = await new Promise(resolve => {
      const req=http.get('http://'+ip+':18765/health', {timeout:1000}, res => {
        let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve(res.statusCode===200 && text==='{"status":"ok"}'));
      });
      req.on('error',()=>resolve(false));req.on('timeout',()=>req.destroy());
    });
    if (ok) { console.log('Node.js 后端已启动 http://'+ip+':18765/mytv/config.json'); return; }
    await new Promise(r=>setTimeout(r,300));
  }
  process.exitCode=1;
}
health();
JS
then
  rollback
  exit 1
fi
