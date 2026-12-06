本精学指南针对 **CMU 15-418/15-618 Lecture 09（并行程序性能量化分析与负载驱动评估）** 进行体系结构级深度展开。你将不仅掌握课件全部 60 页的实验方法与 `perf` 汇编剖析技巧，更将从第一性原理出发，严格证明 **Brent 定理**、统一推导 **Amdahl / Gustafson 与 PC / TC / MC 三种扩展模型**在 2D/3D PDE 与 GEMM 上的精确效率方程、量化拆解**超线性加速的缓存容量相变条件**，并把**高水位线（High Watermarks）实验**精准映射到 **Roofline 脊点诊断模型**上。

---

## 一、课程定位与性能工程全景图

在 Lecture 06–08 中，我们已经学习了并行分解四步法、负载均衡与任务窃取、缓存分块与消除伪共享等具体优化手法；而在 Lecture 10 及之后，课程将深入缓存一致性、目录协议、互连网络与硬件同步机制。**Lecture 09 正处于软件优化与硬件体系结构的枢纽位置**：它解决的核心工程问题是——**在写下任何一行优化代码或流片一颗十亿美元级的并行处理器之前，如何用数学模型界定性能天花板，又如何用硬件计数器精确归因每一纳秒的瓶颈？**

```text
+------------------------------------------------------------------------------+
|                   并行程序与架构性能量化分析闭环（Lecture 09）                   |
+------------------------------------------------------------------------------+
| 1. 理论天花板界定        2. 扩展体制建模            3. 实测与微架构归因          |
|  - Work/Span DAG         - PC (强扩展, N固定)       - High Watermarks 扰动法   |
|  - Brent 定理双边紧界     - TC (时间受限, T固定)     - top / /usr/bin/time     |
|  - Amdahl vs Gustafson   - MC (内存受限, M∝P)       - gprof 调用图热点         |
|  - Roofline 脊点 I*      - 缓存相变与缩尺保真        - perf PMU + 汇编滑移剖析  |
+------------------------------------------------------------------------------+
```

<div class="callout" markdown="1">
**核心工程信条（Slide 27 & 31）**：永远先实现最简洁、正确的并行基线，再通过测量建立假设。脱离硬件计数器的盲目优化极易陷入“优化了仅占总耗时 2% 的冷路径”或“在非真实工作集规模下调优”的陷阱。
</div>

---

## 二、Work-Span（DAG）模型与 Brent 定理的严格证明

### 2.1 并行计算的 DAG 形式化定义

任意确定性并行计算的动态执行轨迹都可表示为一个有向无环图（Directed Acyclic Graph, DAG）$G = (V, E)$：
- 每个顶点 $u \in V$ 代表一个单位时间（1 cycle 或 1 步）的原子操作；
- 每条有向边 $(u, v) \in E$ 代表数据依赖或控制依赖（$v$ 必须在 $u$ 完成后才能就绪）。

由此定义三个刻画算法固有并行性的硬件无关不变量：
1. **工作量（Work，$W$ 或 $T_1$）**：图中顶点总数 $T_1 = |V|$，即单处理器顺序执行所有节点所需的总步数。
2. **跨度 / 关键路径长度（Span，$D$ 或 $T_\infty$）**：从任意入度为 0 的源点到任意出度为 0 的汇点的**最长有向路径所含顶点数**，即拥有无限多处理器时的理论最短步数。
3. **平均并行度（Parallelism，$\bar{P}$）**：
   $$\bar{P} = \frac{T_1}{T_\infty}$$
   它表示在关键路径的每一步上平均可以并发执行的操作数。

```text
                [v0]                 <-- 第 1 层（串行入口）
               /    \
            [v1]    [v2]             <-- 第 2 层（宽度 2）
           /  |      |  \
        [v3][v4]   [v5][v6]          <-- 第 3 层（宽度 4）
           \  |      |  /
            [v7]    [v8]             <-- 第 4 层（宽度 2）
               \    /
                [v9]                 <-- 第 5 层（串行归约出口）

  Work (T_1) = 10 个节点    Span (T_inf) = 5（最长路径 5 个节点）
  平均并行度  = T_1 / T_inf = 10 / 5 = 2.0
```

### 2.2 Brent 定理的完整数学证明

**定理（Brent's Theorem）**：在理想并行机（忽略调度、同步与通信开销）上，使用任意**贪心调度器（Greedy Scheduler）**——即在每一个时间步，只要就绪节点数 $r \ge P$ 就调度满 $P$ 个节点执行，若 $r < P$ 则将全部 $r$ 个就绪节点同时执行——在 $P$ 个处理器上的执行时间 $T_P$ 严格满足：

$$\max\left(\frac{T_1}{P},\; T_\infty\right) \le T_P \le \frac{T_1 - T_\infty}{P} + T_\infty \le \frac{T_1}{P} + T_\infty$$

**证明**：

**（一）下界证明（工作量定律与跨度定律）**
- 每个时间步至多执行 $P$ 个节点，要在 $T_P$ 步内完成全部 $T_1$ 个节点，必有 $P \cdot T_P \ge T_1 \implies T_P \ge \frac{T_1}{P}$。
- 拥有 $P$ 个处理器的机器不可能比拥有 $\infty$ 个处理器的机器更快，因为最长依赖链上的节点必须严格串行执行，故 $T_P \ge T_\infty$。
- 合并两者即得下界：
  $$T_P \ge \max\left(\frac{T_1}{P},\; T_\infty\right)$$

**（二）上界证明（满载步与未满载步划分法）**
将贪心调度器实际经历的 $T_P$ 个时间步划分为两类互不相交的集合：
- **满载步（Complete Steps）**：该步恰好执行了 $P$ 个节点，设其总数为 $c$；
- **未满载步（Incomplete Steps）**：该步严格少于 $P$ 个节点（且至少为 $1$ 个节点，因为 DAG 尚未完成），设其总数为 $i$。

显然总步数 $T_P = c + i$。

1. **界定未满载步数 $i$**：
   考虑任意一个未满载步 $t$ 发生前，尚未执行完的剩余子图 $G_t$。由于贪心调度器在步骤 $t$ 仅执行了 $r_t < P$ 个节点，这说明**在步骤 $t$ 开始时，$G_t$ 中所有入度为 $0$（即全部前驱已完工、处于就绪态）的节点都被全部执行完毕**。
   现在考察 $G_t$ 中任意一条最长路径（其长度等于 $G_t$ 的当前跨度 $D(G_t)$）。该最长路径的**第一个节点**在 $G_t$ 中的入度必然为 $0$（否则可向前延长路径，与最长性矛盾），因此该首节点必然在步骤 $t$ 被执行并从剩余图中移除！
   这意味着：**每一个未满载步都会使剩余 DAG 的跨度严格减少至少 $1$**，即 $D(G_{t+1}) \le D(G_t) - 1$。
   因为初始跨度为 $D(G_0) = T_\infty$，而完工时剩余跨度为 $0$，所以未满载步的总数必然满足：
   $$i \le T_\infty$$

2. **界定满载步数 $c$**：
   每个满载步精确消耗 $P$ 个节点，而每个未满载步至少消耗 $1$ 个节点。因此所有步消耗的节点总数满足：
   $$c \cdot P + i \cdot 1 \le T_1 \implies c \le \frac{T_1 - i}{P}$$

3. **合并总时间 $T_P$**：
   $$T_P = c + i \le \frac{T_1 - i}{P} + i = \frac{T_1}{P} + i\left(1 - \frac{1}{P}\right)$$
   由于 $1 - \frac{1}{P} \ge 0$ 且 $i \le T_\infty$，代入 $i = T_\infty$ 放缩得紧上界：
   $$T_P \le \frac{T_1}{P} + T_\infty\left(1 - \frac{1}{P}\right) = \frac{T_1 - T_\infty}{P} + T_\infty \le \frac{T_1}{P} + T_\infty \quad \blacksquare$$

<div class="callout" markdown="1">
**Brent 定理的工程含义与隐藏假设**：
1. **近似最优性**：因为 $\frac{T_1}{P} + T_\infty \le 2 \max\left(\frac{T_1}{P}, T_\infty\right)$，任何贪心调度器都能保证在理论最优时间的 **2 倍以内**；且只要满足**并行度裕量条件（Parallel Slackness）** $T_1 / T_\infty \gg P$，即 $T_\infty \ll T_1 / P$，就能实现接近线性的加速比 $T_P \approx T_1 / P$。
2. **真实硬件的四大背离源**：Brent 定理假设每个操作耗时恒为 1 且零通信/零调度成本；在真实多核/GPU 上，（a）缓存未命中导致同一节点在不同调度下耗时相差 100 倍；（b）工作窃取队列锁与同步屏障引入额外临界区；（c）片上互连与 DRAM 带宽受限使 $P$ 个并发访存无法同时完成；（d）并行算法往往比最优串行算法产生额外的冗余工作量（Work Inflation，$W_P > W_1$）。
</div>

---

## 三、Amdahl 定律、Gustafson 定律与 PC / TC / MC 扩展效率精确推导

### 3.1 Amdahl 与 Gustafson 的统一数学视角

很多教材将 Amdahl 定律（悲观强扩展）与 Gustafson 定律（乐观弱扩展）描绘为相互对立的法则，实际上**它们描述的是同一个执行时间方程在不同约束截面上的投影**。

设程序由串行工作量 $W_s$（无法并行）与可完美并行的工作量 $W_p$ 组成：
- **Amdahl 截面（固定总工作量 $W_s + W_p = 1$，令串行比例 $s = W_s$）**：
  $$T_1 = s + (1 - s) = 1, \quad T_P = s + \frac{1 - s}{P} \implies S_{\text{Amdahl}}(P) = \frac{1}{s + \frac{1 - s}{P}}$$
  即使 $P \to \infty$，加速比也被锁死在 $1/s$。Slide 42 在性能剖析中正是用这一公式指导热点优化：若某函数耗时占 $1 - s$、将其优化提速 $p$ 倍，则全局加速比为 $\frac{1}{s + (1 - s)/p}$。

- **Gustafson 截面（固定 $P$ 核挂钟时间 $T_P = 1$，将并行工作量按 $P$ 线性放大至 $P \cdot W_p'$）**：
  令 $P$ 核运行时串行耗时占比为 $s' = W_s / T_P$，并行耗时占比为 $1 - s' = W_p' / T_P$。若将这份放大后的总工作量搬回单核执行，耗时为 $T_1^{\text{scaled}} = s' + P(1 - s')$，因此：
  $$S_{\text{Gustafson}}(P) = \frac{T_1^{\text{scaled}}}{T_P} = s' + P(1 - s') = P - s'(P - 1)$$

**两者的精确映射关系**：如果把 Gustafson 放大后的问题视为一个固定规模问题，则其在该规模下的真实串行占比为：
$$s_{\text{eff}}(P) = \frac{s'}{s' + P(1 - s')}$$
将其代回 Amdahl 公式 $S = \frac{1}{s_{\text{eff}} + (1 - s_{\text{eff}})/P}$，化简后精确得到 $s' + P(1 - s') = S_{\text{Gustafson}}(P)$！因此，**Gustafson 并未推翻 Amdahl，而是指出：只要问题规模随 $P$ 增长使串行占比 $s_{\text{eff}}(P)$ 按 $O(1/P)$ 衰减，Amdahl 的天花板就会随 $P$ 同步抬高**。

### 3.2 三种资源约束（PC / TC / MC）在 2D PDE、3D PDE 与 GEMM 上的精确效率方程

在真实并行系统中，制约扩展的不仅是串行比例 $s$，更重要的是**通信-计算比（Communication-to-Computation Ratio）**。设单核执行计算的时间为 $T_{\text{comp}}$，每核通信开销为 $T_{\text{comm}} = \gamma \cdot N_{\text{comm}}$（其中 $\gamma$ 为单位数据通信时间与单位计算时间之比，反映互连带宽与算力失配度）。忽略启动延迟时，并行效率可精确写为：

$$E(P) = \frac{T_{\text{comp}}}{T_{\text{comp}} + T_{\text{comm}}} = \frac{1}{1 + \gamma \cdot R_{\text{c/c}}(P)}, \quad \text{其中 } R_{\text{c/c}}(P) = \frac{N_{\text{comm}}}{N_{\text{comp}}}$$

![Slide 15：时间受限扩展（TC）经典案例——LSST 每 15 秒采集 30 亿像素巡天图像，在固定时间窗口内用更强算力运行更精密的检测算法](/assets/images/09_p_analysis_s15.png)

下面我们对科学计算与 AI 基础设施中最具代表性的三类内核——**2D PDE 求解器（Slide 18–19）**、**3D PDE 求解器**与 **2D 分块稠密矩阵乘法（GEMM，如 Cannon/SUMMA 算法）**——分别推导其在 **PC（固定 $N$）**、**TC（固定挂钟时间 $T$）**与 **MC（固定单核内存 $M/P$，总内存 $M \propto P$）** 三种约束下的缩放尺寸 $K(P)$、运行时间、通信-计算比 $R_{\text{c/c}}(P)$ 与并行效率 $E(P)$。

#### （1）2D PDE 网格求解器（$K \times K$ 网格，2D $\sqrt{P}\times\sqrt{P}$ 划分）
- 内存需求：$M(K) = \Theta(K^2)$；单轮每核计算 $K^2/P$、边界通信 $4K/\sqrt{P}$；收敛迭代步数 $\Theta(K)$，总工作量 $W(K) = \Theta(K^3)$。
- 每轮（亦即全程）通信-计算比通用公式：
  $$R_{\text{c/c}}^{\text{2D}} = \frac{4 K / \sqrt{P}}{K^2 / P} = \frac{4\sqrt{P}}{K}$$
- 代入三种约束解出缩放边长 $K$：
  - **PC（$K = N$）**：$T_P = \Theta(N^3 / P)$，$R_{\text{c/c}} = \frac{4\sqrt{P}}{N} = \Theta(P^{1/2})$，效率 $E_{\text{PC}}(P) = \frac{1}{1 + 4\gamma \sqrt{P}/N}$。
  - **TC（$K^3 / P = N^3 \implies K = N P^{1/3}$）**：$T_P = \Theta(N^3)$，$R_{\text{c/c}} = \frac{4\sqrt{P}}{N P^{1/3}} = \frac{4 P^{1/6}}{N} = \Theta(P^{1/6})$，效率 $E_{\text{TC}}(P) = \frac{1}{1 + 4\gamma P^{1/6}/N}$。
  - **MC（$K^2 / P = N^2 \implies K = N P^{1/2}$）**：$T_P = \Theta\left(\frac{(N P^{1/2})^3}{P}\right) = \Theta(N^3 P^{1/2})$，**$R_{\text{c/c}} = \frac{4\sqrt{P}}{N \sqrt{P}} = \frac{4}{N} = \Theta(1)$（与 $P$ 无关！）**，效率恒定 $E_{\text{MC}}(P) = \frac{1}{1 + 4\gamma/N}$。

![Slide 19：2D 网格求解器在 PC、TC、MC 三种约束下的复杂度对比与通信-计算比演化规律](/assets/images/09_p_analysis_s19.png)

#### （2）3D PDE 网格求解器（$K \times K \times K$ 网格，3D $P^{1/3}\times P^{1/3}\times P^{1/3}$ 立方体划分）
- 内存需求：$M(K) = \Theta(K^3)$；收敛迭代步数 $\Theta(K)$，总工作量 $W(K) = \Theta(K^4)$。
- 单核计算体素数 $K^3 / P$，单核需与 6 个邻面交换边界，通信面元数为 $6 (K / P^{1/3})^2 = 6 K^2 / P^{2/3}$。
- 通信-计算比通用公式（表面积-体积比）：
  $$R_{\text{c/c}}^{\text{3D}} = \frac{6 K^2 / P^{2/3}}{K^3 / P} = \frac{6 P^{1/3}}{K}$$
- 代入三种约束：
  - **PC（$K = N$）**：$T_P = \Theta(N^4/P)$，$R_{\text{c/c}} = \frac{6 P^{1/3}}{N}$，效率 $E_{\text{PC}}(P) = \frac{1}{1 + 6\gamma P^{1/3}/N}$。
  - **TC（$K^4 / P = N^4 \implies K = N P^{1/4}$）**：$T_P = \Theta(N^4)$，$R_{\text{c/c}} = \frac{6 P^{1/3}}{N P^{1/4}} = \frac{6 P^{1/12}}{N}$，效率 $E_{\text{TC}}(P) = \frac{1}{1 + 6\gamma P^{1/12}/N}$。
  - **MC（$K^3 / P = N^3 \implies K = N P^{1/3}$）**：$T_P = \Theta\left(\frac{(N P^{1/3})^4}{P}\right) = \Theta(N^4 P^{1/3})$，**$R_{\text{c/c}} = \frac{6 P^{1/3}}{N P^{1/3}} = \frac{6}{N} = \Theta(1)$**，效率恒定 $E_{\text{MC}}(P) = \frac{1}{1 + 6\gamma / N}$。

#### （3）稠密矩阵乘法 GEMM（$C = A \times B$，维度 $K \times K$，2D Cannon / SUMMA 网格划分）
- 内存需求：$M(K) = 3 K^2 = \Theta(K^2)$；总工作量 $W(K) = 2 K^3 = \Theta(K^3)$。
- 在 $\sqrt{P}\times\sqrt{P}$ 处理器网格上，每核持有 $K/\sqrt{P} \times K/\sqrt{P}$ 的子块；通过 $\sqrt{P}$ 步移位/广播，每核总计计算 $2 K^3 / P$ 次浮点运算，通信传输 $2 \sqrt{P} \cdot (K/\sqrt{P})^2 = 2 K^2 / \sqrt{P}$ 个矩阵元素。
- 通信-计算比通用公式：
  $$R_{\text{c/c}}^{\text{GEMM}} = \frac{2 K^2 / \sqrt{P}}{2 K^3 / P} = \frac{\sqrt{P}}{K}$$
- 由于 GEMM 的内存-工作量指数结构 $(O(K^2), O(K^3))$ 与 2D PDE 求解器完全同构，它在三种约束下的扩展行为如下表汇总：

| 负载类型 | 约束模式 | 缩放尺寸 $K(P)$ | 理想运行时间 $T_P$ | 通信-计算比 $R_{\text{c/c}}(P)$ | 并行效率 $E(P)$（通信模型） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **2D PDE** | **PC**（强扩展） | $N$ | $\Theta(N^3 / P)$ | $\frac{4 P^{1/2}}{N}$ | $\left(1 + 4\gamma P^{1/2}/N\right)^{-1}$ |
| ($M\!\propto\!K^2, W\!\propto\!K^3$) | **TC**（固定时间） | $N P^{1/3}$ | $\Theta(N^3)$（恒定） | $\frac{4 P^{1/6}}{N}$ | $\left(1 + 4\gamma P^{1/6}/N\right)^{-1}$ |
| | **MC**（$M\!\propto\!P$） | $N P^{1/2}$ | $\Theta(N^3 P^{1/2})$（增长） | $\frac{4}{N}$（恒定） | $\left(1 + 4\gamma / N\right)^{-1}$（恒定！） |
| **3D PDE** | **PC**（强扩展） | $N$ | $\Theta(N^4 / P)$ | $\frac{6 P^{1/3}}{N}$ | $\left(1 + 6\gamma P^{1/3}/N\right)^{-1}$ |
| ($M\!\propto\!K^3, W\!\propto\!K^4$) | **TC**（固定时间） | $N P^{1/4}$ | $\Theta(N^4)$（恒定） | $\frac{6 P^{1/12}}{N}$ | $\left(1 + 6\gamma P^{1/12}/N\right)^{-1}$ |
| | **MC**（$M\!\propto\!P$） | $N P^{1/3}$ | $\Theta(N^4 P^{1/3})$（增长） | $\frac{6}{N}$（恒定） | $\left(1 + 6\gamma / N\right)^{-1}$（恒定！） |
| **2D GEMM** | **PC**（强扩展） | $N$ | $\Theta(N^3 / P)$ | $\frac{P^{1/2}}{N}$ | $\left(1 + \gamma P^{1/2}/N\right)^{-1}$ |
| ($M\!\propto\!K^2, W\!\propto\!K^3$) | **TC**（固定时间） | $N P^{1/3}$ | $\Theta(N^3)$（恒定） | $\frac{P^{1/6}}{N}$ | $\left(1 + \gamma P^{1/6}/N\right)^{-1}$ |
| | **MC**（$M\!\propto\!P$） | $N P^{1/2}$ | $\Theta(N^3 P^{1/2})$（增长） | $\frac{1}{N}$（恒定） | $\left(1 + \gamma / N\right)^{-1}$（恒定！） |

**深层洞察**：
1. 为什么 3D PDE 在 PC 下的效率衰减（$P^{1/3}$）慢于 2D PDE（$P^{1/2}$）？因为高维几何体的表面积/体积比随分块细化恶化得更慢。
2. 为什么 **MC 扩展在三类负载中都能维持与 $P$ 无关的恒定通信-计算比与恒定并行效率**？因为在 MC 下单核持有的子块物理尺寸始终固定为 $N \times N$（或 $N\times N\times N$），局部块的计算-通信比完全不变！但工程师必须警惕 MC 隐藏的时间代价：只要算法的时间复杂度 $W(K)$ 高于空间复杂度 $M(K)$（如 $K^3$ vs $K^2$ 或 $K^4$ vs $K^3$），MC 扩展的运行时间必然随 $P$ 增长（$\Theta(P^{1/2})$ 或 $\Theta(P^{1/3})$）。
3. **缩尺调优保真原则（Slides 23–25）**：在缩小问题规模做开发调试时，必须保持阶段占比、工作集算术强度与参数物理耦合。对于渲染类空间问题（Assignment 2），直接缩小分辨率会扭曲 Tile 过滤与像素着色的比例，正确做法是**对全尺寸图像进行局部裁剪（Crop）**；对于时间演化物理模拟（Barnes-Hut），引力聚团会随时间改变密度，正确做法是**抽取模拟初期与末期的代表性时间步窗口**。

---

## 四、超线性加速（Super-linear Speedup）解剖：合法硬件相变 vs 测量 Bug

在强扩展测试中，偶尔会测出 $\text{Speedup}(P) = T_1 / T_P > P$（即并行效率 $E(P) > 100\%$）。这是否违背了工作量定律 $T_P \ge T_1 / P$？答案是：**工作量定律假设单核与 $P$ 核的“单位操作平均执行时间”完全相同；而当 $P$ 核带来了 $P$ 倍的聚合私有缓存容量时，该假设被物理硬件打破！**

![Slide 9：问题规模与机器规模交互图解——过小导致开销主导，过大触发单核缓存溢出与多核超线性加速](/assets/images/09_p_analysis_s09.png)

### 4.1 聚合缓存容量效应（Aggregate Cache Capacity Effect）的量化模型

设每个处理器核心拥有容量为 $C_{\text{core}}$ 的私有缓存（如每核 1 MB L2 Cache），固定问题的工作集大小为 $W_{\text{set}}$（例如一个需要反复遍历多轮的 $N \times N$ 网格或矩阵工作集）：

```text
  P = 1 (单核):                              P = 8 (8 核分块):
  +-----------------------------+           +-------+ +-------+ ... +-------+
  |   W_set = 6 MB 全部在单核    |           |0.75MB | |0.75MB |     |0.75MB |
  +-----------------------------+           +-------+ +-------+     +-------+
          | (远超 1 MB L2)                      |         |             |
          v                                     v         v             v
  +-------------+                           +-------+ +-------+     +-------+
  |  L2 = 1 MB  | --> 剧烈 Capacity Miss     | L2 1M | | L2 1M | ... | L2 1M |
  +-------------+     每轮全部回退 DRAM      +-------+ +-------+     +-------+
          |           (~200 cycles)         工作集完全驻留私有 L2！(仅 ~12 cycles)
          v
  [ DRAM 主存 ]                             --> 单核平均访存耗时骤降，触发合法超线性加速！
```

定量计算该相变：假设每次迭代对每个数据元素的纯计算耗时为 $t_c$，若命中私有缓存的访存耗时为 $t_{\text{cache}}$，未命中访问 DRAM 的耗时为 $t_{\text{dram}}$（通常 $t_{\text{dram}} \gg t_{\text{cache}}$）：
- 当 $W_{\text{set}} > C_{\text{core}}$（单核放不下，缓存颠簸）时：
  $$T_1 = W \cdot (t_c + t_{\text{dram}})$$
- 当 $W_{\text{set}} / P \le C_{\text{core}}$（$P$ 核聚合缓存 $P \cdot C_{\text{core}} \ge W_{\text{set}}$，每核子块完全装入私有缓存）时，忽略冷启动与少量边界通信 $T_{\text{comm}}$：
  $$T_P \approx \frac{W}{P} \cdot (t_c + t_{\text{cache}}) + T_{\text{comm}}$$
- 此时测得的加速比为：
  $$\text{Speedup}(P) = \frac{T_1}{T_P} \approx P \cdot \frac{t_c + t_{\text{dram}}}{t_c + t_{\text{cache}} + \frac{P}{W}T_{\text{comm}}}$$

只要 $\frac{t_c + t_{\text{dram}}}{t_c + t_{\text{cache}}} > 1 + \frac{P \cdot T_{\text{comm}}}{W(t_c + t_{\text{cache}})}$，就会**合法且可复现地出现 $\text{Speedup}(P) > P$**！例如若 $t_c = 5$ ns、$t_{\text{dram}} = 50$ ns、$t_{\text{cache}} = 4$ ns，即使在 $P=8$ 时存在 20% 通信开销，表观加速比也能高达 $8 \times \frac{55}{9 \times 1.2} \approx 40.7\times$（远超 $8\times$）。

### 4.2 合法物理机制 vs 伪超线性（测量 Bug）对照诊断表

工程师在论文或基准测试中遇到超线性加速时，**绝不可直接欢呼**，必须逐项核查其属于哪一类：

| 类别 | 具体成因 | 底层机理 | 验证方法 / 处置准则 |
| :--- | :--- | :--- | :--- |
| **合法物理效应** | **聚合 L2/L3 缓存容量效应** | $W_{\text{set}} > C_{\text{core}}$ 且 $W_{\text{set}}/P \le C_{\text{core}}$，消除容量未命中。 | 用 `perf stat -e LLC-load-misses` 对比 $P=1$ 与 $P$ 核的总缺失次数是否骤降；或尝试在单核代码中加入 Cache Blocking（分块）看单核基线是否本可提速！ |
| **合法物理效应** | **聚合 TLB 覆盖提升** | 多核拥有 $P$ 倍私有 TLB 表项，减少页表遍历（Page Walk）停顿。 | 检查 `perf stat -e dTLB-load-misses`；启用 Huge Pages（2MB/1GB）复测。 |
| **合法算法效应** | **并行搜索提前终止** | 分支定界 / 启发式搜索中，某工作线程率先找到最优解并通知其余线程剪枝。 | 统计各次运行展开的节点总数（可能依赖随机搜索序，需多次运行取均值并检查是否可转化为单核交错搜索）。 |
| **伪超线性（Bug）** | **单机主存溢出触发磁盘 Swap** | Slide 8 警示：单机内存放不下工作集导致疯狂换页抖动，多节点聚合内存避免了磁盘 I/O。 | 用 `/usr/bin/time` 检查 `major pagefaults` 与 `swaps` 是否非零！此类场景应改用 MC 扩展评估而非强扩展。 |
| **伪超线性（Bug）** | **劣质单核基线（Strawman Baseline）** | 单核版本未开 `-O3`/SIMD、未做缓存分块，或直接运行带锁/原子开销的并行版 `threads=1`。 | 强扩展分母 $T_1$ **必须**是同类算法下最优秀的纯串行实现（Best Sequential Implementation）。 |
| **伪超线性（Bug）** | **计时边界与冷热缓存偏差** | 单核首次运行遇冷缓存/缺页，多核复用热页缓存；或并行初始化未计入 $T_P$。 | 强制预热（Warm-up）、清空/统一页缓存状态、锁定 CPU 频率（禁用 Turbo Boost 动态睿频干扰）。 |

---

## 五、定量 Roofline 建模、脊点诊断与高水位线实验映射

### 5.1 Roofline 数学方程与脊点（Ridge Point）

Roofline 模型将任意内核在特定硬件上的实测算力 $P_{\text{perf}}$（FLOP/s）与其**算术强度（Arithmetic Intensity）** $I$（单位：$\text{FLOP/Byte}$）绑定：

$$I = \frac{\text{总浮点运算数（FLOPs）}}{\text{跨越目标存储层级的总流量（Bytes）}}$$

$$P_{\text{att}}(I) = \min\Big(P_{\text{peak}},\; B_{\text{peak}} \cdot I\Big)$$

两条屋顶的交点即**硬件脊点（Ridge Point）**：
$$I^* = \frac{P_{\text{peak}}}{B_{\text{peak}}} \quad [\text{FLOP/Byte}]$$

- **$I < I^*$（斜坡区，Memory-Bound）**：性能被内存带宽锁死，$P_{\text{att}} = B_{\text{peak}} \cdot I$。算力翻倍毫无用处，必须提升 $I$（数据复用/分块）或压低无用访存字节数。
- **$I > I^*$（平顶区，Compute-Bound）**：性能被执行单元峰值算力锁死，$P_{\text{att}} = P_{\text{peak}}$。此时需挖掘 SIMD 向量化、FMA 融合乘加与 ILP 填满流水线。

### 5.2 多级 Roofline 与“高水位线四步扰动法（Slide 29）”的精确对应

下面将多级存储/算力 Roofline 图与课件 Slide 29 提出的四种**高水位线（High Watermarks）控制变量实验**结合起来可视化：

```text
 log2(Performance: GFLOP/s)
   ^
   |                    /------------------------  Peak FMA+SIMD (P_peak)
   |                  /   .......................  Peak Scalar (无 SIMD 顶线)
   |                /   /           ^
   |              /   /    (3)去锁  |   (1)Add Math:
   |            /   /      向上直抵 |   若时间线性增长 -> 说明已在平顶区受算力限制
   |          /   /        屋顶     |
   |        /   /              * (B) ------> 水平右移(I增大)，高度不变!
   |      /   /               /|
   |    / L2 /               / |
   |  /  BW /    (2)改 A[0] /  | (4)删算术留访存:
   |/     /    消除CacheMiss   | 耗时几乎不变 -> 说明落在斜坡区受DRAM带宽限制
   |    / DRAM   从DRAM斜坡跃迁 |
   |  /   BW     至L1/L2斜坡   * (A)
   |/         +----------------+-----------------------------> log2(AI: FLOP/Byte)
   0         I_A              I* (Ridge Point = P_peak / B_peak)
```

把课件 Slide 29 的四大诊断动作翻译成 Roofline 坐标系下的精确物理含义：
1. **增加纯算术指令（Add non-memory math）**：使算术强度 $I$ 向右平移。如果程序原本处于平顶区（如点 B，Compute-Bound），总耗时将随指令数**线性增长**；如果原本处于斜坡区（如点 A，Memory-Bound），只要新增算术能被内存停顿周期掩盖，总耗时几乎不变！
2. **将所有数组访问替换为 `A[0]`**：强制让所有访存 100% 命中 L1 Cache，等效于把内核从 DRAM 带宽斜坡瞬移到 L1 带宽斜坡（近乎无限带宽），其测得的加速比精准给出**数据局部性优化（Cache Blocking / AoS-to-SoA）的理论收益上界**。
3. **移除所有锁与原子操作（保持总工作量不变）**：消除同步引起的核间序列化与一致性缓存行乒乓，测出当前点距离理想无锁 Roofline 屋顶的**同步效率损失**。
4. **移除几乎所有算术指令，但保留相同数据加载**：使 $I \to 0$。若耗时几乎不减，直接铁证如山地证明内核当前被卡在左侧带宽/访存延迟斜坡上。

### 5.3 现代硬件脊点定量对比与 2D 网格求解器诊断实例

| 硬件平台（FP32 典型量级） | 峰值算力 $P_{\text{peak}}$ | 持续 DRAM/HBM 带宽 $B_{\text{peak}}$ | 脊点 $I^* = P_{\text{peak}} / B_{\text{peak}}$ | 架构含义 |
| :--- | :--- | :--- | :--- | :--- |
| **经典服务器 CPU（单路 32 核 AVX-512）** | $\sim 4.0\text{ TFLOP/s}$ | $\sim 200\text{ GB/s}$ | **$20.0\text{ FLOP/Byte}$** | 绝大多数图计算、稀疏矩阵、Stencil 均落在访存受限区 |
| **NVIDIA H100 SXM（FP32 非张量 / FP16 Tensor）** | $67\text{ TFLOP/s}$ / $989\text{ TFLOP/s}$ | $3.35\text{ TB/s}$ | **$20.0$ / $295\text{ FLOP/Byte}$** | Tensor Core 脊点极高，必须依赖超大 Tile 驻留 SRAM 才能喂饱算力 |

**诊断实例（5 点 2D Stencil 网格求解器）**：
在标准 Jacobi 5 点差分中，每个网格点更新执行 $5$ 次浮点运算（4 次加 + 1 次乘），在未分块且网格超出 L3 Cache 时，每更新一个 `float`（4 Bytes）至少需从 DRAM 读 1 次旧值（若行缓存能留住相邻三行则读 4B，否则读 20B）并写回 1 次新值（写分配机制触发 4B 读 + 4B 写 = 8B），总 DRAM 流量为 $12\text{ B/点}$。其算术强度仅：
$$I_{\text{stencil}} = \frac{5\text{ FLOP}}{12\text{ Byte}} \approx 0.42\text{ FLOP/Byte} \ll I^* = 20\text{ FLOP/Byte}$$
这直接从第一性原理证明了为什么 2D 网格求解器在单机大网格下必然处于**重度 DRAM 带宽受限状态**——唯有通过 **Time-Tiling（时间维分块）** 或跨多核拆分使子块落入 L2/L3 Cache（触发前文第四节的超线性缓存相变），提高片上算术强度，才能突破 DRAM 带宽天花板！

---

## 六、硬件性能计数器（PMU）与 `perf` 汇编级归因实战（`paraGraph` 深度解剖）

当高水位线实验和 Roofline 分析指明了瓶颈方向后，必须借助 Linux 性能剖析工具链自顶向下定位到**具体函数与具体汇编指令**。

### 6.1 `perf stat` 关键微架构指标解读与计数器多路复用

回顾课件 Slide 47–48 对 8 线程 `paraGraph pagerank` 的 `perf stat` 实测数据：
- `1.758 CPUs utilized`（申请 8 线程却平均只用满不到 1.8 核）：强烈暗示存在大规模**串行阶段（如单线程建图 `build_incoming_edges`）**或严重同步阻塞！
- `0.43 insns per cycle`（IPC 仅 0.43，而现代 x86 超标量核心峰值 IPC 为 4.0）且 `84.21% frontend idle`、`53.49% backend idle`、`24.491% cache-misses`：流水线绝大多数周期都在空转等待内存数据返回。
- 括号中的 `(83.23%)`、`(66.86%)` 含义：现代 CPU 每核通常仅提供 **4 个通用可编程硬件计数器（PMU）**；当 `perf stat` 同时监控 6~8 个事件时，内核每隔几毫秒轮流切换计数器（**Multiplexing 多路复用**），并按采样时间占比线性外推总数。若需高精度测量，应单次仅指定 $\le 4$ 个事件（`perf stat -e cycles,instructions,LLC-loads,LLC-load-misses`）。

### 6.2 微架构中断滑移（Interrupt Skid）的底层原理

在解读 `perf record` / `perf report` 的指令级采样时，必须深刻理解 Slide 49 强调的**中断滑移（Skid）**现象：

```text
  时间轴 --->
  [指令 A: lock cmpxchg / mov (%rbp),%ebp]  <-- 真正引发数百周期停顿的肇事指令！
         |
         +--> 计数器溢出事件触发 --> 经乱序退休队列(ROB) + APIC中断传递延迟
                                         |
                                         v
  [指令 B: cmp %eax, %edx]              <-- 处理器响应中断时，PC 已推进到指令 B！
                                            结果 perf 把 25%~68% 的采样记在指令 B 上！
```

由于超标量乱序处理器在事件发生到退休触发 PMI（Performance Monitoring Interrupt）之间存在数十个周期的微架构管道延迟，**`perf` 默认非精确采样往往把耗时热点“栽赃”到肇事访存/原子指令紧随其后的下一条 ALU 或比较指令上**（在 Intel CPU 上可用 `:pp` 或 `:ppp` 启用 PEBS 精确事件采样来大幅缩小滑移）。

### 6.3 实战解剖一：PageRank 中的 `lock cmpxchg` 浮点原子自旋风暴（Slides 52–53）

在 `edgeMapS<State<float>>`（占总周期 65.93%）的反汇编中，源码仅有短短一行 `#pragma omp atomic; pnext[d] += add;`，编译器却生成了长达 10 条指令的 CAS 自旋循环：

```asm
160:   mov    %eax,%edx            ; 将上一次 cmpxchg 返回的旧值重新装入 %edx
162:   mov    %edx,0x18(%rsp)      ; 将旧值位模式溢出到栈槽（通用寄存器 -> 栈）
       mov    %edx,%eax            ; %eax 作为 cmpxchg 的期望旧值 (expected)
       movss  0x18(%rsp),%xmm2     ; 从栈槽加载到浮点寄存器 %xmm2
       addss  %xmm0,%xmm2          ; 浮点加法: new_val = old_val + add
       movss  %xmm2,0x18(%rsp)     ; 新浮点值写回栈槽
       mov    0x18(%rsp),%r15d     ; 新值位模式加载到 %r15d (desired)
  3.99 lock   cmpxchg %r15d,(%rcx) ; 原子比较 (%rcx)==%eax，若相等则写入 %r15d！
 25.22 cmp    %eax,%edx            ; <-- 中断滑移！25.22% 采样实际源于上面的 lock cmpxchg
       jne    160                  ; 若被其他线程修改导致 CAS 失败，跳回 160 重试！
```

**硬件根因剖析**：
1. **ISA 缺失**：x86-64 有 `lock add` 针对整数原子加，但没有硬件原生的单指令浮点原子加，编译器被迫降级为 CAS 循环。
2. **总线/缓存行锁争用**：社交网络图（`soc-pokec_30m`）服从幂律分布（Power-Law），热门大度顶点 `d` 同时被多个线程的出边指向。多个核心反复对同一地址 `pnext[d]` 执行 `lock cmpxchg`，触发剧烈的 **MESI 缓存行独占权乒乓（Cache-Line Bouncing）** 与 CAS 失败重算。
3. **总代价计算**：单这一处热点就吞噬了 $65.93\% \times 25.22\% \approx 16.6\%$（加上循环内其余指令超过 25%）的全程序时钟周期！

**体系结构级优化解法**：
- **从 Push 转向 Pull（入边归约）**：每个线程独占负责若干目标顶点 `d`，遍历 `d` 的全部**入边**累加到局部寄存器 `float sum += pcurr[s] / out_deg[s]`，最后一次性写入 `pnext[d] = sum`。**彻底消除 100% 的原子指令与写共享冲突！**（这正是图框架建立 `incoming_edges` 的根本原因，也是 Ligra 稀疏/稠密双模式切换的核心思想。）

### 6.4 实战解剖二：kBFS 中的 `int** visited` 指针追逐（Slides 54–56）

在 `kbfs` 的热点函数 `RadiiUpdate::update` 中，83.15% 的周期集中在一条 `if (visited[dst][j] != visited[src][j])` 判断上：

```asm
  0.21 mov    (%rax,%rdi,1),%rbp   ; 访存 1：从指针数组加载行指针 p = visited[dst] (可能 L3/DRAM Miss!)
  0.20 mov    (%rax,%rcx,8),%rax   ; 加载 visited[src] 行指针
 14.88 mov    0x0(%rbp),%ebp       ; 访存 2：解引用 p[0] (严格依赖访存 1 的结果，二次 L3/DRAM Miss!)
  1.15 mov    (%rax),%eax          ; 解引用 visited[src][0]
 68.27 cmp    %eax,%ebp            ; <-- 中断滑移！承接了上述两次串联访存缺失的停顿周期！
```

**硬件根因与收益量化**：
- 图遍历中 `dst` 是千万级节点上的随机索引，访问几乎必然未命中 L1/L2/L3 缓存（单次 DRAM 延迟约 $60\sim 80\text{ ns}$）。
- 因为 `visited` 定义为 `int**`（指针数组指向分散 `malloc` 出来的长度为 `NUMWORDS <= 4` 的小数组），CPU 无法预知 `visited[dst]` 指向的物理地址，**两次随机访存形成严苛的数据依赖链（Pointer Chasing）**，乱序引擎（OOO）与内存级并行（MLP）完全无法重叠这两次缺失，总延迟翻倍至 $2 \times 70\text{ ns} \approx 140\text{ ns}$，且 `malloc` 碎片化彻底摧毁空间局部性！
- **数据布局重构**：因为内层维度 `NUMWORDS` 是编译期或运行期小常数（$O(1)$，通常 $\le 4$），将 `int** visited` 改为**扁平化连续二维数组** `int (*visited)[4]`（或按 1D 偏移 `visited[dst * NUMWORDS + j]`，亦或当按 `j` 分离访问时用 `int* visited[4]`）。此时地址 `base + dst * 16 + j * 4` 可直接通过单条基址加变址 ALU 指令算得，**彻底消除第一层指针解引用与一半的随机 DRAM 缺失，同时 4 个 `int`（16 字节）紧凑落入同一条 64B 缓存行内**！

### 6.5 完整性能排查决策树与工具谱系（Slides 57–59）

![Slide 59：性能剖析与插桩工具链官方链接总览（Gprof、Perf、VTune、Valgrind、Sanitizers、Pin、Contech）](/assets/images/09_p_analysis_s59.png)

```text
  发现程序变慢 / 扩展性不佳
       |
       +--> [阶段 1: top / /usr/bin/time]
       |      - 机器有他人进程争抢？ -> 换空闲节点重测
       |      - major pagefaults / swaps > 0？ -> 内存溢出抖动，缩减工作集或切 MC 模型
       |      - %CPU 远低于 P * 100%？ -> 存在串行阶段、锁阻塞或 I/O 瓶颈
       |
       +--> [阶段 2: gprof / perf stat / High Watermarks]
       |      - 预处理/建图是否污染了全局统计？（如 build_incoming_edges 占 27%+）-> 隔离 ROI 计时
       |      - 查 IPC / cache-misses / branch-misses + 四步高水位线定位 Compute vs BW vs Sync
       |
       +--> [阶段 3: perf record / perf report / Intel VTune]
              - 定位前 2~3 个热点函数（Amdahl 定律聚焦热路径）
              - 反汇编逐行审计：结合中断滑移识别隐性 lock cmpxchg、双重指针追逐与伪共享
```

---

## 七、深度推导与实战自测题

{% details 自测题 1：DAG Work/Span 计算与 Brent 定理双边紧界应用 %}
**题目**：
某并行算法包含两个串联阶段，处理 $N = 1024$ 个独立数据块：
- **阶段 A**：对每个数据块独立执行 $20$ 步顺序计算（块间完全无依赖）；
- **阶段 B**：将阶段 A 产出的 $N = 1024$ 个标量结果通过二叉树并行归约（Parallel Reduction）合并为单个标量，每次二元合并消耗 $1$ 步，树高为 $\log_2 N$。

求：
1. 该算法的总工作量 $T_1$、跨度 $T_\infty$ 以及平均并行度 $\bar{P}$；
2. 若在 $P = 64$ 个处理器的理想并行机上采用贪心调度器，利用 Brent 定理给出执行时间 $T_{64}$ 的严格上下界，并求对应的最小/最大保证加速比；
3. 当处理器数增加至 $P = 2048$ 时，为什么加速比无法接近 $2048$？

**分步解答**：
1. **计算 $T_1$ 与 $T_\infty$**：
   - 阶段 A：$N = 1024$ 条互相独立的链，每条长 $20$ 步。故 $W_A = 1024 \times 20 = 20480$，$D_A = 20$。
   - 阶段 B：包含 $N$ 个叶子的完全二叉树归约共有 $N - 1 = 1023$ 个内部合并操作，最长路径经过 $\log_2 1024 = 10$ 层合并。故 $W_B = 1023$，$D_B = 10$。
   - 串联两阶段：
     $$T_1 = W_A + W_B = 20480 + 1023 = 21503$$
     $$T_\infty = D_A + D_B = 20 + 10 = 30$$
     $$\bar{P} = \frac{T_1}{T_\infty} = \frac{21503}{30} \approx 716.77$$
2. **$P = 64$ 时的 Brent 紧界**：
   - 下界：$\max\left(\frac{21503}{64},\; 30\right) = \max(335.98,\; 30) = 336$ 步（向上取整）。
   - 紧上界：$\left\lfloor\frac{T_1 - T_\infty}{P} + T_\infty\right\rfloor = \left\lfloor\frac{21503 - 30}{64} + 30\right\rfloor = \lfloor 335.52 + 30 \rfloor = 365$ 步。
   - 因此 $336 \le T_{64} \le 365$，对应加速比界于 $[21503/365,\; 21503/336] \approx [58.9\times,\; 64.0\times]$，效率高达 $92\% \sim 100\%$（因为 $P = 64 \ll \bar{P} \approx 717$，并行度裕量充足）。
3. **$P = 2048$ 时的瓶颈**：
   - 因为 $P = 2048 > \bar{P} \approx 716.77$，跨度定律 $T_P \ge T_\infty = 30$ 成为绝对硬下界，即使投入 2048 核甚至无限多核，加速比也永远不可能超过 $\bar{P} \approx 716.77\times$，处理器利用率跌破 $35\%$。
{% enddetails %}

{% details 自测题 2：3D PDE 求解器与 GEMM 在 PC / TC / MC 扩展下的定量权衡 %}
**题目**：
一个 3D PDE 显式网格求解器在 $P = 1$ 个处理器上求解 $N \times N \times N$ 网格耗时 $T_1 = 100$ 秒，占满该节点全部 $64\text{ GB}$ 内存，且已知在单核边界尺度下通信因子满足 $\gamma / N = 0.01$。现将系统扩展至 $P = 64$ 个同构节点（总聚合内存 $4096\text{ GB}$），采用 3D 立方体划分（$4 \times 4 \times 4$ 节点网格）。假设每轮迭代收敛所需总步数与网格边长 $K$ 成正比（即总工作量 $W \propto K^4$）：
1. 分别计算在 **PC（固定 $N$）**、**TC（固定挂钟时间 $100$ 秒）**与 **MC（每节点占满 $64\text{ GB}$）** 下，缩放后的网格边长倍数 $K/N$、实际并行效率 $E(64)$ 以及实际挂钟执行时间 $T_{64}$（需计入通信开销 $T_P = T_{\text{comp}} / E(P)$）；
2. 解释为什么在 $P = 64$ 时 MC 扩展获得了三者中最高的“加速比（吞吐率比）”，却让科学家等了最长的时间才拿到计算结果？

**分步解答**：
1. **三种约束逐项计算（已知 $P = 64$，$P^{1/3} = 4$，$P^{1/4} = 2\sqrt{2} \approx 2.828$，$P^{1/12} = \sqrt{2} \approx 1.414$，$\gamma/N = 0.01$）**：
   - **PC 扩展（$K/N = 1$）**：
     - 通信-计算比项：$6 \frac{\gamma}{N} P^{1/3} = 6 \times 0.01 \times 4 = 0.24$。
     - 并行效率：$E_{\text{PC}}(64) = \frac{1}{1 + 0.24} \approx 80.65\%$。
     - 实际执行时间：$T_{64}^{\text{PC}} = \frac{100 / 64}{0.8065} \approx 1.94$ 秒，加速比 $S_{\text{PC}} = 64 \times 0.8065 \approx 51.6\times$。
   - **TC 扩展（理想算力下 $K/N = P^{1/4} \approx 2.828$）**：
     - 通信-计算比项：$6 \frac{\gamma}{N} P^{1/12} = 6 \times 0.01 \times 1.414 \approx 0.0849$。
     - 并行效率：$E_{\text{TC}}(64) = \frac{1}{1 + 0.0849} \approx 92.18\%$。
     - 若按 $K = 2.828 N$ 计入通信开销，实际耗时约 $100 / 0.9218 \approx 108.5$ 秒（若严格锁死 100 秒，则边长微调为 $K/N \approx 2.77$，有效吞吐加速比 $S_{\text{TC}} \approx 64 \times 0.9218 \approx 59.0\times$）。
   - **MC 扩展（$K^3 = 64 N^3 \implies K/N = P^{1/3} = 4$）**：
     - 通信-计算比项：$6 \frac{\gamma}{N} = 6 \times 0.01 = 0.06$（与 $P$ 无关！）。
     - 并行效率：$E_{\text{MC}}(64) = \frac{1}{1 + 0.06} \approx 94.34\%$，MC 吞吐加速比 $S_{\text{MC}} = 64 \times 0.9434 \approx 60.4\times$。
     - 总工作量膨胀了 $(K/N)^4 = 4^4 = 256$ 倍！分配到 64 个节点后，单节点理想计算时间为 $100 \times \frac{256}{64} = 400$ 秒，计入通信效率后的**实际挂钟时间高达 $T_{64}^{\text{MC}} = \frac{400}{0.9434} \approx 424.0$ 秒**！
2. **物理与工程解释**：
   MC 保持了每个节点持有的 3D 子块尺寸恒定为 $N \times N \times N$，表面积与体积之比不变，因此通信开销占比固定在最低的 $6\%$，单位时间完成的浮点操作数（MC 加速比 $60.4\times$）最高；但因为 3D 物理场边长扩大 $4\times$ 后，收敛所需时间步也同步扩大 $4\times$，导致总计算量按 $K^4$ 膨胀速度超过节点数 $P = K^3/N^3$ 的增长速度，最终总挂钟时间必然拉长 $4.24\times$。
{% enddetails %}

{% details 自测题 3：Roofline 脊点与 `perf` 汇编采样联合故障诊断 %}
**题目**：
你在一台 16 核服务器（聚合峰值 FP32 算力 $P_{\text{peak}} = 2.0\text{ TFLOP/s}$，持续 DRAM 带宽 $B_{\text{peak}} = 100\text{ GB/s}$）上运行一个多线程稀疏图特征聚合内核，实测仅达到 $18\text{ GFLOP/s}$。你依次执行了以下三项诊断操作：
- **实验 A（High Watermark）**：将循环内所有浮点乘加替换为 10 倍数量的纯寄存器 FMA 运算，总运行时间几乎没有变化（仅增加 1.2%）。
- **实验 B（High Watermark）**：移除热点循环中的 `#pragma omp atomic`，总运行时间下降了 42%；随后把 `float** feat` 改为连续数组 `float (*feat)[8]`，运行时间又下降了 38%。
- **实验 C（`perf record`）**：原始代码反汇编显示，在 `lock cmpxchg` 紧随其后的 `jne` 指令上聚集了 31% 的 `cycles` 采样。

请回答：
1. 计算该机器的 Roofline 脊点 $I^*$；结合实验 A 判断原始代码处于 Roofline 的哪个区域？
2. 解释实验 C 中为什么 31% 的采样落在廉价的分支指令 `jne` 而非 `lock cmpxchg` 上？
3. 为什么移除原子操作和消除二维指针间接寻址后，内核在 Roofline 图上能够大幅向上攀升？

**分步解答**：
1. **脊点与瓶颈区域**：
   $$I^* = \frac{P_{\text{peak}}}{B_{\text{peak}}} = \frac{2000\text{ GFLOP/s}}{100\text{ GB/s}} = 20\text{ FLOP/Byte}$$
   实验 A 中增加 10 倍纯算术指令后运行时间仅增加 1.2%，证明执行单元存在大量空闲周期，程序**绝对不是计算受限**，而是位于 Roofline 左侧的**访存/同步受限区**（实测 $18\text{ GFLOP/s}$ 甚至远低于 DRAM 带宽屋顶，因为并发效率被同步串行与指针追逐延迟严重拉低）。
2. **`jne` 热点成因（微架构中断滑移）**：
   `lock cmpxchg` 不仅需要锁住缓存行（或触发跨核 MESI 写失效风暴），还会清空/串行化核心的 Store Buffer，造成数十至数百周期的流水线停顿；由于硬件 PMU 计数器溢出到送达 PMI 中断之间存在微架构延迟（Skid），当处理器捕获中断记录 PC 时，指令流已推进到紧跟其后的比较或条件跳转指令 `jne` 上，导致大量停顿周期被错记在 `jne` 上。
3. **两项优化的 Roofline 几何机理**：
   - **消除 `#pragma omp atomic`（改用 Pull 模式或线程局部缓冲）**：消除了核间缓存行乒乓争用与无效总线一致性流量，使有效并发核心数从阻塞态恢复至满载，性能点**垂直向上**逼近硬件带宽斜坡；
   - **将 `float** feat` 改为连续布局 `float (*feat)[8]`**：消除了外层指针数组的随机 DRAM 读取（降低每步实际搬运字节数，直接**提升算术强度 $I$ 使工作点向右平移**），同时消除了两次串联 DRAM 缺失的数据依赖链，释放乱序核心的内存级并行（MLP）能力，从而显著提高有效持续带宽利用率。
{% enddetails %}
