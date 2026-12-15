#!/usr/bin/env python3
"""CI 产物校验：只对「用户拿到手能不能装机、能不能启动」负责，出错即非零退出。

布局契约：package/ 是干净的 fnpack 包目录，fnpack `-d package` 打包后：
- fpk 外层：manifest / app.tgz / cmd/* / META-INF/*（签名三件套）
- app.tgz 内层（来自 package/app/ 目录）：
    server/biu-server.mjs                       # esbuild 单文件 Node 服务
    server/runtime/node-amd64/bin/node          # 随包 Node 运行时 amd64
    server/runtime/node-arm64/bin/node          # 随包 Node 运行时 arm64
    www/index.html                              # 前端静态资源
    ui/...                                      # 桌面入口图标等

相比 aitishici 版本，删除了 Go 双 ELF 二进制检查，改为校验：
- 随包 Node 运行时 ELF magic / ELFCLASS64 / e_machine(62=x86_64,183=aarch64)
- biu-server.mjs 存在 / 0755 / 非空 / `node --check` 语法通过
- www/index.html 进包
保留：manifest 存在 / checksum==md5(app.tgz gzip 字节) / version / platform /
desc 完整性 / cmd/* 0755 / 签名三件套。

用法：
    python3 scripts/ci_verify_fpk.py dist/biu-all-1.0.0.fpk --version 1.0.0 [--require-signature]

任一 FAIL 即 return 1，阻断上传 Release。
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import re
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

# 随包 Node 运行时与期望的 ELF e_machine（little-endian 2 字节，ELF64 header 偏移 18）
RUNTIMES = [
    ("server/runtime/node-amd64/bin/node", 62),   # EM_X86_64
    ("server/runtime/node-arm64/bin/node", 183),  # EM_AARCH64
]
SERVER_JS = "server/biu-server.mjs"
ELF_MAGIC = b"\x7fELF"
ELFCLASS64 = 2


def elf_machine(data: bytes) -> tuple[bool, int | None, str]:
    """解析 ELF header 的 e_machine。返回 (解析成功, machine, 失败原因)。"""
    if len(data) < 20:
        return False, None, f"文件太短({len(data)}B)，不可能是合法 ELF"
    if data[:4] != ELF_MAGIC:
        return False, None, "缺少 \\x7fELF magic（非 ELF 文件）"
    ei_class = data[4]
    if ei_class != ELFCLASS64:
        return False, None, f"非 64 位 ELF (EI_CLASS={ei_class})"
    machine = int.from_bytes(data[18:20], "little")
    return True, machine, ""


def node_check_js(data: bytes) -> tuple[bool, str]:
    """用 runner 上的 node 对 bundle 出的 .mjs 做语法检查。"""
    try:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "biu-server.mjs"
            p.write_bytes(data)
            proc = subprocess.run(
                ["node", "--check", str(p)],
                capture_output=True, text=True, timeout=60,
            )
    except FileNotFoundError:
        return False, "未找到 node 命令，无法执行 --check"
    except Exception as exc:  # noqa: BLE001
        return False, f"node --check 执行异常: {exc}"
    if proc.returncode != 0:
        return False, (proc.stderr or proc.stdout).strip()[:400]
    return True, ""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("fpk", type=Path)
    ap.add_argument("--version", required=True)
    ap.add_argument("--platform", default="all", help="manifest platform 期望值（默认 all）")
    ap.add_argument("--require-signature", action="store_true",
                    help="校验官方签名三件套；本地未签名构建不加此开关")
    args = ap.parse_args()

    ok = True

    def check(label: str, cond: bool, detail: str = "") -> bool:
        nonlocal ok
        print(f"{'PASS' if cond else 'FAIL'} {label} {detail}")
        ok = ok and bool(cond)
        return bool(cond)

    check("产物存在", args.fpk.is_file())
    if not args.fpk.is_file():
        return 1
    size = args.fpk.stat().st_size
    check("产物大小 > 0", size > 0, f"({size} bytes)")
    if size == 0:
        return 1

    try:
        outer = tarfile.open(str(args.fpk), mode="r:gz")
    except Exception as exc:  # noqa: BLE001
        print(f"FAIL 外层 gzip/tar 无法解析: {exc}", file=sys.stderr)
        return 1

    names = outer.getnames()
    check("外层含 manifest", "manifest" in names)
    check("外层含 app.tgz", "app.tgz" in names)
    if "manifest" not in names or "app.tgz" not in names:
        outer.close()
        return 1

    man = outer.extractfile("manifest").read().decode("utf-8", "replace")
    appgz = outer.extractfile("app.tgz").read()

    # checksum = md5(app.tgz 的 gzip 字节)，fnpack 写入。
    chk = re.search(r"(?m)^checksum\s*=\s*([0-9a-fA-F]{32})\s*$", man)
    actual_md5 = hashlib.md5(appgz).hexdigest()
    check("checksum 与 app.tgz 一致",
          bool(chk) and chk.group(1).lower() == actual_md5,
          f"(包内={chk.group(1) if chk else 'MISSING'} 实测={actual_md5})")

    # platform / version。
    pm = re.search(r"(?m)^platform\s*=\s*(\S+)\s*$", man)
    vm = re.search(r"(?m)^version\s*=\s*(\S+)\s*$", man)
    check(f"platform == {args.platform}",
          bool(pm) and pm.group(1) == args.platform,
          f"(包内={pm.group(1) if pm else 'MISSING'})")
    check(f"version == {args.version}",
          bool(vm) and vm.group(1) == args.version,
          f"(包内={vm.group(1) if vm else 'MISSING'})")

    # desc 完整性：fnpack 把 manifest 规范化为 `desc<空格填充>= value`，
    # 用 \s* 匹配键后填充空格。若使用 data URI 赞赏码，分号截断会让赞赏码消失。
    dm = re.search(r"(?m)^desc\s*=\s*(.+)$", man)
    desc = dm.group(1) if dm else ""
    if "data:image" in desc:
        check("desc 含完整 data URI（未被分号截断）",
              ";base64," in desc and len(desc) > 16000, f"(len={len(desc)})")
    else:
        # ARCHITECTURE.md §8 允许赞赏码退化为 README/关于页，desc 为文字。
        check("desc 非空（文字形态，未使用 data URI）", len(desc.strip()) > 0, f"(len={len(desc)})")

    # 外层 cmd/* 生命周期脚本 0755。
    bad = [f"{m.name}={oct(m.mode & 0o777)}" for m in outer.getmembers()
           if m.name.startswith("cmd/") and m.isfile() and (m.mode & 0o777) != 0o755]
    check("cmd/* 均为 0755", not bad, str(bad[:3]))

    # 官方签名三件套（仅在 CI 发布包启用）。fnpack 把 META-INF/ 写在外层。
    if args.require_signature:
        for sig in ("META-INF/signature.json", "META-INF/checksums.json", "META-INF/developer.crt"):
            if sig in names:
                sig_size = len(outer.extractfile(sig).read())
                check(f"签名件 {sig} 存在且非空", sig_size > 0, f"({sig_size} bytes)")
            else:
                check(f"签名件 {sig} 存在且非空", False,
                      "(缺失——fpk 未签名（--nosign）或签名未写入 META-INF/)")

    # 内层 app.tgz：Node 服务脚本 + 随包双架构 Node 运行时 + www 资源。
    try:
        inner = tarfile.open(fileobj=io.BytesIO(gzip.decompress(appgz)), mode="r")
    except Exception as exc:  # noqa: BLE001
        print(f"FAIL 内层 app.tgz 无法解析: {exc}", file=sys.stderr)
        outer.close()
        return 1

    members = {m.name: m for m in inner.getmembers()}

    # biu-server.mjs：存在 / 0755 / 非空 / node --check 语法通过。
    sinfo = members.get(SERVER_JS)
    if check(f"{SERVER_JS} 存在", sinfo is not None):
        if check(f"{SERVER_JS} 为 0755", (sinfo.mode & 0o777) == 0o755,
                 f"(mode={oct(sinfo.mode & 0o777)})"):
            js_data = inner.extractfile(sinfo).read()
            check(f"{SERVER_JS} 非空", len(js_data) > 0, f"({len(js_data)} bytes)")
            parsed, why = node_check_js(js_data)
            check(f"{SERVER_JS} node --check 语法通过", parsed, why)

    # 随包 Node 运行时：存在 / 0755 / ELF magic / ELFCLASS64 / e_machine 匹配。
    for bin_name, expect_machine in RUNTIMES:
        info = members.get(bin_name)
        if not check(f"{bin_name} 存在", info is not None):
            continue
        if not check(f"{bin_name} 为 0755", (info.mode & 0o777) == 0o755,
                     f"(mode={oct(info.mode & 0o777)})"):
            continue
        data = inner.extractfile(info).read()
        parsed, machine, why = elf_machine(data)
        if not check(f"{bin_name} 是合法 64 位 ELF", parsed, f"({why})" if not parsed else ""):
            continue
        label = "(EM_X86_64)" if expect_machine == 62 else "(EM_AARCH64)"
        check(f"{bin_name} e_machine == {expect_machine}{label}",
              machine == expect_machine, f"(实际={machine})")

    # www 静态资源进包。
    www = [n for n in members if n.startswith("www/") and members[n].isfile()]
    check("www/index.html 进包", any(n == "www/index.html" for n in www), f"({len(www)} files)")

    inner.close()
    outer.close()

    if not ok:
        print("产物校验失败：禁止上传 Release", file=sys.stderr)
        return 1
    print(f"产物校验通过: {args.fpk.name} ({size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
