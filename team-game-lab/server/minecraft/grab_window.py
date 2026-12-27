#!/usr/bin/env python3
"""用 CoreGraphics 直接抓指定窗口（默认 Minecraft）的像素，不依赖前置激活。

用法：python3 grab_window.py out.png [--name Minecraft]
"""
import argparse, ctypes, ctypes.util, sys

cg = ctypes.cdll.LoadLibrary(ctypes.util.find_library('CoreGraphics'))
cf = ctypes.cdll.LoadLibrary(ctypes.util.find_library('CoreFoundation'))
cg.CGWindowListCopyWindowInfo.argtypes = [ctypes.c_uint32, ctypes.c_uint32]
cg.CGWindowListCopyWindowInfo.restype = ctypes.c_void_p
cg.CGWindowListCreateImage.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32]
cg.CGWindowListCreateImage.restype = ctypes.c_void_p
cf.CFArrayGetCount.argtypes = [ctypes.c_void_p]; cf.CFArrayGetCount.restype = ctypes.c_int
cf.CFArrayGetValueAtIndex.argtypes = [ctypes.c_void_p, ctypes.c_int]; cf.CFArrayGetValueAtIndex.restype = ctypes.c_void_p
cf.CFDictionaryGetValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p]; cf.CFDictionaryGetValue.restype = ctypes.c_void_p
cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]; cf.CFStringCreateWithCString.restype = ctypes.c_void_p
cf.CFStringGetCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int, ctypes.c_uint32]; cf.CFStringGetCString.restype = ctypes.c_bool
cf.CFNumberGetValue.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]; cf.CFNumberGetValue.restype = ctypes.c_bool
cf.CFRelease.argtypes = [ctypes.c_void_p]

kCGWindowImageBoundsIgnoreFraming = 1 << 0
kCGWindowListOptionAll = 1 << 0
kCGNullWindowID = 0


def cfs(s):
    return cf.CFStringCreateWithCString(None, s.encode(), 0)


def cfstr(p):
    if not p:
        return ""
    b = ctypes.create_string_buffer(1024)
    return b.value.decode("utf-8", "replace") if cf.CFStringGetCString(p, b, 1024, 0x08000100) else ""


def find_window(key):
    lst = cg.CGWindowListCopyWindowInfo(kCGWindowListOptionAll, 0)
    ko, kn, kwid = cfs("kCGWindowOwnerName"), cfs("kCGWindowName"), cfs("kCGWindowNumber")
    n = cf.CFArrayGetCount(lst)
    for i in range(n):
        d = cf.CFArrayGetValueAtIndex(lst, i)
        owner, name = cfstr(cf.CFDictionaryGetValue(d, ko)), cfstr(cf.CFDictionaryGetValue(d, kn))
        if key.lower() in (owner + " " + name).lower():
            num = ctypes.c_int(0)
            cf.CFNumberGetValue(cf.CFDictionaryGetValue(d, kwid), 2, ctypes.byref(num))
            return num.value, owner, name
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--name", default="Minecraft")
    a = ap.parse_args()
    w = find_window(a.name)
    if not w:
        raise SystemExit(f"窗口未找到: {a.name}")
    wid, owner, name = w
    # 抓单窗口必须用 kCGWindowListOptionIncludingWindow(1<<3)，传 OnScreenOnly 会退化成屏幕合成图。
    kCGWindowListOptionIncludingWindow = 1 << 3
    img = cg.CGWindowListCreateImage(ctypes.c_void_p(0), kCGWindowListOptionIncludingWindow,
                                     ctypes.c_uint32(wid), kCGWindowImageBoundsIgnoreFraming)
    if not img:
        raise SystemExit("CGWindowListCreateImage 失败")
    import os
    from pathlib import Path
    # 用 Quartz 的 CGImageDestination 写 PNG（通过 ImageIO）
    io = ctypes.cdll.LoadLibrary(ctypes.util.find_library("ImageIO"))
    uti = cfs("public.png")
    abspath = str(Path(a.out).resolve()).encode()
    cfurl = cf.CFURLCreateFromFileSystemRepresentation
    cfurl.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int, ctypes.c_bool]
    cfurl.restype = ctypes.c_void_p
    u = cfurl(None, abspath, len(abspath), False)
    dest = io.CGImageDestinationCreateWithURL.argtypes
    io.CGImageDestinationCreateWithURL.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
    io.CGImageDestinationCreateWithURL.restype = ctypes.c_void_p
    d = io.CGImageDestinationCreateWithURL(u, uti, 1, None)
    io.CGImageDestinationAddImage.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
    io.CGImageDestinationFinalize.argtypes = [ctypes.c_void_p]; io.CGImageDestinationFinalize.restype = ctypes.c_bool
    io.CGImageDestinationAddImage(d, img, None)
    ok = io.CGImageDestinationFinalize(d)
    print(f"GRAB window={owner!r}/{name!r} id={wid} ok={ok} -> {a.out}")


if __name__ == "__main__":
    main()
