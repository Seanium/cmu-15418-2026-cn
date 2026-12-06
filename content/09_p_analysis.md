本讲对应 **CMU 15-418 / 15-618（Fall 2026）** 课件 `09_p_analysis.pdf`（原课件封面标注为 Lecture 14：*Workload-Driven Performance Evaluation*，共 60 页）。在前面两讲系统讨论并行程序的工作分配、局部性、通信代价与争用优化（参见 [性能优化（一）](../07_progperf1/) 与 [性能优化（二）](../08_progperf2/)）的基础上，本讲聚焦**负载驱动的性能评估**与**并行程序实战性能剖析**，全面覆盖性能度量指标、固定规模加速比陷阱与超线性加速、强扩展与弱扩展、三种资源约束扩展模型（问题受限 PC、时间受限 TC、内存受限 MC）、缩尺调试原则、高水位线（High Watermarks）瓶颈诊断策略，以及以 `paraGraph` 图计算框架为实例的 `top`、`time`、`gprof`、`perf` 硬件计数器与指令级反汇编性能剖析全流程。下文严格按原课件第 1 至 60 页逐页对照呈现完整中文精译与图示解析。

---

## 一、课程导入与并行性能度量基础（Slides 01–04）

### Slide 01 · 课程封面：负载驱动的性能评估

![Slide 01：课程封面——负载驱动的性能评估](/assets/slides/09_p_analysis/slide-01.jpg)

**第 14 讲（Lecture 14）**
**负载驱动的性能评估**（*Workload-Driven Performance Evaluation*）

并行计算机体系结构与编程（*Parallel Computer Architecture and Programming*）
CMU 15-418 / 15-618，2026 年秋季学期（Fall 2026）

---

### Slide 02 · 课程提醒：作业 2 设计讨论

![Slide 02：课程提醒——与助教进行作业 2 设计讨论](/assets/slides/09_p_analysis/slide-02.jpg)

**课程提醒**（*Reminders*）

- 与助教（TAs）进行 **5 分钟**一对一会面，讨论**作业 2**（Assignment 2）的设计方案。

---

### Slide 03 · 架构师情景导入：主导下一代并行处理器设计

![Slide 03：架构师情景导入——主导设计公司下一代并行处理器](/assets/slides/09_p_analysis/slide-03.jpg)

你刚刚被 **[在此填入你最喜欢的芯片公司]** 录用。

入职第一天你走进办公室，老板对你说：

> “我们所有的资深架构师都决定休假一年。你的任务是主导设计我们的下一代并行处理器。”

**你会提出哪些问题？**

---

### Slide 04 · 如何评估并行设计：绝对性能、加速比与效率

![Slide 04：如何评估并行设计——绝对性能、加速比与效率](/assets/slides/09_p_analysis/slide-04.jpg)

你的老板挑选了公司最看重的核心应用程序，并说道：

> “我希望你在这个应用程序上展现出优异的性能。”

**你如何判断自己是否做出了一个优秀的设计？**

- **绝对性能**（Absolute performance）？
  - 通常以**挂钟时间**（wall clock time）衡量。
  - 另一个例子：**每秒操作数**（operations per second）。
- **加速比**（Speedup）：由并行化带来的性能提升？
  - 串行程序的执行时间 / 在 $P$ 个处理器上的执行时间：
    $$\text{Speedup} = \frac{\text{Execution time of sequential program}}{\text{Execution time on } P \text{ processors}}$$
  - 或等价表示为：$P$ 个处理器上的每秒操作数 / 串行程序的每秒操作数：
    $$\text{Speedup} = \frac{\text{Operations per second on } P \text{ processors}}{\text{Operations per second of sequential program}}$$
- **效率**（Efficiency）？
  - **单位资源所获得的性能**（Performance per unit resource）。
  - 例如：单位芯片面积的每秒操作数、每美元的每秒操作数、每瓦特的每秒操作数（operations per second per chip area, per dollar, per watt）。

---

## 二、固定问题规模分析的陷阱与超线性加速（Slides 05–09）

### Slide 05 · 案例观察：Ocean 海洋模拟在 258 × 258 网格上的加速比

![Slide 05：Ocean 海洋模拟在 258 x 258 网格上的加速比曲线](/assets/slides/09_p_analysis/slide-05.jpg)

**海洋模拟应用（Ocean Sim）的加速比：258 × 258 网格**
运行平台：32 处理器 SGI Origin 2000

- **曲线图解析**（横轴为处理器数量 Processors：$1, 2, 4, 8, 16, 32$；纵轴为加速比 Speedup：$0 \sim 30$）：
  - **Ideal（理想线性加速比）**：实心圆点连线，从 $(1, 1)$ 线性攀升至 $(32, 32)$。
  - **Ocean: 258 × 258（实测曲线）**：在 $1, 2, 4$ 个处理器上贴近理想曲线；在 $8$ 个处理器上略低于理想值（约 $7.5\times$）；在 $16$ 个处理器上达到峰值约 $9\times$；然而扩展到 $32$ 个处理器时，加速比反而大幅回落至约 $4.5\times$。

*图片来源（Figure credit）：Culler, Singh, and Gupta*

---

### Slide 06 · 回顾：Ocean 中的二维分块工作分配与算术强度

![Slide 06：回顾 Ocean 中的二维分块工作分配与算术强度推导](/assets/slides/09_p_analysis/slide-06.jpg)

**回顾：Ocean 中的工作分配**（*Remember: work assignment in ocean*）

- **左侧图示**：**二维分块分配：$N \times N$ 网格**（*2D blocked assignment: N × N grid*）。图示将一个 $12 \times 12$ 网格均匀划分为 $3 \times 3$ 共 9 个子块，分别分配给处理器 $P_1 \sim P_9$（每个处理器负责一个 $4 \times 4$ 的子网格区域）。
- **右侧量化推导**：共有 $N^2$ 个元素、$P$ 个处理器：
  - **每个处理器计算的元素数**（elements computed per processor）：
    $$\frac{N^2}{P}$$
  - **每个处理器通信的元素数**（elements communicated per processor）：
    $$\propto \frac{N}{\sqrt{P}}$$
  - **算术强度**（arithmetic intensity，红框重点标注）：
    $$\frac{N}{\sqrt{P}}$$
- **核心结论**（红色警示文字）：**较小的 $N$ 会导致极低的算术强度！**（*Small N yields low arithmetic intensity!*）

---

### Slide 07 · 固定问题规模分析的陷阱（一）：问题规模过小

![Slide 07：固定问题规模加速比分析的陷阱——问题规模过小导致性能退化](/assets/slides/09_p_analysis/slide-07.jpg)

**固定问题规模加速比分析的陷阱**（*Pitfalls of fixed problem size speedup analysis*）
Ocean 在 32 处理器 SGI Origin 2000 上的执行结果

- **多规模对比曲线图解析**（横轴为处理器数 $1 \sim 32$，纵轴为加速比 $0 \sim 30$，虚线为 `Ideal` 理想线性加速）：
  - $N = 1,026$（菱形）：在 32 核上达到约 $24.5\times$，扩展性良好。
  - $N = 514$（三角形）：在 16 核约 $11.5\times$，在 32 核缓慢爬升至约 $14\times$。
  - $N = 258$（方形）：在 16 核达到约 $7\times$ 后，到 32 核倒退至约 $4\times$。
  - $N = 130$（圆形）：在 4 核达到约 $3.5\times$ 后一路下滑，到 32 核时加速比甚至低于 $1$（图中以**红色圆圈**圈出该数据点）。
- **右侧红色标注解析**（指向 $N=130$、32 核处的红圈）：
  - **毫无收益！（甚至出现轻微减速）**（*No benefit! (slight slowdown)*）
  - **问题规模相对于这台机器来说实在太小了**（通信与计算之比过高）。
  - **扩展小规模问题的性能本来也未必那么重要**（它在单个核心上可能已经运行得足够快了）。
- **底部网格粒度对比**：
  - $258 \times 258$ 网格运行在 32 个处理器上：每个处理器约 $310$ 个网格单元（注：原课件此处标注为 `~ 310 grid cells per processor`）。
  - $1\text{K} \times 1\text{K}$ 网格运行在 32 个处理器上：每个处理器约 $32\text{K}$ 个网格单元（`~ 32K grid cells per processor`）。

*图片来源（Figure credit）：Culler, Singh, and Gupta*

---

### Slide 08 · 固定问题规模分析的陷阱（二）：问题规模过大与超线性加速

![Slide 08：固定问题规模加速比分析的陷阱——缓存与内存容量引发的超线性加速](/assets/slides/09_p_analysis/slide-08.jpg)

**固定问题规模加速比分析的陷阱**（*Pitfalls of fixed problem size speedup analysis*）
在 32 处理器 SGI Origin 2000 上的执行结果

- **左侧曲线图解析**（横轴为处理器数 $1 \sim 32$，纵轴加速比高达 $50$）：
  - **Ideal（理想线性加速）**：圆点连线，32 核对应 $32\times$。
  - **Grid solver: 12 K × 12 K（实测曲线）**：方形点连线，在 $1, 2, 4, 8$ 核上与理想线重合；但在 16 核时跃升至约 $23.5\times$，在 24 核达到约 $33\times$，在 32 核更是飙升至约 $46.5\times$，远超理想线性上限。
- **右侧文字解释**：
  - **此处出现了超线性加速（super-linear speedup）！** 当处理器数量足够多时，分配给每个处理器的网格子块开始能够完整装入缓存（关键工作集装入了每处理器缓存，key working set fits in per-processor cache）。
  - **另一个例子**：如果问题规模对于单台机器来说过大，工作集可能无法装入主存，从而引发**向磁盘频繁换页抖动**（thrashing to disk）。
  - （这会让拥有更大内存容量的大型并行机上测得的加速比看起来极其惊人！）

*图片来源（Figure credit）：Culler, Singh, and Gupta*

---

### Slide 09 · 理解扩展性：问题规模至关重要

![Slide 09：理解扩展性——问题规模与并行机规模的复杂交互](/assets/slides/09_p_analysis/slide-09.jpg)

**理解扩展性：规模至关重要！**（*Understanding scaling: size matters!*）

- **问题规模与并行计算机规模之间可能存在复杂的交互作用**（complex interactions between the size of the problem and the size of the parallel computer）。
  - 这会影响负载均衡（load balance）、并行开销（overhead）、算术强度（arithmetic intensity）以及数据访问局部性（locality of data access）。
  - 这种影响可能是剧烈的，并且高度依赖于具体应用。
- **使用固定问题规模来评估一台机器可能会产生误导**：
  - **问题过小**（Too small a problem）：
    - 并行化**开销主导**（overheads dominate）了并行化收益（甚至可能导致减速）。
    - 该问题规模可能适用于小型机器，但不适用于大型机器（无法反映大型机器的真实使用场景！）。
  - **问题过大**（Too large a problem，即所选问题规模仅适配大型机器）：
    - 关键**工作集**可能“装不下”小型机器（导致向磁盘抖动、关键工作集超出缓存容量，或者根本无法运行）。
    - 当问题工作集在大型机器上“装得下”而在小型机器上“装不下”时，就会出现**超线性加速**（super-linear speedups）。
- **随着机器规模的增长，同步放大问题规模往往是更可取的做法**
  - （购买更大的机器是为了计算**更多**的内容，而不仅仅是为了更快地计算同一个问题。）

---

## 三、强扩展、弱扩展与三种资源约束扩展模型（Slides 10–21）

### Slide 10 · 常见扩展性术语：强扩展与弱扩展

![Slide 10：常见扩展性术语——强扩展与弱扩展的定义与对比](/assets/slides/09_p_analysis/slide-10.jpg)

**常见扩展性术语**（*Common Scaling Terminology*）

- 考虑将问题 $X$ 映射到拥有 $P$ 个处理器的系统上：
- **强扩展**（Strong scaling）
  - 比较问题 $X$ 在 $P$ 个处理器上的运行时间，与问题 $X$ 在 $1$ 个处理器上的运行时间。
  - **目标**：快 $P\times$，或运行时间降至 $1/P\times$。
  - *核心问题：拥有更多处理器是否能让任务更快完成？*（*Q. Does having more processors get job done faster?*）
- **弱扩展**（Weak scaling）
  - 比较规模为 $P \times X$ 的问题在 $P$ 个处理器上的运行时间，与问题 $X$ 在 $1$ 个处理器上的运行时间。
  - **目标**：保持 $1.0\times$ 的运行时间。
  - *核心问题：拥有更多处理器是否能让我处理更大规模的任务？*（*Q. Does having more processors let me do bigger jobs?*）

---

### Slide 11 · 缩放问题规模时需要思考的问题

![Slide 11：缩放问题规模时的两大问题——约束条件与多参数缩放](/assets/slides/09_p_analysis/slide-11.jpg)

**缩放问题规模时需要提出的问题**（*Questions to ask when scaling a problem*）

- **应当在何种约束条件下缩放问题？**（*Under what constraints should the problem be scaled?*）
  - “程序所完成的工作量”可能不再是保持不变的量。
  - 应当固定数据集大小、固定每个处理器的内存占用，还是固定执行时间等？
- **应当如何缩放问题？**（*How should the problem be scaled?*）
  - 问题规模通常由不止一个参数共同决定。
  - **Ocean 示例**：问题由四元组 $(N, \varepsilon, \Delta t, T)$ 定义（图中以斜线分别标注每个参数的物理含义）：
    - $N$：网格尺寸（grid size: $N \times N$）
    - $\varepsilon$：求解器的收敛阈值（convergence threshold of solver）
    - $\Delta t$：时间步长（time step size）
    - $T$：程序模拟的总物理时长（total time simulated by program，例如模拟一天的洋流运动 `one day of ocean flow`）

---

### Slide 12 · 扩展性约束分类：面向应用与面向资源

![Slide 12：扩展性约束分类——面向应用与面向资源的扩展属性](/assets/slides/09_p_analysis/slide-12.jpg)

**扩展性约束**（*Scaling constraints*）

- **面向应用**（Application-oriented）的扩展属性（与具体应用绑定）：
  - 每个处理器的粒子数（Particles per processor）
  - 每个处理器的事务数（Transactions per processor）
- **面向资源**（Resource-oriented）的扩展属性：
  1. **问题受限扩展**（Problem constrained scaling，简称 PC）
  2. **内存受限扩展**（Memory constrained scaling，简称 MC）
  3. **时间受限扩展**（Time constrained scaling，简称 TC）

面向用户的属性通常更直观，但面向资源的属性更具通用性，能够跨领域应用（因此今天我们将重点讨论这三类面向资源的模型）。

---

### Slide 13 · 问题受限扩展（Problem-Constrained Scaling）

![Slide 13：问题受限扩展的定义、加速比公式与示例](/assets/slides/09_p_analysis/slide-13.jpg)

**问题受限扩展**（注 1）（*Problem-constrained scaling*）

- **关注点**：利用并行计算机更快地求解**同一个问题**（the same problem）。

$$\text{Speedup} = \frac{\text{time 1 processor}}{\text{time } P \text{ processors}}$$

- 回顾本讲前面讨论的陷阱（小问题对大型机器而言可能不具代表性，而大问题可能在小型机器上装不下）。
- **问题受限扩展的实例**：
  - 截至目前我们在课堂上讨论并行化的几乎所有问题。
  - 作业 1 与作业 2（Assignments 1 and 2）。

*注 1（原注星号）：问题受限扩展通常也被称为「硬扩展」（hard scaling）。*

---

### Slide 14 · 时间受限扩展（Time-Constrained Scaling）

![Slide 14：时间受限扩展的定义、加速比公式与工作量度量难题](/assets/slides/09_p_analysis/slide-14.jpg)

**时间受限扩展**（*Time-constrained scaling*）

- **关注点**：在**固定的时间预算内完成更多的工作量**（completing more work in a fixed amount of time）。

$$\text{Speedup} = \frac{\text{work done by } P \text{ processors}}{\text{work done by 1 processor}}$$

- 随着机器规模（以及问题规模）扩大，**执行时间保持固定**。
- **如何度量「工作量」（work）？**
  - **挑战**：“完成的工作量”可能并非问题输入参数值的线性函数（例如，矩阵乘法对 $O(N^2)$ 规模的输入需要 $O(N^3)$ 的工作量）。
  - **一种做法**：将“完成的工作量”定义为同一计算任务在单个处理器上的执行时间（但需注意若问题过大，单核可能发生磁盘抖动效应）。
  - **理想情况下，工作量的度量应当满足**：
    - 简单易懂；
    - 与串行运行时间呈线性缩放关系（从而使理想加速比仍然关于 $P$ 保持线性）。

---

### Slide 15 · 时间受限扩展实例：大型综合巡天望远镜（LSST）

![Slide 15：时间受限扩展实例——大型综合巡天望远镜 LSST 实时巡天计算平台](/assets/slides/09_p_analysis/slide-15.jpg)

**时间受限扩展实例**（*Time-constrained scaling example*）

**大型综合巡天望远镜（Large Synoptic Survey Telescope，LSST）**

- 于 2025 年 4 月投入运行（Came online in April 2025）。
- 对天空进行高分辨率巡天观测（每 15 秒采集一张 **30 亿像素** / 3-gigapixel 的图像，连续多年每晚持续采集）。
- **图示与数据流说明**：
  - 右上方展示 LSST 望远镜三维结构模型与官方徽标，并标注其选址位于智利帕穹山山顶（*LSST will be located on top of Cerro Pachón Mountain, Chile*）。
  - 望远镜采集的图像经实线箭头送入左侧的**快速图像分析计算平台**（*Rapid Image analysis compute platform (detect "potentially" interesting events)*，用于检测“潜在”有趣的天文暂现事件）。
  - 计算平台再通过三条虚线箭头向下方展示的多个其他天文台发送预警：**一旦检测到潜在事件，立即通知其他天文台**（*Notify other observatories if potential event detected.*）。
- **右侧核心说明**：提升计算能力允许在固定的 15 秒时间窗口内运行**更精密的检测算法**（更低的误报率 `fewer false positives`，并能检测更广泛类型的天文事件 `detect broader class of events`）。

*图片来源（Image credits）：`http://www.lsst.org`、`http://mcdonaldobservatory.org`*

---

### Slide 16 · 内存受限扩展（Memory-Constrained Scaling）

![Slide 16：内存受限扩展的定义、加速比公式与隐含假设](/assets/slides/09_p_analysis/slide-16.jpg)

**内存受限扩展**（注 1）（*Memory-constrained scaling*）

- **关注点**：在不溢出主存的前提下，**运行尽可能大规模的问题**（run the largest problem possible without overflowing main memory）（注 2）。
- **每个处理器的内存容量保持固定**（例如向集群中增加更多节点机器）。

$$\text{Speedup} = \frac{\text{work}(P \text{ processors}) \times \text{time}(1 \text{ processor})}{\text{time}(P \text{ processors}) \times \text{work}(1 \text{ processor})} = \frac{\text{work per unit time on } P \text{ processors}}{\text{work per unit time on 1 processor}}$$

- 在该模式下，**工作量和执行时间均不保持恒定**。
- **注意**：扩大问题规模可能会导致运行时间变得非常长。
  - 例如在 $O(N^2)$ 规模的矩阵上执行 $O(N^3)$ 复杂度的矩阵乘法。

*注 1（原注单星号）：内存受限扩展通常被称为「弱扩展」（weak scaling）。*
*注 2（原注双星号）：隐含假设：（1）内存资源随处理器数量线性增长；（2）溢出到磁盘是不可行的行为（速度太慢）。*

---

### Slide 17 · 内存受限扩展实例：大规模 N 体模拟、机器学习与 Memcached

![Slide 17：内存受限扩展实例——万亿粒子 N 体模拟、大规模机器学习与 Memcached](/assets/slides/09_p_analysis/slide-17.jpg)

**内存受限扩展实例**（*Memory-constrained scaling examples*）

- 使用超级计算机和大型集群的一个核心动机，单纯就是为了**能够将超大规模问题装入内存**。
- **大规模 N 体问题**（Large N-body problems）
  - 2012 年超算戈登·贝尔奖（Gordon Bell Prize）获奖项目：在日本「京」计算机（K-Computer）上基于 MPI 实现的 **1,073,741,824,000（约 1 万亿）粒子** N 体模拟。
- **大规模机器学习**（Large-scale machine learning）
  - 数十亿级别的点击日志、文档语料等。
- **Memcached**（面向 Web 应用的分布式内存缓存系统）
  - 更多服务器 = 更多可用内存缓存容量。
- **右侧图示**：N 体模拟的二维区域分解示意图（*2D domain decomposition of N-body simulation*），深蓝色宇宙粒子密度场被不均匀的矩形网格线自适应划分，以确保不同密度区域的粒子负载均衡。

*图片来源（Image credit）：Ishiyama et al. 2012*

---

### Slide 18 · 案例研究：二维网格求解器的问题受限扩展

![Slide 18：案例研究——二维网格求解器的复杂度与问题受限扩展特征](/assets/slides/09_p_analysis/slide-18.jpg)

**案例研究：我们的二维网格求解器**（*Case study: our 2D grid solver*）

- **对于 $N \times N$ 网格**：
  - 内存需求为 $O(N^2)$。
  - $O(N^2)$ 个网格元素 $\times\; O(N)$ 次收敛迭代……因此**总工作量按 $O(N^3)$ 增长**（*total work increases as $O(N^3)$*）。
- **问题受限扩展**（Problem-constrained scaling）：
  - 执行时间：$1/P$
  - 每个处理器的元素数：$N^2/P$
  - 可用并发度：固定为 $P$
  - **通信-计算比**（Comm-to-comp ratio）：$O(P^{1/2})$（针对二维分块分配）
- **右侧配图**：重现二维分块分配（2D blocked assignment）示意（$P_1 \sim P_9$ 共 9 块，$N^2$ 个元素，$P$ 个处理器），每处理器计算元素数为 $\frac{N^2}{P}$，通信元素数 $\propto \frac{N}{\sqrt{P}}$。

---

### Slide 19 · 二维网格求解器在三种扩展模型下的量化对比

![Slide 19：二维网格求解器在 PC、TC、MC 三种扩展模型下的复杂度与通信-计算比推导](/assets/slides/09_p_analysis/slide-19.jpg)

**缩放二维网格求解器**（*Scaling the 2D grid solver*）

- **对于 $N \times N$ 网格**：
  - 内存需求：$O(N^2)$
  - $O(N^2)$ 个网格元素 $\times\; O(N)$ 次收敛迭代……因此总工作量按 $O(N^3)$ 增长。

1. **问题受限扩展（PC）**（注意：此处 $N$ 为常数）：
   - 执行时间：$O(1/P)$
   - 每处理器元素数：$O(1/P)$
   - 每处理器通信量：$O(1/P^{1/2})$
   - **通信-计算比**（红色标出）：$O(P^{1/2})$（针对二维分块分配）

2. **时间受限扩展（TC）**：
   - 设缩放后的网格尺寸为 $K \times K$。
   - 假设达到线性加速：$K^3 / P = N^3$，解得 $K = N P^{1/3}$（回想：$K \times K$ 网格在 $P$ 个处理器上的计算时间等于 $N \times N$ 网格在 1 个处理器上的计算时间）。
   - 执行时间：按 TC 扩展定义，固定为 $O(N^3)$。
   - 每处理器元素数：$K^2 / P = N^2 / P^{1/3}$。
   - 每处理器通信量：$K / P^{1/2} = O(1/P^{1/6})$。
   - **通信-计算比**（红色标出）：$O(P^{1/6})$。

3. **内存受限扩展（MC）**：
   - 设缩放后的网格尺寸为 $N P^{1/2} \times N P^{1/2}$。
   - 执行时间：$O\big((N P^{1/2})^3 / P\big) = O(P^{1/2})$（右上角红色箭头特别标注：**注意：在 MC 扩展下，执行时间会随 $P$ 增长而增加！**）。
   - 每处理器元素数：**固定不变**！仍为 $N^2$（依据内存受限扩展的定义）。
   - **通信-计算比**（红色标出）：固定为 $1/N$。

- **核心推论**（右下角红色总结）：
  - **预期加速比表现排序**：**MC 扩展最好**，其次是 **TC 扩展**，**PC 扩展最差**（原因在于通信开销占比的变化趋势：$1/N < O(P^{1/6}) < O(P^{1/2})$）。

---

### Slide 20 · 问题规模缩放的注意事项：多参数耦合关系

![Slide 20：问题规模缩放的注意事项——多参数并非彼此独立](/assets/slides/09_p_analysis/slide-20.jpg)

**关于问题规模缩放的警示**（*Word of caution about problem scaling*）

- 前面的示例均将问题规模简化为了单个参数 $n$。
- **在实际应用中，问题规模往往是多个参数的组合**。
  - 回顾 Ocean 示例：问题由四元组 $(n, \varepsilon, \Delta t, T)$ 定义。
- **问题参数之间通常是相互关联的（并非彼此独立）**。
  - **Barnes-Hut 示例**：增加粒子数量 $n$ 时，会连带改变所需的模拟时间步长 $\Delta t$ 以及引力计算精度参数 $\Theta$。
- **在时间受限（TC）或内存受限（MC）扩展场景下，必须充分认识到这些参数之间的耦合关系**。

---

### Slide 21 · 扩展性分析小结

![Slide 21：扩展性分析小结——不同扩展模型与真实运行区间](/assets/slides/09_p_analysis/slide-21.jpg)

**扩展性总结**（*Scaling summary*）

- 并行化带来的性能提升通过**加速比**（speedup）来衡量。
- 但**加速比指标在不同的扩展模型下具有不同的数学形式**。
  - 哪一种模型最重要，取决于具体的应用场景与上下文。
- 除工作分配（assignment）与协同编排（orchestration）之外，并行程序的行为还显著依赖于**问题的扩展特性**以及**机器的扩展特性**。
  - 进行性能分析时，务必谨慎地在**真实的运行区间**（realistic regimes of operation，即真实的问题规模与真实的参数组合）下展开评估。
  - **这需要深入的应用领域知识**（application knowledge）。

---

## 四、程序缩尺调试挑战与高水位线瓶颈诊断（Slides 22–29）

### Slide 22 · 缩放挑战同样适用于真实机器上的并行调试与调优

![Slide 22：缩放挑战同样适用于真实机器上的并行程序调试与调优](/assets/slides/09_p_analysis/slide-22.jpg)

**放大或缩小问题规模所面临的挑战，同样适用于在真实机器上调试与调优并行程序的软件开发者。**

**常见场景**：

- **调试时可能需要记录代码运行日志**：
  - 在完整问题规模下运行，调试日志的体积会膨胀到无法承受。
  - 插桩（Instrumentation）会显著拖慢程序执行速度。
  - 插桩会改变应用程序的时序（timing），进而**掩盖或消除原本存在的资源争用**（contention）。
- 在超级计算机上运行长达两周的完整规模模拟之前，开发者往往希望先在**小型机器上用缩小后的问题规模**进行调试、测试与性能调优。

---

### Slide 23 · 缩小（或放大）问题规模的四大核心挑战

![Slide 23：缩小或放大问题规模时需要保持不变的四大特征](/assets/slides/09_p_analysis/slide-23.jpg)

**缩小（或放大）问题规模的挑战**（*Challenges of scaling down (or up)*）

- **保持程序不同阶段之间的耗时比例**（Preserve ratio of time spent in different program phases）
  - 作业 2（Assignment 2）：“圆形分箱”（bin circles）阶段与“处理列表”（process lists）阶段。
  - 光线追踪（Ray-trace）与 Barnes-Hut：两者都包含**建树**（tree build）与**遍历树**（tree traverse）两个阶段。
    - 缩小屏幕分辨率会改变光线追踪的开销，但不会改变建树的开销。
    - 改变粒子密度会改变 Barnes-Hut 中每个粒子的计算开销。
- **保持关键的行为特征**（Preserve important behavioral characteristics）
  - 算术强度、负载均衡、局部性、工作集大小（arithmetic intensity, load balance, locality, working set sizes）。
  - 例如：缩小网格求解器的网格尺寸会改变其算术强度。
- **保持争用与通信模式**（Preserve contention and communication patterns）
  - 保持争用极为困难，因为争用是精确执行时序与各部分耗时比例的函数。
- **保持问题参数之间的缩放关系**（Preserve scaling relationships between problem parameters）
  - 例如 Barnes-Hut：出于物理精度与稳定性原因，增加粒子数量时必须同步缩小时间步长。

---

### Slide 24 · 缩尺案例一：缩小 Barnes-Hut N 体模拟问题规模

![Slide 24：缩尺案例一——如何合理缩小 Barnes-Hut N 体模拟问题规模](/assets/slides/09_p_analysis/slide-24.jpg)

**示例：缩小 Barnes-Hut 的问题规模**（*Example: scaling down Barnes-Hut*）

- **问题规模** $= (n, \Theta, \Delta t, T)$，图中通过斜线标注各参数含义：
  - $n$：网格/粒子规模（原图注为 `grid size`，对应 Barnes-Hut 中的粒子/空间规模）
  - $\Theta$：精度阈值（accuracy threshold）
  - $\Delta t$：时间步长（time step）
  - $T$：总模拟时长（total time to simulate）
- **图示说明**：
  - 右上方展示了 Barnes-Hut 的二维空间划分（*Spatial Domain*，展示质心区域宽度 $L$ 与目标红点到质心的距离 $D$）及其对应的**四叉树表示**（*Quad-Tree Representation*）。
  - 右下方展示三维宇宙 N 体模拟中的粒子引力聚集可视化图。
- **最容易缩小的参数很可能是 $T$（直接减少模拟的总时长）**：
  - 如果模拟的运行特征不随时间发生剧烈变化，则 $T$ 与其他参数相互独立（但实际上特征**大概率会变化**：引力会随时间将粒子拉扯聚集到一起，而程序性能高度依赖于粒子密度）。
  - **一种实用方案**：选取若干具有代表性的时间片段进行评估（例如：分别截取模拟初期和模拟末期的连续若干个时间步）。

---

### Slide 25 · 缩尺案例二：缩小作业 2 圆形渲染器问题规模

![Slide 25：缩尺案例二——缩小作业 2 渲染器分辨率与裁剪局部视口的对比](/assets/slides/09_p_analysis/slide-25.jpg)

**示例：缩小作业 2 的问题规模**（*Example: scaling down assignment 2*）

- **问题规模** $= (w, h, \text{num\_circles}, \dots)$
  - $w, h$：图像宽度与高度（image width, height）
  - `num_circles`：场景中的圆形数量（number of scene circles）
- **左侧对比图示**：
  - **原始图像（$w=8$）**：一个 $8 \times 8$ 像素网格，由粗黑十字线划分为 4 个 $4 \times 4$ 尺寸的分块（Tile），其上覆盖若干彩色半透明圆。
  - **缩小后的图像（$1/2$ 尺寸：$w=4$）**：整个场景的所有圆形被等比压缩进单个 $4 \times 4$ 的区域内。
- **直接缩小图像但保持圆形数据不变会引发的问题**：
  - 圆形/边界框「过滤」工作（circle/box "filtering" work）与逐像素渲染工作（per-pixel work）之间的比例发生了改变。
  - 在**固定分块尺寸**（fixed tile size）的前提下，单个分块内落入的圆形数量发生了变化（原本分散在 4 个分块中的圆全部挤进了 1 个分块）。
- **右侧替代方案**（*Alternative solution*）：**渲染完整尺寸图像的局部裁剪区域**（*Render crop of full-size image*）。
  - 图示在原始 $w=8$ 的画布左上角标出灰色的 `width-4 crop of original image`（宽为 4 的裁剪窗口），这样既减少了总像素与计算量，又完整保留了单个分块内的圆形密度与计算比例特征。

---

### Slide 26 · 性能评估与调优的核心警示：务必谨慎

![Slide 26：性能评估与调优的核心警示——务必明确应用目标并谨慎设计评估方式](/assets/slides/09_p_analysis/slide-26.jpg)

**亲手编写并调优自己的并行程序，这种实战经验是无可替代的。**

**但今天的核心要义是：务必谨慎！（BE CAREFUL!）**

- 评估和调优并行软件与并行机器可能非常棘手。
- 人们很容易得出误导性的结论，或者针对一个**无法代表真实世界用例**的负载去调优代码（甚至去指导价值数十亿美元的硬件设计）。
- **最佳起点**：首先精确地陈述你的应用程序性能目标，然后检验你的评估方法是否与这些目标保持一致。

---

### Slide 27 · 并行优化第一铁律：先实现最简单方案，再测量性能

![Slide 27：并行优化第一铁律——永远先尝试最简单的并行方案再测量性能](/assets/slides/09_p_analysis/slide-27.jpg)

> **永远、永远、永远先尝试最简单的并行解决方案，然后测量性能（measure performance），看看你当前所处的位置。**

（原页以醒目的红色字体重点突出 **measure performance**。）

---

### Slide 28 · 实用的性能分析策略：定位瓶颈与建立高水位线

![Slide 28：实用的性能分析策略——区分计算、带宽、延迟、同步瓶颈并建立高水位线](/assets/slides/09_p_analysis/slide-28.jpg)

**一套实用的性能分析策略**（*A useful performance analysis strategy*）

- **确定你的性能瓶颈究竟受限于哪一方面**：是计算（computation）、内存带宽（memory bandwidth）或内存延迟（memory latency），还是同步（synchronization）？
- **尝试建立「高水位线」**（high watermarks）：
  - 在实践中你能达到的最佳上限是多少？
  - 你当前的实现距离理想最佳场景还有多远？

---

### Slide 29 · 建立「高水位线」的四项受控实验方法

![Slide 29：建立高水位线的四项受控代码改动实验与敏感度分析](/assets/slides/09_p_analysis/slide-29.jpg)

**建立高水位线**（注）（*Establishing high watermarks*）

1. **增加「数学运算」（非访存指令）**（*Add "math" (non-memory instructions)*）
   - 随着算术运算次数增加，执行时间是否随之线性增长？
   - （如果是，这证明代码受限于**指令发射/执行速率**，即 instruction-rate limited。）
2. **移除几乎所有数学运算，但保留相同的数据加载**（*Remove almost all math, but load same data*）
   - 执行时间减少了多少？如果减少不多，则怀疑存在**内存瓶颈**（memory bottleneck）。
3. **将所有数组访问全部改为访问 `A[0]`**（*Change all array accesses to `A[0]`*）
   - 代码运行快了多少？
   - （这为你通过改善**数据访问局部性**所能获得的收益建立了一个**上界**。）
4. **移除所有原子操作或锁**（*Remove all atomic operations or locks*）
   - 代码运行快了多少？（前提是程序仍然执行大致相同数量的工作。）
   - （这为你通过降低**同步开销**所能获得的收益建立了一个**上界**。）

*注（原注星号）：计算、内存访问与同步几乎永远无法完美重叠。因此，整体性能很少完全由单一的计算、带宽或同步决定。即便如此，程序性能对上述修改的敏感程度，依然能够很好地指示出占主导地位的开销来源。*

---

## 五、实战性能剖析：paraGraph 图计算案例与系统观测（Slides 30–38）

### Slide 30 · 典型答疑场景：程序变慢或被 SIGKILL 终止该怎么办？

![Slide 30：答疑情景——没有测量数据时只能回答视情况而定](/assets/slides/09_p_analysis/slide-30.jpg)

**典型场景**（*Scenario*）

- 一名学生走进答疑时间（office hours）问道：
  > “我的代码跑得很慢 / 占用了大量内存 / 被 `SIGKILL` 杀掉了。我实现了 X、Y 和 Z。这些优化好不好？我下一步该做什么？”
- 回答：**视情况而定（It depends.）**

---

### Slide 31 · 我的程序在做什么？测量胜于臆测

![Slide 31：性能剖析哲学——测量比直觉更有价值，用程序去分析程序](/assets/slides/09_p_analysis/slide-31.jpg)

**我的程序究竟在做什么？**（*What is my program doing?*）

- **测量数据比主观洞察更有价值**（*Measurements are more valuable than insights*）
  - 真正的洞察最好是从实测数据中提炼出来的！
- **我们是计算机科学家**（*We're Computer Scientists*）
  - 我们可以**编写程序来分析程序**（write programs to analyze programs）。

---

### Slide 32 · 实战案例说明：2016 春季作业 3 paraGraph

![Slide 32：实战案例背景说明——基于 OpenMP 的图处理负载 paraGraph](/assets/slides/09_p_analysis/slide-32.jpg)

**关于示例程序的说明**（*Note about Examples*）

- 本讲使用的示例程序源自 2016 年春季学期的作业 3（Spring 2016 Assignment 3）：
  - 基于 **OpenMP** 的图处理工作负载（`paraGraph`）；
  - 图规模涵盖**数百万到数千万个顶点**（Millions to tens of millions of nodes）；
  - 代码面向 CMU GHC 集群机器与 Intel Xeon Phi 平台编写。
- 这也是一个很有意思的并行编程范例（附加拓展内容，bonus content）。

---

### Slide 33 · paraGraph 的三大图计算核心算子

![Slide 33：paraGraph 需要优化的三大图计算内核——bfs、kbfs 与 pagerank](/assets/slides/09_p_analysis/slide-33.jpg)

**paraGraph**

- 优化以下三个图计算核心算子（graph kernels）：
  - `bfs`：广度优先搜索（Breadth-First Search）
  - `kbfs`：从 $k$ 个不同起点同时或连续执行 $k$ 次 BFS（`bfs k times, using different starting points`）
  - `pagerank`：网页排名迭代算法（PageRank）

---

### Slide 34 · 图上的高阶函数映射：vertexMap 与 edgeMap

![Slide 34：paraGraph 编程抽象——将函数映射到图的顶点与边](/assets/slides/09_p_analysis/slide-34.jpg)

**将函数映射到图上**（*Mapping functions onto Graphs*）

- 虽然底层基于 OpenMP 实现，但编程模型采用的是将函数映射到**顶点与边**（vertices and edges）的高阶算子抽象（受 Ligra 框架启发）：
  - `vertexMap(U: vertexSubset, F: vertex -> bool) : vertexSubset`
    （注：原课件文本此处笔误多写了一层 `vertexMap(`，语义为对顶点子集 `U` 中的每个顶点应用函数 `F`，返回满足条件的新顶点子集。）
  - `edgeMap(G: graph, U: vertexSubset, C: vertex -> bool, F: (vertex, vertex) -> bool) : vertexSubset`
    （对图 `G` 中由当前活跃顶点子集 `U` 出发的边遍历目标顶点，若目标顶点满足条件函数 `C` 则执行更新函数 `F`，返回新激活的顶点子集。）

---

### Slide 35 · 使用 edgeMap 实现并行广度优先搜索（BFS）

![Slide 35：使用 edgeMap 与 compare_and_swap 实现并行 BFS 的核心代码](/assets/slides/09_p_analysis/slide-35.jpg)

**广度优先搜索（BFS）实现代码**

```cpp
int* parents = ... initialized to -1

bool cond(int v) {
    return parents[v] == -1;
}

bool update(int u, int v) {
    return compare_and_swap(&parents[v], -1, u);
}

void bfs(graph g, int root, int* parents) {
    parents[root] = root; // parent of root vertex is itself（根节点的父节点是自身）
    vertexSubset frontier = {root};
    while (size(frontier) > 0) {
        frontier = edgeMap(graph, frontier, cond, update);
    }
}
```

- **代码逻辑说明**：`parents` 数组初始化为 `-1` 表示尚未访问；`cond(v)` 判断目标顶点 `v` 是否未被访问；`update(u, v)` 通过原子比较并交换（`compare_and_swap`）尝试将 `parents[v]` 从 `-1` 更新为 `u`，保证多线程并发访问同一未发现顶点时只有一个线程成功并将其加入下一轮活跃前沿（`frontier`）。

---

### Slide 36 · 系统级排查：用 top 检查机器上还在运行什么

![Slide 36：系统级排查——使用 top 检查多用户共享机器的空闲状态与内存余量](/assets/slides/09_p_analysis/slide-36.jpg)

**我的程序今天变慢了。**（*My program is slow today.*）

- **机器上还在运行什么其他任务？**
  - 试试运行 `top` 命令：

```text
top - 14:43:26 up 25 days,  3:46, 50 users,  load average: 0.04, 0.05, 0.01
Tasks: 1326 total,   1 running, 1319 sleeping,   2 stopped,   4 zombie
Cpu(s):  0.0%us,  0.1%sy,  0.0%ni, 99.9%id,  0.0%wa,  0.0%hi,  0.0%si,  0.0%st
Mem:  16220076k total,  7646188k used,  8573888k free,   246280k buffers
Swap:  4194296k total,     3560k used,  4190736k free,  5219176k cached

  PID USER      PR  NI  VIRT  RES  SHR S %CPU %MEM    TIME+  COMMAND
 2801 nobody    20   0  481m 3860 1192 S  1.0  0.0  63:45.33 gmetad
 3306 root      20   0  258m  11m 2128 S  0.7  0.1 161:54.86 lsi_mrdsnmpagen
 4920 nobody    20   0  297m  18m 3380 S  0.7  0.1 181:11.80 gmond
49781 --------  20   0  106m 2144 1456 S  0.3  0.0   0:00.10 bash
58119 bpr       20   0 15976 2220  936 R  0.3  0.0   0:00.30 top
106182 -------- 20   0 24584 2184 1136 S  0.3  0.0   2:27.99 tmux
134225 -------- 20   0  143m 1732  608 S  0.3  0.0   0:02.92 intelremotemond
...
```

- **图中三个红色圆圈重点标注的观测项**：
  1. `50 users`：虽然当前有 50 个登录会话，但需要进一步看真实负载。
  2. `99.9%id`：CPU 空闲率高达 99.9%（且 load average 仅 `0.04, 0.05, 0.01`），说明此时几乎没有其他活跃计算任务争抢 CPU。
  3. `8573888k free`（圈出 `free`）：物理内存尚有约 8.5 GB 空闲（外加 5.2 GB 页面缓存），没有发生内存枯竭或交换分区抖动。

---

### Slide 37 · top 进阶观测：查看程序的 CPU 与内存占用

![Slide 37：使用 top 观测 8 线程 paraGraph 的 CPU 利用率与内存占用](/assets/slides/09_p_analysis/slide-37.jpg)

**`top` 还能告诉我们什么？**（*What else can top tell us?*）

- **我们程序的 CPU / 内存占用情况**：
  - 运行命令：`./paraGraph kbfs com-orkut_117m.graph -t 8 -r`（图中红圈标注了线程数参数 `8`）。

```text
top - 15:54:27 up 3 days, 23:58,  6 users,  load average: 3.43, 1.15, 0.43
Tasks: 286 total,   2 running, 284 sleeping,   0 stopped,   0 zombie
%Cpu(s): 99.8 us,  0.2 sy,  0.0 ni,  0.0 id,  0.0 wa,  0.0 hi,  0.0 si,  0.0 st
KiB Mem:  32844548 total, 31305468 used,  1539080 free,   435012 buffers
KiB Swap:  7999484 total,    13176 used,  7986308 free. 27364456 cached Mem

  PID USER      PR  NI    VIRT    RES    SHR S  %CPU %MEM     TIME+ COMMAND
23457 bpr       20   0 1559584 979704   3420 R 796.4  3.0   0:27.91 paraGraph
 1071 root      20   0   75892   6560   5564 S   2.0  0.0  19:58.05 cups-brows+
21506 root      20   0   87680  17300   5460 S   0.7  0.1   1:08.43 cupsd
23408 bpr       20   0   24956   3196   2588 R   0.3  0.0   0:00.18 top
    1 root      20   0   36100   4204   2632 S   0.0  0.0   0:01.02 init
```

- **图中三个红色圆圈重点标注的对应关系**：
  1. 命令行参数 `-t 8`：指定启用 8 个线程。
  2. `%Cpu(s): 99.8 us`：整机 CPU 用户态利用率达到 99.8%，处于满载计算状态。
  3. 进程 `paraGraph` 的 `%CPU` 为 `796.4`（约等于 $8 \times 100\%$）：确认 8 个线程都在满负荷运行；同时 `RES` 为 `979704` KiB（约 957 MB，占整机内存 `3.0%`）。

---

### Slide 38 · 必须用 top 吗？使用 time 与 /usr/bin/time 测量资源开销

![Slide 38：使用 Shell 内建 time 与 /usr/bin/time 二进制程序统计耗时、CPU 利用率与最大驻留内存](/assets/slides/09_p_analysis/slide-38.jpg)

**我必须使用 `top` 吗？**（*Do I have to use top?*）

- **不必。`time` 本身就是作业 3 `qsub` 批处理任务脚本的一部分。**

```bash
$ tail -n 1 bpr_grade_performance.job
time ./grade_performance.py ./$exe
```

- **`time` 通常是 Shell 内建命令，但系统中还存在独立的 `/usr/bin/time` 二进制程序**（可输出更丰富的资源统计信息）：

```bash
/usr/bin/time ./paraGraph kbfs com-orkut_117m.graph -t 8 -r
...
33.16user 0.10system 0:05.54elapsed 600%CPU (0avgtext+0avgdata 979708maxresident)k
0inputs+0outputs (0major+5624minor)pagefaults 0swaps
```

- **输出关键指标解读**：总用户态 CPU 时间 `33.16s`、内核态时间 `0.10s`、实际挂钟耗时 `5.54s`、平均 CPU 利用率 `600%`（即全过程平均仅等效利用了 6 个核心而非 8 个核心，暗示存在串行初始化阶段或并行度不足）、最大常驻内存集合 `979708k`（约 957 MB）、0 次主缺页中断与 0 次换出（`0swaps`）。

---

## 六、程序插桩、gprof 与 perf 硬件计数器深度剖析（Slides 39–56）

### Slide 39 · 但它为何这么慢？定位时间消耗位置

![Slide 39：定位耗时位置的两种途径——手动计时与自动插桩工具](/assets/slides/09_p_analysis/slide-39.jpg)

**但它为什么这么慢？**（*But why is it slow?*）

- **时间都花在了哪里？**（*Where is the time spent?*）
  - 在可能存在问题的代码段前后手动插入计时语句；
  - 打印计时结果。
- **或者**（*OR*）
  - **使用工具自动插入计时/分析语句**（Use a tool to insert timing statements）。

---

### Slide 40 · 程序插桩（Program Instrumentation）：何时注入测量代码？

![Slide 40：程序插桩的两种注入时机——编译期与运行期](/assets/slides/09_p_analysis/slide-40.jpg)

**程序插桩**（*Program Instrumentation*）

- **何时注入插桩代码？**（*When to inject the instrumentation?*）
  - **在程序编译时**（When the program is compiled）——静态/编译期插桩。
  - **在程序运行时**（When the program is run）——动态/运行期插桩或采样。

---

### Slide 41 · 插桩与性能分析工具家族

![Slide 41：插桩与分析工具三大类别——性能优化、程序调试与高级分析](/assets/slides/09_p_analysis/slide-41.jpg)

**插桩工具家族**（*Instrumentation Tool Families*）

- **程序优化**（Program Optimization）
  - **Gprof**
  - **Perf**
  - **VTune**
- **程序调试**（Program Debugging）
  - **Valgrind**
  - **Sanitizers**
- **高级分析**（Advanced Analysis）
  - **Pin**
  - **Contech**

---

### Slide 42 · 重温 Amdahl 定律：聚焦热点代码与常见路径

![Slide 42：重温 Amdahl 定律——将优化精力集中在热点代码与常见路径上](/assets/slides/09_p_analysis/slide-42.jpg)

**重温 Amdahl 定律**（*Amdahl's Law Revisited*）

- $1 - s$：程序中的某一个组件所占的执行时间比例。
- $p$：该组件获得的局部加速比。

$$\text{speedup} \le \frac{1}{s + \dfrac{1 - s}{p}}$$

- **某部分耗时越多**：
  - 对其做出的微小改进所能带来的全局加速比就越大。
- **将程序优化精力集中在**：
  - **热点代码**（Hot code）
  - **常见路径**（Common cases）

---

### Slide 43 · gprof 简介：编译期插桩与调用图分析

![Slide 43：GProf 工作原理与基本使用流程](/assets/slides/09_p_analysis/slide-43.jpg)

**GProf**

- 通过编译器选项 **`-pg`** 启用（Enabled with `"-pg"` compiler flag）。
- 编译器会在**每一个函数入口处插入一个记录调用**：
  - 这些调用记录**函数调用图**（call graph）；
  - 这些调用记录**消耗的时间**（time elapsed）。
- 运行程序（生成性能剖析数据文件 `gmon.out`）。
- 运行 `gprof <prog name>` 查看剖析报告。

---

### Slide 44 · gprof 实战输出：paraGraph PageRank 耗时分布

![Slide 44：GProf 实战输出——paraGraph PageRank 的函数级耗时统计表](/assets/slides/09_p_analysis/slide-44.jpg)

**GProf（续）**（*GProf cont*）

- 输出报告同时展示**每个函数的总耗时**，以及**调用树中的累计耗时**（cumulative time in calling trees）。
- 在面对大型复杂调用图时非常有用。
- **示例命令**：
  - `$ ./paraGraph pagerank -t 8 -r soc-pokec_30m.graph`
  - `$ gprof`

```text
  %   cumulative   self              self     total
 time   seconds   seconds    calls  ms/call  ms/call  name
 69.35      0.43     0.43        1   430.00   430.00  build_incoming_edges(graph*)
 30.65      0.62     0.19       18    10.56    10.56  pagerank(graph*, ...)
  0.00      0.62     0.00  1632803     0.00     0.00  addVertex(VertexSet*, int)
  0.00      0.62     0.00        7     0.00     0.00  newVertexSet(T, int, int)
  0.00      0.62     0.00        7     0.00     0.00  freeVertexSet(VertexSet*)
```

- **结果观察**：单次调用 `build_incoming_edges(graph*)` 竟占据了 `gprof` 统计时间的 `69.35%`（`0.43s`），而 18 次 `pagerank` 迭代占 `30.65%`（`0.19s`）；此外还需注意传统 `gprof` 在多线程 OpenMP 程序下对子线程采样支持有限，进一步深入剖析需借助 `perf`。

---

### Slide 45 · perf 简介：借助现代处理器的硬件性能计数器

![Slide 45：Linux perf 工具简介及其四大核心子命令](/assets/slides/09_p_analysis/slide-45.jpg)

**Perf**

- **现代处理器体系结构暴露了丰富的硬件性能计数器**（performance counters）：
  - 缓存未命中（Cache misses）、分支预测失败（branch mispredicts）、每周期指令数（IPC）等。
- **`perf` 工具提供了访问这些硬件计数器的便捷接口**：
  - `perf list` — 列出当前系统所有可用的性能计数器事件。
  - `perf stat` — 统计整个程序运行期间的事件总数。
  - `perf record` — 基于指定事件对程序进行采样剖析。
  - `perf report` — 浏览并分析 `perf record` 生成的采样结果。
- 经测试，CMU 的 GHC 机器上均已预装 `perf`。

---

### Slide 46 · perf stat：统计指定事件或默认性能事件套件

![Slide 46：perf stat 常用成对事件与硬件计数器数量限制](/assets/slides/09_p_analysis/slide-46.jpg)

**Perf stat**

- 可以针对特定事件运行，也可以运行默认的一组综合事件套件。
- 命令格式：`perf stat [-e ...] app`
  - 许多计数器是**成对出现**的，每个事件都需要单独使用一个 `-e` 参数指定：
    - `cycles`, `instructions`（时钟周期数、指令数）
    - `branches`, `branch-misses`（分支指令数、分支预测失败数）
    - `cache-references`, `cache-misses`（缓存引用数、缓存未命中数）
    - `stalled-cycles-frontend`（前端流水线停顿周期数）
    - `stalled-cycles-backend`（后端流水线停顿周期数）
  - **硬件限制**：处理器同一时间通常仅能启用 **约 4 个**硬件计数器，若同时监控的事件超出该数量，内核必须对其进行**时分复用**（multiplex，即轮流采样并按比例推算总数）。

---

### Slide 47 · perf stat 默认输出实战解读（PageRank）

![Slide 47：perf stat 默认输出实战——低 IPC 与高流水线停顿比例](/assets/slides/09_p_analysis/slide-47.jpg)

**`perf stat`（默认套件）输出**

运行目标：`./paraGraph -t 8 -r pagerank /afs/cs/academic/class/15418-s16/public/asst3_graphs/soc-pokec_30m.graph`

```text
    2366.633970      task-clock (msec)         #    1.758 CPUs utilized
            109      context-switches          #    0.046 K/sec
              9      cpu-migrations            #    0.004 K/sec
          6,168      page-faults               #    0.003 M/sec
  7,513,900,068      cycles                    #    3.175 GHz                    (83.23%)
  6,327,732,886      stalled-cycles-frontend   #   84.21% frontend cycles idle   (83.42%)
  4,019,403,839      stalled-cycles-backend    #   53.49% backend  cycles idle   (66.86%)
  3,222,030,372      instructions              #    0.43  insns per cycle
                                               #    1.96  stalled cycles per insn (83.43%)
    457,170,532      branches                  #  193.173 M/sec                  (83.30%)
     12,354,902      branch-misses             #    2.70% of all branches        (83.24%)
```

- **核心发问**：**那么，瓶颈究竟在哪里？**（*So what is the bottleneck?*）
- **数据解读**：虽然指定了 `-t 8`，但整段运行平均仅利用了 `1.758 CPUs`；IPC 低至 `0.43 insns per cycle`（每条指令伴随 `1.96` 个停顿周期），前端空闲率高达 `84.21%`，后端空闲率达 `53.49%`；括号内的 `83.23%`、`66.86%` 等百分比正体现了前一页提到的**计数器时分复用**有效采样时间占比。

---

### Slide 48 · perf stat 进一步排查：缓存引用与缓存未命中分析

![Slide 48：进一步使用 perf stat 测量缓存引用与 24.491% 的高缓存未命中率](/assets/slides/09_p_analysis/slide-48.jpg)

**更多 `perf stat` 测量**（*More perf stat*）

- **也许内存是瓶颈。**（*Maybe memory is a bottleneck.*）

```text
    201,493,787      cache-references
     49,347,882      cache-misses              #   24.491 % of all cache refs
```

- **24% 的缓存未命中率，这显然不太妙。**（*24% misses, that's not good.*）
- **但是，接下来我们应该怎么做？**（*But what should we do?*）——总量统计只能告诉我们“存在问题”，却无法指出是哪段代码引发了问题，因此需要进入采样定位阶段（`perf record`）。

---

### Slide 49 · perf record：基于计数器溢出的采样与微架构中断延迟

![Slide 49：perf record 溢出中断采样原理及微架构延迟导致的采样偏移警示](/assets/slides/09_p_analysis/slide-49.jpg)

**Perf record**

- 选择一个硬件事件（或使用默认的时钟周期事件 `cycles`）。
- **当该事件的硬件计数器发生溢出（overflow）时**：
  - 处理器触发一次硬件中断；
  - 操作系统内核记录此时程序正在执行的位置（即**程序计数器 PC 值**）。
- **注意**：硬件计数器会以某些奇特的、与微架构紧密相关的方式更新，因此解读采样结果时可能需要结合体系结构直觉。

> “由于在微架构内部，从事件的产生到计数器溢出触发中断之间存在延迟，有时很难在紧邻引发该事件的指令位置精确生成中断。”
> （*"Because of latency in the microarchitecture between the generation of events and the generation of interrupts on overflow, it is sometimes difficult to generate an interrupt close to an event that caused it."*）

（这种现象在性能剖析中称为中断偏移 / interrupt skid，解读后续反汇编热点时需牢记这一点。）

---

### Slide 50 · perf 缓存未命中热点剖析：缓存未命中是症结吗？

![Slide 50：perf cache-misses 采样报告——edgeMapS 与 build_incoming_edges 各占近半](/assets/slides/09_p_analysis/slide-50.jpg)

**`perf` 缓存未命中分析**（*Perf cache misses*）

- **缓存未命中是症结所在吗？**
  - **某种程度上是的（Sort of.）**

```text
Samples: 11K of event 'cache-misses', Event count (approx.): 181771931
Overhead  Command    Shared Object      Symbol
  47.18%  paraGraph  paraGraph          [.] edgeMapS<State<float> >
  46.84%  paraGraph  paraGraph          [.] build_incoming_edges
   2.70%  paraGraph  [unknown]          [k] 0xffffffff813b2537
   1.37%  paraGraph  [unknown]          [k] 0xffffffff813b2915
```

- **剖析发现**：近一半的缓存未命中（`46.84%`）实际上发生在图初始化阶段的 `build_incoming_edges`，另一半（`47.18%`）发生在核心迭代算子 `edgeMapS<State<float> >` 中。

---

### Slide 51 · perf report 周期热点剖析：建图耗时占比过高与统计偏移

![Slide 51：perf report 按 cycles 采样报告——建图占超 25% 时间并扭曲整体统计](/assets/slides/09_p_analysis/slide-51.jpg)

**`perf report` 时钟周期报告**（*Perf report cycles*）

- `perf report` 用于展示 `perf record` 采集到的分析结果。
  - 提供命令行交互式界面（Commandline interactive interface）。

```text
Samples: 13K of event 'cycles', Event count (approx.): 11108635969
Overhead  Command    Shared Object      Symbol
  65.93%  paraGraph  paraGraph          [.] edgeMapS<State<float> >
  27.66%  paraGraph  paraGraph          [.] build_incoming_edges
   1.85%  paraGraph  paraGraph          [.] vertexMap<Local<float> >
   1.02%  paraGraph  [kernel.kallsyms]  [k] clear_page_c
   0.88%  paraGraph  paraGraph          [.] addVertex
   0.60%  paraGraph  [kernel.kallsyms]  [k] copy_user_generic_string
```

- **关键洞察**：
  - **超过 25% 的程序总执行时间花在了构建图结构（`build_incoming_edges`，占 `27.66%`）上**；
  - **这同样会扭曲整个程序的 `perf stat` 汇总统计数据**（例如拉低平均 CPU 利用率、抬高缓存未命中占比）。

---

### Slide 52 · 深入剖析（一）：函数级反汇编与指令周期占比

![Slide 52：perf report 深入剖析——查看热点函数的源码与反汇编级周期占比](/assets/slides/09_p_analysis/slide-52.jpg)

**深入剖析**（*Deep dive*）

- 在 `perf report` 中选中一个热点函数，即可显示其对应的汇编代码以及各条指令在**该函数内部的耗时百分比**（function-local %）：

```text
       |     bool update(Vertex s, Vertex d)
       |     {
       |       float add = pcurr[s] / outgoing_size(graph, s);
  2.97 |     divss  %xmm1,%xmm0
  5.22 |     jmp    162
       |     nop
       |160: mov    %eax,%edx
       |       #pragma omp atomic
       |       pnext[d] += add;
  0.16 |162: mov    %edx,0x18(%rsp)
  1.28 |     mov    %edx,%eax
  0.01 |     movss  0x18(%rsp),%xmm2
  2.71 |     addss  %xmm0,%xmm2
  4.63 |     movss  %xmm2,0x18(%rsp)
  1.16 |     mov    0x18(%rsp),%r15d
  3.99 |     lock cmpxchg %r15d,(%rcx)
 25.22 |     cmp    %eax,%edx
       |     jne    160
```

---

### Slide 53 · 深入剖析（一）解读：OpenMP 原子操作与 lock cmpxchg 的代价

![Slide 53：深入剖析解读——OpenMP 浮点原子加编译为 CAS 循环且主导全局耗时](/assets/slides/09_p_analysis/slide-53.jpg)

**深入剖析（重点标注）**（*Deep dive*）

本页高亮显示了 `#pragma omp atomic` / `pnext[d] += add;` 对应的 6 条核心汇编指令（其余指令置灰），并在右侧给出两条关键诊断结论：

```text
       |       #pragma omp atomic
       |       pnext[d] += add;
  0.01 |     movss  0x18(%rsp),%xmm2
  2.71 |     addss  %xmm0,%xmm2
  4.63 |     movss  %xmm2,0x18(%rsp)
  1.16 |     mov    0x18(%rsp),%r15d
  3.99 |     lock cmpxchg %r15d,(%rcx)
 25.22 |     cmp    %eax,%edx
```

1. **OpenMP 原子浮点加法被编译为了 `lock cmpxchg` 循环**（`OMP atomic -> lock cmpxchg`，因为 x86-64 缺乏原生的单条浮点原子加法指令，编译器必须用 CAS 重试循环来模拟）。
2. **这一条指令就占据了总执行时间的 $25\% \times 65\%$**（即 `edgeMapS` 占全程序约 `65.93%`，而此处的 `cmp %eax,%edx` 占该函数内的 `25.22%`，两者相乘超过总运行时间的 **16%**——结合 Slide 49 提到的微架构中断延迟，这 `25.22%` 的停顿周期实际上主要源于紧邻其前的 `lock cmpxchg` 原子指令开销与缓存行争用）。

---

### Slide 54 · 深入剖析（二）：为什么 kBFS 如此缓慢？

![Slide 54：深入剖析二——kBFS 的 perf report 周期热点几乎全部集中在用户代码 edgeMapS 与 edgeMap](/assets/slides/09_p_analysis/slide-54.jpg)

**深入剖析 2**（*Deep dive 2*）

- **`kBFS` 运行得非常、非常慢。为什么？**

```text
Samples: 48K of event 'cycles', Event count (approx.): 39218498652
Overhead  Command    Shared Object      Symbol
  63.78%  paraGraph  paraGraph          [.] edgeMapS<RadiiUpdate>
  19.33%  paraGraph  paraGraph          [.] edgeMap<RadiiUpdate>
   8.21%  paraGraph  paraGraph          [.] build_incoming_edges
   3.88%  paraGraph  paraGraph          [.] vertexMap<VisitedCopy>
```

- **这几乎全是我自己写的代码。:(**
  - `edgeMap(S)` 正是我编写的代码（合计占据超过 **83%** 的执行周期）。

---

### Slide 55 · 反汇编 kBFS 热点函数：定位 visited[dst][j] 访存停顿

![Slide 55：反汇编 kBFS 的 update 函数——二次解引用与比较指令占去逾 83% 的函数周期](/assets/slides/09_p_analysis/slide-55.jpg)

**把它反汇编出来！**（*Disassemble it!*）

- **到底是什么消耗了 `kbfs` 的全部时间？**

```text
bool update(Vertex src, Vertex dst) {
       |        bool changed = false;
       |        for (int j = 0; j < NUMWORDS; j++) {
       |          if (visited[dst][j] != visited[src][j]) {
  0.11 |      mov    0x0(%r13),%rax
  0.21 |      mov    (%rax,%rdi,1),%rbp
  0.20 |      mov    (%rax,%rcx,8),%rax
 14.88 |      mov    0x0(%rbp),%ebp
  1.15 |      mov    (%rax),%eax
 68.27 |      cmp    %eax,%ebp
  0.02 |      je     108
       |          // word-wide or
       |          __sync_fetch_and_or(&(nextVisited[dst][j]), visited[dst]...
  1.54 |      mov    0x8(%r13),%rcx
  0.34 |      or     %eax,%ebp
  0.02 |      mov    (%rcx,%rdi,1),%rcx
  0.31 |      lock or %ebp,(%rcx)
       |            int oldRadius = radii[dst];
       |            if (radii[dst] != iter) {
  6.45 |      mov    0x18(%r13),%ebp
```

- **指令级诊断**：短短几行代码里，`mov 0x0(%rbp),%ebp` 占了 `14.88%`，而紧随其后的 `cmp %eax,%ebp` 竟然占据了 **`68.27%`**！这并不是因为整数比较指令本身慢，而是因为 `visited[dst][j]` 触发了**两级指针解引用**（先读指针数组，再读目标字数组），导致严重的缓存未命中停顿，最终在等待加载结果就绪的 `cmp` 指令处被 `perf` 捕获。

---

### Slide 56 · 根因与优化启示：二维指针数组 `int* 指针数组 与 `int*[4]` 的内存布局

![Slide 56：二维数组布局优化——将二重指针改为定长指针数组以消除一次冗余访存解引用](/assets/slides/09_p_analysis/slide-56.jpg)

**二维数组**（*2D Arrays*）

- **`visited[dst][j]` 的现状**：
  - `visited` 的类型是 `int**`（指向指针数组的指针，即按顶点存储指针再指向各自长度为 `NUMWORDS` 的堆块）；
  - `dst` 的规模为 $O(\text{Nodes})$（数百万至数千万）；
  - `j` 的规模仅为 $O(1)$（通常 $\le 4$）。
- **如果把 `visited` 改成 `int*[4]`（或将维度转置 / 展平为一维连续数组）会怎样？**
  - **可以直接消除一次多余的内存访问操作**（Eliminate one memory operation），避免每次按随机顶点 `dst` 访问时都经历一次额外的指针追逐（pointer chasing）与缓存未命中。

---

## 七、系统化性能排查清单与工具参考资源（Slides 57–60）

### Slide 57 · 总结排查问题清单（上）：复现性、CPU 利用率与函数热点

![Slide 57：总结排查问题清单（上）——结合 time/top 与 gprof/perf 逐层定位性能问题](/assets/slides/09_p_analysis/slide-57.jpg)

**总结排查问题清单**（*Summary Questions*）

- **如果你可能遇到了性能问题，请按顺序逐项自查**：
  - **该问题是否可复现？**（*Is the issue reproducible?*）
    - 你是否有明确的工作负载（workload）？
    - 系统环境是否稳定？
  - **工作负载是否跑满了 CPU？**（*Is the workload at full CPU?*）
    - 如果没有，是否有其他用户或进程正在运行？（右侧双向箭头标注对应工具：**`time` / `top`**）
    - 或者该工作负载是否重度依赖 I/O？（右侧双向箭头标注对应工具：**`time` / `top`**）
  - **CPU 耗时是否集中在少数几个函数中？**（*Is the CPU time confined to a small number of functions?*）
    - 最耗时的一个或多个函数是什么？（右侧双向箭头标注对应工具：**`gprof` / `perf`**）
    - 它们的算法代价与复杂度是多少？（右侧双向箭头标注对应工具：**`gprof` / `perf`**）

---

### Slide 58 · 总结排查问题清单（下）：指令级代价理解与工具对应

![Slide 58：总结排查问题清单（下）——结合 perf/VTune 深入理解热点函数与指令级开销](/assets/slides/09_p_analysis/slide-58.jpg)

**总结（续）**（*Summary Continued*）

- **前置条件已确认**：你拥有一个可复现、稳定的工作负载：
  - 机器在其他方面处于空闲状态；
  - 工作负载正在充分使用其分配的 CPU；
  - 所采用的算法本身是恰当的。
- **进一步深入微架构与指令级**：是否存在少量热点函数（hot functions）？
  - 它们的时钟周期是否集中在特定函数内？（右侧双向箭头标注对应工具：**`perf` / `VTune`**）
  - 这些热点指令背后的微架构代价是否已被充分理解？（右侧双向箭头标注对应工具：**`perf` / `VTune`**）

---

### Slide 59 · 插桩与性能分析工具官方链接

![Slide 59：七大插桩与性能分析工具官方参考链接汇总](/assets/slides/09_p_analysis/slide-59.jpg)

**插桩工具链接**（*Instrumentation Tool Links*）

- **Gprof** — [https://sourceware.org/binutils/docs/gprof/](https://sourceware.org/binutils/docs/gprof/)
- **Perf** — [https://perf.wiki.kernel.org/index.php/Main_Page](https://perf.wiki.kernel.org/index.php/Main_Page)
- **VTune** — [https://software.intel.com/en-us/qualify-for-free-software/student](https://software.intel.com/en-us/qualify-for-free-software/student)
- **Valgrind** — [http://valgrind.org/](http://valgrind.org/)
- **Sanitizers** — [https://github.com/google/sanitizers](https://github.com/google/sanitizers)
- **Pin** — [https://software.intel.com/en-us/articles/pin-a-dynamic-binary-instrumentation-tool](https://software.intel.com/en-us/articles/pin-a-dynamic-binary-instrumentation-tool)
- **Contech** — [http://bprail.github.io/contech/](http://bprail.github.io/contech/)

---

### Slide 60 · 其他延伸阅读链接：性能反模式

![Slide 60：延伸阅读链接——ACM Queue 性能反模式经典文章](/assets/slides/09_p_analysis/slide-60.jpg)

**其他链接**（*Other links*）

- **性能反模式**（Performance Anti-patterns）：[http://queue.acm.org/detail.cfm?id=1117403](http://queue.acm.org/detail.cfm?id=1117403)
