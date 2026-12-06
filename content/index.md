**CMU 15-418 / 15-618：并行计算机体系结构与编程（Parallel Computer Architecture and Programming, Fall 2026）** 是卡内基梅隆大学计算机科学学院的核心系统课程，由 **Brian Railing** 与 **Dimitrios Skarlatos** 共同主讲。本套中文双版本学习站点基于 2026 年秋季最新官方课程体系，完整收录并逐讲精译全部 **23 份官方课件**（涵盖基础体系结构、并行编程与性能调优、缓存一致性、片上互连网络、并发同步、内存一致性模型、异构专用化加速器与现代分布式深度学习系统），帮助学习者从晶体管功耗墙与微架构流水线出发，系统掌握现代多核 CPU、GPU 乃至万卡 AI 集群的底层硬件原理与高性能并行编程范式。

<div class="announce" markdown="1">
**双版本阅读说明**：本站点提供 **讲义精译版（当前页面）** 与 **[交互精学版](guide/index.html)** 两种深度视图。**讲义精译版** 忠实保留全部 23 讲官方幻灯片的逻辑脉络、数学推导、代码示例与原版课件插图，零信息丢失；**交互精学版** 则在此基础上补充全栈架构图解、公式逐行展开、交互式互连拓扑/一致性状态机组件与自测诊断题。顶部导航栏可随时在两版之间一键切换。
</div>

## 课程信息与考核结构

CMU 15-418/618 强调**硬件架构机理**与**并行性能实证（Measurement, Analysis, and Tuning）**的深度结合。课程不设指定教科书，要求学生围绕四种截然不同的并行执行环境完成编程实验、性能剖析报告与助教评审，并在学期末投入 5 周完成自选方向的并行系统工程项目。

| 课程属性 | Fall 2026 官方配置说明 |
| :--- | :--- |
| **课程编号与名称** | CMU 15-418 / 15-618：Parallel Computer Architecture and Programming |
| **授课教师** | Brian Railing、Dimitrios Skarlatos 及课程助教团队 |
| **官方主页** | [https://www.cs.cmu.edu/~418/](https://www.cs.cmu.edu/~418/)（讨论区托管于 EdStem，补充讲义发布于 Canvas） |
| **授课时间与节奏** | 每周 MWF 9:30–10:50（含主讲课程、面向编程实验的 Recitations 与随堂小测；学期末段停课以专注期末项目） |
| **编程实验（25%）** | 共 4 次（Assignment 1 独立完成，Assignment 2–4 双人组队；每人享有最多 5 天 Late Days） |
| **两次考试（40%）** | 两次期中规格闭卷考试，各自覆盖约半学期内容；无传统期末考试，期末考时段用于项目展示 |
| **期末项目（25%）** | 5 周自选主题并行计算项目（默认 2 人一组），学期末举办 Poster Session 展示成果 |
| **习题与小测（10%）** | 约 5 次面向考试的书面练习（Peer Graded：1/3 完成度、1/3 三份互评最高分、1/3 完成三份互评）及随堂小测 |

![CMU 15-418/618 Fall 2026 Lecture 1 Slide 3：课程选课与候补名单（Wait List）准入说明，展示了 119 名已注册学生、36 名候补名额、约 120 人上限及以 Assignment 1 完成表现决定候补录取的课程管理规则](/assets/images/01_whyparallelism_s03.png)

### 四大编程实验环境映射

四次编程作业严格对应现代并行计算软件栈的四类核心抽象，每次实验均要求完成基准测试、瓶颈归因与针对性调优：

1. **Assignment 1（个人）**：**SIMD 向量化与多核 CPU 并行**——探索数据级并行（ISPC/AVX）与多核线程调度下的加速比极限。
2. **Assignment 2（双人）**：**NVIDIA GPU 上的 CUDA 编程**——掌握线程层次结构、共享内存分块（Tiling）、Warp 执行效率与带宽优化。
3. **Assignment 3（双人）**：**共享地址空间模型（Shared-Address Space）**——基于 OpenMP/Pthreads 实现复杂负载下的任务分解、负载均衡与同步开销控制。
4. **Assignment 4（双人）**：**消息传递模型（Message Passing）**——基于 MPI 构建分布式内存并行程序，权衡跨节点通信体积、延迟隐藏与域分解策略。

## 课程核心脉络：从单核功耗墙到分布式 AI 集群

为什么现代计算全面转向并行化？自 1970 年代科学计算超级计算机（如 CMU C.mmp、Cray XMP、Thinking Machines CM-2）到 1990 年代高并发事务数据库（Sun Enterprise 10000），再到 2000 年代以来的云计算集群与当前以 Google TPU v4 Pod（4096 芯片互联）为代表的**机器学习超级计算机**，并行架构的演化始终受制于物理功耗与片上互连的双重约束。

当登纳德缩放定律（Dennard Scaling）终结、单核主频与隐式指令级并行（ILP）遭遇功耗墙与复杂度墙后，处理器设计不得不转向**显式多核、宽向量 SIMD、硬件多线程（SMT/SIMT）以及领域专用加速器（DSA）**。然而，算力翻倍并不自动等价于程序提速：多核共享内存系统中的**伪共享（False Sharing）**、一致性协议广播风暴、锁竞争、TLB Shootdown 中断与片上互连对分带宽瓶颈，随时可能将并行扩展性拉回甚至低于单核水平。

![CMU 15-418/618 Fall 2026 Lecture 10 Slide 52：并行基数排序（Parallel Radix Sort）在 4 个处理器（P0–P3）向共享输出数组写入 2^r 个桶时引发严重伪共享（False Sharing）的典型案例，展示了共享缓存行乒乓失效的硬件成因以及数组规模 N 增大后伪共享比例下降的规律](/assets/images/10_cachecoherence_s52.png)

全课程围绕三大模块层层递进：

- **模块 I（L01–L09）** 建立单核乱序微架构、现代多核/SIMD/GPU 硬件模型与并行程序分解、调度、局部性及定量分析的方法论。
- **模块 II（L10–L19）** 深入多核片上系统的“看不见的底座”——从监听/目录缓存一致性协议与拆分事务总线实现，到片上互连网络（NoC）、可扩展锁与无锁数据结构、事务内存（HTM/STM）及多核虚拟内存 TLB 一致性。
- **模块 III（L20–L23 + Review）** 将硬件契约延伸至严格与宽松内存一致性模型（SC/TSO/Relaxed）、暗硅时代的异构多核与领域专用硬件（DSA），并最终落脚于大语言模型与深度学习的数据并行（AllReduce）、张量模型并行与流水线并行系统。

## 全部 23 讲完整目录与内容索引

### 模块 I · 处理器架构与并行编程（L01–L09）

本模块打通“硬件如何提供并发执行单元”与“软件如何拆解任务以喂饱计算和带宽”之间的双向映射。

| 讲次 | 讲义标题（点击进入精译版） | 核心知识点与技术主题 | 配套版本 |
| :--- | :--- | :--- | :--- |
| **Lec 01** | [为什么需要并行计算？性能缩放与功耗墙](01_whyparallelism/) | 单核频率停滞与功耗墙、并行计算演进史（超算→数据库→云→ML）、并行软件思维与加速比直觉 | [交互精学版](guide/01_whyparallelism/) |
| **Lec 02** | [指令级并行（ILP）、超标量与乱序执行微架构](02_ilp/) | 流水线结构/数据/控制冒险、超标量发射、Tomasulo 动态调度、寄存器重命名、ROB 与分支预测极限 | [交互精学版](guide/02_ilp/) |
| **Lec 03** | [现代多核处理器——多核、SIMD 向量化与硬件多线程](03_basicarch/) | 超标量 vs 多核晶体管收益、AVX/ISPC SIMD 掩码执行、粗粒度/细粒度/同时多线程（SMT）延迟隐藏 | [交互精学版](guide/03_basicarch/) |
| **Lec 04** | [并行编程抽象——共享地址空间、消息传递与数据并行](04_progmodels/) | ISPC SPMD 数据并行、Pthreads/OpenMP 共享地址空间、MPI 消息传递的抽象边界与硬件映射 | [交互精学版](guide/04_progmodels/) |
| **Lec 05** | [GPU 微架构与 CUDA 并行编程实战](05_cuda_programming/) | Grid/Block/Thread 层次、SM 调度器、Warp SIMT 与分支发散、Shared Memory 分块与占用率计算 | [交互精学版](guide/05_cuda_programming/) |
| **Lec 06** | [并行程序设计基础——分解、分配、编排与映射](06_progbasics/) | 并行化四步法（Decomposition/Assignment/Orchestration/Mapping）、2D 网格求解器通信与同步建模 | [交互精学版](guide/06_progbasics/) |
| **Lec 07** | [并行程序性能优化 I——负载均衡、任务队列与工作窃取](07_progperf1/) | 静态/半静态/动态工作分配、任务粒度权衡、中心化队列瓶颈与分布式 Work-Stealing 双端队列 | [交互精学版](guide/07_progperf1/) |
| **Lec 08** | [并行程序性能优化 II——通信开销、局部性与伪共享](08_progperf2/) | 固有通信与人为通信、工作集与 Cache Blocking、通信-计算比优化、带宽饱和与 False Sharing 根除 | [交互精学版](guide/08_progperf2/) |
| **Lec 09** | [并行算法与系统性能量化分析（Work / Span / Scaling）](09_p_analysis/) | Work-Span 关键路径模型、Amdahl 与 Gustafson 定律、强扩展 vs 弱扩展、Brent 定理与 Roofline 剖析 | [交互精学版](guide/09_p_analysis/) |

### 模块 II · 缓存一致性、互连与同步（L10–L19）

本模块揭示多核共享内存机器内部最复杂的微架构状态机、网络路由与底层同步机制。

| 讲次 | 讲义标题（点击进入精译版） | 核心知识点与技术主题 | 配套版本 |
| :--- | :--- | :--- | :--- |
| **Lec 10** | [缓存一致性（Cache Coherence）——总线监听、MSI 与 MESI](10_cachecoherence/) | SWMR 不变量、写失效 vs 写更新、MSI 协议局限、MESI 独占态静音升级（E→M）、MOESI 与伪共享分析 | [交互精学版](guide/10_cachecoherence/) |
| **Lec 11** | [可扩展缓存一致性——基于目录（Directory-Based）的协议](11_directorycoherence/) | 突破监听总线广播瓶颈、分布式全映射目录、3-Hop/4-Hop 事务流、目录存储开销与粗粒度/链表目录优化 | [交互精学版](guide/11_directorycoherence/) |
| **Lec 12** | [缓存一致性协议硬件实现——瞬态状态、拆分总线与死锁防患](12_snoopimpl/) | 非原子拆分事务总线（Split-Transaction Bus）、瞬态状态（IM/SM/MI 等）、Writeback 竞态、多级包容性缓存 | [交互精学版](guide/12_snoopimpl/) |
| **Lec 15** | [片上与集群互连网络——拓扑、路由、流控与虚拟通道](15_interconnects/) | Ring/Mesh/Torus/Fat-Tree 对分带宽与网络直径、维度序路由（DOR）、Wormhole 交换、虚拟通道防协议与路由死锁 | [交互精学版](guide/15_interconnects/) |
| **Lec 16** | [硬件同步原语、可扩展自旋锁与屏障实现](16_synchronization/) | Test-and-Set/LL-SC/CAS 原子指令、TTS 指数退避、Ticket/Array/MCS 队列锁、集中式与树形/感应反转屏障 | [交互精学版](guide/16_synchronization/) |
| **Lec 17** | [细粒度锁与无锁（Lock-Free）并发数据结构](17_lockfree/) | 粗粒度→细粒度→乐观锁演进、Michael-Scott 无锁队列、Harris 无锁链表逻辑标记删除与 ABA/Hazard Pointer 回收 | [交互精学版](guide/17_lockfree/) |
| **Lec 18** | [事务内存（Transactional Memory）——语义、冲突检测与硬件支持](18_transactionalmem/) | 原子块编程语义、Eager vs Lazy 版本管理与冲突检测、STM 软件开销与基于缓存一致性扩展的硬件 HTM | [交互精学版](guide/18_transactionalmem/) |
| **Lec 19** | [多核系统中的虚拟内存、TLB 一致性与 Shootdown 优化](19_virtualmemory/) | 多级页表硬件遍历、多核 TLB 一致性难题、TLB Shootdown 核间中断（IPI）风暴、大页（Huge Pages）与 GPU 统一内存 | [交互精学版](guide/19_virtualmemory/) |

### 模块 III · 异构计算与分布式 DL（L20–L23 + Review）

本模块衔接体系结构前沿：从处理器与编译器之间的内存序契约，到后摩尔时代的异构/专用芯片，直至现代大模型分布式训练系统。

| 讲次 | 讲义标题（点击进入精译版） | 核心知识点与技术主题 | 配套版本 |
| :--- | :--- | :--- | :--- |
| **Lec 20** | [硬件内存一致性模型——SC、TSO、PSO 与 Relaxed 内存序](20_consistency/) | 顺序一致性（SC）形式化定义、Store Buffer 引起的 W→R 重排、x86 TSO、ARM 弱内存序、Fence 与 SC-for-DRF | [交互精学版](guide/20_consistency/) |
| **Lec 20B** | [异构计算架构——大小核、暗硅与能效最优配比](20_heterogeneity/) | 暗硅（Dark Silicon）功耗约束、Pollack 法则、Hill-Marty 对称与非对称多核 Amdahl 建模、big.LITTLE 调度 | [交互精学版](guide/20_heterogeneity/) |
| **Lec 20C** | [硬件专用化（DSA）与领域定制加速器设计原理](20_specialization_csd/) | 通用 CPU 控制与取指能效损耗、专用数据通路（脉动阵列/张量核）、片上显式软件管理缓冲与 DSA 演进 | [交互精学版](guide/20_specialization_csd/) |
| **Lec 21** | [并行深度学习 I——数据并行、AllReduce 与梯度通信优化](21_dl_data_parallel/) | 同步/异步 SGD、Parameter Server 带宽瓶颈、Ring AllReduce 带宽最优通信分析与大 Batch 训练收敛挑战 | [交互精学版](guide/21_dl_data_parallel/) |
| **Lec 23** | [并行深度学习 II——张量模型并行与流水线并行系统](23_dl_model_pipeline/) | 层内张量并行（Megatron-LM 行/列切分）、GPipe 与 PipeDream 1F1B 调度、流水线气泡率与 3D 并行组合 | [交互精学版](guide/23_dl_model_pipeline/) |
| **Review** | [核心架构复盘（Exam 1 Review）：多核、GPU、调度与缓存一致性综合精析](revision_exam1/) | 贯穿期中核心体系结构、SIMD/SIMT 执行效率、Work-Span 建模、伪共享与 MESI 事务的系统化真题复盘 | [交互精学版](guide/revision_exam1/) |

## 学术诚信与延伸参考资料

按照 CMU 15-418/618 课程规范，允许与授课教师、助教、队友以及同学围绕算法思路与架构概念开展讨论，但严禁复制、分享或公开任何课程编程作业的代码实现。针对希望进一步夯实理论基础的读者，推荐结合以下经典著作交叉阅读：

- David E. Culler, Jaswinder Pal Singh, Anoop Gupta, *Parallel Computer Architecture: A Hardware/Software Approach*（并行体系结构奠基之作，深入涵盖缓存一致性与互连网络设计）。
- Vijay Nagarajan, Daniel J. Sorin, Mark D. Hill, David A. Wood, *A Primer on Memory Consistency and Cache Coherence (2nd Edition)*（权威拆解监听/目录瞬态状态机与 SC/TSO/Relaxed 内存模型）。
- John L. Hennessy, David A. Patterson, *Computer Architecture: A Quantitative Approach (6th Edition)*（量化分析 ILP、数据级并行、存储层次与领域专用加速器 DSA）。
