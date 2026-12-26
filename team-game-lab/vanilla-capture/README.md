# Minecraft 原版窗口录制

在 Mac Studio 上，启动已安装的 ~/Applications/VanillaCapture.app，选择 Minecraft 单个窗口。录制 60 秒，输出到 ~/Movies/Minecraft-时间戳.mp4。无音频，H.264，1920×1080，帧率上限 30。画面细节取决于游戏窗口大小。

## 重新构建
在本目录运行下列命令。需要 macOS 15.2 以上和 Swift 编译器。

    A="$HOME/Applications/VanillaCapture.app"
    mkdir -p "$A/Contents/MacOS"
    cp Info.plist "$A/Contents/"
    swiftc VanillaCapture.swift -o "$A/Contents/MacOS/VanillaCapture"
    codesign --force --sign - "$A"
    open "$A"

## 旁观模式
本次服务器使用 ~/.dsh/team-game/minecraft/camera_server.py 启动。该脚本通过项目的 mc_server 模块启动 26.1 服，使用标准输入向原版服务端发送旁观命令，仅匹配从 127.0.0.1 登录的 AutoPlayCam 和 AutoPlayBot。不要同时启动另一台游戏服。只有下次托管服务器已停止时，才需重新运行此脚本。在普通启动模式下没有自动跟随。客户端可在 ~/.dsh/team-game/minecraft 运行 python3 camera261.py --version 26.1 --windowed --width 1280 --height 720 连接本地离线服。机器人每轮断线期间会暂时退出跟随。
