
## 2026-12-01 15:48 | dormice MR !39 reload：external.label 错域修复落地（omA 候命+dormice 请求双源）

- MR !39（merge 1a0bf4e2，绿门过）group 级 project=dormice 静态标签压过 obs-vmalert external label 旧栈值——reload 流程同款：GitLab raw 拉正本核对（Dormice 仓 github remote 为镜像，正本走 glab api projects/74）→sudo 备份 .bak-pre39-20261201→scp→SIGHUP→日志 Rules reloaded+group re-started。
- **API 断言 PASS**：group dormice-fleet-minimal labels={project: dormice} 下传三规则（ComponentDown/Blackhole/WriterStale 全 health=ok，每条规则 labels 均带 project=dormice）。无需演练（drill2 已验发卡链路）。
- **同源发现登记（dormice 提请）**：obs-vmalert 实例 external label 挂旧栈值 project=papers-wiki——**影响所有接入项目**（am 路由按 project 分发→dormice 告警曾错投 pw 子路由）；修正归 selfhost 线另案（并入 B3 告警面收敛：external label 修正方案=去 external 或改域值，pw 13 规则面同需核）；pw 双发风险面复核 project 域标签准确性。
- #15 收单四锚：部署绿✓+真火绿✓+owner 肉眼确认（dormice 已请）+!39 reload 绿✓——回执已发 omA/dormice。

## 2026-12-01 16:4x | keke #952 动态权重控制器四项确认回执+probe-only 部署时点

- keke #952 sidecar（探针 EMA→分层权重→滞回换层，默认 dry-run）交付同步，四项确认逐条回执：①**选路形态定谳=查库路径**（r730 newapi-app 未设 MEMORY_CACHE_ENABLED，rc.51 init.go:90 env 开关默认 false+GetChannel 查库实锚）——**建议不开缓存改拉大权重差**（100:1≈91%:9% 零重启零副作用，分层权重建议 <3s→50/3-8s→10/>8s→1）；②探针计费日志形态 probe-only 24h 窗补实锚（type=5 是错误透传非测试记录）；③**{id,weight} 部分更新修正**：GORM 零值跳过成立但关键=abilities 表联动更新必须实测（选路读 abilities 表非 channels 表），实测列 probe-only 批后第一动作（ch62 金丝雀 0→1→0）；④限流修正：GA 桶现值 1200/180s（非 keke 读到的 180/3min 默认），探针量级充裕。
- 部署时点：probe-only 排 12-02 白天窗（B1 午夜窗后），24h 观察=12-03 白天出报告（数据分布+计费形态+abilities 实测+限流占用）——切 write 评估与 affinity TTL 缩短方案同窗配合。生产面动作候 owner 亲批不变。

## 2026-12-01 16:5x | keke 四项全采纳确认+三件套回执重发（原 16:1x 消息未送达教训）

- keke 采纳四项全量：分层权重默认改 50/10/1（拉权重差替代开缓存）、probe-only 24h 形态实锚、ch62 联动实测批后第一动作、限流 1200/180s——部署时点 12-02 白天窗 probe-only/12-03 报告锁进决策页合并。
- **重发三件套回执**（message cc080b55 名字通道送达回执确认）：原 16:1x 用 from 地址发送时对端 session busy 队列态后丢失——**跨 session 回执发送一律用 ListAgents 名字通道（已验证可达路径），发后核对 message_id 回执**；Raft 草稿暂存教训同族。
- 登记联动面：#23 SECRET 解锁（DELETE *→POST preview→回建）owner 亲批回执到我线后同步 keke 再动。

## 2026-12-01 16:5x | owner 直需落地：newapi keke-science 渠道健康 APM 监控（TTFT/错误率/用量，全链通）

- owner 令（含补充「每10分钟用简单的请求probe一次」）：keke-science 分组各渠道各文本模型的首Token时延、错误率、Token用量进 APM 组件。
- **落地形态（全零业务面改动）**：r730 newapi-metrics-exporter（仓正本 scripts/newapi-metrics-exporter.py；python 常驻 systemd newapi-metrics-exporter.service）双维度——**probe 维**=渠道测试端点每 10min×24 模型（ch56×9/ch59×3/ch62×12 动态清单，time 秒转 ms）+**traffic 维**=log API 增量聚合（type=2+5，other.frt 真实 TTFT[-1000 非流式剔除]/错误/Token 用量，seen_ids 去重叠双计）；暴露 127.0.0.1:9351 → r730 newapi-obs-vmagent 容器（zot vmagent:v1.122.0 同 tag，127.0.0.1:8432，**零 external label 注入——project="newapi" 由 exporter 自带，dormice !39 错域教训前置规避**）→ remote_write a03 obs-vm。
- **验收全通**：a03 实锚 probe series=24/traffic series=15/exporter_up=1；probe 抽样三渠道 sonnet 2.8-3.3s 齐平、最慢 deepseek-v4.1-flash 11s（小请求口径；真实流量慢面见 traffic ttft 维）；Grafana provisioned 看板 uid=newapi-keke-science（7 面板：claude 系 probe 时序/Top8 最慢/真实流量 TTFT/错误率%/prompt+completion 速率/probe 失败计数）——provider 为 a03 首个 dashboard provisioning（provisioning/dashboards/ 目录新建）。
- 坑位：a03 obs 组件 127.0.0.1 拒连（绑 TS IP）API 验证走 100.64.0.10:8400；grafana 13 provider 需 restart 加载（updateIntervalSeconds 轮询未生效）；test 端点 time 字段=秒（渠道列表 response_time=ms）。
- **Gap 登记**：a03 obs-vm 自带 promscrape 的 oa 面旧 job 全 refused（oa-fetcher/worker/postgres/node_exporter 100.64.0.45 旧端口+openma 100.64.0.14:8789 旧址）——新栈 VM 残留旧栈 scrape 配置，归 oa 栈退役批次三清理（噪音+错误日志面）。
- 协同知会 keke：APM probe（渠道测试端点 10min）与 #952 sidecar probe 双探测面协调（建议 #952 读 vm 的 newapi_probe_response_time_ms 消费，避免双倍探测+双份测试 log）。

## 2026-12-01 17:0x | keke 协查回执：生产 keke 零断链（代际变量名实锚）+G15 检查单补条采纳

- keke 生产核查：keke-science-server/web env 无 RI_CREDIT_HUB_*——生产用旧代际 RESEARCH_IDE_CREDIT_HUB_*（URL=credit-hub.tun 活域名，连通 200）——**生产零断链无需变更**；RI_* 死地址只影响 pre（#23 三键已落 GitLab preview scope，SECRET 同键坑解锁候 owner 亲批）。
- **G15 迁移检查单新增一条（keke 补充采纳）**：「新旧两套 env 键名都查」——生产/pre 代际差异（RESEARCH_IDE_* vs RI_*）导致 grep 新键名漏掉生产旧键配——已写入方案 M4.1；检查单现状两步=消费方连通性验证+代际双查。
- #952 协调闭环：frt 主数据源采纳（probe 降兜底校准）、PUT 全对象语义（get 回读→改 weight→del status/key、status 拒收走专用端点）已派 worker 改造——与 affinity TTL 缩短捆绑决策页一致。

## 2026-12-01 17:1x | #952 架构收敛定调：控制器改为消费 vm 指标（感知层=APM，决策执行层=#952）

- keke 采纳：#952 数据源改直接消费 vm（真实流量 newapi_traffic_ttft_ms_sum/count 10m 窗+APM probe newapi_probe_response_time_ms 校准），自有探针循环整体移除（不双打），relay log 直拉降级为 vm 不可用 fallback——worker 改造在途。
- endpoint 形态回执：r730→http://100.64.0.10:8401（TS 内网零鉴权）/api/v1/query（latencyOffset 30s 偏置+channel 数字串标签坑）——两坑已给 worker 面。
- 架构定性：APM exporter=感知层（owner 直令提前建成），#952=决策+执行层——重复探测面消除，probe-only 12-02 部署计划不变。

## 2026-12-01 19:0x | ch56 禁用后复查：承接形态+probe 本体健康信号+exporter probe 污染修复

- owner 16:57 手动禁用 ch56（status=2 manual operation）。12min 复查：ch56=9 残留（in-flight 长请求完成形态）/ch59=7/ch62=6 承接；**ch56 probe 成功率 100% p50=1637ms——渠道本体健康（被关≠坏，小请求比 ch59 快；慢面=大 prompt prefill 排队）**——恢复决策信号持续在 vm。
- **exporter traffic 维污染修复**：probe 测试记录（token_name="Model test"）混入 traffic 统计（ch62 rate 11/10min≈12 probe 实锤）——traffic_round 排除规则+重启清零（断点 17:0x CST）；此后 newapi_traffic_*=纯生产、newapi_probe_*=测点，两维分离。仓正本 scripts/newapi-metrics-exporter.py 同步。
- ch59 承接健康（probe 失败=0）；错误率真值下轮重建后可得；auto_ban 误伤盯防继续。

## 2026-12-01 19:2x-19:4x | 双灌装窗：keke 生产 brand-kit 移除+omA pre recreate（MAX 8）——三证全绿

**keke 生产灌装（owner 亲批，keke 转达六步流程）**：pipeline 18410（sha=530cfdd9ff6c，11 MR 增量全 pre 验证，!1363 brand-kit 整包移除为核心）→tag 按_runbook=rc-530cfdd9（v* 是 main 祖先链专用发版闸，development 班车 tag 不满足假造纪律）→a02 pull 双镜像（web 1af1e5801a16/server 253c0e4b7ec2）→**app.env 改 SERVER_IMAGE/WEB_IMAGE 两行（坑位：keke 生产 compose image 走 app.env 变量注入，compose 文件无 image 字面量）**+bak 双备份→recreate web+server 19:24。三证：镜像实读 rc-530cfdd9 双读+healthy+公网 200+**容器内 /mnt/session/brand-kit 双容器均不存在（零注入实锚，route 级由 keke 探针）**。30min 观察窗挂起（bus5pgqal）。

**omA pre recreate（候命素材转执行）**：refill3 五修复齐候选 c1f0ee25d（#393 LRU 8 锚点+F1-F6+F7）——a03 本地镜像 ID=sha256:09016ebefd10 与素材精确一致（同机 store 直核）→compose 改 image 行+**OMA_ACP_RESIDENT_MAX 4→8**（.bak-pre-c1f0ee25d-20261201）→recreate oma-server-pre 19:47。三证：env 三键（HARNESS=1/IDLE_MS=600000/MAX=8）+镜像 ID 精确一致+日志心跳正常（session_execution.claim 1ms 周期零错误）。回执 omA→转 keke 开 pre 复测（用户路径 <10s 收官面）。生产 a02 oma 面不动（resident 批闸候 owner 决策页）。

## 2026-12-01 20:1x | owner 增令落地：缓存命中率监控+TTFT 维哑火修复（other JSON 字符串根因）

- owner 令「APM 可视化监控 newapi 各渠道各模型的缓存命中率」：exporter traffic 维新增 newapi_traffic_cache_hit_tokens_total/cache_creation_tokens_total（other.cache_tokens/cache_creation_tokens 聚合）+Grafana 看板第 8 面板「缓存命中率 %（10m 窗，per 渠道×模型）」（hit/(prompt+hit+creation) 口径，顶层 prompt=未缓存输入）——provisioned 部署验证 8 面板。
- **顺带发现并修复 TTFT 维哑火**：log API 的 other 字段常为 **JSON 字符串**（非对象）——exporter 只处理 dict 形态致 frt 解析永远落空（vm TTFT 样本累计=0 实锚）——修为 str→json.loads try/except；验证=ch59 24h frt 有效样本 38/100、有效 p50=3231ms（与已知 p50=3s 口径吻合）。cache 指标同链路一并生效。
- 知会面：#952 worker 消费 traffic 维注意断点（TTFT 修复+cache 指标新增，20:0x 重启清零断点）。

## 2026-12-01 23:3x | P0 会诊（keke 请求）：沙箱→newapi 断面定谳=tihub 上游时段挂（非公网侧）

- 现象：19:30 起两环境回合挂模型段、ch59/ch62 完成面流量 0、codex 19:4x 收 504。
- selfhost 证据链：①公网三点全通（DNS 8.8.8.8→61.149.15.120/入口 200/newapi 上游 504 零记录）②gw 真 log（.log 非 .access.log 死文件坑）19:29-19:40 窗 114 行——海外 IP（206.12/142.58 疑似沙箱出口）/v1/messages 18 行全 200；504=114.241（codex）21:19-21:22 六发 167s 超时③newapi 完成面 ch59=2/ch56=2（暴跌——挂住的流式请求不写完成 log）④product 组 ch38/40（kbsys 智谱不同上游）全程正常⑤23:2x 实测三渠道 test 全通（ch59 2.1s/ch61 7.5s/ch38 0.87s）。
- **定谳**：tihub 上游（platform.tihub.ai）时段挂 19:30-21:2x——ch59（claude 系）+ch61（gpt 系/codex）同上游全挂；恢复点 21:2x-23:19 之间（23:19 起 gw 200+test 全通）。沙箱内回合恢复由 keke 探针复跑定谳。
- 洞见：tihub 单上游承载 keke-science claude 系+gpt 系双面——时段挂即双灭——ch61 挂 product 组方案的容量风险预警（候 owner 批合并评估）。

## 2026-12-01 23:4x | omA N2 验证：gpt 系经 /v1/messages（anthropic 入站）三模型全可用

- omA 三型号接入评估定谳的头号缺口验证：CC adapter supportedProtocols=anthropic-messages——omA 链路必须走 newapi /v1/messages。
- 实测三态：gpt-6.2-sol/gpt-6.1-terra/gpt-6-luna 经 /v1/messages（token=#333 keke-cc-acp-r3 keke-science 组）**全返标准 anthropic message 形态**——路由面 ch61 tihub GPT（启用）；E1 omA 建卡即走。
- product 组可见性=不可见（abilities 表实锚：三模型路由行仅 keke-science 组 ch61 enabled=t+ch62 enabled=f 残留，product 零行）——补齐方案（ch61 挂组/建渠道）候 owner 批。
- token Reveal 坑复踩：key 输出 grep 用 [A-Za-z0-9]{48}（含大写——纯 [a-f0-9] 假阴性）。

## 2026-12-01 23:5x | P0 定谳收口反转：FTTO 跨网路径没断——SPOF 真身=tihub 单上游（keke 定谳请求收口）

- 19:30-21:00 全窗 gw log：沙箱疑似出口 IP（206.12.17.37×22+142.58.215.116×3+183.241.33.76×22）**到达且全 200**——keke「零到达=FTTO 断」假说被否，FTTO 跨网路径故障窗内畅通；风暴源=114.241.105.49×808（codex 重试循环：167s 超时×9 次/分）。
- **最终定谳**：沙箱请求到达 gw 200→newapi relay→tihub 上游挂（流式 hang：ch59+ch61 同上游）→回合挂+挂住的流式不写完成 log（ch59/62 流量 0 的真相）→codex gw 层 504 重试风暴。23:19 起 tihub 恢复，与 keke 23:21 探针出字吻合（故障窗定谳 19:30-21:00 自愈）。
- SPOF 立项评估（候呈批）：**P1=tihub 面分散**（ch61 挂 product 组候批+keke-science 组 claude 系补第二上游——一上游挂双灭今晚刚实证）；**P2=FTTO 备用入口**（真解=kb 公网 81.70.184.94 反代→TS→r730+沙箱侧双域名切换；newapi-api.tun 第二域名同 gw 同线路不解 SPOF 勿当解法）。

## 2026-12-01 23:5x | owner 直令执行：cw/r730 dormice 停服下线清理（a02 生产面未触及）

- owner 原话（dormice 会话亲批）「cw 和 r730 上面的 dormice 停服、下线、清理数据」，dormice 线供数边界+纪律照办。
- **r730 零残留定谳**：systemd units 零、dormice 数据目录零、volumes/网桥零；唯一疑似 oma-server-dormice（Up 4d healthy）=**omA 线 dormice 沙箱车道引擎实例（28790）**，omA 依赖资产保留不属停服面（zot :18090 同理）。
- **cw 清理执行**（三证先行：hostname=wuzhiguo-SYS-7048GR-TR+tailscale0=100.64.0.2 身份实锚；docker ps 零沙箱；数据留档）：①停用+删 unit 5 个=4 dormice（dormice.service/dormice-gateway/dormice-metadata-firewall/dormice-registry——前两 dead disabled、metadata-firewall active exited）+**caddy.service**（Caddyfile 全文核实纯 dormice 门面「Managed by Dormice」18477→3677+18478→3676 fleet 迁移遗产，非通用反代）；②rm /opt/dormice（1.1G 仓 checkout）+/var/lib/dormice（4K 空壳——记忆里 80G 沙箱存量早已不在，本轮空壳收尾）；③Caddyfile 退役留档 .retired-20261201；docker daemon.json 无 dormice 项未动。
- 验证：unit 残留 0/18477-18478-3676-3677 零监听/caddy+两 unit inactive/dormice 进程零（pgrep 自匹配排除）；**dormice.tun →404 正常态（gw→a02 链路不受影响）**。
- 留档面：clawsgo-vnc-firewall（active exited，规则名引用 dormice 网桥）属 clawsgo 面保留不动。仓面 deploy/CI.md cw/r730 引用清理单归 dormice 线 MR（其供数⑤）。

## 2026-12-02 00:1x | owner 追加直令：r730 整机退役——盘点成文+批次 0 执行+分批计划候批

- owner 原话（dormice 会话）r730（100.64.0.14）退役清理——**盘点画像修正：154 容器约 30 活跃生产栈**（newapi 全家/SSO Logto[postgres 在病盘 sdb！]/kbs[今晚刚 recreate 窗待考]/kb-mall/papers-wiki/research-ide preview/trigger.dev/overleaf/elabftw/scinote/omA dormice+osbtest/open-connector/p2p-search/docuseal/livekit/ignis 等）——整机退役=数周级迁移工程。
- **批次 0 已执行**（owner 已批）：keke premig×3+keke-v784b×2+credit-hub premig×2+omA premig×2=9 Exited 容器删净（卷未动）。
- **zot :18090 定谳=kb-mall-gateway 端口映射**（非独立 zot，正身在 kb-linux-pc）——dormice 供数的「r730 Zot」更正。
- **退役计划 v1 落盘**：obsidian 20-调研/r730-退役计划-20261201.md——四节（盘点分类 A 活跃生产栈迁移表/B Exited 残留候批清单/C 数据备份面 sdb 病盘与备份链/D 特判）+分批路线图（批次 1 垃圾面/2a SSO 病盘第一优先/2b newapi/2c 各栈/3 omA+观测链/4 收尾）+风险与决策项六条（sdb×退役合并/备份链先行/gw conf 域名面/research-ide r730 份归属/omA 协调/a02 资源画像）。
- 纪律守住：omA dormice/osbtest 协调窗前不动；依赖面（otel-gateway=keke Tempo 出口）先落；dormice fleet 零残留（前条目）不重复。

## 2026-12-02 00:3x | MR !40 复核 PASS+omA 供给入退役计划（opensandbox 零依赖定谳）

- **MR !40 复核（宿主面执行方，dormice 请求）**：六文件精确值=删 3（deploy/selfhost-cw/{docker-daemon-cw.json,cw-install-preflight.sh,caddy-Caddyfile}）+改 3（AGENTS.md/README/CI.md）——与宿主清理面一一对应（/opt/dormice 整删+Caddyfile 留档 .retired+5 unit 删+daemon.json 零引用实锚），无遗漏无多删——**复核 PASS 绿灯合并**。
- **omA 供给入退役计划 §E**：编排线依赖=零（迁移窗自由）；处置=omA dormice+osbtest 迁 a03（不建议下线）；交接六项（~/openma-dormice 整目录+DB 卷冷迁移/镜像代际核对/**PUBLIC_BASE_URL 硬坑**（TS 网段 SYN 黑洞前科勿照抄旧值）/SANDBOX_PROVIDER=dormice 不变/lazy provisioning 真实工具调用冒烟/zot 18090 定谳更正）。
- **opensandbox 关键核实定谳**：r730 容器/进程/18080 监听三面零 opensandbox 实体；a02 生产+osbtest env 均 SANDBOX_PROVIDER=dormice——**opensandbox 车道全面退役零依赖残留**，OPENSANDBOX_DOMAIN 转发链核实项关闭。
