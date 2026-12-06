**CMU 15-418 / 15-618：并行计算机体系结构与编程**（Parallel Computer Architecture and Programming, Fall 2026）是卡内基梅隆大学（CMU）计算机科学学院的旗舰系统课程，由 **Brian Railing** 与 **Dimitrios Skarlatos** 联合主讲。本套中文双版本站点基于 2026 年秋季最新官方课程体系构建，完整收录并逐讲精译全部 **23 份官方课件**，沿着「单核功耗墙与乱序流水线 → 多核、SIMD 与 GPU 编程 → 缓存一致性与片上互连 → 并发同步与虚拟内存 → 内存一致性模型、异构专用化加速器与分布式深度学习」的主线，系统呈现现代并行计算机的底层硬件机理与高性能软件设计方法。

<div class="announce" markdown="1">
**双版本阅读说明**：本站点提供**讲义精译版**（当前页面）与 **[交互精学版](guide/index.html)** 两种视图。**讲义精译版**严格忠实于全部 23 份官方幻灯片，完整保留原讲义的逻辑结构、公式推导、代码走查与关键图表；**交互精学版**在此基础上补充全栈架构视图、交互式仿真组件与定量自测题。可通过页面顶部导航栏随时一键切换。
</div>

## 课程概况与体系结构脉络

CMU 15-418/618 强调**底层微架构机理**与**并行性能实证**（Measurement, Analysis, and Tuning）的双向贯通。课程不设单一指定教材，而是围绕四类典型并行执行平台组织编程实验、性能剖析报告与助教评审，并在学期末预留五周完成开放式并行系统工程项目。

| 课程属性 | Fall 2026 官方配置 |
| :--- | :--- |
| **课程编号与名称** | CMU 15-418 / 15-618：Parallel Computer Architecture and Programming |
| **授课教师** | Brian Railing、Dimitrios Skarlatos 及课程助教团队 |
| **官方平台** | [课程官网](https://www.cs.cmu.edu/~418/) · [Autolab（15418-f26）](https://autolab.andrew.cmu.edu/courses/15418-f26) · [EdStem 讨论区](https://edstem.org/us/courses/102588/discussion) |
| **四大编程实验**（25%） | 共 4 次：Assignment 1 独立完成，Assignment 2–4 双人组队；每人累计享有最多 5 天迟交额度（Late Days） |
| **两次期中考试**（40%） | Exam 1（9 月 25 日）与 Exam 2（11 月 2 日），各覆盖约半学期内容；不设期末笔试，期末考试时段用于项目展示 |
| **自主期末项目**（25%） | 为期 5 周、默认 2 人一组的自选并行计算项目，涵盖选题讨论、开题提案、阶段里程碑、终期报告与 Poster Session |
| **习题与小测**（10%） | 约 5 次面向考试的书面练习（同伴互评：$\frac{1}{3}$ 完成投入度、$\frac{1}{3}$ 三份互评最高分、$\frac{1}{3}$ 完成三份评审）及随堂测验 |

四次编程实验分别锚定现代并行软件栈的四类核心抽象：

1. **Assignment 1**（个人）：**SIMD 向量化与多核 CPU 并行**——探索数据级并行（ISPC/AVX）与多核线程加速极限。
2. **Assignment 2**（双人）：**NVIDIA GPU 与 CUDA 编程**——掌握线程层次、共享内存分块（Tiling）、Warp 执行效率与带宽优化。
3. **Assignment 3**（双人）：**共享地址空间模型**（Shared-Address Space）——基于 OpenMP/Pthreads 实现负载均衡与同步开销控制。
4. **Assignment 4**（双人）：**消息传递模型**（Message Passing）——基于 MPI 设计分布式内存域分解与跨节点通信隐藏策略。

![CMU 15-418/618 Fall 2026 Lecture 1 Slide 3：课程选课状态（截至 8 月 23 日已注册 119 人、候补 36 人、名额上限约 120 人）与候补名单清理规则——候补同学须在 9 月 3 日 21:59 前完成 Assignment 1，由课程组择优录取；正式注册学生的 Assignment 1 截止日期为 9 月 9 日](/assets/images/01_whyparallelism_s03.png)

随着登纳德缩放定律（Dennard Scaling）终结，单核主频与隐式指令级并行（ILP）先后触及功耗墙与复杂度墙，计算系统全面转向**显式多核、宽向量 SIMD、硬件多线程**（SMT/SIMT）以及**领域专用加速器**（DSA）。然而，增加执行单元并不自动带来线性加速：多核共享内存中的**伪共享**（False Sharing）、监听广播风暴、锁竞争、片上互连对分带宽瓶颈以及跨核 TLB Shootdown 中断，随时会将实际吞吐拉低至单核以下。

![CMU 15-418/618 Fall 2026 Lecture 10 Slide 52：4 个处理器（P0–P3）对 N 个 b 位整数执行并行基数排序（基数 2^r = 16）时，并发散射写入共享输出数组引发伪共享（False Sharing）的硬件示意图，并指出随着数组规模 N 增大，伪共享占比逐渐下降](/assets/images/10_cachecoherence_s52.png)

## 全书 23 讲分模块导航

站点左侧导航栏与下表按知识体系将全部 **23 份官方课件**划分为三大递进模块。需要说明的是，Fall 2026 实际授课顺序略有穿插（例如互连网络安排在缓存一致性与 Exam 1 之前，性能量化剖析安排在 Exam 1 之后），完整时间线请参阅下一节的官方教学日历。

### 模块 I · 处理器架构与并行编程（L01–L09）

打通「处理器微架构如何提供并发吞吐」与「并行程序如何拆解任务、隐藏延迟并量化瓶颈」之间的双向映射。

| 讲次 | 讲义精译版入口 | 核心主题与关键概念 | 配套版本 |
| :--- | :--- | :--- | :--- |
| **Lec 01** | [为什么需要并行计算？性能缩放与功耗墙](01_whyparallelism/) | 单核频率停滞与功耗墙、并行计算演进脉络、加速比与效率思维 | [交互精学版](guide/01_whyparallelism/) |
| **Lec 02** | [指令级并行（ILP）、超标量与乱序执行微架构](02_ilp/) | 流水线冒险、超标量发射、Tomasulo 动态调度、寄存器重命名、ROB 与分支预测 | [交互精学版](guide/02_ilp/) |
| **Lec 03** | [现代多核处理器——多核、SIMD 向量化与硬件多线程](03_basicarch/) | 超标量与多核面积收益、AVX/ISPC SIMD 掩码执行、粗/细粒度与同时多线程（SMT） | [交互精学版](guide/03_basicarch/) |
| **Lec 04** | [并行编程抽象——共享地址空间、消息传递与数据并行](04_progmodels/) | ISPC SPMD 数据并行、Pthreads/OpenMP 共享内存与 MPI 消息传递的硬件映射 | [交互精学版](guide/04_progmodels/) |
| **Lec 05** | [GPU 微架构与 CUDA 并行编程实战](05_cuda_programming/) | Grid/Block/Thread 层次、SM 调度、Warp SIMT 分支发散、Shared Memory 分块与占用率 | [交互精学版](guide/05_cuda_programming/) |
| **Lec 06** | [并行程序设计基础——分解、分配、编排与映射](06_progbasics/) | 并行设计四步法、2D 网格求解器（Grid Solver）案例、同步与通信边界建模 | [交互精学版](guide/06_progbasics/) |
| **Lec 07** | [并行程序性能优化 I——负载均衡、任务队列与工作窃取](07_progperf1/) | 静态/半静态/动态分配、任务粒度折衷、中心化队列瓶颈与 Work-Stealing 双端队列 | [交互精学版](guide/07_progperf1/) |
| **Lec 08** | [并行程序性能优化 II——通信开销、局部性与伪共享](08_progperf2/) | 固有通信与人为通信、Cache Blocking、通信-计算比优化、带宽饱和与伪共享根除 | [交互精学版](guide/08_progperf2/) |
| **Lec 09** | [并行算法与系统性能量化分析（Work / Span / Scaling）](09_p_analysis/) | Work-Span 关键路径、Amdahl 与 Gustafson 定律、强/弱扩展模型与 Roofline 剖析 | [交互精学版](guide/09_p_analysis/) |

### 模块 II · 缓存一致性、互连与同步（L10–L19）

深入多核共享内存机器内部最核心的硬件协议状态机、片上路由网络、原子同步原语与虚拟内存并发机制。

| 讲次 | 讲义精译版入口 | 核心主题与关键概念 | 配套版本 |
| :--- | :--- | :--- | :--- |
| **Lec 10** | [缓存一致性（Cache Coherence）——总线监听、MSI 与 MESI](10_cachecoherence/) | SWMR 不变量、写失效 vs 写更新、MSI/MESI/MOESI 状态机、独占态静音升级与伪共享 | [交互精学版](guide/10_cachecoherence/) |
| **Lec 11** | [可扩展缓存一致性——基于目录（Directory-Based）的协议](11_directorycoherence/) | 突破监听广播墙、全映射目录、3-Hop/4-Hop 事务流与粗粒度/链表目录存储优化 | [交互精学版](guide/11_directorycoherence/) |
| **Lec 12** | [缓存一致性协议硬件实现——瞬态状态、拆分总线与死锁防患](12_snoopimpl/) | 拆分事务总线（Split-Transaction Bus）、瞬态状态（IM/SM/MI）、Writeback 竞态与包容性缓存 | [交互精学版](guide/12_snoopimpl/) |
| **Lec 15** | [片上与集群互连网络——拓扑、路由、流控与虚拟通道](15_interconnects/) | Ring/Mesh/Torus/Fat-Tree 对分带宽、维度序路由（DOR）、Wormhole 流控与虚拟通道防死锁 | [交互精学版](guide/15_interconnects/) |
| **Lec 16** | [硬件同步原语、可扩展自旋锁与屏障实现](16_synchronization/) | Test-and-Set/LL-SC/CAS、TTS 退避、Ticket/Array/MCS 队列锁与树形/感应反转屏障 | [交互精学版](guide/16_synchronization/) |
| **Lec 17** | [细粒度锁与无锁（Lock-Free）并发数据结构](17_lockfree/) | 粗/细粒度锁与乐观并发、Michael-Scott 无锁队列、Harris 无锁链表标记删除与 ABA 回收 | [交互精学版](guide/17_lockfree/) |
| **Lec 18** | [事务内存（Transactional Memory）——语义、冲突检测与硬件支持](18_transactionalmem/) | 原子事务语义、Eager vs Lazy 版本与冲突管理、STM 软件开销与基于缓存扩展的硬件 HTM | [交互精学版](guide/18_transactionalmem/) |
| **Lec 19** | [多核系统中的虚拟内存、TLB 一致性与 Shootdown 优化](19_virtualmemory/) | 硬件页表遍历、TLB Shootdown 核间中断（IPI）风暴、大页（Huge Pages）与 GPU 统一内存 | [交互精学版](guide/19_virtualmemory/) |

### 模块 III · 异构计算与分布式深度学习（L20–L23 + Review）

延伸至软硬件之间的内存序契约、暗硅时代的异构与专用芯片设计，以及现代大规模分布式深度学习训练系统。

| 讲次 | 讲义精译版入口 | 核心主题与关键概念 | 配套版本 |
| :--- | :--- | :--- | :--- |
| **Lec 20** | [硬件内存一致性模型——SC、TSO、PSO 与 Relaxed 内存序](20_consistency/) | 顺序一致性（SC）、Store Buffer 写-读重排、x86 TSO、ARM 弱序、Fence 与 SC-for-DRF | [交互精学版](guide/20_consistency/) |
| **Lec 20B** | [异构计算架构——大小核、暗硅与能效最优配比](20_heterogeneity/) | 暗硅（Dark Silicon）功耗墙、Pollack 法则、Hill-Marty 非对称 Amdahl 模型与异构调度 | [交互精学版](guide/20_heterogeneity/) |
| **Lec 20C** | [硬件专用化（DSA）与领域定制加速器设计原理](20_specialization_csd/) | 消除通用控制开销、专用数据通路、片上软件管理缓冲与图形/AI 加速器演进 | [交互精学版](guide/20_specialization_csd/) |
| **Lec 21** | [并行深度学习 I——数据并行、AllReduce 与梯度通信优化](21_dl_data_parallel/) | 同步/异步 SGD、Parameter Server 瓶颈、Ring AllReduce 带宽最优分析与大 Batch 扩展 | [交互精学版](guide/21_dl_data_parallel/) |
| **Lec 23** | [并行深度学习 II——张量模型并行与流水线并行系统](23_dl_model_pipeline/) | Megatron-LM 层内张量切分、GPipe/PipeDream 1F1B 流水线调度、气泡率与 3D 并行 | [交互精学版](guide/23_dl_model_pipeline/) |
| **Review** | [核心架构复盘（Exam 1 Review）：多核、GPU、调度与缓存一致性综合精析](revision_exam1/) | 贯穿 Exam 1 全部体系结构、并行调度、伪共享与 MESI 事务的综合考点串讲与真题推导 | [交互精学版](guide/revision_exam1/) |

## Fall 2026 官方教学日历（Schedule）

下表完整译自官方课程日程（`schedule.html`）。官方说明：各讲具体主题可能随进度微调，但考试与作业等关键日期原则上保持不变。

| 讲次 | 日期（2026） | 授课主题与对应讲义 | 作业与关键节点 |
| :--- | :--- | :--- | :--- |
| 1 | 8 月 24 日 | [Why Parallelism?（为什么需要并行计算？）](01_whyparallelism/) | — |
| 2 | 8 月 26 日 | [Out-of-order Processor & Pipeline（乱序处理器与流水线）](02_ilp/) | — |
| 3 | 8 月 28 日 | [A Modern Multi-Core Processor（现代多核处理器）](03_basicarch/) | **Assignment 1 发布** |
| 4 | 8 月 31 日 | [Parallel Programming Models（并行编程模型）](04_progmodels/) | — |
| 5 | 9 月 2 日 | [GPU Architecture and CUDA Programming（GPU 架构与 CUDA 编程）](05_cuda_programming/) | **Assignment 1 候补名单提前截止**（周四 9/3） |
| 6 | 9 月 4 日 | [GPU Architecture and CUDA Programming (continued)（续）](05_cuda_programming/) | — |
| — | 9 月 7 日 | **Labor Day 劳动节**——停课 | — |
| 7 | 9 月 9 日 | [Parallel Programming Basics（并行程序设计基础）](06_progbasics/) | **Assignment 1 截止**，**Assignment 2 发布** |
| 8 | 9 月 11 日 | [Performance Optimization I（性能优化 I）](07_progperf1/) | — |
| 9 | 9 月 14 日 | [Performance Optimization II（性能优化 II）](08_progperf2/) | — |
| 10 | 9 月 16 日 | [Interconnection Networks（互连网络）](15_interconnects/) | — |
| 11 | 9 月 18 日 | [Snooping-Based Cache Coherence（基于监听的缓存一致性）](10_cachecoherence/) | — |
| 12 | 9 月 21 日 | [Directory-Based Cache Coherence（基于目录的缓存一致性）](11_directorycoherence/) | — |
| 13 | 9 月 23 日 | [Snooping-Based Multiprocessor Design（监听式多处理器硬件实现）](12_snoopimpl/) | **Assignment 2 截止**，**Assignment 3 发布** |
| — | 9 月 25 日 | **Exam 1**（配套复习：[期中核心架构复盘](revision_exam1/)） | **期中考试 I** |
| 14 | 9 月 28 日 | [Performance Analysis / Profiling（性能分析与剖析）](09_p_analysis/) | — |
| 15 | 9 月 30 日 | [Implementing Synchronization（同步原语实现）](16_synchronization/) | — |
| 16 | 10 月 2 日 | [Fine-Grained Synchronization, Lock-Free Programming（细粒度同步与无锁编程）](17_lockfree/) | — |
| 17 | 10 月 5 日 | [Transactional Memory（事务内存）](18_transactionalmem/) | — |
| 18 | 10 月 7 日 | [Virtual Memory（多核虚拟内存）](19_virtualmemory/) | **Assignment 3 截止**，**Assignment 4 发布** |
| 19 | 10 月 9 日 | [Heterogeneous Parallelism](20_heterogeneity/)、[Hardware Specialization](20_specialization_csd/)（异构并行与硬件专用化） | — |
| — | 10 月 12–16 日 | **Fall Break 秋假**（10/12、10/14、10/16）——停课 | — |
| 20 | 10 月 19 日 | [Memory Consistency（内存一致性模型）](20_consistency/) | — |
| 21 | 10 月 21 日 | [Memory Consistency (continued)（内存一致性模型·续）](20_consistency/) | — |
| 22 | 10 月 23 日 | [Parallel Deep Learning: Data Parallelism（并行深度学习：数据并行）](21_dl_data_parallel/) | — |
| 23 | 10 月 26 日 | [Parallel Deep Learning: Model & Pipeline Parallelism（模型与流水线并行）](23_dl_model_pipeline/) | — |
| 24 | 10 月 28 日 | **Guest Lecture**（特邀讲座） | — |
| — | 10 月 30 日 | — | **Assignment 4 截止** |
| — | 11 月 2 日 | **Exam 2** | **期中考试 II** |
| — | 11 月 4 日 | *Meetings to discuss project ideas*（期末项目选题讨论会） | — |
| — | 11 月 6 日 | *Meetings to discuss project ideas*（期末项目选题讨论会） | — |

11 月 6 日之后的学期后段不再安排常规讲课，全部投入为期五周的**自主期末项目**（依次完成项目开题提案、阶段性里程碑报告、终期报告以及期末 Poster Session 展示）。

## 学术诚信与延伸参考

遵循 CMU 15-418/618 学术诚信规范（Academic Integrity）：鼓励学生与授课教师、助教、队友及同学围绕体系结构概念、算法思路与调试方法开展交流，但严禁抄袭、共享或公开任何课程编程作业的源码。如需在精读 23 讲课件之余进一步夯实理论底座，推荐配合以下三部经典著作：

- David E. Culler, Jaswinder Pal Singh, Anoop Gupta, *Parallel Computer Architecture: A Hardware/Software Approach*——并行计算机体系结构奠基教材，系统阐释共享内存、缓存一致性与互连网络。
- Vijay Nagarajan, Daniel J. Sorin, Mark D. Hill, David A. Wood, *A Primer on Memory Consistency and Cache Coherence (2nd Edition)*——剖析监听/目录瞬态状态机与 SC/TSO/Relaxed 内存一致性模型的权威专著。
- John L. Hennessy, David A. Patterson, *Computer Architecture: A Quantitative Approach (6th Edition)*——涵盖 ILP、数据级并行、存储层次与领域专用加速器（DSA）量化评估方法。
