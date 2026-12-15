#!/usr/bin/env python3
"""CI 发布前置：精确改写仓库根 manifest 的 version 行。

布局契约：package/ 是干净的 fnpack 包目录，仓库根仅为源码仓库。
manifest 位于 package/manifest（ROOT 为仓库根）。

关键约束（不可违反）：
- desc 行可能是反引号包裹的 ~16KB data URI（赞赏码），内含 `;base64` 分号
  与图片字节。fnpack 的 INI 解析器会把未包裹的分号当注释；绝不能重写/
  去引号/改写成双引号。本脚本只按行匹配 ^version=，其余行（尤其 desc）
  原样保留。
- 必须在前端 build 之前调用（若前端构建读取 manifest 注入版本号，顺序反了
  会烧进错误版本）。

带回读自检：只接受精确匹配，改错即非零退出（fail loud，不静默发布错版本）。
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "package" / "manifest"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", required=True, help="从 tag 推导的版本号，如 1.0.0")
    args = ap.parse_args()

    if not MANIFEST.exists():
        print(f"FAIL 缺少 manifest: {MANIFEST}", file=sys.stderr)
        return 1

    text = MANIFEST.read_text(encoding="utf-8")
    ver_re = re.compile(r"(?m)^version=.*$")
    if not ver_re.search(text):
        print("FAIL manifest 未找到 version= 行，拒绝猜测格式", file=sys.stderr)
        return 1

    # 记录改写前的 desc 行，作为"绝不动 desc"的对账基准。
    desc_before = next((ln for ln in text.splitlines() if ln.startswith("desc")), "")

    new_text = ver_re.sub(lambda _: f"version={args.version}", text, count=1)

    desc_after = next((ln for ln in new_text.splitlines() if ln.startswith("desc")), "")
    if desc_before != desc_after:
        print("FAIL desc 行被意外改动，终止", file=sys.stderr)
        return 1

    MANIFEST.write_text(new_text, encoding="utf-8")

    # 回读自检：只接受精确匹配，避免写入被吞或格式漂移。
    check = MANIFEST.read_text(encoding="utf-8")
    ok = True

    def ck(label: str, cond: bool) -> None:
        nonlocal ok
        print(f"{'PASS' if cond else 'FAIL'} {label}")
        ok = ok and bool(cond)

    ck(f"version={args.version}",
       re.search(r"(?m)^version=" + re.escape(args.version) + r"\s*$", check) is not None)

    desc_check = next((ln for ln in check.splitlines() if ln.startswith("desc")), "")
    ck("desc 行与改写前逐字一致（反引号 data URI 未损坏）", desc_check == desc_before)
    # 若 desc 使用 data URI 赞赏码，提示完整性（不强制：ARCHITECTURE.md §8 允许
    # 赞赏码走 README/关于页，desc 退化为文字）。但一旦用了 data URI，必须含 ;
    # base64 且足够长，否则说明被分号截断。
    if "data:image" in desc_check:
        ck("desc data URI 完整（含 ;base64 且长度 > 16000）",
           ";base64," in desc_check and len(desc_check) > 16000)

    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
