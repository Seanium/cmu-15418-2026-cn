如果说 Lecture 06 建立了“分解 → 分配 → 编排 → 映射”的并行工程骨架，那么本讲（Lecture 07）则直击多核并行系统最核心的运行时矛盾：**如何以尽可能低的同步与通信成本，将动态、不规则的计算工作填满全部处理器核心**。本精学版将从系统光谱定位出发，完整推导最优任务粒度解析解、拆解 Chase-Lev 无锁双端队列的缓存与内存序机制，并给出随机工作窃取（Randomized Work-Stealing）期望执行时间上界 $\mathbb{E}[T_P] = T_1 / P + O(T_\infty)$ 的严格证明。

## 系统栈定位与调度策略全景谱系

在现代多核 CPU 与共享内存多处理器系统中，任务调度器（Task Scheduler）处于应用程序并行抽象（OpenMP / Cilk / TBB / Tokio / Ray）与硬件执行上下文（物理核 / SMT 超线程、L1/L2 私有缓存、核间互连总线）的交界处。性能瓶颈集中在三个相互拉扯的物理量：

1. **核心空转时间（Load Imbalance）**：任意核提前空闲都会拉低有效并行度，受 Amdahl 定律惩罚。
2. **同步争用开销（Synchronization Overhead）**：共享调度元数据（锁、原子计数器、队列头尾指针）引发的核间缓存行失效（Cache Line Ping-Pong）与串行临界区排队。
3. **跨核通信与局部性损失（Communication & Locality Loss）**：任务在创建核与执行核之间迁移时，冷缓存未命中（Cold Miss）与数据跨核拉取造成的内存停顿。

静态与动态分配并非二选一，而是依据**对工作负载先验知识的多寡**与**硬件同步代价**构成的连续设计光谱：

| 调度策略 | 先验知识需求 | 同步与通信频次 | 缓存局部性 | 典型负载与工业实现 |
| :--- | :--- | :--- | :--- | :--- |
| **静态分配（Static）** | 任务数量与耗时完全可预测（或统计期望一致） | 几乎为零（仅初始化索引计算） | 极高（数据与核固定绑定） | 稠密矩阵乘法（GEMM）、规则 2D Stencil 网格、`#pragma omp parallel for schedule(static)` |
| **半静态分配（Semi-Static）** | 负载随时间缓慢漂移，近期历史可预测近期未来 | 低（周期性 Profiling + 重划分） | 高（重划分间隔内稳定） | 自适应网格（AMR）、N-body / 分子动力学粒子模拟、图计算定期重分区 |
| **集中式动态队列（Centralized Dynamic）** | 任务耗时不可预测，但单任务耗时远大于队列锁延迟 | 每次取任务均全局竞争同一临界区 | 较差（任务随机落入任意核） | 粗粒度异构任务池、`schedule(dynamic, chunk)`、少量核心的简单作业分发 |
| **长任务优先 / 递减分块（LPT / GSS）** | 已知任务相对耗时排序或总迭代数 $N$ | 随块数减少而显著低于细粒度动态队列 | 中等 | 渲染帧切片排序、`schedule(guided)` |
| **分布式工作窃取（Distributed Work-Stealing）** | 无需先验耗时，支持递归动态生成新任务 | 仅在空闲窃取时跨核同步；常规本地操作近零争用 | 极高（Owner LIFO 复用 L1D 热缓存） | Cilk Plus、Intel TBB、OpenMP Tasks、Go Goroutine 调度器、Rust Rayon / Tokio |

![图 1（Slide 7）：任务代价不等但预先可知时的静态分配——四个处理器 P1 至 P4 各自静态分配了长度不等的 4 个任务（深蓝色竖条），通过合理组合使各处理器总执行时间（浅蓝色背景块）基本齐平](/assets/images/07_progperf1_s07.png)

## 负载不均量化与最优任务粒度（Chunk Size）数学推导

### 负载不均的 Amdahl 放大效应

设有 $P$ 个同构处理器，理想负载均衡下每个处理器承担的工作量为 $W/P$（理想并行时间 $T_{\text{ideal}} = W/P$）。若其中某一个处理器（例如 Slide 4 中的 `P4`）比其他 $P-1$ 个处理器多承担了相对比例 $\delta$ 的工作，而其余 $P-1$ 个处理器各自承担 $w$，则：
- 总工作量 $W = (P - 1) w + (1 + \delta) w = (P + \delta) w$；
- 并行完成时间由最慢处理器决定：$T_P = (1 + \delta) w$；
- 实际加速比与并行效率为：

$$S(P) = \frac{W}{T_P} = \frac{P + \delta}{1 + \delta}, \qquad E(P) = \frac{S(P)}{P} = \frac{1 + \delta/P}{1 + \delta}$$

代入 Slide 4 的数值（$P = 4, \delta = 0.20$）：
- 拖尾串行部分占整个程序总工作量的比例为 $\frac{\delta w}{(P+\delta)w} = \frac{0.2}{4.2} \approx 4.76\% \approx 5\%$；
- 拖尾时间占并行运行时间的比例为 $\frac{\delta w}{(1+\delta)w} = \frac{0.2}{1.2} \approx 16.7\%$（相对其余核耗时多出 $20\%$）；
- 并行效率已从 $100\%$ 骤降至 $E(4) = \frac{1.05}{1.20} = 87.5\%$！当 $P$ 增大到 $64$ 时，若存在单个核心多出 $20\%$ 负载，效率将直逼 $\frac{1}{1.2} = 83.3\%$，损失超过 $10$ 个完整物理核的算力。

### 最优任务块大小 $B^*$ 推导：最小化 $T_{\text{imbalance}} + T_{\text{sync}}$

考虑 Slide 11–12 的集中式动态任务分发模型（如共享原子计数器或互斥锁保护的任务队列）：
- 总元素（微任务）数为 $N$，单个元素的平均计算耗时为 $t_w$，因此总串行计算量 $W = N t_w$；
- 系统有 $P$ 个处理器核心；
- 每次领取的任务块大小（Chunk Size / `GRANULARITY`）为 $B$（$1 \le B \le N/P$），因此总任务块数为 $M = \frac{N}{B}$；
- 单次通过集中式队列（临界区加锁/解锁或硬件 `LOCK XADD` 跨核缓存行传输）所产生的全局串行同步延迟记为 $t_s$。

现在分别量化两项相互冲突的额外开销：

**1. 同步开销项 $T_{\text{sync}}(B)$**

由于所有 $M = N/B$ 次任务领取必须**严格串行**通过同一个共享计数器或共享队列锁，这 $M$ 次临界区访问在时间轴上不可重叠，构成了全局串行化时间下界：

$$T_{\text{sync}}(B) = M \cdot t_s = \frac{N}{B} t_s$$

**2. 尾部负载不均衡开销项 $T_{\text{imbalance}}(B)$**

在动态调度的最后阶段，当所有任务块已被领完、但最后一个大小为 $B$ 的任务块仍在某处理器上执行时，其余 $P-1$ 个处理器可能已经空闲。
- 在**最坏情形**下，一个处理器刚刚领走最后一块，其余 $P-1$ 个处理器恰好同时完成先前任务，此时尾部最大空转时间为：
  $$T_{\text{imbalance}}^{\text{worst}}(B) = \frac{P-1}{P} B t_w \approx B t_w$$
- 在**均匀随机到达的期望情形**下，最后一块落入时间窗口的均值偏移约为半个块长：
  $$T_{\text{imbalance}}^{\text{avg}}(B) \approx \frac{1}{2} B t_w$$

统一引入尾延迟系数 $\alpha \in \left[\frac{1}{2}, 1\right]$（最坏情况分析取 $\alpha = 1$，平均情况取 $\alpha = \frac{1}{2}$），并行程序超出理想值 $W/P$ 的**总额外时间开销**可写为：

$$T_{\text{overhead}}(B) = T_{\text{imbalance}}(B) + T_{\text{sync}}(B) = \alpha B t_w + \frac{N}{B} t_s$$

对块大小 $B$ 求一阶导数并令其为零（二阶导数 $\frac{d^2 T_{\text{overhead}}}{dB^2} = \frac{2N t_s}{B^3} > 0$，保证全局唯一极小值）：

$$\frac{d T_{\text{overhead}}}{d B} = \alpha t_w - \frac{N t_s}{B^2} = 0 \implies B^* = \sqrt{\frac{N t_s}{\alpha t_w}}$$

将 $B^*$ 代回总开销表达式（亦可直接由均值不等式 $a + b \ge 2\sqrt{ab}$ 验证），得到**最小可能额外开销**：

$$T_{\text{overhead}}(B^*) = 2\sqrt{\alpha N t_w t_s}$$

将其与理想并行时间 $T_{\text{ideal}} = \frac{N t_w}{P}$ 作比，得到**最优块大小下的相对开销比（Overhead Fraction）**：

$$\rho^* = \frac{T_{\text{overhead}}(B^*)}{T_{\text{ideal}}} = \frac{2\sqrt{\alpha N t_w t_s}}{N t_w / P} = 2 P \sqrt{\frac{\alpha t_s}{N t_w}}$$

这一公式深刻揭示了两个硬件级工程结论：
1. **最优粒度与 $\sqrt{t_s / t_w}$ 成正比**：当核心间原子操作延迟 $t_s$ 增大（如跨 NUMA Socket 访存导致 MESI 缓存行迁移延迟飙升）或单任务计算量 $t_w$ 缩小时，必须按平方根规律放大任务块 $B^*$。
2. **集中式队列的可扩展性天花板**：即便已经精确调优至最优块大小 $B^*$，相对开销 $\rho^*$ 依然**随核心数 $P$ 线性恶化**！当核心数持续扩张时，固定块大小的集中式队列必然失效。

<div class="callout" markdown="1">
<strong>工程判据：集中式队列的吞吐饱和临界点（Saturation Threshold）</strong>

除了上述全局串行延迟分析，集中式队列还存在一个极易触发的<strong>吞吐崩溃阈值</strong>：每个处理器完成一个大小为 $B$ 的任务块耗时 $B t_w$，因此 $P$ 个处理器向队列发起请求的聚合到达率为 $\lambda = \frac{P}{B t_w}$；而共享队列（或原子变量所在缓存行）的最大服务速率为 $\mu = \frac{1}{t_s}$。

一旦满足：
$$P \cdot t_s > B \cdot t_w \iff B < \frac{P \cdot t_s}{t_w}$$
请求到达率超过队列服务率（$\lambda > \mu$），队列立刻发生<strong>排队雪崩</strong>——处理器花费在自旋等锁上的时间超过实际计算时间，增加核心数反而会导致总性能不升反降（Negative Scaling）！这正是为何在大核数机器上必须引入<strong>递减分块（Guided Self-Scheduling）</strong>或<strong>分布式工作窃取</strong>。
</div>

### 长任务优先（LPT）与 Graham 列表调度界

当任务耗时高度不均（如 Slide 14 中第 16 个任务为超长“长杆”）时，仅仅调优均匀块大小仍不足以消除尾部空转。

![图 2（Slide 14）：16 个待调度任务的执行时间分布——前 15 个任务耗时较短，第 16 个任务（最右侧）耗时极长；若共享工作队列按从左到右顺序分发将引发严重尾部不均](/assets/images/07_progperf1_s14.png)

由 Ronald Graham 在调度理论中的经典定理：
- **任意顺序的贪心列表调度（List Scheduling，即普通 FIFO 共享动态队列）**：设最优静态调度耗时为 $T_{\text{opt}}$，则最坏完工时间满足：
  $$T_{\text{LS}} \le \left(2 - \frac{1}{P}\right) T_{\text{opt}}$$
  Slide 14–15 正是逼近该最坏上界的构造——把最长任务放在队列最末尾。
- **长任务优先调度（LPT, Longest Processing Time First，即 Slide 16 策略）**：若预先按任务耗时从大到小排序后再动态分发，则最坏近似比严格收紧至：
  $$T_{\text{LPT}} \le \left(\frac{4}{3} - \frac{1}{3P}\right) T_{\text{opt}}$$
- **递减块调度（Guided Self-Scheduling, OpenMP `schedule(guided)`）**：在未知单次迭代耗时但知晓剩余总迭代数 $R$ 时，每次分发的块大小按 $B_k = \max\left(B_{\min}, \lceil R / (c P) \rceil\right)$（通常 $c=2$）指数递减——前期用大块大幅削减同步次数，后期用小块填平尾部锯齿。

## Fork-Join DAG 模型与延续窃取的内存界

针对快速排序等递归分治算法（Slides 24–29），任务是在运行期间动态生成的，构成一个**串并联有向无环图（Fork-Join DAG）**。

![图 3（Slide 24）：分治算法快速排序代码与递归任务依赖树——partition 完成后左右两个子区间的递归排序彼此独立，构成二叉树状的任务依赖图](/assets/images/07_progperf1_s24.png)

![图 4（Slide 28）：Cilk Plus 并行快速排序实现及其 Fork-Join 有向无环图（DAG）——当子区间规模小于 PARALLEL_CUTOFF 时直接退化为串行 std::sort 以避免 spawn 开销大于并行收益](/assets/images/07_progperf1_s28.png)

### Work ($T_1$)、Span ($T_\infty$) 与并行松弛度

对任意 Fork-Join 计算 DAG，定义三个根本性能不变量：
1. **总工作量（Work, $T_1$）**：DAG 中所有节点计算耗时之和，即单处理器串行执行时间。由此给出**工作量下界**：$T_P \ge T_1 / P$。
2. **关键路径长度（Span / Depth, $T_\infty$）**：从起点到终点的最长有向依赖路径耗时，即拥有无限多处理器时的最短执行时间。由此给出**关键路径下界**：$T_P \ge T_\infty$。
3. **平均并行度（Parallelism）与并行松弛度（Parallel Slack）**：
   $$\text{Parallelism} = \frac{T_1}{T_\infty}, \qquad \text{Parallel Slack} = \frac{T_1 / T_\infty}{P}$$
   Slide 29 强调工程中通常希望 Parallel Slack $\approx 8$（即 $T_1 / T_\infty \ge 8P$），因为稍后证明的 Work-Stealing 时间界表明，只有当 $T_1 / P \gg T_\infty$ 时，调度开销项 $O(T_\infty)$ 才会相对计算项 $T_1 / P$ 退居次要地位，系统才能逼近线性加速比。

### 延续窃取（Continuation Stealing）vs 子任务窃取（Child Stealing）

面对 `cilk_spawn foo(); bar(); cilk_sync;`，运行时在执行序上有两种截然不同的实现哲学：

```text
代码：for (int i = 0; i < N; i++) cilk_spawn foo(i); cilk_sync;

[策略 A：子任务窃取 (Child Stealing / Help-First) — 广度优先 BFS]
Thread 0 执行循环本身，一口气派生全部 N 个子任务塞入队列：
  Thread 0 Deque: [ foo(0) | foo(1) | foo(2) | ... | foo(N-1) ]  <-- 空间爆炸 O(N)！
  若 N = 10^7，仅任务描述符队列就瞬间耗尽数百 MB 内存并彻底击穿 L3 缓存。

[策略 B：延续窃取 (Continuation Stealing / Work-First) — 深度优先 DFS]
Thread 0 立即执行 foo(0)，仅向队列压入 1 个“剩余循环延续”：
  Thread 0 正在执行: foo(0)
  Thread 0 Deque:   [ cont(i=1..N-1) ]                           <-- 队列深度恒为 O(1)！

  若此时 Thread 1 空闲并窃取 cont(i=1..N-1)：
  Thread 0 正在执行: foo(0)      | Thread 1 正在执行: foo(1)
  Thread 0 Deque:   [ 空 ]       | Thread 1 Deque:   [ cont(i=2..N-1) ]
```

**核心定理（Busy-Leaves 空间上界定理）**：
设程序在单线程串行深度优先执行时所需的最大调用栈空间为 $S_1$。在拥有 $P$ 个工作线程的**延续窃取（Continuation Stealing）**运行时中，任意时刻整个系统占用的总栈空间 $S_P$ 严格满足：

$$S_P \le P \cdot S_1$$

**直观证明**：
在延续窃取下，每个空闲线程在窃取一个延续（父栈帧）时，本质上是沿着串行 DFS 执行树开启了一根正在向叶子节点推进的活跃分支；而在该线程尚未遇到 `cilk_sync` 或返回前，它在本地始终按与串行完全一致的深度优先顺序执行子调用，因此**任意单个活跃执行分支的调用链深度绝不会超过串行执行的最大树深 $S_1$**。系统中有且仅有 $P$ 个工作线程，故任意时刻处于活跃挂起/执行状态的调用链（包括挂在各线程 Deque 上尚未被窃取的父帧）至多由 $P$ 条深度不超过 $S_1$ 的根到叶路径覆盖，总活跃栈帧空间严格受限于 $P \cdot S_1$！相反，子任务窃取在广度优先展开时可以同时产生活跃度达 $\Theta(N)$ 的悬空任务，完全无法给出与 $S_1$ 挂钩的空间界。

### 为何线性 `for` 循环在延续窃取下会严重拖垮并行度？

对照 Slide 46 的两段等价代码：
- **线性派生**：`for (int i=0; i<N; i++) cilk_spawn foo(i);`
  - 每次循环必须先由某个线程执行迭代头、递增 `i`、再暴露下一次迭代的延续，这在 DAG 上形成了一条长度为 $N$ 的**串行派生链**！
  - 因此其关键路径长度退化为 $T_\infty = \Theta(N \cdot t_{\text{spawn}})$，并行度上限仅为 $\Theta(1)$（取决于单次 `foo` 与 `spawn` 的比值）。在 64 核机器上，大量核心将长时间饿死在等待单个延续被逐次剥离的串行链上。
- **二分分治派生（`recursive_for`）**：
  - 每次将区间 `[start, end)` 一分为二并派生左半区，当前线程继续迭代右半区（注：Slide 46 原文 `int mid = (end - start) / 2;` 存在未加基址 `start` 的笔误，正确实现应为 `int mid = start + (end - start) / 2;`）。
  - 任务生成 DAG 变为一棵高度为 $\lceil \log_2(N / G) \rceil$ 的满二叉树（$G$ 为 `GRANULARITY`），关键路径被指数级压缩至 $T_\infty = \Theta(\log N + G \cdot t_{\text{foo}})$，仅需 $\log_2 P$ 轮窃取即可瞬间填满全部 $P$ 个核心！

## Work-Stealing 双端队列机制与 Chase-Lev 无锁实现

分布式工作窃取的精髓不仅在于“每核一队列”，更在于**双端队列（Deque）两端不对称操作带来的缓存局部性、通信摊销与无锁硬件隔离的三重红利**：

| 维度 | Owner 端（Bottom / Tail，LIFO 压栈弹栈） | Thief 端（Top / Head，FIFO 队头窃取） |
| :--- | :--- | :--- |
| **操作语义** | `push_bottom()` / `pop_bottom()` | `steal_top()` |
| **数据与指令局部性** | **最大化 L1D 缓存命中**：刚刚压入的 continuation 栈帧与相邻子数组刚被当前核心写过，处于 L1/L2 Cache 的 Modified/Exclusive 热态 | 窃取较早压入的顶层延续，该部分数据大概率尚未被 Owner 深入访问，减少跨核缓存行乒乓 |
| **子问题粒度** | 总是处理调用树最深层的**最小子树**，本地执行几乎无额外调度开销 | 总是窃取调用树最浅层的**最大子树**，单次昂贵的跨核窃取（总线/目录一致性事务）被后续大量本地递归计算充分摊销 |
| **同步竞争隔离** | 当队列元素数 $> 1$ 时，仅读写本地 `bottom`，**完全不需要 `LOCK CMPXCHG` 原子指令** | 仅多个 Thief 之间竞争 `top`（通过一次 CAS 决出胜负），与 Owner 所在的 `bottom` 处于不同缓存行 |

### Chase-Lev 无锁双端队列（Lock-Free Work-Stealing Deque）架构图解

工业界（Cilk、TBB、Rayon、Go runtime）广泛采用 **Chase & Lev (SPAA 2005)** 提出的环形数组无锁双端队列，其硬件内存布局与并发通路如下：

```text
================================================================================
              Chase-Lev 无锁双端队列 (Lock-Free Deque) 硬件内存布局
================================================================================

  [Cache Line 0: 64 Bytes, 独立对齐避免 False Sharing]
  +--------------------------------------------------------------------------+
  |  alignas(64) std::atomic<int64_t> top;   // 仅单调递增，由 Thief CAS 更新  |
  +--------------------------------------------------------------------------+
                                      |
                                      | (仅当 top == bottom-1 剩 1 元素时
                                      |  Owner 与 Thief 在此发生唯一 CAS 竞争)
                                      v
  [环形任务数组 buffer (容量 C = 2^k，下标按 idx & (C - 1) 取模)]
  +-------+-------+-----------------+-----------------+-----------------+------+
  |  ...  |  空   |  cont: 101-200  |  cont: 51-100   |  cont: 26-50    |  空  |
  +-------+-------+-----------------+-----------------+-----------------+------+
                     ^                                                   ^
                     |                                                   |
                top (Head)                                         bottom (Tail)
          [Thief FIFO 窃取端]                                  [Owner LIFO 操作端]
          1. 原子读 top (acquire)                              1. 写 buffer[b % C]
          2. 内存屏障 / 读 bottom (acquire)                     2. release 递增 bottom
          3. 若 t < b: 读 task = buffer[t % C]                 --- pop_bottom ---
          4. CAS(top, t -> t+1) 抢占所有权                      1. b = bottom - 1; 写 bottom
                                                               2. >>> seq_cst 全屏障 (MFENCE) <<<
                                                               3. 读 top; 若 t < b 直接成功(零CAS!)
                                                               4. 若 t == b 用 CAS(top, t->t+1) 决胜
                                                                         |
  [Cache Line 1: 64 Bytes, 独立对齐避免 False Sharing]                    |
  +--------------------------------------------------------------------------+
  |  alignas(64) std::atomic<int64_t> bottom; // 仅由 Owner 线程写入          |
  +--------------------------------------------------------------------------+
```

### 核心无锁操作伪代码（C++11 内存序标注）

下面给出精炼且符合 C++11 内存模型（Le et al., PPoPP 2013 修正版）的 Chase-Lev 核心代码，直观展示为何**常规路径零 CAS、临界路径仅单次 CAS**：

```cpp
struct ChaseLevDeque {
    alignas(64) std::atomic<int64_t> top{0};     // Thief 竞争端，独占缓存行
    alignas(64) std::atomic<int64_t> bottom{0};  // Owner 独占写端，独占缓存行
    Task* buffer[CAPACITY];                      // CAPACITY 为 2 的幂

    // 仅由 Owner 调用：完全无锁、无 CAS、无全屏障！
    void push_bottom(Task* task) {
        int64_t b = bottom.load(std::memory_order_relaxed);
        int64_t t = top.load(std::memory_order_acquire);
        // (完整实现中若 b - t >= CAPACITY 则触发倍增扩容)
        buffer[b & (CAPACITY - 1)] = task;
        // release 保证 task 数据写入对后续看到新 bottom 的 Thief 可见
        bottom.store(b + 1, std::memory_order_release);
    }

    // 仅由 Owner 调用：绝大多数情况零 CAS！
    Task* pop_bottom() {
        int64_t b = bottom.load(std::memory_order_relaxed) - 1;
        bottom.store(b, std::memory_order_relaxed);
        // 关键 StoreLoad 全屏障 (x86 上为 MFENCE / LOCK 操作)：
        // 禁止将下方的 top.load 重排到上方 bottom.store 之前！
        std::atomic_thread_fence(std::memory_order_seq_cst);
        int64_t t = top.load(std::memory_order_relaxed);

        if (t <= b) {
            Task* task = buffer[b & (CAPACITY - 1)];
            if (t == b) {
                // 队列仅剩最后 1 个元素：与可能并发的 Thief 竞争 top 的 CAS
                if (!top.compare_exchange_strong(
                        t, t + 1, std::memory_order_seq_cst, std::memory_order_relaxed)) {
                    task = nullptr; // 被 Thief 抢先偷走
                }
                bottom.store(b + 1, std::memory_order_relaxed); // 恢复为空队列 (top == bottom)
            }
            return task;
        } else {
            // 队列原本已空 (t > b)，恢复 bottom
            bottom.store(b + 1, std::memory_order_relaxed);
            return nullptr;
        }
    }

    // 由任意空闲 Thief 并发调用
    Task* steal_top() {
        int64_t t = top.load(std::memory_order_acquire);
        // 保证先读 top 再读 bottom，防止读到旧 top 配新 bottom 的虚假非空
        std::atomic_thread_fence(std::memory_order_seq_cst);
        int64_t b = bottom.load(std::memory_order_acquire);

        if (t < b) {
            Task* task = buffer[t & (CAPACITY - 1)];
            if (!top.compare_exchange_strong(
                    t, t + 1, std::memory_order_seq_cst, std::memory_order_relaxed)) {
                return ABORT_RETRY; // CAS 失败（与其他 Thief 或 Owner 冲突）
            }
            return task;
        }
        return nullptr; // 队列为空
    }
};
```

<div class="callout" markdown="1">
<strong>硬件微架构警示：<code>pop_bottom()</code> 中的 <code>seq_cst</code> 全屏障与缓存行隔离</strong>

1. <strong>为何必须把 <code>top</code> 和 <code>bottom</code> 放进不同的 64B 缓存行（<code>alignas(64)</code>）？</strong>如果二者同处一个 64 字节缓存行，任何空闲 Thief 对 <code>top</code> 的读取或 CAS 都会使 Owner 本地缓存行从 <code>Modified</code> 降级为 <code>Shared/Invalid</code>，导致 Owner 每次本地 <code>push_bottom</code> 都遭遇 False Sharing 写缺失，摧毁工作窃取的本地化优势！
2. <strong>为何 <code>pop_bottom()</code> 中非得有一道昂贵的 <code>seq_cst</code>（StoreLoad）屏障？</strong>在 x86 TSO 架构上，写操作先进入私有 Store Buffer，后续对不同地址的读操作允许越过 Store Buffer 提前执行。若省略该屏障，当队列仅剩 1 个元素时，Owner 可能先读到旧 <code>top</code>（以为队列不止 1 项而不做 CAS），同时 Thief 读到旧 <code>bottom</code> 并成功 CAS 偷走该任务，造成灾难性的<strong>双重执行（Double Execution）</strong>！（详见文末自测题 3 的逐周期重排证明。）
</div>

## 随机工作窃取期望时间界证明：$T_P = T_1 / P + O(T_\infty)$

为什么空闲线程**完全随机地挑选受害者**（不维护任何全局负载表），竟然就能达到接近理论最优的加速比？下面基于 **Blumofe & Leiserson (JACM 1999)** 与 **Arora, Blumofe & Plaxton (SPAA 1998)** 的经典势能分析法，分步证明随机工作窃取的期望执行时间上界：

$$\mathbb{E}[T_P] = \frac{T_1}{P} + O(T_\infty)$$

### 第一步：将全局处理器周期分解为“工作步”与“窃取步”

假设所有 $P$ 个处理器在离散时钟周期内同步演进，且每个 DAG 节点执行耗时为 1 个单位步（任意耗时节点可等价拆分为单位步链）。在每一个时间步中，每个处理器要么：
- 正在执行 DAG 中的一个就绪计算节点（称为一次**工作步，Work Step**）；
- 正在本地队列为空时随机挑选另一个处理器执行一次窃取尝试（无论成功或失败，均计为一次**窃取尝试步，Steal Attempt**）。

记整个程序执行完毕耗时为 $T_P$，所有处理器累计发生的窃取尝试总次数为 $S$。由于 DAG 中全部计算节点恰好被执行一次，所有处理器累计的工作步数精确等于 $T_1$。按“总处理器周期 = 工作步总数 + 窃取尝试总数”计账：

$$P \cdot T_P = T_1 + S \implies T_P = \frac{T_1}{P} + \frac{S}{P}$$

因此，证明 $\mathbb{E}[T_P] = \frac{T_1}{P} + O(T_\infty)$ 的核心完全等价于证明：**整个执行过程中，所有核心累计发生的期望窃取尝试总数满足 $\mathbb{E}[S] = O(P \cdot T_\infty)$**！

### 第二步：结构不变量——双端队列顶部的关键路径单调性

为每个 DAG 节点 $u$ 定义其**深度（Depth）** $d(u)$：起点深度 $d(r) = 0$，每经过一条有向边 $(u, v)$，令 $d(v) = \max_{(u,v)\in E} (d(u) + 1)$。显然所有节点满足 $0 \le d(u) \le T_\infty$。

在“延续窃取 + Owner 底部 LIFO + Thief 顶部 FIFO”的执行不变量下，可以归纳验证每个线程 $q$ 的双端队列具有严格的**深度单调性（Enabling-Tree Structural Property）**：
- 若线程 $q$ 当前正在执行的节点为 $u_{\text{exec}}$，其双端队列中从顶部（Top）到底部（Bottom）依次存放的就绪节点为 $v_1, v_2, \dots, v_k$，则它们的深度满足严格递增关系：
  $$d(v_1) < d(v_2) < \dots < d(v_k) \le d(u_{\text{exec}})$$
- 换言之，**队列中最浅（剩余关键路径潜力最大）的节点 $v_1$ 永远暴露在双端队列的最顶端（Top）**，一被窃取即刻推进！

### 第三步：构造指数势能函数 $\Phi$ 与轮次衰减引理

定义每个节点 $u$ 的权重（Potential Weight）为：

$$w(u) = 3^{2(T_\infty - d(u))}$$

直觉上，节点越浅（$d(u)$ 越小），它距离终点剩余的潜在关键路径越长，赋予它的指数权重就越大。

在任意时刻，将系统中所有尚未完成且已处于**就绪或正在执行状态**的节点集合记为 $R$（包括各处理器正在执行的节点 $A$，以及停留在各双端队列中的节点 $D$），定义全局势能函数：

$$\Phi = \sum_{u \in A} w(u) + \sum_{v \in D} w(v) = \Phi_A + \Phi_D$$

- **初始时刻**：仅有根节点 $r$（$d(r) = 0$）处于执行状态，故初始势能为：
  $$\Phi_{\text{init}} = w(r) = 3^{2 T_\infty}$$
- **终止时刻**：所有节点执行完毕，$R = \emptyset$，故 $\Phi_{\text{final}} = 0$。
- **势能单调不增性**：当任意一个正在执行的节点 $u \in A$ 完成一步计算时，它最多激活 2 个后继子节点（Fork 节点产生 child 与 continuation，深度均为 $d(u)+1$），其势能变化为：
  $$\Delta \Phi = 2 \cdot 3^{2(T_\infty - d(u) - 1)} - 3^{2(T_\infty - d(u))} = \left(\frac{2}{9} - 1\right) w(u) = -\frac{7}{9} w(u) < 0$$
  因此每执行一步计算，系统势能**严格按常数比例缩减**，绝不会上升！

### 第四步：证明每经过 $P$ 次窃取尝试，全局势能期望按常数因子衰减

现在将所有窃取尝试按时间先后划分为连续的**轮次（Rounds）**，每一轮包含恰好 $P$ 次窃取尝试（实际严谨证明取 $c \cdot P$ 次，如 $3P$ 次，下面以 $P$ 次说明核心概率机制）：

- **情形 1：$\Phi_A \ge \frac{1}{4}\Phi$（主要势能集中在正在执行的节点上）**
  - 仅需推进 1 个时钟步，所有正在执行的节点 $u \in A$ 都会完成当前步，根据上一步的不等式，势能立刻至少减少 $\frac{7}{9}\Phi_A \ge \frac{7}{36}\Phi$。
- **情形 2：$\Phi_D > \frac{3}{4}\Phi$（主要势能滞留在各个双端队列中）**
  - 由第二步的深度严格单调性（$d(v_1) < d(v_2) < \dots < d(v_k)$），对于任意非空队列 $q$，队列内部所有非顶部节点的权重之和相对于顶部节点 $v_1$ 是一个公比不超过 $\frac{1}{9}$ 的等比级数：
    $$\sum_{j=2}^{k} w(v_j) \le w(v_1) \sum_{j=1}^{\infty} \frac{1}{9^j} = \frac{1}{8} w(v_1)$$
  - 这意味着，**仅所有队列的顶部节点（Top Elements）就占据了全部队列势能 $\Phi_D$ 的至少 $\frac{8}{9}$**！
  - 在一轮共 $P$ 次独立的随机窃取尝试中，对于任意一个非空队列 $q$，它的顶部节点 $v_1$ **至少被某次随机尝试选中**的概率为：
    $$\Pr[\text{队列 } q \text{ 被选中}] = 1 - \left(1 - \frac{1}{P}\right)^P \ge 1 - \frac{1}{e} \approx 63.2\%$$
  - 一旦队列 $q$ 的顶部节点 $v_1$ 被窃取，它立刻移出队列并在下一拍被执行消耗（损失 $\frac{7}{9} w(v_1)$ 势能）。对所有非空队列求和取期望，在每一轮 $O(P)$ 次窃取尝试后，势能的期望缩减量至少为当前势能的一个常数比例 $\beta \in (0, 1)$：
    $$\mathbb{E}[\Phi_{k+1} \mid \Phi_k] \le (1 - \beta) \Phi_k$$

### 第五步：汇总轮数，得出最终定理

由于初始势能 $\Phi_0 = 3^{2 T_\infty}$，且只要尚未完工，最小非零节点势能至少为 $3^0 = 1$。经过 $R$ 个轮次（每轮 $O(P)$ 次窃取尝试）后，由迭代期望与 Markov 不等式：

$$\mathbb{E}[\Phi_R] \le (1 - \beta)^R \cdot 3^{2 T_\infty}$$

只要轮数 $R = \Theta(T_\infty)$（取足够大常数使 $(1-\beta)^R \cdot 3^{2 T_\infty} < 1/2$），系统即以高概率（乃至指数衰减的尾概率）将势能降为 $0$ 而完成全部计算！因此总期望轮数 $\mathbb{E}[R] = O(T_\infty)$，对应总期望窃取尝试次数为：

$$\mathbb{E}[S] = O(P \cdot T_\infty)$$

代回第一步的全局计账等式 $T_P = \frac{T_1}{P} + \frac{S}{P}$，最终证毕：

$$\mathbb{E}[T_P] = \frac{T_1}{P} + O(T_\infty)$$

<div class="callout" markdown="1">
<strong>证明背后的系统级洞察</strong>

1. <strong>通信量同时获得理论上界</strong>：只有当发生窃取尝试时才涉及跨核缓存行读取或互连网络消息。上述证明直接附带了一个同样惊人的推论——随机工作窃取的总跨核通信次数期望不超过 $O(P \cdot T_\infty)$，完全独立于总计算量 $T_1$！
2. <strong>为何顶部窃取（FIFO）不可或缺</strong>？注意第四步的关键几何级数不等式 $\sum_{j \ge 2} w(v_j) \le \frac{1}{8} w(v_1)$——它完全依赖“队列顶部恰好存放深度最浅节点 $v_1$”这一性质。若改为随机窃取队列中间或底部元素，最浅的关键路径节点将被埋在队底无人问津，指数势能衰减引理瞬间瓦解，$O(T_\infty)$ 上界不复存在。
3. <strong>并行松弛度的数学解释</strong>：由 $\mathbb{E}[T_P] = \frac{T_1}{P} + c \cdot T_\infty = \frac{T_1}{P}\left(1 + \frac{c}{\text{Slack}}\right)$，只要 $\text{Slack} = \frac{T_1 / T_\infty}{P}$ 足够大（如工程经验值 $\ge 8$），线性加速比几乎成为数学必然。
</div>

## 深度推导与实战自测

{% details 自测题 1：集中式动态队列最优块大小 $B^*$ 与吞吐饱和临界点计算 %}
**题目**：某并行程序需要对 $N = 10^6$ 个独立元素执行计算，运行在 $P = 32$ 核共享内存服务器上。实测单元素平均计算耗时 $t_w = 200\,\text{ns}$，使用单个共享原子计数器（`fetch_add(B)`）领取任务块时，由于 32 核高争用引发缓存行跨核迁移，单次串行同步服务时间 $t_s = 120\,\text{ns}$。
1. 取最坏尾部不均衡系数 $\alpha = 1$，求最小化 $T_{\text{imbalance}} + T_{\text{sync}}$ 的理论最优块大小 $B^*$，并计算此时的最小额外开销占理想并行时间 $T_{\text{ideal}}$ 的百分比。
2. 计算该共享原子计数器发生**吞吐饱和崩溃**的临界块大小 $B_{\text{sat}}$：如果程序员保持 Slide 12 的 `GRANULARITY = 10`，系统处于什么状态？加速比上限会被锁死在多少？
3. 若将固定分块改为分布式 Work-Stealing（并采用二分分治派生），阐述瓶颈如何被消除。

---

**完整解答**：

**1. 最优块大小 $B^*$ 与相对开销计算**

根据推导公式 $B^* = \sqrt{\frac{N t_s}{\alpha t_w}}$，代入 $N = 10^6, t_s = 120\,\text{ns}, t_w = 200\,\text{ns}, \alpha = 1$：

$$B^* = \sqrt{\frac{10^6 \times 120}{1 \times 200}} = \sqrt{6 \times 10^5} \approx 774.6 \approx 775\text{ 个元素}$$

此时最小额外开销为：

$$T_{\text{overhead}}(B^*) = 2\sqrt{\alpha N t_w t_s} = 2\sqrt{10^6 \times 200 \times 120}\,\text{ns} = 2\sqrt{2.4 \times 10^{10}}\,\text{ns} \approx 309{,}839\,\text{ns} \approx 0.31\,\text{ms}$$

而理想 32 核并行执行时间为：

$$T_{\text{ideal}} = \frac{N t_w}{P} = \frac{10^6 \times 200\,\text{ns}}{32} = 6.25 \times 10^6\,\text{ns} = 6.25\,\text{ms}$$

因此最小相对开销占比为：

$$\rho^* = \frac{0.31\,\text{ms}}{6.25\,\text{ms}} \approx 4.96\%$$

（注：可验证 $B^*=775$ 时同步开销 $1290 \times 120\,\text{ns} \approx 0.155\,\text{ms}$，尾部最坏不均开销 $775 \times 200\,\text{ns} = 0.155\,\text{ms}$，二者严格相等！）

**2. 吞吐饱和临界点与 `GRANULARITY = 10` 诊断**

由饱和判据 $P \cdot t_s > B \cdot t_w$，得临界块大小：

$$B_{\text{sat}} = \frac{P \cdot t_s}{t_w} = \frac{32 \times 120}{200} = 19.2$$

当取 `GRANULARITY = 10`（$< 19.2$）时，共享原子计数器**彻底饱和**！
- 总块数 $M = 10^6 / 10 = 10^5$；
- 仅仅让 $10^5$ 次 `fetch_add` 串行通过该缓存行就需要 $T_{\text{sync}} = 10^5 \times 120\,\text{ns} = 12\,\text{ms}$；
- 此时单核串行总时间 $T_1 = 200\,\text{ms}$，而 32 核时间下界已被锁死在 $12\,\text{ms}$，**最大可能加速比不超过 $200 / 12 \approx 16.7\times$**（不到 32 核理论值的一半），其余超过 15 个核心全程浪费在缓存行争用与自旋停顿中！

**3. 改用分布式 Work-Stealing 的收益**

改用二分分治的 Work-Stealing（如 `recursive_for` 设定叶节点粒度 $G = 64$）：
- 仅需约 $O(P \log(N/G))$ 次窃取即可在初始几微秒内将大区间分配给 32 个核心；
- 绝大多数时间每个核心都在本地处理连续子区间，完全不触碰任何全局共享变量，跨核同步开销从 $\Theta(N/B)$ 降至 $O(P \log N)$，彻底消除随 $N$ 线性增长的全局瓶颈。
{% enddetails %}

{% details 自测题 2：线性 `for` 派生 vs 分治 `recursive_for` 的 DAG 关键路径剖析与 Slide 46 Bug 修复 %}
**题目**：考察 Slide 46 给出的两段 Cilk Plus 代码（设 $N = 2^{20}$，单次 `foo(i)` 耗时 $1\,\mu\text{s}$，单次 `cilk_spawn` 局部开销 $50\,\text{ns}$，`GRANULARITY = 64`）：
1. 指出 Slide 46 右侧 `recursive_for` 代码中隐藏的一个严重逻辑 Bug，并给出修复后的正确代码。
2. 分别计算左侧线性循环与修复后的右侧分治版本在 Cilk 延续窃取调度器下的总工作量 $T_1$、关键路径长度 $T_\infty$ 以及平均并行度 $T_1 / T_\infty$。
3. 在一台 64 核服务器上，为什么左侧线性版本在延续窃取下极难跑满 64 核？

---

**完整解答**：

**1. Slide 46 代码 Bug 诊断与修复**

原幻灯片代码第 3 行写为：
```cpp
int mid = (end - start) / 2; // BUG! 当 start > 0 时，mid 可能小于或等于 start！
```
例如初始调用 `recursive_for(0, 1024)`：第一轮 `mid = 512`，派生 `(0, 512)` 后更新 `start = 512`；进入第二轮循环 `start = 512, end = 1024`，计算 `mid = (1024 - 512) / 2 = 256`！随后派生 `(512, 256)` 并将 `start` 回退为 `256`，导致**死循环与重复计算**！

正确写法必须加上左端点偏移 `start`（同时避免 `(start + end) / 2` 的整型溢出）：

```cpp
void recursive_for(int start, int end) {
    while (end - start > GRANULARITY) {
        int mid = start + (end - start) / 2;
        cilk_spawn recursive_for(start, mid);
        start = mid;
    }
    for (int i = start; i < end; i++) {
        foo(i);
    }
}
```

**2. $T_1$、$T_\infty$ 与平均并行度定量对比**

- **总工作量 $T_1$**：
  - 两者执行 `foo(i)` 的总时间均为 $2^{20} \times 1\,\mu\text{s} \approx 1.049\,\text{s}$。
  - 左侧线性版本执行 $2^{20}$ 次 `cilk_spawn`，额外开销 $2^{20} \times 50\,\text{ns} \approx 52.4\,\text{ms}$（约 $5\%$）；
  - 右侧分治版本仅在叶节点规模为 $64$ 以上的内部节点执行 `cilk_spawn`，总派生次数仅为 $2^{20}/64 - 1 = 16{,}383$ 次，总派生开销仅 $0.82\,\text{ms}$（$< 0.08\%$）。

- **关键路径长度 $T_\infty$**：
  - **左侧线性版本**：每个迭代 $i$ 的派生都严格依赖迭代 $i-1$ 推进循环变量，因此单条依赖链串行经过全部 $N$ 次 spawn 和最后 1 次 `foo`：
    $$T_\infty^{\text{linear}} \approx N \cdot t_{\text{spawn}} + t_{\text{foo}} = 2^{20} \times 50\,\text{ns} + 1\,\mu\text{s} \approx 52.4\,\text{ms}$$
    平均并行度上限被硬生生压缩至：
    $$\frac{T_1}{T_\infty^{\text{linear}}} \approx \frac{1049\,\text{ms}}{52.4\,\text{ms}} \approx 20$$
  - **右侧分治版本**：递归树高度为 $\log_2(2^{20}/64) = 14$ 层，最底层串行执行 $64$ 次 `foo`：
    $$T_\infty^{\text{div}} \approx 14 \cdot t_{\text{spawn}} + 64 \cdot t_{\text{foo}} = 0.7\,\mu\text{s} + 64\,\mu\text{s} = 64.7\,\mu\text{s}$$
    平均并行度高达：
    $$\frac{T_1}{T_\infty^{\text{div}}} \approx \frac{1.049\,\text{s}}{64.7\,\mu\text{s}} \approx 16{,}213$$

**3. 64 核扩展性结论**

左侧线性版本的理论最大并行度只有 $20$，远小于机器核心数 $64$（且每次窃取还需要数百纳秒的跨核延迟，实际 $t_{\text{steal}}$ 会把有效并行度压到个位数！），因此 64 核中绝大多数将处于长期空转。而右侧分治版本的并行松弛度高达 $16{,}213 / 64 \approx 253 \gg 8$，能在几十微秒内瞬间填满全部 64 核并实现接近 $64\times$ 的线性加速比。
{% enddetails %}

{% details 自测题 3：Chase-Lev 双端队列省略 StoreLoad 屏障导致的 x86 TSO 并发灾难 %}
**题目**：在 Chase-Lev 无锁双端队列中，设初始状态队列中存有 2 个任务：`top = 5`，`bottom = 7`，`buffer[5] = Y`，`buffer[6] = X`。此时 Owner（Core 0）调用 `pop_bottom()` 弹出 `X`，而 Thief（Core 1）并发连续执行两次 `steal_top()`。
假设程序员误以为“x86 TSO 强内存模型已足够安全”，删掉了 `pop_bottom()` 中 `bottom.store(b)` 与 `top.load()` 之间的 `std::atomic_thread_fence(std::memory_order_seq_cst)`（对应 x86 `MFENCE`）。请逐步追踪 Core 0 与 Core 1 的硬件 Store Buffer 行为，构造一个合法的 x86 TSO 执行交错，证明任务 `X` 会被**同时执行两次**，并说明 `MFENCE` 如何彻底阻断该竞态。

---

**完整解答**：

**1. x86-64 TSO 的重排根源**

x86-64 TSO（Total Store Order）允许同一物理核心上**对不同地址的后续 Load 越过私有 Store Buffer 中尚未刷入 L1 缓存的 Store 提前执行（Store-Load Reordering）**。删去 `pop_bottom()` 中的 `MFENCE` 后，Core 0 写入 `bottom = 6` 与读取 `top` 之间失去全局顺序约束。

**2. 构造合法的 x86 TSO 双重执行时序**

初始全局内存状态：`top = 5, bottom = 7, buffer[5] = Y, buffer[6] = X`。

| 阶段 | Core 0（Owner：`pop_bottom()`） | Core 1（Thief：连续两次 `steal_top()`） | 全局可见内存与 Store Buffer 状态 |
| :--- | :--- | :--- | :--- |
| **T1** | 计算 `b = 7 - 1 = 6`，执行 `bottom.store(6)` | 空闲准备窃取 | `bottom = 6` **滞留在 Core 0 私有 Store Buffer**；全局缓存仍为 `bottom = 7, top = 5` |
| **T2** | **Store-Load 重排**：`top.load()` 越过 Store Buffer 直接读缓存，获得 `t = 5` | — | Core 0 判定 `t < b`（`5 < 6`），**跳过 CAS 走零开销快路径**，读取并直接返回 `buffer[6] = X`！ |
| **T3** | Core 0 已开始并发执行任务 `X`（Store Buffer 尚未刷出） | **第 1 次 `steal_top()`**：读 `top = 5`、读 `bottom = 7`（因 Core 0 写操作未刷出）；`5 < 7` 成立，执行 `CAS(top, 5 -> 6)` 成功 | 全局变为 `top = 6, bottom = 7`；Core 1 合法取走 `Y` |
| **T4** | Core 0 仍在执行任务 `X` | **第 2 次 `steal_top()`**：读 `top = 6`、读 `bottom = 7`（Core 0 Store Buffer 仍未刷出）；`6 < 7` 成立，读取 `buffer[6] = X`，执行 `CAS(top, 6 -> 7)` **竟然成功**！ | 全局变为 `top = 7, bottom = 7`；Core 1 也合法取走并开始执行任务 `X`！ |

**灾难结果**：同一任务 `X` 被 Core 0（通过零 CAS 快路径）和 Core 1（通过 `CAS(top, 6 -> 7)`）**同时取出并执行两次**，在 Cilk/TBB 运行时中将直接引发数据竞争、栈帧双重释放（Double-Free）或静默计算错误。

**3. `MFENCE`（`seq_cst` 全屏障）的阻断证明**

在 `pop_bottom()` 的 `bottom.store(6)` 与 `top.load()` 之间插入 `MFENCE` 后，Core 0 必须在读取 `top` 之前**排空私有 Store Buffer**，使 `bottom = 6` 成为全局一致状态。按全序发生关系分类讨论 Core 1 的第 2 次 `steal_top()` 与该 `MFENCE` 的相对次序：
- **情况 A（Core 1 的 `bottom.load()` 发生在 `MFENCE` 之后）**：Core 1 必然读到 `bottom <= 6`，对于 `top = 6` 判断 `t < b` 为假，立即返回空，绝不可能偷走 `buffer[6]`（`X`）。
- **情况 B（Core 1 的 `bottom.load()` 发生在 `MFENCE` 之前且成功 `CAS(top, 6 -> 7)`）**：由于 `steal_top()` 在读 `bottom` 前通过 `seq_cst` 屏障与原子 CAS 更新了 `top`，Core 0 在 `MFENCE` 之后执行的 `top.load()` 必然观察到 `top >= 6`（即 `t == 6` 或 `t == 7`），因此 **Core 0 绝对不会走 `t < b` 的零 CAS 快路径**——若见 `t == 6` 则与 Core 1 竞争 `CAS(top, 6 -> 7)` 仅一人胜出；若见 `t == 7`（`t > b`）则立即识别出队列已空，恢复 `bottom` 并安全返回 `nullptr`。

这正是 Chase-Lev 无锁双端队列基于 **Dekker 互斥对称性**（Owner 写 `bottom` → `MFENCE` → 读 `top`；Thief 读/CAS `top` → `MFENCE` → 读 `bottom`）确保线性一致性（Linearizability）的微架构本质。
{% enddetails %}
