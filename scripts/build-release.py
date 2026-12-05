#!/usr/bin/env python3
"""Build a minimal, reproducible LaterOn extension ZIP from an explicit allowlist."""

from __future__ import annotations

import json
import sys
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"

# Only extension runtime files and the required license notice belong in a release package.
# Keep this list explicit: adding a test, screenshot, design draft or document to
# the repository must never make it into a user's extension by accident.
RUNTIME_FILES = (
    "LICENSE",
    "manifest.json",
    "article-cover-placeholder.png",
    "background.js",
    # 导入备份的合并逻辑：background 用 importScripts 起它。不在 manifest 里，
    # 打包脚本的引用校验看不见 —— 漏了就是「点导入没反应 / 后台启动失败」。
    "backup-import.js",
    "boot.js",
    "content-folder-picker.js",
    "content-metadata.js",
    "content-translation.js",
    "dialog.css",
    "dialog.js",
    "i18n.js",
    "icon16.png",
    "icon32.png",
    "icon48.png",
    "icon128.png",
    # 索引 / 详情拆分的共享模块：background 用 importScripts 起它，三个页面用 <script> 引它。
    # 它不在 manifest 里，打包脚本的「manifest 引用完整性」校验看不见它 —— 漏了就装上去才炸。
    "item-store.js",
    "library.css",
    "library.html",
    "library.js",
    "onboarding.css",
    "onboarding.js",
    "picker-ui.js",
    "reading-position-background.js",
    "content-reading-position.js",
    "settings.css",
    "settings.html",
    "settings.js",
    "sidepanel.css",
    "sidepanel.html",
    "sidepanel.js",
    "tab-navigation.js",
    "theme-vars.css",
    "theme.js",
    "translation.css",
    "url-utils.js",
    # 检查更新与数据迁移：background 用 importScripts 起前两个；update-ui.* 由三个页面引用。
    # 同样不在 manifest 里，白名单漏了 = 装上去「检查更新」整块失灵。
    "update-check.js",
    "migration-plan.js",
    "update-ui.js",
    "update-ui.css",
    # 多设备同步：这三个是 service worker 里 importScripts 起来的，不进包就是 404；
    # webdav-settings.js 由 settings.html 引用，同样不在 manifest 校验范围里，必须手加。
    "webdav-sync-core.js",
    "webdav-directory.js",
    "webdav-sync.js",
    "webdav-settings.js",
)
RUNTIME_DIRS = ("_locales",)

FORBIDDEN_PREFIXES = ("tests/", "design/", "scripts/", "dist/", ".git/")
FORBIDDEN_NAMES = {
    ".DS_Store",
    ".gitignore",
    "README.md",
    "CHANGELOG.md",
    "icon.svg",
    "popup.css",
    "popup.html",
    "popup.js",
}


def relative_name(path: Path) -> str:
    return path.relative_to(ROOT).as_posix()


def release_files() -> list[Path]:
    files = [ROOT / name for name in RUNTIME_FILES]
    for directory in RUNTIME_DIRS:
        # 目录是整棵收进来的，macOS 会在这里留下 .DS_Store 之类的垃圾文件。
        # 按「文件名」而不是相对路径过滤：这里的 name 只是 ".DS_Store"，
        # 而相对路径是 "_locales/en/.DS_Store"，直接比对会全部漏过去。
        files.extend(path for path in (ROOT / directory).rglob("*")
                     if path.is_file() and path.name not in FORBIDDEN_NAMES)

    missing = [relative_name(path) for path in files if not path.is_file()]
    if missing:
        raise RuntimeError("Missing required release files: " + ", ".join(missing))

    duplicates = [name for name in {relative_name(path) for path in files} if sum(relative_name(item) == name for item in files) > 1]
    if duplicates:
        raise RuntimeError("Duplicate release entries: " + ", ".join(sorted(duplicates)))

    return sorted(files, key=relative_name)


def validate_manifest(files: list[Path]) -> str:
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    version = str(manifest.get("version", "")).strip()
    if not version:
        raise RuntimeError("manifest.json has no version")

    names = {relative_name(path) for path in files}
    referenced = {
        manifest.get("background", {}).get("service_worker"),
        manifest.get("side_panel", {}).get("default_path"),
        manifest.get("options_page"),
    }
    referenced.update(manifest.get("icons", {}).values())
    referenced.update(manifest.get("action", {}).get("default_icon", {}).values())
    for group in manifest.get("web_accessible_resources", []):
        referenced.update(group.get("resources", []))

    missing = sorted(path for path in referenced if path and path not in names)
    if missing:
        raise RuntimeError("Manifest references files outside the release allowlist: " + ", ".join(missing))
    return version


def validate_archive(archive: Path, expected: set[str]) -> None:
    with zipfile.ZipFile(archive) as package:
        names = package.namelist()
        if len(names) != len(set(names)):
            raise RuntimeError("Release ZIP contains duplicate entries")
        if set(names) != expected:
            missing = sorted(expected - set(names))
            extra = sorted(set(names) - expected)
            raise RuntimeError(f"Release ZIP contents differ from allowlist; missing={missing}, extra={extra}")
        for name in names:
            # 同上：FORBIDDEN_NAMES 里存的是裸文件名，而 name 是包内相对路径
            # （_locales/en/.DS_Store）。用 Path(name).name 取末段再比，否则
            # 子目录里的垃圾文件永远过不了这一关的检查。
            if Path(name).name in FORBIDDEN_NAMES or name.endswith(".md") or name.startswith(FORBIDDEN_PREFIXES):
                raise RuntimeError(f"Development-only file leaked into release ZIP: {name}")
        json.loads(package.read("manifest.json").decode("utf-8"))


def build() -> Path:
    files = release_files()
    version = validate_manifest(files)
    DIST.mkdir(exist_ok=True)
    archive = DIST / f"LaterOn-{version}.zip"
    temporary = archive.with_suffix(".zip.tmp")

    try:
        with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as package:
            for path in files:
                name = relative_name(path)
                # A fixed timestamp makes identical source trees produce identical archives.
                entry = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
                entry.compress_type = zipfile.ZIP_DEFLATED
                entry.external_attr = 0o644 << 16
                package.writestr(entry, path.read_bytes(), compresslevel=9)
        validate_archive(temporary, {relative_name(path) for path in files})
        temporary.replace(archive)
    finally:
        temporary.unlink(missing_ok=True)

    return archive


def main() -> int:
    try:
        archive = build()
    except Exception as error:
        print(f"Release build failed: {error}", file=sys.stderr)
        return 1

    with zipfile.ZipFile(archive) as package:
        count = len(package.namelist())
    size_kb = archive.stat().st_size / 1024
    print(f"Built {archive.relative_to(ROOT)} ({count} files, {size_kb:.1f} KB)")
    print("Verified: no tests, design drafts, previews, documentation, .DS_Store or icon.svg")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
