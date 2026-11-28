"""为静态站点生成壁纸亮度数据，浏览器无需跨域读取图片像素。"""

import argparse
import io
import json
import math
import sys
import time
import warnings
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, unquote, urlsplit, urlunsplit
from urllib.request import Request, urlopen

from PIL import Image, ImageOps


class WallpaperProfileGenerator:
    COLUMNS = 24
    ROWS = 16
    MAX_PIXELS = 50_000_000
    EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".avif", ".gif", ".bmp"}

    def __init__(self, manifest, output, cache, timeout=15, max_bytes=26_214_400, limit=None):
        self.manifest = Path(manifest)
        self.output = Path(output)
        self.cache = Path(cache)
        self.timeout = timeout
        self.max_bytes = max_bytes
        self.limit = limit

    @staticmethod
    def normalize_url(raw):
        """与页面保持同一键：保留查询参数、移除片段，中文路径使用 UTF-8 编码。"""
        if not isinstance(raw, str):
            raise ValueError("链接不是字符串")
        cleaned = raw.strip().replace("\t", "").replace("\r", "").replace("\n", "")
        address, separator, query_fragment = cleaned.partition("?")
        cleaned = address.replace("\\", "/") + separator + query_fragment
        parts = urlsplit(cleaned)
        scheme = parts.scheme.lower()
        if scheme not in {"http", "https"} or not parts.hostname:
            raise ValueError("只接受 HTTP 或 HTTPS 图片链接")
        if parts.username is not None or parts.password is not None:
            raise ValueError("不接受包含账号密码的链接")
        hostname = parts.hostname.encode("idna").decode("ascii").lower()
        if ":" in hostname:
            hostname = "[" + hostname + "]"
        port = parts.port
        authority = hostname if port is None or (scheme, port) in {("http", 80), ("https", 443)} else f"{hostname}:{port}"
        # 普通路径中的点段与浏览器 URL 规范化一致，已编码的字符保持原样。
        segments = []
        path = parts.path or "/"
        for segment in path.split("/"):
            decoded = unquote(segment).lower()
            if decoded == ".":
                continue
            if decoded == "..":
                if len(segments) > 1:
                    segments.pop()
                continue
            segments.append(segment)
        if unquote(path.split("/")[-1]).lower() in {".", ".."}:
            segments.append("")
        path = quote("/".join(segments) or "/", safe="/%:@!$&'()*+,;=-._~[]|")
        query = quote(parts.query, safe="/%?:@!$&()*+,;=-._~[]|\\^`{}")
        normalized = urlunsplit((scheme, authority, path, query, ""))
        if not parts.query and "?" in cleaned.split("#", 1)[0]:
            normalized += "?"
        return normalized

    @classmethod
    def valid_profile(cls, profile):
        if not isinstance(profile, dict):
            return False
        values = profile.get("luminance")
        return (
            isinstance(profile.get("width"), int) and profile["width"] > 0
            and isinstance(profile.get("height"), int) and profile["height"] > 0
            and profile.get("columns") == cls.COLUMNS and profile.get("rows") == cls.ROWS
            and isinstance(values, list) and len(values) == cls.COLUMNS * cls.ROWS
            and all(type(value) is int and 0 <= value <= 255 for value in values)
            and (profile.get("hue") is None or (
                isinstance(profile["hue"], (int, float)) and math.isfinite(profile["hue"])
                and 0 <= profile["hue"] <= 360
            ))
        )

    def read_manifest(self):
        data = json.loads(self.manifest.read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict) or not isinstance(data.get("wallpapers"), list):
            raise ValueError("壁纸清单必须包含 wallpapers 数组")
        urls = []
        seen = set()
        for raw in data["wallpapers"]:
            try:
                url = self.normalize_url(raw)
                extension = Path(unquote(urlsplit(url).path)).suffix.lower()
                if extension not in self.EXTENSIONS:
                    raise ValueError(f"跳过不支持的图片格式 {extension or '无扩展名'}")
                if url not in seen:
                    seen.add(url)
                    urls.append(url)
            except (ValueError, UnicodeError) as error:
                print(f"清单跳过：{raw!r}（{error}）", file=sys.stderr)
        if not urls:
            raise ValueError("壁纸清单中没有可分析的图片链接")
        return urls[:self.limit] if self.limit else urls

    def read_cache(self):
        if not self.cache.exists():
            return {}
        try:
            data = json.loads(self.cache.read_text(encoding="utf-8"))
            if data.get("version") != 1 or not isinstance(data.get("profiles"), dict):
                raise ValueError("缓存格式不兼容")
            return {url: profile for url, profile in data["profiles"].items() if self.valid_profile(profile)}
        except (OSError, ValueError, AttributeError) as error:
            print(f"忽略无效缓存：{error}", file=sys.stderr)
            return {}

    def fetch_profile(self, url, previous):
        """条件请求检测同一链接的图片更新；限时、限流后才进行像素分析。"""
        headers = {"User-Agent": "Bookmark-Wallpaper-Profiles/1.0", "Accept": "image/*"}
        if previous:
            if previous.get("etag"):
                headers["If-None-Match"] = previous["etag"]
            if previous.get("lastModified"):
                headers["If-Modified-Since"] = previous["lastModified"]
        checked_at = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        started = time.monotonic()
        try:
            with urlopen(Request(url, headers=headers), timeout=self.timeout) as response:
                declared_length = response.headers.get("Content-Length")
                if declared_length and int(declared_length) > self.max_bytes:
                    raise ValueError("图片超过下载大小限制")
                buffer = io.BytesIO()
                while True:
                    if time.monotonic() - started >= self.timeout:
                        raise TimeoutError("图片下载超时")
                    chunk = response.read1(min(65_536, self.max_bytes - buffer.tell() + 1))
                    if not chunk:
                        break
                    buffer.write(chunk)
                    if buffer.tell() > self.max_bytes:
                        raise ValueError("图片超过下载大小限制")
                if time.monotonic() - started >= self.timeout:
                    raise TimeoutError("图片下载超时")
                profile = self.analyze_image(buffer)
                profile["checkedAt"] = checked_at
                if response.headers.get("ETag"):
                    profile["etag"] = response.headers["ETag"]
                if response.headers.get("Last-Modified"):
                    profile["lastModified"] = response.headers["Last-Modified"]
                return profile, False
        except HTTPError as error:
            if error.code == 304 and previous:
                error.close()
                return {**previous, "checkedAt": checked_at}, True
            raise

    @classmethod
    def analyze_image(cls, buffer):
        """先应用 EXIF 朝向；透明像素合成中性灰，再采样 24×16 线性亮度与主色相。"""
        buffer.seek(0)
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(buffer) as source:
                if source.width * source.height > cls.MAX_PIXELS:
                    raise ValueError("图片像素数量超过安全解码限制")
                oriented = ImageOps.exif_transpose(source)
                width, height = oriented.size
                if "A" in oriented.getbands() or "transparency" in oriented.info:
                    rgba = oriented.convert("RGBA")
                    image = Image.new("RGBA", rgba.size, (128, 128, 128, 255))
                    image.alpha_composite(rgba)
                    image = image.convert("RGB")
                else:
                    image = oriented.convert("RGB")
                sample = image.resize((cls.COLUMNS, cls.ROWS), Image.Resampling.LANCZOS)
        luminance = []
        x = y = weight = 0.0
        linear = [value / 255 / 12.92 if value / 255 <= 0.04045 else ((value / 255 + 0.055) / 1.055) ** 2.4 for value in range(256)]
        for red, green, blue in sample.get_flattened_data():
            value = 0.2126 * linear[red] + 0.7152 * linear[green] + 0.0722 * linear[blue]
            luminance.append(max(0, min(255, math.floor(value * 255 + 0.5))))
            r, g, b = red / 255, green / 255, blue / 255
            maximum = max(r, g, b)
            chroma = maximum - min(r, g, b)
            if chroma < 0.08:
                continue
            sector = ((g - b) / chroma) % 6 if maximum == r else (b - r) / chroma + 2 if maximum == g else (r - g) / chroma + 4
            angle = sector * math.pi / 3
            x += math.cos(angle) * chroma
            y += math.sin(angle) * chroma
            weight += chroma
        hue = None
        if weight >= len(luminance) * 0.03 and math.hypot(x, y) >= weight * 0.08:
            hue = math.floor(math.degrees(math.atan2(y, x)) % 360 + 0.5)
            if 250 < hue < 320:
                hue = 222 if hue < 285 else 340
        return {"width": width, "height": height, "columns": cls.COLUMNS, "rows": cls.ROWS, "luminance": luminance, "hue": hue}

    @staticmethod
    def write_json(path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_name(path.name + ".tmp")
        temporary.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
        temporary.replace(path)

    def run(self):
        urls = self.read_manifest()
        cached = self.read_cache()
        profiles = {}
        failures = restored = unchanged = 0
        for index, url in enumerate(urls, 1):
            try:
                profile, reused = self.fetch_profile(url, cached.get(url))
                profiles[url] = profile
                unchanged += int(reused)
                print(f"[{index}/{len(urls)}] {'缓存未变' if reused else '分析完成'}：{unquote(urlsplit(url).path).rsplit('/', 1)[-1]}", flush=True)
            except Exception as error:
                failures += 1
                if url in cached:
                    profiles[url] = cached[url]
                    restored += 1
                print(f"分析失败，{'保留上次结果' if url in cached else '跳过本张'}：{url}（{error}）", file=sys.stderr, flush=True)
        print(f"壁纸明暗数据：{len(profiles)}/{len(urls)} 张可用，{unchanged} 张未更新，{failures} 张请求失败，其中 {restored} 张沿用缓存。", file=sys.stderr)
        if not profiles:
            raise ValueError("所有图片分析失败且没有有效缓存，停止部署")
        result = {"version": 1, "profiles": profiles}
        self.write_json(self.output, result)
        if self.cache.resolve() != self.output.resolve():
            self.write_json(self.cache, {"version": 1, "profiles": {**cached, **profiles}})

    @staticmethod
    def main():
        for stream in (sys.stdout, sys.stderr):
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8", errors="replace")
        parser = argparse.ArgumentParser(description="生成壁纸的亮度与主色相数据")
        parser.add_argument("--manifest", default="img.json")
        parser.add_argument("--output", default="wallpaper-profiles.json")
        parser.add_argument("--cache", default=".cache/wallpaper-profiles.json")
        parser.add_argument("--timeout", type=float, default=15)
        parser.add_argument("--max-bytes", type=int, default=26_214_400)
        parser.add_argument("--limit", type=int)
        args = parser.parse_args()
        if args.timeout <= 0 or args.max_bytes <= 0 or (args.limit is not None and args.limit <= 0):
            parser.error("timeout、max-bytes 和 limit 必须大于零")
        try:
            WallpaperProfileGenerator(**vars(args)).run()
        except (OSError, ValueError) as error:
            print(f"无法生成壁纸明暗数据：{error}", file=sys.stderr)
            return 1
        return 0


if __name__ == "__main__":
    sys.exit(WallpaperProfileGenerator.main())
