本讲对应 CMU 15-418/15-618（Fall 2026）**Lecture 09（原始课件编号 Lecture 14：`09_p_analysis.pdf`，共 60 页）**，主题为**负载驱动的性能评估与并行程序性能量化分析（Workload-Driven Performance Evaluation & Parallel Program Performance Analysis）**。内容系统涵盖并行性能度量体系、固定问题规模分析陷阱与超线性加速、强扩展与弱扩展（问题受限 PC、时间受限 TC、内存受限 MC）、Work/Span 并行模型与 Brent/Amdahl/Gustafson 定律、缩尺调试原则、高水位线（High Watermarks）与 Roofline 瓶颈诊断方法，以及基于 `top`、`time`、`gprof`、`perf` 硬件性能计数器与反汇编的 `paraGraph` 实战性能剖析。

---

## 一、性能度量体系与并行架构设计起点（Slides 1–4）

设想你入职一家芯片公司，第一天主管交给你一项任务：由你主导设计下一代并行处理器，并指定了公司最核心的应用负载，要求你“在该应用上展示出卓越的性能”。面对这一需求，体系结构工程师必须首先明确：**如何衡量一个并行设计是否优秀？**

并行计算领域的性能度量通常分为三个核心维度：

1. **绝对性能（Absolute Performance）**
   - 最常见指标为**挂钟执行时间（Wall Clock Time）**。
   - 另一类常见指标为吞吐率，例如**每秒操作数（Operations per Second，如 FLOP/s、TEPS）**。
2. **加速比（Speedup）**：衡量并行化带来的性能提升。
   $$\text{Speedup}(P) = \frac{T_1}{T_P} = \frac{\text{Throughput}_P}{\text{Throughput}_1}$$
   即串行程序在单处理器上的执行时间与并行程序在 $P$ 个处理器上的执行时间之比（等价于 $P$ 个处理器的每秒操作数除以单处理器的每秒操作数）。
3. **效率（Efficiency）**：衡量单位硬件或成本资源所换取的性能。
   - 并行效率常定义为 $E(P) = \frac{\text{Speedup}(P)}{P}$。
   - 在芯片与系统工程中，更广义的效率是**单位资源性能（Performance per Unit Resource）**，例如：单位芯片面积的每秒操作数（ops/s per $\text{mm}^2$）、每美元性能（ops/s per dollar）以及每瓦特性能（ops/s per watt）。

---

## 二、固定问题规模分析的陷阱与超线性加速（Slides 5–9）

### 2.1 Ocean 2D 网格模拟的加速比反常现象（Slides 5–6）

以经典的海洋环流模拟应用（Ocean Simulation，2D 网格求解器）在 32 核 SGI Origin 2000 机器上的实测加速比为例（数据来源：Culler, Singh, and Gupta）：当网格规模固定为 $258 \times 258$ 时，随着处理器数量 $P$ 从 1 增至 32，加速比不仅远低于理想线性值，在核数增加到一定程度后甚至出现停滞与倒退。

回顾 Ocean 求解器的 2D 分块任务分配（2D Blocked Assignment）：将一个 $N \times N$ 的网格（共 $N^2$ 个元素）均匀划分为 $\sqrt{P} \times \sqrt{P}$ 个子块分配给 $P$ 个处理器（如 $P_1 \sim P_9$ 对应 $3 \times 3$ 划分）：

- **每个处理器计算的元素数**：
  $$N_{\text{comp}} = \frac{N^2}{P}$$
- **每个处理器需要通信的边界（Halo/Ghost Cell）元素数**：
  $$N_{\text{comm}} \approx 4 \cdot \frac{N}{\sqrt{P}}$$
- **算术强度（计算与通信比，Arithmetic Intensity）**：
  $$\text{AI} \propto \frac{N^2 / P}{4 N / \sqrt{P}} = \frac{N}{4\sqrt{P}}$$

由此可见，**当问题规模 $N$ 较小时，算术强度很低，通信开销占比随 $\sqrt{P}$ 迅速放大**。

### 2.2 问题过小与问题过大的双向陷阱（Slides 7–9）

对比 Ocean 在 32 核 SGI Origin 2000 上运行不同网格规模的表现：

1. **问题规模过小（Too Small a Problem）**：
   - 当网格为 $258 \times 258$ 并运行在 32 个处理器上时，每个处理器仅分到约 $310$ 个网格单元（而 $1\text{K} \times 1\text{K}$ 网格在 32 个处理器上每核约有 $32\text{K}$ 个网格单元）。
   - 此时并行收益完全消失，甚至出现轻微减速（Slowdown）。根本原因在于问题规模相对于机器规模过小，**通信-计算比过高**，同步与通信开销压倒了并行计算收益。
   - 此外，评估小规模问题在大型并行机上的扩展性往往缺乏实际意义——这类小问题在单核上可能本身就已运行得足够快。

2. **问题规模过大与超线性加速（Too Large a Problem & Super-linear Speedup）**：
   - 若为了适配大机器而选择一个极大的固定问题规模，在 32 核 SGI Origin 2000 上反而可能观察到**超过理想线性的超线性加速（Super-linear Speedup，$\text{Speedup}(P) > P$）**。
   - **缓存容量效应（Cache Capacity Effect）**：当处理器数量 $P$ 足够大时，每个处理器分得的网格子块（关键工作集，Key Working Set）缩小到能够完整装入该处理器的私有缓存（L2/L3 Cache）中，访存延迟大幅骤降；而在单核或少核执行时，整个工作集远超单核缓存容量，导致频繁的缓存容量未命中（Capacity Misses）与主存访问。
   - **主存溢出与磁盘抖动（Thrashing to Disk）**：另一个极端案例是问题规模超出单机物理内存容量，导致单核运行时不断发生虚拟内存换页与磁盘抖动；此时若在拥有更多总内存的大型并行机上运行，测得的加速比会显得“极其惊人”，但这并非纯粹的算力并行收益，而是内存容量差异造成的基线失真。

![Slide 9：理解扩展性——问题规模与机器规模的复杂交互及固定规模评估的双向陷阱](/assets/images/09_p_analysis_s09.png)

如图（Slide 9）所示，**问题规模与并行计算机规模之间存在复杂的交互作用**，会显著影响负载均衡、并行开销、算术强度与数据访问局部性，且这种影响高度依赖具体应用。因此，**随着机器规模增大而同步扩大问题规模往往更为合理**——在许多场景下，购买更大规模的机器是为了计算**更多**内容，而不仅仅是为了更快地计算同一个小问题。

---

## 三、并行理论模型与扩展性法则（Work / Span、Brent、Amdahl 与 Gustafson）

在进入三种资源约束扩展模型的推导之前，并行程序性能分析建立在以下四项基础量化模型之上（Slide 42 进一步重访了 Amdahl 定律在热点剖析中的指导作用）：

### 3.1 Work-Span（DAG）模型与 Brent 定理

将任意并行计算的执行过程抽象为有向无环图（DAG）$G = (V, E)$，每个节点代表一个单位时间的基本操作，有向边代表操作间的数据或控制依赖：

- **工作量（Work，$W$ 或 $T_1$）**：完成全部计算所需的总操作数，即单处理器执行时间 $T_1 = |V|$。
- **跨度 / 关键路径长度（Span，$D$ 或 $T_\infty$）**：DAG 中从起点到终点的最长依赖路径长度，即拥有无限多处理器时的最短执行时间 $T_\infty$。
- **平均并行度（Parallelism）**：$\frac{T_1}{T_\infty}$，表示算法本身在理论上能够有效利用的最大处理器数量上界。

在忽略调度与通信开销的理想 PRAM/共享内存模型下，**工作量定律（Work Law）**给出 $T_P \ge T_1 / P$，**跨度定律（Span Law）**给出 $T_P \ge T_\infty$。**Brent 定理（Brent's Theorem）**进一步指出，对于任意贪心调度器（Greedy Scheduler，只要存在就绪任务就不让处理器空闲），在 $P$ 个处理器上的执行时间满足双边紧界：

$$\max\left(\frac{T_1}{P},\; T_\infty\right) \le T_P \le \frac{T_1 - T_\infty}{P} + T_\infty \le \frac{T_1}{P} + T_\infty$$

这表明：当处理器数 $P \ll T_1 / T_\infty$（并行度裕量充足）时，加速比接近线性；一旦 $P$ 逼近或超过 $T_1 / T_\infty$，关键路径 $T_\infty$ 将成为无法突破的硬性瓶颈。

### 3.2 Amdahl 定律与 Gustafson 定律

- **Amdahl 定律（固定问题规模 / 强扩展上界，对应 Slide 42）**：
  设程序中不可并行化的串行部分占比为 $s$（可并行部分占比为 $1 - s$），将可并行部分加速 $p$ 倍（理想情况下 $p = P$），则整体加速比为：
  $$\text{Speedup}_{\text{Amdahl}}(P) = \frac{1}{s + \frac{1 - s}{P}} \le \frac{1}{s}$$
  在 Slide 42 中，Amdahl 定律被推广为针对程序任意组件的优化法则：若某组件占总运行时间比例为 $1 - s$，将其局部加速 $p$ 倍，则总加速比为 $\frac{1}{s + (1 - s)/p}$。**某部分耗时占比越大，微小的局部优化带来的全局加速收益就越大**——因此性能优化必须集中在**热点代码（Hot Code）**与**常见路径（Common Cases）**。

- **Gustafson 定律（固定执行时间 / 缩放加速比）**：
  若在 $P$ 个处理器上固定总挂钟时间（令串行部分耗时占比为 $s'$，并行部分在 $P$ 核上耗时占比为 $1 - s'$），则单核完成同样膨胀后工作量所需时间为 $s' + P(1 - s')$，对应的**缩放加速比（Scaled Speedup）**为：
  $$\text{Speedup}_{\text{Gustafson}}(P) = s' + P(1 - s') = P - s'(P - 1)$$
  Gustafson 定律从理论上揭示了为何在实际大规模并行计算中，随着机器规模增长同步扩大问题规模（弱扩展/时间受限扩展）可以持续获得接近线性的有效算力扩展。

---

## 四、强扩展、弱扩展与三种资源约束扩展模型（Slides 10–21）

### 4.1 常见扩展术语（Slide 10）

考虑将问题 $X$ 映射到拥有 $P$ 个处理器的并行系统上，业界最常用的两个术语是：

- **强扩展（Strong Scaling）**：
  - 比较问题 $X$ 在 $P$ 个处理器上的运行时间与在 $1$ 个处理器上的运行时间。
  - 理想目标：$P\times$ 更快（运行时间降至 $1/P$）。
  - 核心问题：“增加处理器数量能否让我**更快地完成同一项任务**？”
- **弱扩展（Weak Scaling）**：
  - 比较规模为 $P \cdot X$ 的问题在 $P$ 个处理器上的运行时间与问题 $X$ 在 $1$ 个处理器上的运行时间。
  - 理想目标：运行时间保持 $1.0\times$ 不变。
  - 核心问题：“增加处理器数量能否让我**处理更大规模的任务**？”

### 4.2 扩展问题规模时的两个核心追问（Slides 11–12）

当允许问题规模随机器规模变化时，必须回答两个问题：
1. **在何种约束下扩展问题？** “程序完成的总工作量”不再是唯一固定量，可能的固定约束包括：固定数据集大小、固定单处理器内存占用、固定执行时间等。
2. **具体应当如何调整问题参数？** 实际问题规模通常由多个参数共同决定，例如 Ocean 模拟由四元组 $(N, \epsilon, \Delta t, T)$ 定义：
   - $N$：网格尺寸（$N \times N$）；
   - $\epsilon$：求解器收敛阈值；
   - $\Delta t$：时间步长；
   - $T$：程序模拟的物理总时长（例如模拟一天的海洋环流）。

扩展约束可分为两类：
- **应用导向（Application-Oriented）**：与特定领域强相关，如“每个处理器分配固定数量的粒子（Particles per processor）”或“每个处理器处理固定数量的事务（Transactions per processor）”。这类指标直观，但缺乏跨领域通用性。
- **资源导向（Resource-Oriented）**：跨领域通用，是本讲的核心分析框架：
  1. **问题受限扩展（Problem-Constrained Scaling, PC）**
  2. **内存受限扩展（Memory-Constrained Scaling, MC）**
  3. **时间受限扩展（Time-Constrained Scaling, TC）**

### 4.3 问题受限扩展（PC，Slide 13）

- **核心目标**：利用并行计算机**更快地求解同一个固定问题**（常称为“强扩展 / Hard Scaling”）。
- **典型场景**：课程前期大部分并行化案例，以及 Assignment 1、Assignment 2。
- **加速比定义**：
  $$\text{Speedup}_{\text{PC}} = \frac{\text{time}(1\text{ processor})}{\text{time}(P\text{ processors})}$$
- **潜在陷阱**：即前述小问题不代表大机器真实负载、大问题在单机上溢出缓存或内存的两难困境。

### 4.4 时间受限扩展（TC，Slides 14–15）

- **核心目标**：在**固定的执行时间窗口内完成更多工作**。随着机器规模（及问题规模）增大，挂钟执行时间保持恒定。
- **加速比定义**：
  $$\text{Speedup}_{\text{TC}} = \frac{\text{work done by } P \text{ processors}}{\text{work done by } 1 \text{ processor}}$$
- **如何度量“工作量（Work）”的挑战**：
  - 程序完成的工作量往往不是输入规模的线性函数（例如矩阵乘法对于 $O(N^2)$ 规模的输入矩阵，其工作量为 $O(N^3)$）。
  - 一种定义方法是将“工作量”定义为同等计算在单处理器上的执行时间（但若问题过大导致单机磁盘抖动，该基准会失效）。
  - 理想的工作量度量应当具备两个特性：（1）直观易懂；（2）与串行运行时间成线性关系（从而保证理想加速比仍与 $P$ 成线性）。

![Slide 15：时间受限扩展（TC）经典案例——大型综合巡天望远镜（LSST）的 15 秒实时天文事件检测流水线](/assets/images/09_p_analysis_s15.png)

**TC 典型案例：大型综合巡天望远镜（LSST，Slide 15）**：
- 位于智利 Cerro Pachón 山顶，已于 2025 年 4 月上线运行。
- 每晚持续采集高分辨率全天巡天图像：**每 15 秒生成一张 30 亿像素（3-gigapixel）的图像**，常年不间断。
- 图像立即送入快速图像分析计算平台，实时检测“潜在有趣的天文事件”并通知全球其他天文台进行联动观测。
- 由于物理采样周期被严格锁定在 15 秒内，提升集群算力的目标不是把时间压缩到 1 秒，而是**在固定 15 秒内运行更精细、更复杂的检测算法**（减少误报 False Positives，并覆盖更广泛类型的瞬变天文事件）。

### 4.5 内存受限扩展（MC，Slides 16–17）

- **核心目标**：在不溢出主存的前提下，**运行尽可能大规模的问题**（常称为“弱扩展 / Weak Scaling”）。
- **核心前提**：（1）总内存资源随处理器数量 $P$ 线性扩展（即单处理器内存占用保持恒定，如向集群不断添加节点）；（2）溢出到磁盘（Spilling to disk）在性能上完全不可行。
- **关键特性**：在 MC 扩展下，**总工作量和总执行时间均不保持恒定**。特别需要注意的是，对于工作量增长快于内存增长的算法（如 $O(N^2)$ 内存对应 $O(N^3)$ 计算的矩阵乘法），MC 扩展会导致实际运行时间大幅拉长。
- **加速比定义（按单位时间完成的工作量，即吞吐率之比）**：
  $$\text{Speedup}_{\text{MC}} = \frac{\text{work per unit time on } P \text{ processors}}{\text{work per unit time on } 1 \text{ processor}} = \frac{\text{work}(P) \times \text{time}(1)}{\text{time}(P) \times \text{work}(1)}$$

**MC 典型案例（Slide 17）**：
- 使用超级计算机和大型集群的一个核心动机，单纯就是为了把海量问题装进聚合内存中：
  1. **超大规模 N-body 天体模拟**：2012 年超算 Gordon Bell 奖得主（Ishiyama 等人）在日本 K Computer 上使用 MPI 与 2D 域分解完成了 $1{,}073{,}741{,}824{,}000$（约 1 万亿）个粒子的 N-body 模拟。
  2. **大规模机器学习**：处理数十亿条点击日志、文档与海量参数。
  3. **Memcached（Web 应用分布式内存缓存系统）**：增加服务器数量直接换取更大的可用内存缓存容量。

### 4.6 案例深度分析：2D 网格求解器在 PC / TC / MC 下的扩展特性（Slides 18–21）

考虑 $N \times N$ 规模的 2D 网格求解器（采用 2D 分块划分）：
- **内存需求**：$O(N^2)$。
- **总工作量**：每轮迭代计算 $O(N^2)$ 个网格点，求解器达到收敛需要 $O(N)$ 轮迭代，因此总工作量为 $O(N^3)$。

![Slide 19：2D 网格求解器在问题受限（PC）、时间受限（TC）与内存受限（MC）三种扩展模型下的复杂度对比](/assets/images/09_p_analysis_s19.png)

将三种资源约束扩展模型分别应用于该 2D 网格求解器（对照 Slide 18–19）：

| 指标（2D 分块划分） | 问题受限扩展（PC，$N$ 固定） | 时间受限扩展（TC，网格缩放至 $K \times K$） | 内存受限扩展（MC，网格缩放至 $NP^{1/2} \times NP^{1/2}$） |
| :--- | :--- | :--- | :--- |
| **缩放后网格边长** | $N$（常量） | $K = N P^{1/3}$（由 $K^3 / P = N^3$ 解得） | $N P^{1/2}$ |
| **执行时间** | $O(1/P)$ | 固定为 $O(N^3)$（TC 定义） | $O\left(\frac{(N P^{1/2})^3}{P}\right) = O(P^{1/2})$（**随 $P$ 增长！**） |
| **每核计算元素数** | $N^2 / P = O(1/P)$ | $K^2 / P = N^2 / P^{1/3}$ | 固定为 $N^2$（MC 定义） |
| **每核通信元素数** | $O(N / P^{1/2}) = O(1/P^{1/2})$ | $O(K / P^{1/2}) = O(N / P^{1/6})$ | $O\left(\frac{N P^{1/2}}{P^{1/2}}\right) = O(N)$ |
| **通信-计算比** | $O(P^{1/2})$ | $O(P^{1/6})$ | **固定为 $O(1/N)$** |

**核心工程推论（Slide 19）**：
受通信-计算比随 $P$ 演化的差异影响，同一个并行程序在不同扩展模型下测得的“加速比”表现排序为：
$$\text{MC 扩展加速比（最佳）} > \text{TC 扩展加速比（次之）} > \text{PC 扩展加速比（最差）}$$
但同时必须清醒地注意到：**MC 扩展的优异加速比是以总挂钟执行时间按 $O(P^{1/2})$ 增长为代价换来的！**

**多参数耦合警告与扩展性总结（Slides 20–21）**：
- 上述推导将问题规模简化为单一参数 $N$，但在真实应用中（如 Ocean 的 $(N, \epsilon, \Delta t, T)$，或 Barnes-Hut 的 $(n, \theta, \Delta t, T)$），参数之间并非彼此独立：例如在 Barnes-Hut 中增加粒子数 $n$ 会因为物理精度要求而改变所需的时间步长 $\Delta t$ 以及力场近似精度参数 $\theta$。
- 在执行 TC 或 MC 扩展评估时，必须充分理解领域物理与算法参数间的联动关系；加速比指标的形式取决于具体扩展模型，只有结合应用领域知识、在**真实工作区间（Realistic Regimes of Operation）**内进行评估，结论才具备工程意义。

---

## 五、缩尺调试与调优的工程陷阱（Slides 22–26）

问题规模的放大与缩小不仅困扰硬件架构评估，也同样困扰在真实机器上调试（Debugging）和调优（Tuning）并行程序的软件工程师：

- **调试插桩的副作用**：在全规模问题上记录日志会导致日志文件爆炸；代码插桩会显著拖慢执行速度，更重要的是，**插桩会改变线程时序，从而意外消除原本在全速运行时存在的资源争用（Contention）**。
- **缩尺开发的需求**：在将程序提交到超级计算机运行长达两周的全规模模拟之前，开发者必然希望先在小机器上用缩小的测试问题进行调试、验证与调优。

### 5.1 缩尺（Scaling Down）的四大保持原则（Slide 23）

1. **保持不同程序阶段的时间占比（Phase Ratios）**：
   - 例如 Assignment 2 包含“圆形分箱（bin circles）”和“列表处理（process lists）”两个阶段；Ray-tracing 与 Barnes-Hut 均包含“建树（tree build）”和“遍历树（tree traverse）”两个阶段。
   - 若直接缩小屏幕分辨率，光线追踪阶段开销下降，但建树开销不变，阶段比例失真；若改变 Barnes-Hut 的粒子空间密度，单粒子的遍历代价会发生变化。
2. **保持关键执行行为特征**：算术强度、负载均衡、访存局部性、工作集大小（例如缩小求解器网格会直接降低算术强度）。
3. **保持争用与通信模式**：这一点最难保持，因为争用本质上是时序和规模的非线性函数。
4. **保持问题参数间的物理/数学耦合关系**：如 Barnes-Hut 增加粒子数 $n$ 必须相应缩小时间步长 $\Delta t$。

### 5.2 两个典型缩尺案例（Slides 24–25）

- **案例 1：缩尺 Barnes-Hut $(n, \theta, \Delta t, T)$（Slide 24）**：
  - 最容易缩减的参数是总模拟时间 $T$（即只模拟更少的时间步）。
  - 潜在问题：若系统特性随时间不变，则缩短 $T$ 独立于其他参数；但引力模拟中粒子会随时间不断聚团，粒子分布密度变化会剧烈改变并行性能特征。
  - 工程解法：**抽取若干个具有代表性的时间窗口**（例如在模拟初始阶段与聚团末期各截取一段连续时间步进行测试）。
- **案例 2：缩尺 Assignment 2 圆形渲染器 $(w, h, \text{num\_circles}, \dots)$（Slide 25）**：
  - 若将图像分辨率减半（如从 $w=8$ 缩至 $w=4$），但保持场景中圆的数量不变，会导致：（1）圆与 Tile 边框的过滤（Filtering）开销相对逐像素着色开销的比例发生畸变；（2）在固定 Tile 尺寸下，落入单个 Tile 内的圆数量发生改变。
  - 工程解法：**渲染全尺寸图像的局部裁剪窗口（Crop）**（例如在 $w=8$ 原图上仅渲染宽度为 4 的裁剪子区域），从而精准维持每像素圆密度、单 Tile 圆数量与阶段开销比例。

### 5.3 性能评估的核心警示（Slide 26）

亲手编写与调优并行程序的经验无可替代，但必须时刻保持警惕：评估和调优并行软件与并行硬件极易陷入误区，一不小心就会得出误导性结论，甚至把代码（乃至十亿美元级的芯片硬件设计）调优到一个脱离真实场景的伪负载上。**一切评估应当始于清晰陈述应用的性能目标，并检验你的评估方案是否与该目标严格一致。**

---

## 六、实用性能诊断策略：高水位线（High Watermarks）与 Roofline 模型（Slides 27–29）

### 6.1 第一铁律与高水位线控制变量法（Slides 27–29）

> **“永远、永远、永远先实现最简单的并行方案，然后立即实测性能，看清当前所处的位置。”**（Slide 27）

拿到初版并行程序的实测数据后，首要任务是判断性能瓶颈究竟属于以下哪一类：**计算受限（Computation）**、**访存带宽或延迟受限（Memory Bandwidth / Latency）**，还是**同步受限（Synchronization）**。

建立**“高水位线（High Watermarks）”**是一种极其高效的控制变量实验法——通过刻意修改代码构造理想上界，评估每一类优化在实践中的最大潜在收益：

| 诊断修改实验 | 观察指标 | 诊断结论与上界含义 |
| :--- | :--- | :--- |
| **1. 增加纯算术指令（Add non-memory math）** | 执行时间是否随算术指令数线性增加？ | 若是，说明程序受**指令发射速率 / 计算能力限制（Instruction-rate / Compute Limited）**。 |
| **2. 将所有数组访问改为 `A[0]`** | 程序加速了多少？ | 确立**优化数据访问局部性 / 消除缓存未命中**所能带来的性能收益上界。 |
| **3. 移除所有原子操作或锁**（保持总工作量近似不变） | 程序加速了多少？ | 确立**降低同步开销与锁争用**所能带来的性能收益上界。 |
| **4. 移除几乎所有算术计算，仅保留相同的数据加载** | 执行时间下降了多少？ | 若耗时几乎没有减少，则高度怀疑存在**访存带宽或内存延迟瓶颈**。 |

> **工程注记（Slide 29 脚注）**：在实际处理器上，计算、访存与同步几乎从未完美重叠，因此整体性能很少 100% 单纯由计算、带宽或同步某一项决定。即便如此，性能对上述四类扰动修改的敏感度依然能够非常准确地指明当前的主导瓶颈。

### 6.2 Roofline 性能建模框架

高水位线思想在体系结构定量建模中对应的标准化工具即 **Roofline 模型**。它将硬件的峰值计算吞吐率 $P_{\text{peak}}$（FLOP/s）与各级存储子系统的持续内存带宽 $B_{\text{peak}}$（Byte/s）绘于双对数坐标系中，以程序的**算术强度（Arithmetic Intensity）** $I = \frac{\text{FLOPs}}{\text{Bytes Transferred}}$ 为横轴，可得可达性能上界：

$$P_{\text{attainable}}(I) = \min\Big(P_{\text{peak}},\; B_{\text{peak}} \cdot I\Big)$$

两条包络线的交点称为硬件的**脊点（Ridge Point）**：
$$I^* = \frac{P_{\text{peak}}}{B_{\text{peak}}}$$

- 当 $I < I^*$ 时，程序处于**访存受限区（Memory-Bound）**，对应高水位线实验 4 中“删去算术耗时几乎不变”的现象，优化重心必须是提高数据复用率（Cache Blocking）或减少冗余内存读写；
- 当 $I > I^*$ 时，程序处于**计算受限区（Compute-Bound）**，对应高水位线实验 1 中“增加算术耗时线性增长”的现象，优化重心应转向 SIMD 向量化、指令级并行（ILP）与减少冗余指令。

---

## 七、测量驱动的系统剖析实战：`paraGraph` 与 Linux 性能工具链（Slides 30–56）

在答疑室中经常出现这样的场景：“我的代码很慢 / 占了很多内存 / 被 SIGKILLED 杀掉了。我实现了优化 X、Y、Z，这些做法好吗？下一步该怎么办？”答案永远是：**视实测数据而定（It depends）**。**测量比直觉更有价值——正确的直觉必须建立在测量之上；作为计算机科学家，我们可以用程序去分析程序。**（Slides 30–31）

### 7.1 示例系统：`paraGraph` 并行图计算框架（Slides 32–35）

本讲后续的剖析案例来自 2016 春季学期的 Assignment 3（`paraGraph`），这是一个基于 OpenMP 的大规模图处理负载，处理数百万至数千万个节点的图，运行于 CMU GHC 机器及 Intel Xeon Phi 协处理器上。系统需要优化三个核心图内核：
- `bfs`：单源广度优先搜索；
- `kbfs`：从 $k$ 个不同起点同时执行 $k$ 次 BFS；
- `pagerank`：网页排名迭代计算。

`paraGraph` 采用在 OpenMP 之上将函数映射到顶点与边的高层编程接口（类似 Ligra 抽象）：
- `vertexMap(U: vertexSubset, F: vertex -> bool) : vertexSubset`
- `edgeMap(G: graph, U: vertexSubset, C: vertex -> bool, F: (vertex, vertex) -> bool) : vertexSubset`

以下为 Slide 35 中 `bfs` 的核心实现代码：

```cpp
int* parents = ... // initialized to -1

bool cond(int v) {
    return parents[v] == -1;
}

bool update(int u, int v) {
    return compare_and_swap(&parents[v], -1, u);
}

void bfs(graph g, int root, int* parents) {
    parents[root] = root; // parent of root vertex is itself
    vertexSubset frontier = {root};
    while (size(frontier) > 0) {
        frontier = edgeMap(graph, frontier, cond, update);
    }
}
```

### 7.2 系统级监控：`top` 与 `/usr/bin/time`（Slides 36–38）

**第一步：排查机器环境干扰与资源利用率（`top`，Slides 36–37）**

当感觉“我的程序今天变慢了”，首先应通过 `top` 检查共享机器上是否运行着其他进程、CPU 空闲率以及系统负载（Load Average）：

```text
top - 14:43:26 up 25 days,  3:46, 50 users,  load average: 0.04, 0.05, 0.01
Tasks: 1326 total,   1 running, 1319 sleeping,   2 stopped,   4 zombie
Cpu(s):  0.0%us,  0.1%sy,  0.0%ni, 99.9%id,  0.0%wa,  0.0%hi,  0.0%si,  0.0%st
Mem:  16220076k total,  7646188k used,  8573888k free,   246280k buffers
Swap:  4194296k total,     3560k used,  4190736k free,  5219176k cached
PID    USER     PR NI  VIRT   RES  SHR S %CPU %MEM   TIME+  COMMAND
2801   nobody   20  0  481m  3860 1192 S  1.0  0.0 63:45.33 gmetad
3306   root     20  0  258m   11m 2128 S  0.7  0.1 161:54.86 lsi_mrdsnmpagen
4920   nobody   20  0  297m   18m 3380 S  0.7  0.1 181:11.80 gmond
49781  -------- 20  0  106m  2144 1456 S  0.3  0.0  0:00.10 bash
58119  bpr      20  0 15976  2220  936 R  0.3  0.0  0:00.30 top
106182 -------- 20  0 24584  2184 1136 S  0.3  0.0  2:27.99 tmux
134225 -------- 20  0  143m  1732  608 S  0.3  0.0  0:02.92 intelremotemond
```

同时，`top` 还能实时观测我们自己程序的 CPU 并行利用率与物理内存占用（运行 `./paraGraph kbfs com-orkut_117m.graph -t 8 -r`）：

```text
top - 15:54:27 up 3 days, 23:58,  6 users,  load average: 3.43, 1.15, 0.43
Tasks: 286 total,   2 running, 284 sleeping,   0 stopped,   0 zombie
%Cpu(s): 99.8 us,  0.2 sy,  0.0 ni,  0.0 id,  0.0 wa,  0.0 hi,  0.0 si,  0.0 st
KiB Mem:  32844548 total, 31305468 used,  1539080 free,   435012 buffers
KiB Swap:  7999484 total,    13176 used,  7986308 free. 27364456 cached Mem
PID   USER PR NI    VIRT    RES   SHR S  %CPU %MEM   TIME+ COMMAND
23457 bpr  20  0 1559584 979704  3420 R 796.4  3.0 0:27.91 paraGraph
1071  root 20  0   75892   6560  5564 S   2.0  0.0 19:58.05 cups-brows+
21506 root 20  0   87680  17300  5460 S   0.7  0.1  1:08.43 cupsd
23408 bpr  20  0   24956   3196  2588 R   0.3  0.0  0:00.18 top
1     root 20  0   36100   4204  2632 S   0.0  0.0  0:01.02 init
```

这里 `paraGraph` 达到了 `796.4%` 的 `%CPU`（8 线程近乎打满 8 个核心），常驻内存 `RES` 约 `979 MB`。

**第二步：非交互式批处理统计（`/usr/bin/time`，Slide 38）**

在作业提交脚本（如 `qsub`）中无需盯守 `top`，可以直接使用 `/usr/bin/time` 二进制程序（注意区别于 shell 内建的 `time` 命令）：

```bash
$ /usr/bin/time ./paraGraph kbfs com-orkut_117m.graph -t 8 -r
33.16user 0.10system 0:05.54elapsed 600%CPU (0avgtext+0avgdata 979708maxresident)k
0inputs+0outputs (0major+5624minor)pagefaults 0swaps
```

单条命令即可获取用户态总 CPU 时间（`33.16s`）、内核态时间（`0.10s`）、挂钟时间（`5.54s`）、平均并行度（`600%CPU`，即平均利用 6 核）、峰值常驻内存（`979708 KiB`）、硬/软缺页中断次数（`0 major + 5624 minor`）以及是否发生磁盘交换（`0 swaps`）。

### 7.3 程序插桩与剖析工具谱系（Slides 39–44）

为了回答“时间究竟花在哪里”，除了手动在可疑代码段前后插入计时语句并打印之外，更规范的方法是使用自动插桩或采样工具。插桩注入时机分为**编译期（Compile-time）**与**运行期（Run-time）**两类，常用工具可分为三大谱系（Slide 41）：

- **性能优化（Program Optimization）**：Gprof、Perf、Intel VTune；
- **程序调试（Program Debugging）**：Valgrind、Sanitizers（ASan/TSan/UBSan）；
- **高级分析（Advanced Analysis）**：Pin（动态二进制插桩）、Contech。

结合 **Amdahl 定律重访（Slide 42）**——时间占比最大的组件（$1-s$）在获得同等局部加速 $p$ 时带来的全局加速最大，优化必须直指热点函数。

**编译期调用图剖析：`gprof`（Slides 43–44）**

使用 `-pg` 编译选项后，编译器会在每个函数入口插入钩子调用，在运行时记录完整调用图（Call Graph）与各函数耗时；运行程序后执行 `gprof <progname>` 即可输出自身耗时（self）与调用树累计耗时（cumulative/total）。

在 8 线程 `pagerank` 运行 `soc-pokec_30m.graph` 上的 `gprof` 输出如下：

```text
$ ./paraGraph pagerank -t 8 -r soc-pokec_30m.graph
$ gprof
  %   cumulative   self              self     total
 time   seconds   seconds    calls  ms/call  ms/call  name
69.35      0.43     0.43        1   430.00   430.00  build_incoming_edges(graph*)
30.65      0.62     0.19       18    10.56    10.56  pagerank(graph*, ...)
 0.00      0.62     0.00  1632803     0.00     0.00  addVertex(VertexSet*, int)
 0.00      0.62     0.00        7     0.00     0.00  newVertexSet(T, int, int)
 0.00      0.62     0.00        7     0.00     0.00  freeVertexSet(VertexSet*)
```

`gprof` 直观暴露出一个意外事实：单次调用的图预处理函数 `build_incoming_edges` 竟然吃掉了 69.35% 的记录时间，而 18 次 `pagerank` 迭代仅占 30.65%。

### 7.4 硬件性能计数器与 `perf` 剖析（Slides 45–51）

现代处理器硬件内置了**性能监控计数器（Hardware Performance Counters / PMU）**，可直接统计缓存未命中、分支预测失败、IPC 等微架构事件。Linux `perf` 工具提供了轻量级访问接口：

- `perf list`：列出当前硬件支持的所有性能事件；
- `perf stat [-e ...]`：统计程序完整运行周期内的事件总数（许多事件成对使用，每个需单独用 `-e` 指定，如 `cycles`/`instructions`、`branches`/`branch-misses`、`cache-references`/`cache-misses`、`stalled-cycles-frontend`/`stalled-cycles-backend`）。注意处理器物理计数器数量有限（通常仅约 4 个），同时监测更多事件时内核必须进行**时间片多路复用（Multiplexing）**并外推估算；
- `perf record`：选定某事件（默认为 `cycles`），每当计数器溢出时硬件触发中断，内核记录此刻的程序计数器（PC）位置；
- `perf report`：交互式浏览 `perf record` 的采样归因报告。

**`perf stat` 默认输出（Slide 47，8 线程 `pagerank` 运行 `soc-pokec_30m.graph`）**：

```text
./paraGraph -t 8 -r pagerank /afs/cs/academic/class/15418-s16/public/asst3_graphs/soc-pokec_30m.graph:
       2366.633970  task-clock (msec)         #    1.758 CPUs utilized
               109  context-switches          #    0.046 K/sec
                 9  cpu-migrations            #    0.004 K/sec
             6,168  page-faults               #    0.003 M/sec
     7,513,900,068  cycles                    #    3.175 GHz                   (83.23%)
     6,327,732,886  stalled-cycles-frontend   #   84.21% frontend cycles idle  (83.42%)
     4,019,403,839  stalled-cycles-backend    #   53.49% backend  cycles idle  (66.86%)
     3,222,030,372  instructions              #    0.43  insns per cycle
                                              #    1.96  stalled cycles per insn (83.43%)
       457,170,532  branches                  #  193.173 M/sec                 (83.30%)
        12,354,902  branch-misses             #    2.70% of all branches       (83.24%)
```

解读关键异常：8 线程配置下平均仅利用了 `1.758 CPUs`，IPC 低至 `0.43`（远低于超标量 CPU 3~4 的理论峰值），前端与后端分别有 84.21% 和 53.49% 的周期处于停顿，末尾的 `(83.23%)` 等百分比正表明硬件计数器处于多路复用采样状态。进一步检查缓存事件（Slide 48）：

```text
       201,493,787  cache-references
        49,347,882  cache-misses              #   24.491 % of all cache refs
```

高达 `24.491%` 的缓存未命中率显然不乐观，但这究竟发生在程序的哪一部分？

**关于 `perf record` 中断滑移（Skid）的微架构警示（Slide 49）**：
由于现代乱序处理器微架构中，**从性能事件实际产生到计数器溢出并送达中断存在延迟**，中断往往难以精准落在引发事件的指令上，而是滑移到其后一条或若干条指令上。因此解读 `perf report` 的指令级采样时，必须具备微架构直觉。

**`perf report` 函数级热点对比（Slides 50–51）**：

基于 `cache-misses` 采样（约 1.82 亿次未命中）：

```text
Samples: 11K of event 'cache-misses', Event count (approx.): 181771931
Overhead  Command    Shared Object  Symbol
  47.18%  paraGraph  paraGraph      [.] edgeMapS<State<float> >
  46.84%  paraGraph  paraGraph      [.] build_incoming_edges
   2.70%  paraGraph  [unknown]      [k] 0xffffffff813b2537
   1.37%  paraGraph  [unknown]      [k] 0xffffffff813b2915
```

基于 `cycles` 采样（约 111 亿周期）：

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

由此可见，超过 25% 的程序总时钟周期和近一半的缓存未命中都消耗在建图函数 `build_incoming_edges` 中（并且建图阶段的串行/访存行为严重拉低并扭曲了整个程序的 `perf stat` 全局均值）；而真正的计算热点位于占 65.93% 周期的 `edgeMapS<State<float>>`。

### 7.5 汇编级深度解剖一：PageRank 中的浮点原子 CAS 自旋循环（Slides 52–53）

在 `perf report` 中点选 `edgeMapS<State<float>>` 展开其带函数内采样占比标注的源码与汇编对照：

```asm
       |       bool update(Vertex s, Vertex d)
       |       {
       |         float add = pcurr[s] / outgoing_size(graph, s);
  2.97 |       divss  %xmm1,%xmm0
  5.22 |       jmp    162
       |       nop
       |160:   mov    %eax,%edx
       |         #pragma omp atomic
       |         pnext[d] += add;
  0.16 |162:   mov    %edx,0x18(%rsp)
  1.28 |       mov    %edx,%eax
  0.01 |       movss  0x18(%rsp),%xmm2
  2.71 |       addss  %xmm0,%xmm2
  4.63 |       movss  %xmm2,0x18(%rsp)
  1.16 |       mov    0x18(%rsp),%r15d
  3.99 |       lock   cmpxchg %r15d,(%rcx)
 25.22 |       cmp    %eax,%edx
       |       jne    160
```

剖析核心发现（Slide 53）：
1. **OpenMP 浮点原子加被降级为 `lock cmpxchg` 循环**：由于 x86 指令集不原生支持原子浮点加法指令，编译器将 `#pragma omp atomic; pnext[d] += add;` 编译为基于 `lock cmpxchg` 的比较并交换（CAS）重试循环，且中间还穿插了经栈槽 `0x18(%rsp)` 在通用寄存器与 XMM 浮点寄存器之间搬运位模式的指令。
2. **单一原子指令吞噬全程序约 16% 的执行时间**：受微架构中断滑移影响，原本由 `lock cmpxchg %r15d,(%rcx)` 造成的停顿周期大量记账在紧随其后的 `cmp %eax,%edx` 上（占该函数 25.22%）。乘以 `edgeMapS` 占总周期的 65.93%，仅这一条原子操作就占去了整个程序运行时间的 $25\% \times 65\% \approx 16.3\%$！

### 7.6 汇编级深度解剖二：kBFS 中的二维指针数组间接寻址（Slides 54–56）

在 `kbfs` 极其缓慢时，同样使用 `perf report` 定位 `cycles` 热点（Slide 54）：

```text
Samples: 48K of event 'cycles', Event count (approx.): 39218498652
Overhead  Command    Shared Object  Symbol
  63.78%  paraGraph  paraGraph      [.] edgeMapS<RadiiUpdate>
  19.33%  paraGraph  paraGraph      [.] edgeMap<RadiiUpdate>
   8.21%  paraGraph  paraGraph      [.] build_incoming_edges
   3.88%  paraGraph  paraGraph      [.] vertexMap<VisitedCopy>
```

83% 以上的时间都花在用户编写的 `edgeMapS<RadiiUpdate>` 与 `edgeMap<RadiiUpdate>` 中。进一步反汇编 `RadiiUpdate::update`（Slide 55）：

```asm
       |       bool update(Vertex src, Vertex dst) {
       |         bool changed = false;
       |         for (int j = 0; j < NUMWORDS; j++) {
       |           if (visited[dst][j] != visited[src][j]) {
  0.11 |       mov    0x0(%r13),%rax
  0.21 |       mov    (%rax,%rdi,1),%rbp
  0.20 |       mov    (%rax,%rcx,8),%rax
 14.88 |       mov    0x0(%rbp),%ebp
  1.15 |       mov    (%rax),%eax
 68.27 |       cmp    %eax,%ebp
  0.02 |       je     108
       |             // word-wide or
       |             __sync_fetch_and_or(&(nextVisited[dst][j]), visited[dst][j] | visited[src][j]);
  1.54 |       mov    0x8(%r13),%rcx
  0.34 |       or     %eax,%ebp
  0.02 |       mov    (%rcx,%rdi,1),%rcx
  0.31 |       lock   or     %ebp,(%rcx)
       |             int oldRadius = radii[dst];
       |             if (radii[dst] != iter) {
  6.45 |       mov    0x18(%r13),%ebp
```

剖析核心发现（Slide 56）：
- 几乎全部周期（`14.88% + 68.27% = 83.15%`）都卡在 `visited[dst][j]` 与 `visited[src][j]` 的加载与比较上（同样由于中断滑移，两次访存的缓存未命中停顿集中归因到了紧随其后的 `cmp %eax,%ebp`）。
- 根因在于数据结构布局：`visited` 被定义为二级指针 `int**`，其中外层索引 `dst` 为 $O(|V|)$ 级（千万级节点，随机访问必然未命中缓存），而内层索引 `j` 仅为 $O(1)$（通常 $\le 4$）。每次访问 `visited[dst][j]` 都必须经历**两次串联的依赖访存（先读行指针数组，再解引用读行内元素）**。
- **优化方案**：将 `visited` 改为定长数组指针或二维连续数组（如 `int*[4]` 或按节点连续存储的 `int (*visited)[4]`），即可直接消除一层指针间接寻址与一次昂贵的随机内存加载操作！

---

## 八、系统化性能诊断清单与工具链接（Slides 57–60）

### 8.1 性能排查标准工作流（Slides 57–58）

当怀疑程序存在性能问题时，按以下层次自顶向下逐级排查：

1. **基础环境与负载确认（工具：`time` / `top`）**
   - 问题是否稳定可复现（Reproducible）？是否具备代表性负载（Workload）？
   - 系统环境是否稳定？工作负载是否跑满 CPU？
   - 若未跑满 CPU：是否有其他用户或后台进程争抢资源？抑或负载严重受限于 I/O？
2. **热点定位与算法核查（工具：`gprof` / `perf`）**
   - CPU 时间是否集中在少数几个函数上？
   - 最耗时的函数是哪些？它们的算法复杂度与理论代价是否合理？
3. **微架构与指令级深挖（工具：`perf` / Intel VTune）**
   - 在已确认负载可复现、机器空闲、CPU 跑满、算法恰当的前提下：
   - 时钟周期是否高度聚集于特定热点函数中的少数指令？
   - 是否真正理解了这些热点汇编指令的硬件代价（如原子 CAS 争用、双重指针解引用、缓存未命中与中断滑移）？

### 8.2 插桩剖析工具与延伸阅读链接（Slides 59–60）

![Slide 59：课程推荐的并行程序插桩、性能剖析与调试工具官方链接汇总](/assets/images/09_p_analysis_s59.png)

- **Gprof**：<https://sourceware.org/binutils/docs/gprof/>
- **Perf**：<https://perf.wiki.kernel.org/index.php/Main_Page>
- **Intel VTune**：<https://software.intel.com/en-us/qualify-for-free-software/student>
- **Valgrind**：<http://valgrind.org/>
- **Google Sanitizers**：<https://github.com/google/sanitizers>
- **Intel Pin（动态二进制插桩）**：<https://software.intel.com/en-us/articles/pin-a-dynamic-binary-instrumentation-tool>
- **Contech**：<http://bprail.github.io/contech/>
- **延伸阅读 — Performance Anti-patterns（ACM Queue）**：<http://queue.acm.org/detail.cfm?id=1117403>
