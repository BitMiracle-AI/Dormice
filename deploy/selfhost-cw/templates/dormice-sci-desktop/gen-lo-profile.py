# 生成 LibreOffice 出厂 profile（最小干净骨架，Dockerfile build 时执行）。
# 实证（2026-11-02 沙箱 A/B）：往「实机抓取的 registrymodifications.xcu」尾部
# append 键不生效（解析器忽略新条目，Tip of the Day 照弹），唯一可靠路径 =
# 最小骨架 profile——LibreOffice 首启自建骨架的同构物，读后自动补全其余结构。
# 哨兵键用未来时间戳（day+730 / now+1 年），每次重 build 自动续期。
# 目标：首启无 Tip of the Day 弹窗、无 Release Notes/donate/get-involved 横幅，
# 图标风格 Sukapura（彩色，需 libreoffice-style-sukapura 包）。
import time

day = int(time.time() // 86400) + 730
now = int(time.time())

items = (
    f'<item oor:path="/org.openoffice.Setup/Product">'
    f'<prop oor:name="TipOfTheDayShown" oor:op="fuse"><value>{day}</value></prop></item>'
    f'<item oor:path="/org.openoffice.Setup/Product">'
    f'<prop oor:name="LastTimeDonateShown" oor:op="fuse"><value>{now + 31536000}</value></prop></item>'
    f'<item oor:path="/org.openoffice.Setup/Product">'
    f'<prop oor:name="LastTimeGetInvolvedShown" oor:op="fuse"><value>{now + 31536000}</value></prop></item>'
    f'<item oor:path="/org.openoffice.Setup/Product">'
    f'<prop oor:name="ooSetupLastVersion" oor:op="fuse"><value>24.2</value></prop></item>'
    f'<item oor:path="/org.openoffice.Office.Common/Misc">'
    f'<prop oor:name="LastTipOfTheDayShown" oor:op="fuse"><value>{day}</value></prop></item>'
    f'<item oor:path="/org.openoffice.Office.Common/Misc">'
    f'<prop oor:name="SymbolStyle" oor:op="fuse"><value>sukapura</value></prop></item>'
)

print(
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<oor:items xmlns:oor="http://openoffice.org/2001/registry"'
    ' xmlns:xs="http://www.w3.org/2001/XMLSchema"'
    ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
    + items +
    '</oor:items>'
)
