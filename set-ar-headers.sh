#!/bin/bash
# 修改 AgentRouter 账号的自定义请求头，不用重新登录。
#
#   ./set-ar-headers.sh 'User-Agent: codex_cli_rs/0.101.0'
#   ./set-ar-headers.sh ''            # 清空，回到插件默认
#
# 默认改 Docker 部署常见的 <config>/magpie/plugin-auth.json，
# 用 AUTH_FILE 覆盖；RESTART=0 可跳过自动重启。
# 不要通过命令行传入凭据：参数可能进入 shell 历史或进程列表。
set -e
[ $# -eq 1 ] || { echo "用法: $0 '<每行一个 名称: 值>'"; exit 1; }

# 你的配置卷在哪就指哪；这里只是 Docker 部署最常见的位置
AUTH_FILE="${AUTH_FILE:-/opt/magpie/config/magpie/plugin-auth.json}"
[ -f "$AUTH_FILE" ] || { echo "找不到 $AUTH_FILE（用 AUTH_FILE=... 指定）"; exit 1; }

python3 -c '
import json, os, stat, sys, tempfile
p = os.path.realpath(sys.argv[2])
with open(p, encoding="utf-8") as f:
    original = os.fstat(f.fileno())
    d=json.load(f)
if "agentrouter" not in d:
    sys.exit("尚未登录 agentrouter")
h=sys.argv[1].strip()
if h:
    d["agentrouter"].setdefault("metadata",{})["headers"]=h
else:
    d["agentrouter"].get("metadata",{}).pop("headers",None)
data = json.dumps(d, ensure_ascii=False, indent=2).encode("utf-8")
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(p))
try:
    with os.fdopen(fd, "wb") as staging:
        staging.write(data)
        staging.flush()
        if hasattr(os, "fchown"):
            os.fchown(fd, original.st_uid, original.st_gid)
        os.chmod(tmp, stat.S_IMODE(original.st_mode))
        os.fsync(fd)
    os.replace(tmp, p)
except BaseException:
    os.unlink(tmp)
    raise
print("已更新自定义请求头" if h else "已清空自定义请求头，使用默认")
' "$1" "$AUTH_FILE"

if [ "${RESTART:-1}" = "1" ]; then
  if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' | grep -qx magpie; then
    docker restart magpie >/dev/null 2>&1 && echo "已重启 magpie"
  else
    echo "（没找到 magpie 容器，改完请自行重启 magpie 生效）"
  fi
fi
