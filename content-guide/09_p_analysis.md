如果说 [Lecture 06](../06_progbasics/) 至 [Lecture 08](../08_progperf2/) 系统讲授了并行程序设计的“术”——如何分解任务、消除负载不均、压缩通信与消灭伪共享，那么本讲（Lecture 09；原 Fall 2026 课件编号为 Lecture 14：*Workload-Driven Performance Evaluation*）则上升到体系结构与性能工程的“道”：在流片一颗十亿美元级的并行处理器，或重写数万行并行内核之前，**如何严谨定义“好性能”、用数学模型界定理论加速上限、设计不失真的负载扩展实验，并借助硬件性能计数器将每一纳秒的瓶颈精确归因到具体汇编指令**。

<div class="guide-hero-grid">
  <div class="guide-card accent-blue">
    <div class="guide-card-title">维度 1 · 理论天花板与统一律</div>
    <p>区分绝对性能、加速比与资源效率；从 Work-Span DAG 与 Brent 定理严格界定并行下界，并从同一方程统一 Amdahl 与 Gustafson 定律。</p>
  </div>
  <div class="guide-card accent-green">
    <div class="guide-card-title">维度 2 · 负载驱动扩展与缩尺保真</div>
    <p>拆解固定规模评测的通信陷阱与缓存超线性相变；精确推导 PC / TC / MC 三种扩展体制的效率方程，掌握缩尺调优的四大保真不变量。</p>
  </div>
  <div class="guide-card accent-amber">
    <div class="guide-card-title">维度 3 · Roofline 与高水位线诊断</div>
    <p>以硬件脊点区分算力受限与带宽受限；用四步控制变量扰动法（增算术、改 <code>A[0]</code>、去原子锁、删算术留访存）测出各类优化的收益上界。</p>
  </div>
  <div class="guide-card accent-red">
    <div class="guide-card-title">维度 4 · 系统到汇编的实测归因</div>
    <p>贯通 <code>top</code> / <code>time</code> / <code>gprof</code> / <code>perf</code> 硬件计数器；识别 PMU 多路复用与中断滑移，逐行解剖 <code>paraGraph</code> 原子风暴与指针追逐。</p>
  </div>
</div>

---

## 一、核心脉络与直觉建立：性能指标、DAG 上下界与扩展统一律

### 1.1 回答“设计得好不好”的三维性能坐标系

课件开篇（Slides 3–4）抛出了一个极具现实冲击力的场景：入职芯片公司第一天，资深架构师集体休假，老板要求你主导下一代并行处理器设计，并在公司最核心的旗舰应用上交出“高性能”答卷。在动笔画架构图或写优化代码之前，工程师必须先锁定究竟要优化哪一个目标维度：

1. **绝对性能**（Absolute Performance）：以挂钟时间（Wall-Clock Time）或吞吐率（Operations/sec）度量。它是最终用户与数据中心业务唯一直接感知的刚性指标——哪怕并行加速比高达 $100\times$，如果基线实现慢如蜗牛、绝对耗时仍落后竞品，设计依然失败。
2. **加速比**（Speedup）：衡量投入并行硬件换取的性能增益，即单处理器最优串行时间与 $P$ 处理器并行时间之比 $T_1 / T_P$（或在吞吐率口径下为 $\text{Throughput}_P / \text{Throughput}_1$）。
3. **资源效率**（Efficiency）：单位稀缺硬件预算换取的性能产出，包括并行效率 $E(P) = S(P)/P$、单位芯片面积算力（Ops/s/mm²）、性价比（Ops/s/\$）与能效（Ops/s/W）。在现代暗硅（Dark Silicon）与数据中心电力受限时代，效率往往比裸加速比更具决定性。

围绕这三维目标，本讲构建了一套从数学理论直达汇编指令的**负载驱动性能分析闭环**：

```text
+---------------------------------------------------------------------------------+
|                   负载驱动并行性能量化分析闭环（Lecture 09）                       |
+---------------------------------------------------------------------------------+
|  [1] 理论边界建模        [2] 负载扩展与缩尺保真      [3] 扰动定性与微架构归因      |
|   · Work / Span DAG       · 固定规模双向陷阱          · Roofline 脊点 I* 定位     |
|   · Brent 定理紧界         · PC / TC / MC 扩展推导     · High Watermarks 四步法    |
|   · Amdahl = Gustafson    · 合法超线性 vs 测量 Bug    · top / time / gprof        |
|   · 热点加速收益评估       · Crop / 窗口抽样缩尺       · perf PMU + 汇编滑移剖析    |
+---------------------------------------------------------------------------------+
```

<div class="intuition-box" markdown="1">
<div class="box-label">第一性原理信条 · 先建简洁基线，再以实测驱动洞察（Slides 27 & 31）</div>

并行优化的头号铁律是：**永远先实现最简单、正确的并行版本，再立即测量定位真实位置**（*Always, always, always try the simple parallel solution first, then measure performance to see where you stand*）。直觉常常出错，而**实测数据远比拍脑袋的洞察值钱——真正可靠的洞察必须从测量中生长出来**。
</div>

### 1.2 Work-Span（DAG）模型与 Brent 定理的严格证明

在谈论任何具体机器的缓存、锁或带宽之前，必须先剥离硬件细节，刻画算法本身固有的并行极限。任意确定性并行计算的动态执行过程都可建模为一个**有向无环图**（Directed Acyclic Graph, DAG）$G = (V, E)$：

- 每个顶点 $u \in V$ 代表一个单位时间（1 步）的原子操作；
- 每条有向边 $(u, v) \in E$ 表示数据依赖或控制依赖（$v$ 必须等待 $u$ 完成后才能就绪）。

由此定义三个完全独立于硬件的算法不变量：

- **总工作量**（Work，$W$ 或 $T_1$）：图中顶点总数 $T_1 = |V|$，即单处理器顺序执行全部操作所需的总步数。
- **跨度 / 关键路径长度**（Span，$D$ 或 $T_\infty$）：DAG 中从源点到汇点的最长有向路径所含顶点数，即拥有无限多处理器时的理论最短步数。
- **平均并行度**（Parallelism，$\bar{P}$）：$\bar{P} = T_1 / T_\infty$，表征关键路径的每一步平均可并发执行的操作数量。

```text
                [v0]                 <-- 第 1 层：串行入口（宽度 1）
               /    \
            [v1]    [v2]             <-- 第 2 层（宽度 2）
           /  |      |  \
        [v3][v4]   [v5][v6]          <-- 第 3 层（最大宽度 4）
           \  |      |  /
            [v7]    [v8]             <-- 第 4 层（宽度 2）
               \    /
                [v9]                 <-- 第 5 层：串行归约出口（宽度 1）

  Work (T_1) = 10 个原子操作     Span (T_inf) = 5 步     平均并行度 P_bar = 10 / 5 = 2.0
```

<div class="formula-card" markdown="1">
<div class="box-label">核心定理 · Brent 定理（Brent's Theorem）双边紧界</div>

在忽略调度、同步与通信开销的理想并行机上，采用任意**贪心调度器**（Greedy Scheduler：每步只要就绪节点数 $r \ge P$ 就执行满 $P$ 个；若 $r < P$ 则将全部 $r$ 个就绪节点一并执行），在 $P$ 个处理器上的执行时间 $T_P$ 严格满足：

$$\max\left(\frac{T_1}{P},\; T_\infty\right) \le T_P \le \frac{T_1 - T_\infty}{P} + T_\infty \le \frac{T_1}{P} + T_\infty$$

</div>

#### 严格数学证明

1. **下界证明（工作量定律与跨度定律）**：
   - 每步至多消耗 $P$ 个节点，完成 $T_1$ 个节点至少需要 $T_P \ge T_1 / P$ 步；
   - $P$ 个处理器不可能比无限个处理器完成得更快，最长依赖链无法被压缩，故 $T_P \ge T_\infty$；
   - 联立得 $T_P \ge \max(T_1 / P,\; T_\infty)$。

2. **上界证明（满载步与未满载步划分法）**：
   将贪心调度器实际消耗的 $T_P$ 个时间步划分为两类互不相交的集合：
   - **满载步**（Complete Steps）：该步恰好执行满 $P$ 个节点，记总数为 $c$；
   - **未满载步**（Incomplete Steps）：该步执行节点数 $r_t$ 满足 $1 \le r_t < P$，记总数为 $i$。

   总步数为 $T_P = c + i$。分别界定 $i$ 与 $c$：
   - **界定 $i$**：考察任意未满载步 $t$ 开始前尚未完成的剩余子图 $G_t$。由于贪心调度器在步骤 $t$ 仅找到 $r_t < P$ 个就绪节点，说明 **$G_t$ 中全部入度为 0 的节点都在步骤 $t$ 被一次性清空**。任取 $G_t$ 的一条最长路径，其起点在 $G_t$ 中的入度必为 0（否则可向前延长，与最长性矛盾），因此该起点必在步骤 $t$ 被移除。这意味着**每一个未满载步都会使剩余 DAG 的跨度严格减少至少 1**，即 $D(G_{t+1}) \le D(G_t) - 1$。因为初始跨度为 $T_\infty$、终止跨度为 0，必有：
     $$i \le T_\infty$$
   - **界定 $c$**：每个满载步消耗 $P$ 个节点，每个未满载步至少消耗 1 个节点，故 $c \cdot P + i \cdot 1 \le T_1$，即：
     $$c \le \frac{T_1 - i}{P}$$
   - **合并放缩**：
     $$T_P = c + i \le \frac{T_1 - i}{P} + i = \frac{T_1}{P} + i\left(1 - \frac{1}{P}\right)$$
     由于 $1 - 1/P \ge 0$ 且 $i \le T_\infty$，代入 $i = T_\infty$ 即得紧上界：
     $$T_P \le \frac{T_1 - T_\infty}{P} + T_\infty \le \frac{T_1}{P} + T_\infty \qquad \blacksquare$$

**工程推论与现实背离**：因为 $\frac{T_1}{P} + T_\infty \le 2\max(\frac{T_1}{P}, T_\infty)$，任何贪心调度器都在理论最优时间的 2 倍以内；只要算法具备充足的**并行度裕量**（Parallel Slackness，$\bar{P} = T_1 / T_\infty \gg P$），即可逼近线性加速比。但在真实机器上，四大现实因素会让实测显著偏离 Brent 界：（1）缓存缺失导致不同节点的实际耗时相差百倍；（2）工作窃取队列锁与同步屏障引入串行临界区；（3）片上互连与 DRAM 带宽受限阻止 $P$ 路访存同时完成；（4）并行算法常引入高于最优串行算法的**工作量膨胀**（Work Inflation，$W_P > W_1$）。

### 1.3 Amdahl 定律与 Gustafson 定律的统一数学视角

教材常把 **Amdahl 定律**（悲观上限）与 **Gustafson 定律**（乐观线性）描绘为互相对立的两套哲学，实际上它们只是**同一执行时间方程在两个不同约束截面上的投影**：

<div class="compare-grid">
  <div class="compare-card" markdown="1">
    <h4>Amdahl 截面（固定总工作量）</h4>
    <p>固定总工作量 $W_s + W_p = 1$，设不可并行串行占比为 $s$，可并行占比为 $1 - s$：</p>
    $$S_{\text{Amdahl}}(P) = \frac{1}{s + \frac{1 - s}{P}} \xrightarrow{P \to \infty} \frac{1}{s}$$
    <p>在 Slide 42 的性能剖析视角下，若程序某模块占时 $1 - s$、将其提速 $p$ 倍，全局加速比为 $\frac{1}{s + (1 - s)/p}$——这是<strong>必须集中火力优化热路径与常见情况</strong>的数学铁律。</p>
  </div>
  <div class="compare-card" markdown="1">
    <h4>Gustafson 截面（固定挂钟时间）</h4>
    <p>固定 $P$ 核并行运行时间 $T_P = 1$，令 $P$ 核运行中串行耗时占 $s'$、并行耗时占 $1 - s'$；将放大后的总工作量放回单核需耗时 $s' + P(1 - s')$：</p>
    $$S_{\text{Gustafson}}(P) = s' + P(1 - s') = P - s'(P - 1)$$
    <p>只要随机器规模同步放大问题，表观加速比就能随 $P$ 线性增长。</p>
  </div>
</div>

**代数统一证明**：若把 Gustafson 放大后的问题视作一个固定规模问题，则其真实串行占比为：

$$s_{\text{eff}}(P) = \frac{s'}{s' + P(1 - s')}$$

将 $s_{\text{eff}}(P)$ 代回 Amdahl 公式 $S = \frac{1}{s_{\text{eff}} + (1 - s_{\text{eff}})/P}$，化简后精确得到 $s' + P(1 - s') = S_{\text{Gustafson}}(P)$。因此，**Gustafson 并未推翻 Amdahl，而是揭示了：只要放大问题规模使串行占比按 $O(1/P)$ 衰减，Amdahl 的硬天花板就会随 $P$ 同步抬升**。

---

## 二、负载驱动扩展性建模：固定规模陷阱、超线性相变与 PC / TC / MC

### 2.1 固定问题规模评测的双向陷阱（SGI Origin 2000 Ocean 实测）

在 32 核 SGI Origin 2000 上运行海洋环流仿真（Ocean，Slides 5–8）生动展示了“拿固定问题规模评测并行机”为何极易得出南辕北辙的结论。回忆 [Lecture 06](../06_progbasics/) 与 Slide 6 中 $N \times N$ 网格在 $P$ 个处理器上的 **2D 分块分配**（$\sqrt{P} \times \sqrt{P}$ 网格）：

- 每处理器计算网格单元数：$N^2 / P$
- 每处理器边界通信单元数（4 条幽灵边界）：$4N / \sqrt{P}$
- 算术强度（计算-通信比）：$\dfrac{N^2 / P}{4N / \sqrt{P}} = \dfrac{N}{4\sqrt{P}}$（通信-计算比为 $\dfrac{4\sqrt{P}}{N}$）

由此立刻暴露出固定规模评测的**两个极端陷阱**：

1. **问题规模过小（如 $258 \times 258$ 网格跑在 32 核上，Slides 5–7）**：
   每核分摊的工作量极小（Slide 7 标注约 310 个有效计算网格单元/核，对应极低的算术强度与高企的通信-计算比），在 16 → 32 核时不仅毫无收益，反而因通信与同步开销压倒计算而出现**轻微减速**。更致命的是，拿一个在单核上本就秒级算完的小问题去评测 32 核大机器，完全脱离大机器的真实生产负载，可能把硬件架构师误导至错误方向。
2. **问题规模过大（如 $1\text{K} \times 1\text{K}$ 网格，Slide 8）**：
   为了让 32 核大机器吃饱（每核分得约 32K 个网格单元）而选定的大问题，在单核或小核数运行时其关键工作集装不进单核 Cache（甚至装不进单机 DRAM 而疯狂向磁盘 Swap 换页）。随着核数增至 8–32 核，每核子块缩小并骤然装入各自私有 Cache，曲线猛然越过理想线性斜率，爆发**超线性加速**（Super-linear Speedup）。

![Slide 9：理解扩展性的核心原则——问题规模与并行机规模之间存在复杂交互，固定问题规模评测在问题过小或过大时均会制造失真结论，往往需要随机器规模同步放大问题规模](/assets/images/09_p_analysis_s09.png)

### 2.2 超线性加速深度解剖：合法硬件相变 vs. 伪超线性 Bug

测出 $\text{Speedup}(P) = T_1 / T_P > P$（并行效率超过 100%）是否违背工作量定律 $T_P \ge T_1 / P$？并不违背——工作量定律隐含假设“单核与 $P$ 核的单位操作平均耗时相同”，而**聚合私有缓存容量效应**（Aggregate Cache Capacity Effect）在物理上打破了这一假设。

设每核私有缓存容量为 $C_{\text{core}}$，问题核心工作集大小为 $W_{\text{set}}$：

```text
  P = 1 (单核)：                              P = 8 (8 核 2D 分块)：
  +-------------------------------+          +--------+ +--------+     +--------+
  |    W_set = 6 MB 全部压在单核    |          | 0.75MB | | 0.75MB | ... | 0.75MB |
  +-------------------------------+          +--------+ +--------+     +--------+
            | (远超 1 MB L2)                      |          |              |
            v                                     v          v              v
  +---------------+                          +--------+ +--------+     +--------+
  |  L2 = 1 MB    | --> 剧烈 Capacity Miss   | L2 1MB | | L2 1MB | ... | L2 1MB |
  +---------------+     每轮全部回退 DRAM     +--------+ +--------+     +--------+
            |           (~200 cycles)        每核子块 100% 驻留私有 L2！(仅 ~12 cycles)
            v
  [ DRAM 主存 ]                              --> 单位操作耗时骤降，触发合法缓存相变！
```

<div class="formula-card" markdown="1">
<div class="box-label">定量模型 · 超线性加速的缓存容量相变条件</div>

设每个元素的纯计算时间为 $t_c$，命中私有缓存访存耗时为 $t_{\text{cache}}$，未命中回退 DRAM 耗时为 $t_{\text{dram}}$（$t_{\text{dram}} \gg t_{\text{cache}}$）。当满足容量相变条件 $W_{\text{set}} > C_{\text{core}} \ge W_{\text{set}} / P$ 时：

$$T_1 = W \cdot (t_c + t_{\text{dram}}), \qquad T_P \approx \frac{W}{P} \cdot (t_c + t_{\text{cache}}) + T_{\text{comm}}$$

$$\text{Speedup}(P) = \frac{T_1}{T_P} \approx P \cdot \frac{t_c + t_{\text{dram}}}{t_c + t_{\text{cache}} + \frac{P}{W} T_{\text{comm}}}$$

只要 $\dfrac{t_c + t_{\text{dram}}}{t_c + t_{\text{cache}}} > 1 + \dfrac{P \cdot T_{\text{comm}}}{W(t_c + t_{\text{cache}})}$，就会合法且可复现地出现 $\text{Speedup}(P) > P$。

</div>

然而在工程实践中，遇到超线性加速**切忌盲目庆祝**，必须对照下表严格区分“合法物理/算法相变”与“测量 Bug”：

| 类别 | 具体成因 | 底层机理 | 工程验证手段与处置准则 |
| :--- | :--- | :--- | :--- |
| **合法物理效应** | 聚合 L2/L3 缓存容量相变 | $W_{\text{set}} > C_{\text{core}} \ge W_{\text{set}} / P$，每核子块完全驻留私有缓存，消除容量缺失。 | 用 `perf stat -e LLC-load-misses` 核对总缺失数是否断崖下降；同时检验单核基线是否本可通过 Cache Blocking 优化提速。 |
| **合法物理效应** | 聚合 TLB 覆盖面扩大 | $P$ 核拥有 $P$ 倍私有 dTLB 表项，大幅削减硬件页表遍历停顿。 | 检查 `perf stat -e dTLB-load-misses`，或开启 2 MB / 1 GB Huge Pages 复测验证。 |
| **合法算法效应** | 并行搜索提前剪枝 | 分支定界、启发式搜索中，某线程率先命中更优界并广播剪枝，减少总展开节点数。 | 统计总搜索节点数；检验单核采用交错/随机搜索策略是否同样可获益，避免与劣质串行序比较。 |
| **伪超线性 Bug** | 单机主存溢出触发磁盘 Swap | Slide 8 重点警示：单机内存放不下工作集导致疯狂磁盘换页，多节点聚合内存躲过磁盘 I/O。 | 用 `/usr/bin/time` 核查 `major pagefaults` 与 `swaps` 是否大于 0；此类场景必须切换为 MC 扩展口径评估。 |
| **伪超线性 Bug** | 劣质单核基线（Strawman） | 单核版未开 `-O3` / SIMD、未做分块，或直接以带锁并行版 `threads=1` 充当 $T_1$。 | 强扩展分母 $T_1$ 必须采用同问题下的**最优纯串行实现**（Best Sequential Implementation）。 |
| **伪超线性 Bug** | 冷热页缓存与频率漂移偏差 | 单核冷启动吃满缺页与冷缓存代价，多核复用热页缓存；或 Turbo Boost 动态频率干扰。 | 强制 Warm-up 预热、对齐计时边界、锁定 CPU 频率并取多次中位数。 |

### 2.3 三大资源受限扩展体制：PC、TC 与 MC

面向不同业务场景（Slides 10–17），并行扩展分为两类视角：直觉上贴近领域的**应用导向指标**（如每核粒子数、每核事务数），以及跨领域通用的**三大资源导向扩展模型**：

1. **问题受限扩展**（Problem-Constrained Scaling, PC；常称**强扩展** Strong Scaling 或 Hard Scaling，Slide 13）
   - **目标**：保持问题规模固定，用更多处理器把同一任务算得更快（如 Assignment 1 & 2、低延迟推理请求）。
   - **加速比定义**：
     $$S_{\text{PC}}(P) = \frac{T(1)}{T(P)}$$

2. **时间受限扩展**（Time-Constrained Scaling, TC，Slides 14–15）
   - **目标**：挂钟时间预算锁死（如硬实时截断窗口、气象预报每日发布窗口），随机器规模同步放大问题规模或提升模型精度，在固定时间内完成更多有效工作。
   - **加速比定义**：
     $$S_{\text{TC}}(P) = \frac{\text{Work}(P)}{\text{Work}(1)}$$
   - **工作量度量的隐蔽难题（Slide 14）**：工作量未必与输入维度线性相关（例如 $N \times N$ 矩阵乘法输入规模 $O(N^2)$，工作量却是 $O(N^3)$）。一个合格的工作量指标应当直观易懂，且与单核执行时间呈线性正比（使理想 TC 加速比仍线性于 $P$）；若试图用“单核跑完放大问题的耗时”直接定义 $\text{Work}(P)$，需防单核内存溢出触发磁盘抖动。

![Slide 15：时间受限扩展（TC）经典工程案例——智利 Cerro Pachón 山顶的大型综合巡天望远镜 LSST 每 15 秒采集一幅 30 亿像素巡天图像，增加算力的核心目的不是把计算压到 1 秒，而是在固定 15 秒时间窗内运行更精密的天体事件检测算法以压低误报并捕获更广谱的瞬变现象](/assets/images/09_p_analysis_s15.png)

3. **内存受限扩展**（Memory-Constrained Scaling, MC；常称**弱扩展** Weak Scaling，Slides 16–17）
   - **目标**：保持**每处理器内存占用固定**（总内存随 $P$ 线性扩展），求解单机根本装不下的超大规模问题。此时总工作量与挂钟运行时间均不再固定，因此以**单位时间完成的工作量（吞吐率）之比**定义加速比：
     $$S_{\text{MC}}(P) = \frac{\text{Work}(P) / T(P)}{\text{Work}(1) / T(1)} = \frac{\text{Work}(P) \cdot T(1)}{\text{Work}(1) \cdot T(P)}$$
   - **典型场景（Slide 17）**：2012 年超算 Gordon Bell 奖在 K-Computer 上用 MPI 完成的 1.07 万亿粒子（$1{,}073{,}741{,}824{,}000$）N-body 宇宙学模拟、十亿级样本大规模机器学习，以及 Web 内存缓存集群 Memcached（扩容节点的首要动机就是扩容总可用内存）。

### 2.4 2D PDE、3D PDE 与 2D GEMM 的精确扩展效率推导

在真实集群与多核处理器上，除串行比例外，**通信-计算比** $R_{\text{c/c}}(P) = N_{\text{comm}} / N_{\text{comp}}$ 是决定扩展性的核心标尺。设单位通信时间与单位计算时间之比为硬件通信代价因子 $\gamma$，忽略启动延迟时，并行效率可统一写为：

$$E(P) = \frac{T_{\text{comp}}}{T_{\text{comp}} + T_{\text{comm}}} = \frac{1}{1 + \gamma \cdot R_{\text{c/c}}(P)}$$

下面对科学计算与 AI 基础设施中最核心的三类内核进行逐项推导（Slide 18–19 原推导 + 3D PDE / GEMM 推广）：

#### （1）2D PDE 网格求解器（$K \times K$ 网格，$\sqrt{P} \times \sqrt{P}$ 二维分块）
- 空间复杂度 $M(K) = \Theta(K^2)$；每轮每核计算 $K^2 / P$ 个点，与 4 个邻居交换 $4K / \sqrt{P}$ 个边界点；收敛所需迭代步数为 $\Theta(K)$，故总工作量 $W(K) = \Theta(K^3)$。
- 通用通信-计算比：
  $$R_{\text{c/c}}^{\text{2D}} = \frac{4K / \sqrt{P}}{K^2 / P} = \frac{4\sqrt{P}}{K}$$
- 代入三种约束解出缩放边长 $K(P)$：
  - **PC 约束**（$K = N$）：理想执行时间 $\Theta(N^3 / P)$，每核元素 $N^2 / P = \Theta(1/P)$，每核通信 $4N/\sqrt{P} = \Theta(P^{-1/2})$，通信-计算比 $R_{\text{c/c}} = 4\sqrt{P}/N = \Theta(P^{1/2})$。
  - **TC 约束**（令 $K^3 / P = N^3 \implies K = N P^{1/3}$）：执行时间恒定 $\Theta(N^3)$，每核元素 $K^2/P = N^2 / P^{1/3}$，每核通信 $4K/\sqrt{P} = 4N / P^{1/6}$，通信-计算比 $R_{\text{c/c}} = 4 P^{1/6} / N = \Theta(P^{1/6})$。
  - **MC 约束**（令 $K^2 / P = N^2 \implies K = N P^{1/2}$）：每核元素恒定 $N^2$，**通信-计算比恒定为 $R_{\text{c/c}} = 4 / N = \Theta(1)$（与 $P$ 完全无关）**；但因为总工作量膨胀至 $(N P^{1/2})^3 = N^3 P^{3/2}$，**挂钟执行时间增长为 $\Theta(N^3 P^{3/2} / P) = \Theta(N^3 P^{1/2})$**！

![Slide 19：2D 网格求解器在 PC、TC、MC 三种扩展体制下的复杂度演化对比——仅因通信开销占比排序，MC 扩展预期呈现最佳加速比，其次为 TC，最差为 PC；右上红字特别警示 MC 扩展的挂钟运行时间会随 P^{1/2} 持续拉长](/assets/images/09_p_analysis_s19.png)

#### （2）3D PDE 网格求解器（$K \times K \times K$ 网格，$P^{1/3} \times P^{1/3} \times P^{1/3}$ 立方体分块）
- 空间复杂度 $M(K) = \Theta(K^3)$，收敛迭代步数 $\Theta(K)$，总工作量 $W(K) = \Theta(K^4)$。
- 每核计算 $K^3 / P$ 个体素，向 6 个邻面通信 $6(K / P^{1/3})^2 = 6 K^2 / P^{2/3}$ 个面元，通信-计算比（表面积-体积比）为：
  $$R_{\text{c/c}}^{\text{3D}} = \frac{6 K^2 / P^{2/3}}{K^3 / P} = \frac{6 P^{1/3}}{K}$$

#### （3）稠密矩阵乘法 GEMM（$C = A \times B$，维度 $K \times K$，2D Cannon / SUMMA 网格划分）
- 空间复杂度 $M(K) = 3K^2 = \Theta(K^2)$，总工作量 $W(K) = 2K^3 = \Theta(K^3)$。
- 在 $\sqrt{P} \times \sqrt{P}$ 处理器网格上，每核持有 $K/\sqrt{P} \times K/\sqrt{P}$ 子块；经过 $\sqrt{P}$ 轮广播或环形移位，每核共执行 $2K^3 / P$ 次浮点运算并传输 $2\sqrt{P} \cdot (K/\sqrt{P})^2 = 2K^2 / \sqrt{P}$ 个矩阵元素，通用通信-计算比为：
  $$R_{\text{c/c}}^{\text{GEMM}} = \frac{2K^2 / \sqrt{P}}{2K^3 / P} = \frac{\sqrt{P}}{K}$$

三类核心负载在 PC / TC / MC 下的精确演化规律汇总如下：

| 负载类型 | 约束体制 | 缩放尺寸 $K(P)$ | 理想计算时间 $T_{\text{comp}}$ | 通信-计算比 $R_{\text{c/c}}(P)$ | 通信模型并行效率 $E(P)$ |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **2D PDE** | PC（强扩展） | $N$ | $\Theta(N^3 / P)$ | $4 P^{1/2} / N$ | $(1 + 4\gamma P^{1/2} / N)^{-1}$ |
| $M\!\propto\!K^2,\; W\!\propto\!K^3$ | TC（固定时间） | $N P^{1/3}$ | $\Theta(N^3)$（恒定） | $4 P^{1/6} / N$ | $(1 + 4\gamma P^{1/6} / N)^{-1}$ |
| | MC（$M\!\propto\!P$） | $N P^{1/2}$ | $\Theta(N^3 P^{1/2})$（增长） | $4 / N$（恒定） | $(1 + 4\gamma / N)^{-1}$（恒定） |
| **3D PDE** | PC（强扩展） | $N$ | $\Theta(N^4 / P)$ | $6 P^{1/3} / N$ | $(1 + 6\gamma P^{1/3} / N)^{-1}$ |
| $M\!\propto\!K^3,\; W\!\propto\!K^4$ | TC（固定时间） | $N P^{1/4}$ | $\Theta(N^4)$（恒定） | $6 P^{1/12} / N$ | $(1 + 6\gamma P^{1/12} / N)^{-1}$ |
| | MC（$M\!\propto\!P$） | $N P^{1/3}$ | $\Theta(N^4 P^{1/3})$（增长） | $6 / N$（恒定） | $(1 + 6\gamma / N)^{-1}$（恒定） |
| **2D GEMM** | PC（强扩展） | $N$ | $\Theta(N^3 / P)$ | $P^{1/2} / N$ | $(1 + \gamma P^{1/2} / N)^{-1}$ |
| $M\!\propto\!K^2,\; W\!\propto\!K^3$ | TC（固定时间） | $N P^{1/3}$ | $\Theta(N^3)$（恒定） | $P^{1/6} / N$ | $(1 + \gamma P^{1/6} / N)^{-1}$ |
| | MC（$M\!\propto\!P$） | $N P^{1/2}$ | $\Theta(N^3 P^{1/2})$（增长） | $1 / N$（恒定） | $(1 + \gamma / N)^{-1}$（恒定） |

<div class="callout" markdown="1">
<strong>架构师必读洞察 · 维度几何、MC 隐性耗时与多参数物理耦合（Slides 19–20）</strong>

1. **高维强扩展韧性更强**：3D PDE 在 PC 下的通信-计算比恶化速率为 $P^{1/3}$，慢于 2D PDE 与 GEMM 的 $P^{1/2}$，因为三维几何体的表面积/体积比对分块细化更不敏感。
2. **MC 恒定效率的代价**：MC 之所以能锁死 $R_{\text{c/c}}$ 与 $E(P)$ 不随 $P$ 衰减，是因为每核持有的物理子块尺寸始终恒定为 $N \times N$（或 $N^3$）；但只要总计算量阶数高于内存阶数（如 $K^3$ vs $K^2$），MC 必然伴随挂钟时间随 $P$ 增长（$\Theta(P^{1/2})$ 或 $\Theta(P^{1/3})$）。
3. **真实问题的多参数耦合（Slide 20）**：真实应用规模绝不是单标量 $N$——例如 Ocean 由 $(N, \varepsilon, \Delta t, T)$ 定义，Barnes-Hut 由 $(n, \theta, \Delta t, T)$ 定义。增大粒子数 $n$ 往往因物理稳定性约束必须同步缩小时间步长 $\Delta t$ 或收紧力近似阈值 $\theta$，在执行 TC / MC 扩展时绝不能忽略参数间的物理联动。
</div>

### 2.5 缩尺开发与调试保真法则（Slides 22–25）

在真实软件工程中，我们不可能每次改一行代码就在超算上跑完两周的完整模拟，也不能在全规模问题上打开全量日志（日志会瞬间撑爆磁盘，且插桩拖慢执行、改变线程到达时序，进而凭空“掩盖”原本存在的锁争用——即典型的并发 **Heisenbug**，Slide 22）。

因此，将大规模负载缩小到开发机上调试调优时，必须守住 **四大保真不变量**（Slide 23）：

1. **保持各程序阶段的时间占比**（例如 Assignment 2 的圆分桶 `bin circles` 与列表处理阶段；Ray-tracing / Barnes-Hut 的建树阶段与遍历阶段）；
2. **保持关键执行行为特征**（算术强度、负载均衡、数据局部性与工作集层级）；
3. **尽量保持争用与通信模式**（最难保真，因为争用强烈依赖真实并发度与精确时序）；
4. **保持问题参数间的物理耦合关系**（例如粒子密度与时间步长的物理联动）。

课件给出了两个极富启发性的缩尺范例（Slides 24–25）：

- **范例 A · Barnes-Hut 粒子仿真缩尺（Slide 24）**：面对参数 $(n, \theta, \Delta t, T)$，最自然且不破坏单步算术强度的做法是**缩短总模拟时长 $T$**（只模拟少量时间步）。但引力聚团会让粒子空间分布随时间演进、密度升高从而显著改变树深与负载均衡。因此，正确方案是**抽取模拟初期、中期与末期的若干代表性时间步窗口**分别采样评测。
- **范例 B · Assignment 2 圆形渲染器缩尺（Slide 25）**：参数为 $(w, h, \text{num\_circles}, \dots)$。若为了加速调试直接把画布分辨率减半（$w=8 \to w=4$）却沿用同一批场景圆，不仅“圆/Tile 过滤开销”与“每像素着色开销”的比例会彻底畸变，固定像素尺寸 Tile 内落入的圆数量也会倍增。**正确解法是对全尺寸图像截取一个局部裁剪窗口（Crop）进行渲染**，从而完整保留单像素覆盖密度、Tile 内圆分布与各阶段耗时占比。

---

## 三、瓶颈定量定位：Roofline 脊点模型与高水位线四步扰动法

确定了有代表性的负载规模后，下一个核心问题是：**当前代码究竟卡在计算吞吐、内存带宽/延迟，还是同步开销？**（Slide 28）

### 3.1 定量 Roofline 模型与硬件脊点

Roofline 模型将任意并行内核在目标硬件上的可达成算力 $P_{\text{att}}$（FLOP/s）与其**算术强度**（Arithmetic Intensity）$I$ 严格绑定：

$$I = \frac{\text{总浮点运算次数（FLOPs）}}{\text{跨越目标存储层级的总字节流量（Bytes）}}, \qquad P_{\text{att}}(I) = \min\Big(P_{\text{peak}},\; B_{\text{peak}} \cdot I\Big)$$

带宽斜坡与算力平顶的交点即硬件的**脊点**（Ridge Point）：

$$I^* = \frac{P_{\text{peak}}}{B_{\text{peak}}} \quad [\text{FLOP/Byte}]$$

- **$I < I^*$（带宽受限斜坡区，Memory-Bound）**：内核性能被存储带宽死死锁在 $B_{\text{peak}} \cdot I$。堆再多算力或展开循环也无济于事，必须靠数据复用（Cache Blocking / Time-Tiling）提升 $I$ 或削减冗余字节传输。
- **$I > I^*$（算力受限平顶区，Compute-Bound）**：内核触及执行单元天花板 $P_{\text{peak}}$，优化重心应转向 SIMD 向量化、FMA 融合乘加、消除分支发散与提升指令级并行（ILP）。

| 硬件平台（典型量级） | 峰值算力 $P_{\text{peak}}$ | 持续 DRAM / HBM 带宽 $B_{\text{peak}}$ | 脊点 $I^* = P_{\text{peak}} / B_{\text{peak}}$ | 体系结构工程含义 |
| :--- | :--- | :--- | :--- | :--- |
| **服务器 CPU（32 核 AVX-512 FP32）** | $\sim 4.0\text{ TFLOP/s}$ | $\sim 200\text{ GB/s}$ | **$20.0\text{ FLOP/Byte}$** | 绝大多数图计算、稀疏矩阵与普通 Stencil 深度落入访存受限区 |
| **NVIDIA H100 SXM（FP32 / FP16 Tensor）** | $67\text{ TFLOP/s}$ / $989\text{ TFLOP/s}$ | $3.35\text{ TB/s}$ | **$20.0$ / $295\text{ FLOP/Byte}$** | Tensor Core 脊点极高，必须依赖超大 Tile 驻留片上 SRAM 才能喂饱算力 |

**定量算例（2D 5 点 Jacobi Stencil 求解器）**：每更新一个 `float`（4 B）执行 5 次浮点运算（4 加 + 1 乘）。若网格超出 L3 缓存且未做时间分块，即便 L1/L2 行缓存完美复用了相邻三行，每个点仍至少从 DRAM 读取 1 次旧值（4 B），写入新值因写分配机制触发 1 读 + 1 写（8 B），总 DRAM 流量达 $12\text{ B/点}$。其算术强度仅：

$$I_{\text{stencil}} = \frac{5\text{ FLOP}}{12\text{ Byte}} \approx 0.42\text{ FLOP/Byte} \ll I^* = 20\text{ FLOP/Byte}$$

这从第一性原理铁证了为何未分块的大规模 2D 网格求解器必然重度受限于 DRAM 带宽——唯有靠多核聚合缓存相变或 Time-Tiling 抬高片上复用，才能冲破带宽斜坡。

### 3.2 高水位线（High Watermarks）四步扰动实验（Slide 29）

在动手编写复杂的分块算法或无锁数据结构之前，Slide 29 给出了极具杀伤力的**高水位线实验法**（Establishing High Watermarks）：通过四次极低成本的破坏性代码微调（不求结果正确，只求测出物理极限），在 Roofline 坐标系下精准定位主导瓶颈与优化收益上界：

```text
 log2(Performance: GFLOP/s)
   ^
   |                    /--------------------------  Peak FMA + SIMD (P_peak)
   |                  /    ........................  Peak Scalar (无 SIMD 顶线)
   |                /   /            ^
   |              /   /    [实验 3]   |   [实验 1] Add Math：
   |            /   /      去锁/原子   |   耗时随算术量线性上升 -> 确证算力/指令受限！
   |          /   /        直抵屋顶    |
   |        /   /               * (B) ------> I 水平右移，高度触顶不变
   |      /   /                /|
   |    / L2 /                / |
   |  /  BW /  [实验 2]      /  | [实验 4] 删算术留访存：
   |/     /    改 A[0]      /   | 耗时几乎不变 -> 确证落在 DRAM 带宽/延迟斜坡！
   |    / DRAM 消除 Miss   /    |
   |  /   BW   跃迁至 L1  * (A)
   |/         +-----------------+-----------------------------> log2(AI: FLOP/Byte)
   0         I_A               I* (Ridge Point = P_peak / B_peak)
```

| 扰动实验（Slide 29） | 操作手法 | 观测判据 | 标定的工程结论 / 收益上界 |
| :--- | :--- | :--- | :--- |
| **实验 1 · 增加纯算术** | 在热循环内成倍追加无访存数学指令 | 总耗时是否随操作数**线性增长**？ | 若线性增长，强证据表明代码受**指令发射率 / 计算算力**制约；若耗时几乎不动，说明算术指令被访存或同步停顿完全掩盖。 |
| **实验 2 · 访存改 `A[0]`** | 将循环内所有数组读写强制改为 `A[0]` | 程序整体提速了多少倍？ | 强制 100% 命中 L1 Cache，直接测出**优化数据局部性（分块 / 布局重构 / 消除伪共享）的理论加速上界**。 |
| **实验 3 · 去锁去原子** | 删除全部锁与原子操作（须保持总工作量大致不变） | 程序整体提速了多少倍？ | 消除核间同步等待与一致性缓存行乒乓，直接测出**降低同步开销的理论加速上界**。 |
| **实验 4 · 删算术留访存** | 剥离几乎所有计算，仅保留相同地址模式的数据加载 | 执行时间是否几乎没有缩减？ | 若耗时几乎不变，铁证表明内核正卡死在**内存带宽或访存延迟**瓶颈上。 |

<div class="callout" markdown="1">
<strong>实验解读纪律（Slide 29 脚注警示）</strong>

在真实乱序多核处理器上，计算、访存与同步几乎从不完美重叠，因此整体耗时很少 100% 归因于单一瓶颈。即便如此，运行时间对上述四项扰动的**相对敏感度**，依然是区分“该砸时间改算法局部性”还是“该重构无锁同步”的最可靠实验罗盘。
</div>

---

## 四、自顶向下工具链与 `paraGraph` 汇编级剖析实战

当理论模型与高水位线锁定了瓶颈方向后，必须用剖析工具将根因精确钉死到**某一个函数的某一条汇编指令**。Slides 32–56 以 CMU 15-418 Spring 2016 Assignment 3 的 OpenMP 图计算框架 **`paraGraph`**（处理千万级节点图，在 GHC 多核机与 Xeon Phi 上实现 `bfs`、`kbfs`、`pagerank`）为例，演示了教科书级的自顶向下排障全过程。

### 4.1 案例基线：`paraGraph` 图映射原语与 BFS 实现（Slides 33–35）

`paraGraph` 采用类似 Ligra 的函数式图编程抽象，在 OpenMP 上提供两个核心高阶映射算子：

- `vertexMap(U: vertexSubset, F: vertex -> bool) : vertexSubset`
- `edgeMap(G: graph, U: vertexSubset, C: vertex -> bool, F: (vertex, vertex) -> bool) : vertexSubset`

以广度优先搜索 `bfs`（Slide 35）为例，核心逻辑简洁明了，同步冲突隐藏在 `update` 的 `compare_and_swap` 中：

```cpp
// Slide 35：基于 edgeMap 抽象的并发 BFS 实现
int* parents = ...; // 初始化为 -1

bool cond(int v) {
    return parents[v] == -1;
}

bool update(int u, int v) {
    return compare_and_swap(&parents[v], -1, u);
}

void bfs(graph g, int root, int* parents) {
    parents[root] = root;              // 根节点的父节点设为自身
    vertexSubset frontier = {root};
    while (size(frontier) > 0) {
        frontier = edgeMap(g, frontier, cond, update);
    }
}
```

### 4.2 三层剖析漏斗：系统体检 → 函数调用图 → 硬件 PMU 计数器

#### 第 1 层：`top` 与 `/usr/bin/time` 排除环境干扰与内存抖动（Slides 36–38）

在怀疑代码之前，先用 `top` 检查宿主机是否干净（Slide 36：看 `load average`、`%Cpu` 的 `id` 空闲率，防止其他用户进程抢占 CPU）。随后在运行 `./paraGraph kbfs com-orkut_117m.graph -t 8 -r` 时观测：

- **`top` 瞬时快照（Slide 37）**：`%Cpu(s): 99.8 us, 0.2 sy`，进程 `paraGraph` 飙至 `796.4% CPU`（8 核几乎满载）、常驻内存 `RES ≈ 980 MB`（占总内存 3.0%）。
- **`/usr/bin/time` 全程结算（Slide 38）**：注意使用独立二进制 `/usr/bin/time` 而非信息简陋的 Shell 内置 `time`：
  ```text
  33.16user 0.10system 0:05.54elapsed 600%CPU (0avgtext+0avgdata 979708maxresident)k
  0inputs+0outputs (0major+5624minor)pagefaults 0swaps
  ```
  - **关键信号 1**：`0major pagefaults` 与 `0swaps` 直接排除了主存溢出导致的磁盘抖动，且 `0.10system` 表明几乎没有内核态锁竞争或 I/O 阻塞。
  - **关键信号 2**：为何瞬时峰值高达 `796.4% CPU`，全程平均却跌至 `600% CPU`（$33.16 / 5.54 \approx 5.99$ 核）？这说明程序中存在显著的**低并行度或纯串行阶段**（如单线程读图/建图）拉低了整机利用率！

#### 第 2 层：编译期插桩与 `gprof` 调用图剖析（Slides 39–44）

性能插桩（Instrumentation）按注入时机分为**编译期插桩**（如 `gprof`、Sanitizers）与**运行期插桩**（如 `perf` 采样、Valgrind、Intel Pin）。使用 `-pg` 编译标志运行 `gprof` 对 8 线程 `pagerank`（`soc-pokec_30m.graph`）采样，得到如下惊人输出（Slide 44）：

```text
  %   cumulative   self              self     total
 time   seconds   seconds    calls  ms/call  ms/call  name
 69.35      0.43     0.43        1   430.00   430.00  build_incoming_edges(graph*)
 30.65      0.62     0.19       18    10.56    10.56  pagerank(graph*, ...)
  0.00      0.62     0.00  1632803     0.00     0.00  addVertex(VertexSet*, int)
```

<div class="callout" markdown="1">
<strong>重大评测陷阱 · 预处理污染与 ROI 隔离（Slides 44 & 51）</strong>

仅 1 次调用的串行建图函数 `build_incoming_edges` 就吃掉了 `gprof` 统计的 **69.35%**（以及后续 `perf report` 中 **27.66%** 的周期与 **46.84%** 的 `cache-misses`）！如果不把建图预处理从感兴趣区域（Region of Interest, ROI）中剔除，所有全局统计指标（平均 CPU 利用率、IPC、全局缓存缺失率）都会被预处理严重扭曲。同时注意：`gprof` 属于函数入口插桩，对多线程并发计时支持有限且会放大小函数开销，更细粒度的微架构归因必须交给 `perf`。
</div>

#### 第 3 层：`perf stat` 硬件 PMU 指标与计数器多路复用（Slides 45–48）

现代处理器内置硬件**性能监控单元**（PMU），Linux `perf` 提供四条核心工作流命令：`perf list`（列出事件）、`perf stat`（汇总计数）、`perf record`（溢出采样）与 `perf report`（交互浏览与反汇编标注）。

对 `./paraGraph -t 8 -r pagerank soc-pokec_30m.graph` 执行 `perf stat` 得到（Slides 47–48）：

```text
 2366.633970 task-clock (msec)         #    1.758 CPUs utilized
   7,513,900,068 cycles                #    3.175 GHz                    (83.23%)
   6,327,732,886 stalled-cycles-frontend # 84.21% frontend cycles idle   (83.42%)
   4,019,403,839 stalled-cycles-backend  # 53.49% backend cycles idle    (66.86%)
   3,222,030,372 instructions          #    0.43 insns per cycle         (83.43%)
     457,170,532 branches              #  193.173 M/sec                  (83.30%)
      12,354,902 branch-misses         #    2.70% of all branches        (83.24%)
     201,493,787 cache-references
      49,347,882 cache-misses          #   24.491 % of all cache refs
```

逐项诊断要点：
- **利用率断崖**：申请 8 线程却仅利用 `1.758 CPUs`，再次印证串行建图与核间阻塞。
- **IPC 严重偏低**：每周期仅退休 `0.43` 条指令（现代超标量核峰值约 4.0），前端停顿 `84.21%`、后端停顿 `53.49%`，而分支误预测率仅 `2.70%` 处于健康区间；但缓存缺失率高达 `24.491%`，访存与核间一致性开销高度可疑。
- **括号占比的真相——PMU 计数器多路复用（Multiplexing，Slide 46）**：硬件每核通常仅配备约 **4 个通用可编程计数器**。当 `perf stat` 同时请求超过 4 项事件时，内核每隔数毫秒轮流复用计数器，并按各事件实际处于激活状态的时间比例（如 `(83.23%)`、`(66.86%)`）线性缩放估算总数。若要获取零缩放误差的精确数据，应单次仅指定 $\le 4$ 个核心事件（如 `perf stat -e cycles,instructions,cache-references,cache-misses`）。

#### 关键微架构现象：`perf record` 的中断滑移（Interrupt Skid，Slide 49）

`perf record` 的工作原理是：选定某项硬件事件（默认 `cycles`），设定溢出阈值；每当硬件计数器溢出，CPU 向内核触发一次**性能监控中断**（PMI），内核记录此刻的程序计数器（PC）位置。但 Slide 49 特别引用硬件手册警示了一个极易误导新手的微架构现象——**中断滑移**（Interrupt Skid）：

```text
  时钟周期推进 --->
  [指令 A: lock cmpxchg / mov 0x0(%rbp),%ebp]   <-- 真正引发数百周期停顿的肇事指令！
         |
         +---> 硬件计数器溢出 ---> 经过乱序退休队列(ROB) + APIC 中断投递微架构延迟
                                              |
                                              v
  [指令 B: cmp %eax, %edx]                     <-- 内核捕获 PMI 时，PC 已推进至指令 B！
                                                   perf 报告把 25%~68% 周期错记在指令 B 上！
```

**解读铁律**：在 `perf report` 汇编视图中，如果你发现某条极其廉价的寄存器比较指令（`cmp`）或条件跳转（`jne`）莫名吃掉了 25%–70% 的采样，**立刻向上回看紧邻它的前 1–2 条访存加载指令或 `lock` 原子指令**——那才是真正的元凶！（在 Intel CPU 上可用 PEBS 精确事件采样后缀 `:pp` 或 `:ppp` 显著抑制滑移。）

### 4.3 汇编解剖案例一：PageRank 中的 `lock cmpxchg` 浮点原子风暴（Slides 51–53）

在 `perf report` 按 `cycles` 排序后，`edgeMapS<State<float>>` 独占总周期的 **65.93%**（Slide 51）。下钻进入其热点函数 `update(Vertex s, Vertex d)` 的反汇编视图（Slides 52–53）：

```asm
; bool update(Vertex s, Vertex d) {
;   float add = pcurr[s] / outgoing_size(graph, s);
   2.97% |        divss  %xmm1, %xmm0
   5.22% |        jmp    162
         |        nop
         |  160:  mov    %eax, %edx            ; CAS 失败重试：将最新旧值装入 %edx
;   #pragma omp atomic
;   pnext[d] += add;
   0.16% |  162:  mov    %edx, 0x18(%rsp)      ; 1) 通用寄存器旧值位模式溢出到栈槽
   1.28% |        mov    %edx, %eax            ; 2) %eax 保存 cmpxchg 期望旧值 (expected)
   0.01% |        movss  0x18(%rsp), %xmm2     ; 3) 从栈槽加载到浮点寄存器 %xmm2
   2.71% |        addss  %xmm0, %xmm2          ; 4) 执行浮点加法: new_val = old_val + add
   4.63% |        movss  %xmm2, 0x18(%rsp)     ; 5) 新浮点值写回栈槽
   1.16% |        mov    0x18(%rsp), %r15d     ; 6) 新值位模式读入 %r15d (desired)
   3.99% |        lock   cmpxchg %r15d, (%rcx) ; 7) 原子比较交换！真正的高昂停顿源
  25.22% |        cmp    %eax, %edx            ; <-- 中断滑移！25.22% 采样实际归因于上行 lock cmpxchg
         |        jne    160                   ; 8) 若中途被他核改写导致失败，跳回 160 自旋重试！
```

**三层硬件根因剖析**：
1. **ISA 缺失引发软件自旋循环**：x86-64 提供整数单指令 `lock add`，却没有硬件原生单指令浮点原子加；编译器被迫把看似无害的一行 `#pragma omp atomic` 展开为包含栈槽来回搬运的 10 指令 CAS 自旋循环。
2. **幂律图热点引发缓存行乒乓**：真实社交网络（`soc-pokec_30m`）服从幂律度分布，少数大度明星顶点 `d` 被海量出边同时指向。多核同时对同一地址 `pnext[d]` 执行 `lock cmpxchg`，触发剧烈的 **MESI 独占权争抢（Cache-Line Bouncing）** 与 CAS 失败重算。
3. **全局代价核算**：仅这一条 `lock cmpxchg` 的滑移热点就吞噬了 $65.93\% \times 25.22\% \approx 16.6\%$ 的全程序总周期（连同循环体内其余指令占比超过 25%）！

**架构级根治解法——Push 转 Pull（入边归约）**：与其让多个线程沿出边并发“推（Push）”入共享的 `pnext[d]` 并抢锁，不如让每个线程独占负责一批目标顶点 `d`，遍历 `d` 的全部**入边**在局部浮点寄存器中无锁累加 `sum += pcurr[s] / out_deg[s]`，最后一次性写入 `pnext[d] = sum`。这一变换**100% 消除了全部原子操作与跨核写冲突**（这也解释了为何框架宁愿在预处理付出 `build_incoming_edges` 的一次性开销）。

### 4.4 汇编解剖案例二：kBFS 中的 `int* 指针数组 visited` 双重指针追逐（Slides 54–56）

在 `kbfs` 中，`perf report` 显示 83.11% 的周期压在 `edgeMapS<RadiiUpdate>`（63.78%）与 `edgeMap<RadiiUpdate>`（19.33%）两个自家函数上（Slide 54）。反汇编 `RadiiUpdate::update`（Slide 55）瞬间真相大白：

```asm
; bool update(Vertex src, Vertex dst) {
;   for (int j = 0; j < NUMWORDS; j++) {
;     if (visited[dst][j] != visited[src][j]) {
   0.11% |  mov    0x0(%r13), %rax       ; 读取外层指针数组基址 visited
   0.21% |  mov    (%rax,%rdi,1), %rbp   ; [访存 1] 读取行指针 p = visited[dst] (随机 L3/DRAM Miss!)
   0.20% |  mov    (%rax,%rcx,8), %rax   ; 读取 visited[src] 行指针
  14.88% |  mov    0x0(%rbp), %ebp       ; [访存 2] 解引用 p[0] (严格依赖访存 1，二次 DRAM Miss!)
   1.15% |  mov    (%rax), %eax          ; 解引用 visited[src][0]
  68.27% |  cmp    %eax, %ebp            ; <-- 中断滑移！68.27% 周期全部源于前面串联的两次缺失！
   0.02% |  je     108
```

**硬件根因剖析（Pointer Chasing 摧毁内存级并行）**：
- 图遍历中 `dst` 是横跨千万级顶点的随机索引，访存几乎必然穿透 L1/L2/L3 落到 DRAM（单次延迟 $60\sim 80\text{ ns}$）。
- 因为 `visited` 被声明为 `int**`（动态指针数组，指向各顶点独立 `malloc` 的小数组），CPU 在第一次加载 `visited[dst]` 返回行指针 `%rbp` 之前，根本无法算出第二次访存的有效地址！两次随机 DRAM 缺失被数据依赖硬生生串行化，**彻底废掉乱序引擎的内存级并行（MLP）**，把单次判定延迟翻倍至 $\sim 140\text{ ns}$，同时堆碎片彻底破坏空间局部性。

**数据布局重构（Slide 56）**：注意到 `dst` 的规模是 $O(|V|)$（千万级），而 `j` 的范围 `NUMWORDS` 是极小常数 $O(1)$（通常 $\le 4$）。有两种零指针追逐的扁平重构方案：

- **方案 1 · 维度翻转 `int* visited[4]`（Slide 56 显式给出）**：只保留固定 4 个顶层指针，分别指向 4 段连续的顶点位图数组，以 `visited[j][dst]` 访问。外层 4 个基址指针永久常驻寄存器或 L1，每次访问 `dst` **彻底消除第一层内存解引用**（由 2 次随机访存降为 1 次）。
- **方案 2 · 扁平连续二维数组 `int (*visited)[4]`（或 1D 偏移 `visited[dst * NUMWORDS + j]`）**：当一次边更新需要遍历全部 `j = 0..NUMWORDS-1` 时，不仅通过纯 ALU 地址算术 `base + dst * 16 + j * 4` 彻底消灭第一层指针解引用，更把同一顶点 `dst` 的 4 个 `int`（仅 16 B）紧密打包进**同一条 64 B 缓存行**，4 次循环迭代共享单次 DRAM 缺失，进一步压低带宽消耗！

### 4.5 系统化性能排查决策树与工具谱系（Slides 57–60）

将 Slides 57–58 的排查检查清单与 Slide 41、59–60 的工具生态整合为标准工程排障树：

```text
  发现并行程序变慢 / 扩展性远不及预期
       |
       +--> [阶段 1 · 环境与整机资源体检：top / /usr/bin/time]
       |      · 问题是否稳定可复现？是否有其他进程争抢机器？ -> 换干净节点复测
       |      · major pagefaults / swaps > 0？ -> 主存溢出抖动，缩减工作集或切 MC 模型
       |      · %CPU 远低于 P * 100%？ -> 检查串行阶段、锁阻塞或 I/O 瓶颈
       |
       +--> [阶段 2 · 宏观定位与瓶颈象限：gprof / perf stat / High Watermarks]
       |      · 建图/I/O 预处理是否污染了全局数据？ -> 隔离 ROI 计时与采样
       |      · 检查 IPC / cache-misses / branch-misses（限制单次 <= 4 个 PMU 事件）
       |      · 运行高水位线四步扰动实验 -> 锁定 Compute vs Memory vs Sync 主导项
       |
       +--> [阶段 3 · 函数与指令级微架构归因：perf record & report / Intel VTune]
              · Amdahl 定律聚焦前 2~3 个热点函数，先审查算法复杂度是否合理
              · 反汇编逐行审计：结合中断滑移识别隐性 lock cmpxchg、指针追逐与伪共享
```

| 工具类别（Slide 41 & 59） | 代表工具 | 工作机制 | 核心适用场景 |
| :--- | :--- | :--- | :--- |
| **性能优化剖析** | `gprof` / `perf` / Intel VTune | 编译期函数插桩（`gprof`）或 PMU 硬件计数器采样（`perf` / VTune） | 调用图热点、IPC / Cache Miss / 分支统计、汇编指令级微架构停顿归因 |
| **并发与内存调试** | Valgrind / Google Sanitizers（ASan/TSan） | 动态二进制翻译（Valgrind）或编译期检测桩（Sanitizers） | 内存越界、未初始化读、数据竞争（Data Race）与死锁定位 |
| **高级轨迹与架构分析** | Intel Pin / Contech | 动态二进制插桩（DBI）或编译器 IR 级事件轨迹生成 | 自定义缓存/分支模拟器、细粒度通信与并行任务图（Task Graph）分析 |

![Slide 59：CMU 15-418 推荐的三大类插桩与性能分析工具官方资源索引，覆盖性能优化（Gprof、Perf、VTune）、程序调试（Valgrind、Sanitizers）与高级动态分析（Pin、Contech）](/assets/images/09_p_analysis_s59.png)

---

## 五、高频工程误区（Pitfalls）速查

1. **拿过小固定问题评测大型并行机**：在 32–1024 核机器上强跑单核可秒算的小工作集，算术强度过低导致通信同步压垮收益，甚至测出减速，得出“架构扩展性差”的错误结论。
2. **把磁盘 Swap 或劣质串行基线当成“超线性突破”**：未核对 `/usr/bin/time` 的 `major pagefaults` / `swaps`，也未把最优分块单核实现作为分母 $T_1$，盲目宣称超越理论线性加速。
3. **只看 MC 吞吐加速比而忽略挂钟时间膨胀**：对 $W(K) = O(K^3)$、$M(K) = O(K^2)$ 的算法做 MC 弱扩展时，吞吐加速比虽接近线性，但单次求解等待时间按 $O(P^{1/2})$ 拉长，可能彻底击穿业务 SLA。
4. **缩尺调试破坏阶段占比与参数耦合**：直接把渲染画布长宽减半却保留原几何体数量（扭曲 Tile 过滤与像素着色比），或只截 Barnes-Hut 初始 5 步而忽略后期引力聚团引发的负载倾斜。
5. **被预处理污染与 PMU 多路复用误导**：未隔离 ROI 导致单线程建图吞噬大部分 `perf` 采样；或在 `perf stat` 中一次塞入 10 个硬件事件导致低占比多路复用估算失真。
6. **不懂中断滑移而优化错指令**：看到 `perf report` 在 `cmp` 或 `jne` 上标注 68% 周期便试图消除分支，却没看清真正制造停顿的是紧贴其上的 `lock cmpxchg` 或 `int**` 二级解引用。

---

## 六、互动自测思考题（含分步解析）

<details class="problem-details">
<summary>自测题 1：Work-Span DAG 建模、Brent 定理双边紧界与并行度裕量计算</summary>
<div class="details-body" markdown="1">

**题目**：某并行计算任务包含两个串联阶段，处理 $N = 1024$ 个独立数据块：
- **阶段 A**：对每个数据块独立执行 $20$ 步顺序计算（块间零依赖）；
- **阶段 B**：将阶段 A 产出的 $N = 1024$ 个标量通过完全二叉树并行归约合并为 1 个标量，每次二元合并耗 1 步，树高 $\log_2 N$。

求：
1. 该算法的总工作量 $T_1$、跨度 $T_\infty$ 与平均并行度 $\bar{P}$；
2. 在 $P = 64$ 个处理器的理想并行机上采用贪心调度器，利用 Brent 定理求执行时间 $T_{64}$ 的严格上下界以及对应的保证加速比区间；
3. 当处理器增至 $P = 2048$ 时，为何无论调度器多聪明，处理器平均利用率都会跌破 $36\%$？

---

**分步解析**：

1. **工作量、跨度与平均并行度**：
   - 阶段 A：$1024$ 条独立链各长 $20$ 步 $\implies W_A = 1024 \times 20 = 20{,}480$，$D_A = 20$。
   - 阶段 B：含 $1024$ 叶子的二叉树共有 $N - 1 = 1023$ 个内部合并操作，最长链长 $\log_2 1024 = 10$ $\implies W_B = 1023$，$D_B = 10$。
   - 串联两阶段相加：
     $$T_1 = 20{,}480 + 1023 = 21{,}503, \qquad T_\infty = 20 + 10 = 30, \qquad \bar{P} = \frac{T_1}{T_\infty} = \frac{21{,}503}{30} \approx 716.77$$

2. **$P = 64$ 时的 Brent 紧界与加速比**：
   - 下界（向上取整步数）：$\max\left(\lceil 21503 / 64 \rceil,\; 30\right) = \max(336,\; 30) = 336$ 步。
   - 紧上界（向下取整步数）：$\left\lfloor \dfrac{T_1 - T_\infty}{P} + T_\infty \right\rfloor = \left\lfloor \dfrac{21503 - 30}{64} + 30 \right\rfloor = \lfloor 335.52 + 30 \rfloor = 365$ 步。
   - 因此 $336 \le T_{64} \le 365$，对应加速比落在 $[21503/365,\; 21503/336] \approx [58.9\times,\; 64.0\times]$，效率高达 $92\% \sim 100\%$（得益于充足的并行度裕量 $\bar{P} \approx 717 \gg 64$）。

3. **$P = 2048$ 时的跨度硬墙**：
   - 根据跨度定律，$T_{2048} \ge T_\infty = 30$ 步，因此最大可能加速比绝不超过 $\bar{P} = 716.77\times$；
   - 对应并行效率（即处理器平均利用率）严格受限于 $E(2048) \le \dfrac{716.77}{2048} \approx 35.0\% < 36\%$。

</div>
</details>

<details class="problem-details">
<summary>自测题 2：3D PDE 求解器在 PC / TC / MC 三种扩展体制下的定量权衡</summary>
<div class="details-body" markdown="1">

**题目**：一个 3D PDE 显式网格求解器在 $P = 1$ 个节点上求解 $N \times N \times N$ 网格耗时 $T_1 = 100\text{ s}$，恰好占满单节点 $64\text{ GB}$ 主存；已知单节点尺度下通信因子 $\gamma / N = 0.01$。现将系统扩容至 $P = 64$ 个同构节点（总内存 $4096\text{ GB}$），采用 $4 \times 4 \times 4$ 立方体划分。假设收敛所需迭代步数与网格边长 $K$ 成正比（即总工作量 $W \propto K^4$）：

1. 分别计算在 **PC**（固定 $N$）、**TC**（理想计算时间固定 $100\text{ s}$）与 **MC**（每节点占满 $64\text{ GB}$）下，缩放边长倍数 $K/N$、并行效率 $E(64)$、对应吞吐/强扩展加速比以及**实际挂钟运行时间** $T_{64} = T_{\text{comp}} / E(64)$；
2. 从几何与复杂度角度解释：为何 MC 拿到了三者最高的加速比，却让科学家等待了最长的时间？

---

**分步解析**：

1. **逐项定量计算**（$P = 64 \implies P^{1/3} = 4,\; P^{1/4} = 2\sqrt{2} \approx 2.828,\; P^{1/12} = \sqrt{2} \approx 1.414$）：
   - **PC 强扩展**（$K/N = 1$）：
     - 通信开销项：$6 \dfrac{\gamma}{N} P^{1/3} = 6 \times 0.01 \times 4 = 0.24$
     - 并行效率与耗时：$E_{\text{PC}}(64) = \dfrac{1}{1.24} \approx 80.65\%$，$S_{\text{PC}} = 64 \times 0.8065 \approx 51.6\times$，$T_{64}^{\text{PC}} = \dfrac{100 / 64}{0.8065} \approx \mathbf{1.94\text{ s}}$。
   - **TC 时间受限扩展**（$K^4 / 64 = N^4 \implies K/N = P^{1/4} \approx 2.828$）：
     - 通信开销项：$6 \dfrac{\gamma}{N} P^{1/12} = 6 \times 0.01 \times 1.414 \approx 0.0849$
     - 并行效率与耗时：$E_{\text{TC}}(64) = \dfrac{1}{1.0849} \approx 92.18\%$，吞吐加速比 $S_{\text{TC}} \approx 64 \times 0.9218 \approx 59.0\times$，计入通信开销后实际耗时约 $100 / 0.9218 \approx \mathbf{108.5\text{ s}}$（若硬性卡死 $100\text{ s}$ 墙钟，可将 $K/N$ 微降至约 $2.77$）。
   - **MC 内存受限扩展**（$K^3 = 64 N^3 \implies K/N = P^{1/3} = 4$）：
     - 通信开销项：$6 \dfrac{\gamma}{N} = 6 \times 0.01 = 0.06$（与 $P$ 无关！）
     - 并行效率与吞吐加速比：$E_{\text{MC}}(64) = \dfrac{1}{1.06} \approx \mathbf{94.34\%}$，$S_{\text{MC}} = 64 \times 0.9434 \approx \mathbf{60.4\times}$。
     - **实际挂钟时间**：边长扩大 $4\times$ 使总计算量膨胀 $4^4 = 256\times$，平摊到 64 节点后单节点理想计算时间为 $100 \times 256 / 64 = 400\text{ s}$，再计入通信效率得 $T_{64}^{\text{MC}} = 400 / 0.9434 \approx \mathbf{424.0\text{ s}}$！

2. **物理根因**：MC 锁死了每节点负责的子块尺寸恒为 $N \times N \times N$，表面积-体积比不变，因此通信占比压至最低（$6\%$）、机器算力兑现率最高（$60.4\times$）；但三维网格边长放大 $4\times$ 同步要求迭代步数放大 $4\times$，导致总工作量增长阶数（$K^4$）高于节点扩展阶数（$K^3$），挂钟等待时间必然按 $O(P^{1/3})$ 增长 $4.24\times$。

</div>
</details>

<details class="problem-details">
<summary>自测题 3：Roofline 脊点、High Watermarks 扰动与 perf 汇编滑移联合排障</summary>
<div class="details-body" markdown="1">

**题目**：在一台 16 核服务器（FP32 峰值算力 $P_{\text{peak}} = 2.0\text{ TFLOP/s}$，持续 DRAM 带宽 $B_{\text{peak}} = 100\text{ GB/s}$）上运行多线程稀疏图特征聚合内核，实测算力仅 $18\text{ GFLOP/s}$。你依次开展三项诊断实验：
- **实验 A（High Watermark）**：将内层循环的浮点乘加替换为 10 倍数量的纯寄存器 FMA 指令，总耗时仅增加 $1.2\%$。
- **实验 B（High Watermark）**：删去热循环中的 `#pragma omp atomic` 后总耗时下降 $42\%$；随后将 `float** feat` 改为扁平连续数组 `float (*feat)[8]`，耗时又进一步下降 $38\%$。
- **实验 C（`perf record`）**：原始程序反汇编显示，在 `lock cmpxchg` 紧随其后的 `jne` 指令上聚集了 $31\%$ 的 `cycles` 采样。

请回答：
1. 计算该机器的 Roofline 脊点 $I^*$，结合实验 A 判定原始内核所处的瓶颈区域；
2. 解释为何实验 C 中 $31\%$ 的采样落在极廉价的分支指令 `jne` 上而非 `lock cmpxchg`；
3. 从 Roofline 几何与硬件微架构双重视角，解释实验 B 两项改动带来巨幅加速的底层机理。

---

**分步解析**：

1. **脊点与瓶颈定位**：
   $$I^* = \frac{P_{\text{peak}}}{B_{\text{peak}}} = \frac{2000\text{ GFLOP/s}}{100\text{ GB/s}} = 20\text{ FLOP/Byte}$$
   实验 A 追加 10 倍纯算术指令后耗时几乎不变（$+1.2\%$），证明算术流水线绝大多数周期处于饥饿空转状态，内核绝非 Compute-Bound，而是深陷 Roofline 左侧的**访存延迟与同步受限区**（实测 $18\text{ GFLOP/s}$ 甚至远低于 DRAM 带宽斜坡屋顶，表明并发效率被同步串行与指针追逐延迟严重拖垮）。

2. **`jne` 热点假象的微架构根源（中断滑移 Skid）**：
   x86-64 缺乏硬件浮点原子加，`#pragma omp atomic` 展开为 `lock cmpxchg` 自旋循环。该指令不仅触发跨核 MESI 缓存行独占权乒乓，还会串行化核心的 Store Buffer，造成数十至数百周期停顿。因硬件 PMU 计数器溢出到送达 PMI 中断存在微架构延迟，内核记录 PC 时流水线已滑过 `lock cmpxchg` 停留在紧邻的比较/跳转指令 `jne` 上，导致停顿周期被“错记”于 `jne`。

3. **两项优化的微架构收益机理**：
   - **消除 `#pragma omp atomic`（改用 Pull 入边归约或线程私有归约）**：清除跨核缓存行写失效风暴与 CAS 失败重试，使内核在 Roofline 图上从屋顶下方大幅向上抬升，逼近真实带宽屋顶。
   - **将 `float** feat` 重构为 `float (*feat)[8]`**：消除外层指针数组的随机 DRAM 间接解引用，将每次特征读取由“两跳串行依赖指针追逐”降为“单跳 ALU 地址偏移直达”，释放乱序引擎的内存级并行（MLP），同时把单个顶点的 8 个 `float`（32 B）连续打包进同一条 64 B 缓存行，成倍削减无效 DRAM 传输字节、直接抬升有效算术强度 $I$！

</div>
</details>

<details class="problem-details">
<summary>自测题 4：缩尺保真失真量化与聚合缓存相变判定</summary>
<div class="details-body" markdown="1">

**题目**：
1. 在 Assignment 2 圆形渲染器中，原场景画布为 $1024 \times 1024$，包含 $10{,}000$ 个均匀分布且半径按画布归一化坐标定义的圆，Tile 尺寸固定为 $16 \times 16$ 像素。若开发者为图省事直接把画布缩小为 $512 \times 512$（面积缩至 $1/4$）而保持 $10{,}000$ 个圆不变，请对比以下两项指标的变化：（a）每个 Tile 覆盖的归一化场景面积及平均落入的圆数量；（b）全图“圆-Tile 过滤测试次数”与“像素着色总工作量”的比值。若改用全尺寸画布的 $512 \times 512$ 局部裁剪（Crop），这两项指标如何变化？
2. 某 2D Stencil 程序单核运行总工作集 $W_{\text{set}} = 12\text{ MB}$；测试机每核私有 L2 缓存为 $2\text{ MB}$，共享 L3 禁用。已知每元素计算 $t_c = 4\text{ ns}$，命中 L2 访存 $t_{\text{cache}} = 6\text{ ns}$，DRAM 访存 $t_{\text{dram}} = 60\text{ ns}$。若 8 核并行时每核通信摊销开销为 $2\text{ ns/元素}$，估算 8 核强扩展表观加速比，并说明应如何用 `perf` 验证这是合法缓存相变而非 Swap Bug。

---

**分步解析**：

1. **渲染器缩尺失真对比**：
   - **直接缩小画布至 $512 \times 512$**：
     - Tile 总数从 $64 \times 64 = 4096$ 降至 $32 \times 32 = 1024$（缩至 $1/4$），故**每个固定 $16 \times 16$ 像素 Tile 覆盖的归一化场景面积膨胀 $4\times$**，落入单个 Tile 的平均圆数也随之显著膨胀（边界圆覆盖率升高，局部共享内存列表更易溢出或产生更高原子写入冲突）。
     - 像素着色工作量按画布面积缩至 $1/4$，而圆的绝对总数仍为 $10{,}000$，因此若每个圆需遍历固定比例或全局过滤步骤，**过滤/预处理阶段相对像素着色的耗时占比被严重扭曲放大**，你在小图上拼命优化的瓶颈可能在大图上根本不是主瓶颈！
   - **改用 $512 \times 512$ 局部 Crop（裁剪窗口）**：
     - 裁剪区域内每个 $16 \times 16$ Tile 对应的归一化物理面积、单 Tile 平均圆数、每像素平均覆盖深度与全图完全一致；仅处理落入裁剪框内的约 $1/4$ 场景圆与 $1/4$ 像素，**阶段耗时占比、负载分布与缓存工作集特征实现高度保真**。

2. **8 核缓存相变加速比计算与验证**：
   - **相变判定**：单核时 $W_{\text{set}} = 12\text{ MB} > 2\text{ MB}$，每轮全部回退 DRAM；8 核分块后每核工作集 $12 / 8 = 1.5\text{ MB} \le 2\text{ MB}$，完全驻留私有 L2！
   - **表观加速比估算**：
     $$\text{Speedup}(8) \approx 8 \times \frac{t_c + t_{\text{dram}}}{t_c + t_{\text{cache}} + t_{\text{comm/elem}}} = 8 \times \frac{4 + 60}{4 + 6 + 2} = 8 \times \frac{64}{12} \approx \mathbf{42.7\times}$$
     远超 $8\times$ 的强超线性加速。
   - **验证手法**：先用 `/usr/bin/time` 确认单核与 8 核均满足 `0major pagefaults` 与 `0swaps`（排除磁盘换页伪超线性）；再用 `perf stat -e l2_rqsts.miss`（或 `LLC-load-misses`）验证 8 核下的总缓存未命中次数较单核呈数量级暴跌；最后尝试在单核代码中加入 2D Cache Blocking（块大小 $\le 1.5\text{ MB}$），检验单核基线本身是否可借局部性大幅提速，以报告诚实、严谨的强扩展加速比。

</div>
</details>

---

**知识图谱衔接**：至此，模块 I（处理器微架构、并行编程抽象、性能优化与量化评估）已全部闭环——你在 [Lecture 08](../08_progperf2/) 亲眼见识了伪共享与缓存行流量放大，又在本讲通过 `perf` 反汇编直击了 `lock cmpxchg` 引发的核间停顿风暴。从下一讲 [Lecture 10：监听缓存一致性协议](../10_cachecoherence/) 起，我们将正式掀开硬件黑盒，进入模块 II，从电路状态机层彻底剖析 MSI / MESI 协议、目录一致性、片上互连网络与 [Lecture 16：硬件同步原语与锁实现](../16_synchronization/) 的底层真相。
