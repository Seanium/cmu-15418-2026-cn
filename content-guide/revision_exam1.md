CMU 15-418 / 15-618 的期中考试（Exam 1）从不孤立考查某个 API 的拼写或某条孤立概念的背诵，而是高密度检验**跨层次的硬件与软件因果推演能力**：给出一段 ISPC / CUDA / C++ 并行代码、一条共享内存访存轨迹或一组缓存未命中仿真曲线，要求自顶向下精准定位它在任务调度层、缓存层次、总线或点对点互连网络与执行流水线上的物理行为，并用定量边界给出解释。本精学导读基于官方 `revision_exam1` 全部 24 页复习讲义，将 [Lecture 01](../01_whyparallelism/) 至 [Lecture 12](../12_snoopimpl/)（含 [Lecture 11](../11_directorycoherence/) 目录一致性复盘）整合为一套可执行、可推导的系统化作战框架。

<div class="guide-hero-grid">
  <div class="guide-card accent-blue">
    <div class="guide-card-title">维度 1 · 执行映射与硬件对齐</div>
    <p>穿透 ISPC 交错式与分块式访存差异、<code>uniform</code> 寄存器优化，以及 CUDA 线程层次、合并访存与同步死锁的微架构根因（Slides 2–6）。</p>
  </div>
  <div class="guide-card accent-green">
    <div class="guide-card-title">维度 2 · 编程模型与通信边界</div>
    <p>逐行解剖 2D 网格求解器在共享地址空间下的三重屏障必要性、消息传递下的同步死锁陷阱，以及 1D 与 2D 划分的通信计算比（Slides 7–8）。</p>
  </div>
  <div class="guide-card accent-amber">
    <div class="guide-card-title">维度 3 · 调度粒度与工作窃取</div>
    <p>建立静态、半静态、集中式动态任务池与分布式 Work-Stealing 的量化权衡框架，拆解双端队列四大系统实现挑战（Slides 9–13）。</p>
  </div>
  <div class="guide-card accent-red">
    <div class="guide-card-title">维度 4 · 一致性协议与可扩展目录</div>
    <p>打通 SWMR 契约、MSI/MESI 状态机逐拍推演、多级缓存包容性、大缓存行伪共享曲线与目录协议 3/4-Hop 存储压缩轴（Slides 14–24）。</p>
  </div>
</div>

---

## 一、核心脉络与直觉建立：Exam 1 跨层知识图谱与应试原则

### 1.1 从功耗墙到可扩展一致性：全栈因果主线

前半学期的十二讲看似跨越单核微架构、GPU 编程、调度算法与多核缓存协议，实则全部围绕同一个底层物理矛盾展开：**当单核主频撞上功耗墙、片外 DRAM 带宽远落后于片上算力增速时，软硬件栈如何协同把空闲晶体管转化为有效加速比，同时守住并发访问的语义正确性？**

```text
+========================================================================================+
|                     CMU 15-418 Exam 1 跨层硬件—软件因果全景图                            |
+========================================================================================+
| [应用分解与性能分析 L06–L09]                                                              |
|   四步法: 分解(Decompose) -> 分配(Assign) -> 编排(Orchestrate) -> 映射(Map)               |
|   调度谱系: 静态(Blocked/Interleaved) -> 半静态(周期重划) -> 动态队列(粒度G) -> Work-Steal  |
|   定量边界: Amdahl / Gustafson | Work(W) & Span(D) | Roofline 算术强度(AI)               |
+-------------------------------------------|--------------------------------------------+
                                            v
+----------------------------------------------------------------------------------------+
| [并行编程抽象层 L04–L05]                                                                 |
|   共享地址空间 (Pthreads/OpenMP): 隐式通信, 显式锁/屏障同步, 警惕伪共享与屏障竞态            |
|   消息传递 (MPI): 显式 send/recv 交换 Ghost Rows, 警惕同步 send 环形死锁与通信计算比        |
|   数据并行 SPMD: ISPC (Gang 映射到 CPU SIMD) | CUDA (Grid/Block/Thread 映射到 GPU SM)    |
+-------------------------------------------|--------------------------------------------+
                                            v
+----------------------------------------------------------------------------------------+
| [处理器微架构与执行引擎 L01–L03, L05]                                                    |
|   单核 ILP (L02): 超标量/乱序执行(ROB, 寄存器重命名)受限于指令窗口与功耗 -> 收益递减         |
|   多核+SIMD+SMT (L03): 多核复制算力 | SIMD 共享取指译码(掩码执行) | SMT 多上下文藏访存延迟  |
|   GPU SM (L05): 32 线程 Warp SIMT 锁步 | 硬件零开销切换 | Occupancy 受四重片上资源约束      |
+-------------------------------------------|--------------------------------------------+
                                            v
+----------------------------------------------------------------------------------------+
| [存储层次与硬件一致性层 L08, L10–L12]                                                    |
|   通信分解 (L08): 固有通信(算法必需) vs 人为通信(缓存容量/大行预取浪费/伪共享)               |
|   一致性契约 (L10): Program Order + Write Propagation + Write Serialization (SWMR)      |
|   总线监听 (L10, L12): MSI/MESI 状态机 | 瞬态状态(IM/SM/MI) | L1 ⊆ L2 包容性与反向失效     |
|   可扩展目录 (L11): Home Node 查表直达 | 写失效显式 Ack | 节点分组 / 有限指针 / 稀疏目录     |
+========================================================================================+
```

<div class="intuition-box" markdown="1">
<div class="box-label">第一性原理直觉 · 看透期中一切考题的三把物理尺子</div>

无论考题外壳是 ISPC、CUDA、MPI 还是 MESI 状态机，其性能差异与正确性缺陷几乎都可以归结为以下三把尺子之一：

1. **执行与访存的向量对齐**：SIMD 通道（ISPC）和 SIMT Warp（CUDA）本质上都是「**一条指令同时驱使多个数据通道**」。如果相邻通道在同一周期访问连续内存地址（Stride-1），硬件合并为 1 次高效向量加载或合并内存事务；一旦错位成跨步访问，立即退化为高延迟 Gather 或 32 倍放大的非合并事务。
2. **同步频次与尾部均衡的对偶折衷**：动态分配任务时，任务粒度 $G$ 越小，负载均衡越细腻，但临界区同步或原子变量一致性争用越频繁；$G$ 越大，同步开销按 $1/G$ 下降，但尾部拖尾耗时按 $G$ 线性恶化。Work-Stealing 正是为了打破集中式队列的 $O(P)$ 同步瓶颈，把通信推迟到「仅当某核彻底空闲时」才按需触发。
3. **缓存行粒度的双刃剑效应**：硬件以固定缓存行（典型 $64\text{ B}$）为最小传输与一致性管理单元。增大行尺寸能免费摊薄空间局部性良好应用的冷启动与真共享未命中，并按 $1/L$ 压缩目录表项数；但一旦超过临界点，就会在离散写应用中引爆**伪共享**（False Sharing）与冗余字节传输，反噬吞吐量。
</div>

### 1.2 期中高频定量公式与硬件不变量速查表

| 知识模块 | 核心公式 / 硬件不变量 | 考场直接用途 |
| :--- | :--- | :--- |
| **Amdahl 定律**（强扩展） | $S(P) = \dfrac{1}{(1 - f) + \frac{f}{P}} \le \dfrac{1}{1 - f}$ | 固定总问题规模，不可并行比例 $1 - f$ 锁死最大加速比天花板。 |
| **Gustafson 定律**（弱扩展） | $S_{\text{scaled}}(P) = (1 - f) + P \cdot f$ | 固定执行时间，随核数 $P$ 等比例扩增并行工作量。 |
| **Work–Span 调度界**（L09） | $\max\!\left(\dfrac{W}{P},\, D\right) \le T_P \le \dfrac{W}{P} + D$ | $W$ 为总工作量，$D$ 为关键路径长度；算法固有最大并行度 $P_{\max} = W / D$。 |
| **Roofline 性能模型**（L08–L09） | $P_{\text{att}} = \min\!\left(P_{\text{peak}},\, \text{AI} \times B_{\text{peak}}\right)$ | 算术强度 $\text{AI} = \text{FLOPs}/\text{Bytes}$；拐点 $\text{AI}^* = P_{\text{peak}} / B_{\text{peak}}$ 判定算力受限还是带宽受限。 |
| **GPU SM 占用率**（L05） | $B_{\text{act}} = \min\!\left(B_{\max},\, \left\lfloor\dfrac{T_{\max}}{T_b}\right\rfloor,\, \left\lfloor\dfrac{R_{\text{SM}}}{R_b}\right\rfloor,\, \left\lfloor\dfrac{S_{\text{SM}}}{S_b}\right\rfloor\right)$ | 逐项核算最大块数、最大线程数、寄存器总量与共享内存总量四重瓶颈，切勿盲猜瓶颈。 |
| **2D 网格通信计算比**（L06, L08） | 1D 条带：$\dfrac{2P}{N}$；2D 分块：$\dfrac{4\sqrt{P}}{N}$ | 当 $P > 4$ 时，2D 分块的周长面积比严格优于 1D 条带，单核通信量缩小 $\frac{\sqrt{P}}{2}$ 倍。 |
| **一致性 SWMR 不变量**（L10） | 任意逻辑时刻，同一地址要么仅有 1 个写者（`M`），要么有 $0 \sim P$ 个只读共享者（`S`/`E`） | 检验任意状态机轨迹、失效确认时序或包容性规则是否违背一致性的黄金判据。 |
| **全位向量目录存储占比**（L11） | $\text{Overhead} = \dfrac{M \cdot (P + 1)}{M \cdot 8L} = \dfrac{P + 1}{8L}$ | $M$ 为主存缓存行数，$L$ 为缓存行字节数，$P$ 为核数；直接量化大规模核数下的目录膨胀。 |

### 1.3 Exam 1 考务规范与高分归因准则（Slide 1）

原课件 Slide 1 明确了期中考试的硬性格式与范围：**闭卷、闭笔记**（Closed book, closed notes），A4 纸答题，**仅限使用蓝色或黑色水笔**（禁用铅笔或其他颜色笔）；考查范围涵盖开课至**基于监听的多处理器设计**（Snooping-Based Multiprocessor Design）的全部讲义（复习幻灯片亦同步覆盖了目录一致性核心考点）；核心题型为**简答题**（Short Answer）与**带解释的选择题**（Multiple Choice with Explanations）。

<div class="callout" markdown="1">
**CMU 15-418 期中答题的三条得分铁律**

1. **解释必须落到硬件指令或总线事务，拒绝空洞标签**：写「版本 A 局部性更好」通常只能拿一半甚至更少分数；必须精准指明是「**Stride-1 连续向量加载 `vmovups` 命中单条 64B 缓存行 vs 跨步 512B 触发 `vgatherdps` 与 8 条缓存行组冲突**」，或「**避免 `S -> M` 升级时向总线广播 `BusRdX` 引发的伪共享失效风暴**」。
2. **严格区分三组高频混淆概念**：
   - **单核 SIMD 交错 vs 多核线程分块**：同一 SIMD Gang 内用交错（Interleaved）换取连续向量加载；跨独立 CPU 核心用分块（Blocked）消灭伪共享并保全单核硬件预取。
   - **缓存一致性（Coherence）vs 内存一致性模型（Consistency）**：一致性只约束**单一内存地址**的副本视图（程序序、写传播、写序列化）；多个不同地址之间跨核重排的可见序属于内存一致性模型（见 [Lecture 20](../20_consistency/)）。
   - **固有通信 vs 人为通信**：固有通信由算法逻辑与任务划分决定（无法靠换硬件消除，如网格边界幽灵行）；人为通信由硬件实现约束引入（如有限缓存容量淘汰、大缓存行引发的伪共享与过量预取）。
3. **读并行代码题时必须主动扫描「竞态窗口」与「边界笔误」**：看到循环内 `barrier` 必查「快线程进入下一轮清空共享变量」的窗口；看到消息传递 `send/recv` 必查「所有核先发后收」的同步死锁；看到目录 `write miss` 必查「未收齐所有 `ack` 就提前写入」的违背 SWMR 窗口。
</div>

---

## 二、关键机制、数学推导与代码剖析（Slides 2–24 全覆盖）

### 2.1 ISPC SIMD 执行模型：交错式 vs 分块式与 `uniform` 优化（Slides 2–3）

ISPC（Intel SPMD Program Compiler）向程序员暴露的是 **SPMD**（单程序多数据）编程模型——每个逻辑上的程序实例（Program Instance）独立执行同一份 `export` 函数；但底层编译器将其静态编译到**单颗 CPU 核心的 SIMD 向量寄存器与向量 ALU**（如 AVX2 的 8-wide 256-bit `float` 或 AVX-512 的 16-wide 512-bit `float`），多个实例组成一个锁步执行的 **Gang**（详见 [Lecture 03](../03_basicarch/) 与 [Lecture 04](../04_progmodels/)）。

Slides 2–3 给出了计算 $\sin(x)$ 泰勒级数的两个 ISPC 实现：

- **Slide 2（Interleaved 交错式分配）**：`for (uniform int i = 0; i < N; i += programCount)`，通道索引 `int idx = i + programIndex;`。
- **Slide 3（Blocked 分块式分配）**：`uniform int count = N / programCount; int start = programIndex * count;`，通道索引 `int idx = start + i;`。

将两段源码翻译为底层 AVX2（`programCount = 8`, `N = 1024`, `count = 128`）同一周期的访存地址，硬件性能差距一目了然：

```text
假设 programCount = 8 (AVX2 256-bit YMM 寄存器), N = 1024, count = 128, sizeof(float) = 4B

[Slide 2 · Interleaved 交错式]  idx = i + programIndex
  i = 0 时 8 个 SIMD 通道同时加载:
  x[0], x[1], x[2], x[3], x[4], x[5], x[6], x[7]
  |-- 连续 32 字节 (Stride = 4B) --|
  => 编译器生成 1 条连续向量加载指令 vmovups, 仅触碰 1 条 64B 缓存行, 硬件顺序预取器完全命中!

[Slide 3 · Blocked 分块式]      idx = programIndex * 128 + i
  i = 0 时 8 个 SIMD 通道同时加载:
  x[0]     x[128]   x[256]   x[384]   x[512]   x[640]   x[768]   x[896]
  |-- +512B --|-- +512B --|-- +512B --|-- +512B --|-- +512B --|-- +512B --|-- +512B --|
  => 无法使用连续向量指令! 必须退化为高延迟 vgatherdps (或标量逐通道拼装),
     单次迭代同时触碰 8 条不同缓存行, 且 512B 为 2 的幂极易引发 L1 Cache 组冲突 (Conflict Misses)!
```

#### 三个核心考点深度剖析

1. **`uniform` 关键字的硬件本质（Slide 2 原文重点）**：
   - `programCount` 是 `uniform`（整个 Gang 共享同一常量宽度），`programIndex` 是 `varying`（每个通道值不同，为 `0, 1, ..., programCount - 1`）。
   - Slide 2 明确指出：**`uniform` 修饰符纯粹是一项性能优化，而非保证程序正确性的必需条件**。
   - 若去掉 `i`、`j`、`denom`、`sign` 上的 `uniform`，ISPC 默认将它们视为 `varying`，会在宝贵的向量寄存器文件（如仅 16 个 YMM 寄存器）中为每个变量保存 8 份完全相同的副本，用向量指令重复算 8 次相同结果，且循环判断必须生成向量比较掩码与「是否全零掩码」检测分支。加上 `uniform` 后，编译器将其直接分配到标量通用寄存器（如 `rax`、`rbx`），用单周期标量指令和纯标量分支执行，大幅削减向量寄存器溢出（Register Spilling）与指令开销。
2. **并行粒度反转陷阱（高频考场陷阱）**：
   - 如果把同样的两个映射方案从「**单核内 8 个 SIMD 通道**」切换为「**8 颗独立 CPU 核心上的 Pthreads / OpenMP 线程**」，优劣关系**完全反转**！
   - 在 8 核多线程下，**交错式**让 8 颗核心同时写入相邻的 `result[i + 0]` 到 `result[i + 7]`——这 32 字节完全挤在**同一条 64 字节缓存行**里，每写一个元素就触发一次剧烈的跨核 `BusRdX` **伪共享乒乓风暴**！
   - 反之，**分块式**让每颗核心独占连续 512 字节（8 条完整缓存行），零伪共享且完美激活单核 L1/L2 流式预取。
   - **现代多核 + SIMD 的最优两级混合映射**：**跨核用分块式**（每核分一段连续大区间），**单核内部 SIMD Gang 对该区间用交错式**（每次步进 `programCount`）。
3. **Slide 3 源码中的隐蔽数学 Bug（细节排查）**：
   $\sin(x)$ 的麦克劳林展开式为：
   $$\sin(x) = x - \frac{x^3}{3!} + \frac{x^5}{5!} - \frac{x^7}{7!} + \cdots = \sum_{j=0}^{\infty} (-1)^j \frac{x^{2j+1}}{(2j+1)!}$$
   当循环变量 `j = 1` 算完 $3!$ 项后，下一项分母应从 $3!$ 变为 $5! = 3! \times 4 \times 5$；当 `j = 2` 算完 $5!$ 项后，下一项应变为 $7! = 5! \times 6 \times 7$。因此每次迭代的递推乘子必须是 $(2j + 2)(2j + 3)$（Slide 2 正确）。而 Slide 3 误写成了 `denom *= (j + 3) * (j + 4);`，当 `j = 2` 时仅乘了 $5 \times 6$（漏掉了因数 7 导致算成 $3! \cdot 4 \cdot 5 \cdot 5 \cdot 6$），计算结果完全错误。

---

### 2.2 CUDA 线程层次、合并访存与同步原语边界（Slides 4–6）

![Slide 5：基础 CUDA 语法——上方为主机端（Host）CPU 串行代码，配置 4×3 线程块与 3×2 网格（共 6 个块、72 个线程）启动核函数；下方为设备端（Device）SPMD 核函数 matrixAdd 通过 blockIdx、blockDim、threadIdx 计算全局二维坐标 (i, j) 并执行矩阵加法](/assets/images/revision_exam1_s05.png)

将 Slides 4–6 的编程抽象直接映射到 [Lecture 05](../05_cuda_programming/) 的 GPU 硬件结构：
- **软件逻辑层**：`Grid`（单次核函数启动的全部工作）$\to$ `Thread Block`（驻留于同一 SM、共享片上 Shared Memory、支持 `__syncthreads()`）$\to$ `Thread`（拥有独立私有寄存器与逻辑 PC）。
- **硬件执行层**：每个 `Thread Block` 一旦被分发到某颗 **SM**（Streaming Multiprocessor），在其全部线程执行完毕前**不会迁移也不会被常规抢占释放资源**；SM 按每 32 个连续线程打包为一个 **Warp**，在 SIMT（单指令多线程）流水线上锁步发射指令，靠多活跃 Warp 间零开销上下文切换隐藏数百周期的全局内存延迟。

#### Slides 4–6 四大必考深度剖析

1. **Slide 4 经典灵魂追问：为什么 CUDA 有 `gridDim`、`blockIdx`、`blockDim`、`threadIdx`，却没有 `gridIdx` 和 `threadDim`？**
   - **没有 `gridIdx`**：每一次 CUDA 核函数启动（kernel launch）只创建并执行**唯一一个顶层 Grid**。Grid 之上不存在「Grid 数组」这一更高层级，因此不需要用索引 `gridIdx` 去标识自己属于哪一个 Grid。
   - **没有 `threadDim`**：Thread 是 CUDA 执行模型中**不可再分的最细粒度原子执行单元**（单个标量控制流），其内部不再包含更低层级的子线程集合，因此不存在内部维度尺寸 `threadDim`。
2. **Slide 5 全局索引映射与合并访存（Memory Coalescing）**：
   - C/C++ 二维数组 `C[Ny][Nx]` 采用**行优先**（Row-Major）内存布局，`C[j][i]` 的线性字节地址为 $\text{base} + (j \cdot N_x + i) \times 4$。
   - GPU 硬件按 `(threadIdx.x 变化最快, threadIdx.y 次之, threadIdx.z 最慢)` 将线程打包成 Warp。Slide 5 将 `i`（列索引）绑定到 `threadIdx.x`，将 `j`（行索引）绑定到 `threadIdx.y`，确保同一 Warp 内相邻线程的 `i` 连续递增，访存步长为 **Stride-1**，内存控制器可将 32 个线程的全局读写合并为最少量的 32B/128B 缓存行事务。
   - **考场反例陷阱**：若将 `C[j][i]` 误写为 `C[i][j]`，同一 Warp 内相邻线程访问地址间隔 `Ny * 4` 字节，触发**非合并访存**（Uncoalesced Access），内存事务数最高暴增 32 倍，有效 DRAM 带宽暴跌至不足原来的 $1/8 \sim 1/32$。
   - **运行时语义补充**：Slide 5 左侧注释写道「`Call returns when all threads have terminated`」——这是入门课件为便于对照同步函数调用而做的概念化表述；在真实 CUDA 运行时中，`<<<...>>>` 核函数启动对 Host CPU 而言是**异步返回**的，主机线程需显式调用 `cudaDeviceSynchronize()` 或阻塞式 `cudaMemcpy()` 才能确保设备端所有线程执行完毕。
3. **Slide 6 同步原语的经典死锁机制**：
   - **分支发散中的 `__syncthreads()` 死锁**：`__syncthreads()` 是 **Block 级屏障**，要求当前 Thread Block 内所有线程要么全部到达该屏障，要么全部绕过。一旦将其置于依赖 `threadIdx` 的条件分支内部（例如 `if (threadIdx.x < 16) __syncthreads();`），进入另一分支的线程永远不会到达屏障点，导致整个 Block 永久死锁。
   - **为什么基础 CUDA 模型不提供跨 Block 的全局 `__syncgrid()`？**：一次核函数启动的 Block 总数（如 10,000 个）通常远超 GPU 全部 SM 能同时驻留的 Block 上限（如 64 个）。若前 64 个已上线的 Block 停在跨 Block 屏障上等待其余 9,936 个 Block，由于已上线 Block 在结束前不会交出 SM 槽位与寄存器，其余 9,936 个 Block **永远无法被调度上 SM 执行**，系统必然彻底死锁！因此在基础 CUDA 中，跨全 Grid 的全局同步必须通过**结束当前核函数（利用核函数结束时的隐式全局屏障）并启动下一个核函数**来实现。
4. **原子操作串行化陷阱**：
   - Slide 6 指出 `atomicAdd` 同时支持 Global Memory 和 Shared Memory。但若成千上万个线程直接对同一个全局内存地址并发调用 `atomicAdd`，所有请求都会在 L2/DRAM 原子单元排队串行化。标准解法是**两级分层归约**：先在 Thread Block 内利用 Shared Memory 做树形归约（或 Warp Shuffle 归约），最后仅由每个 Block 的 0 号线程向全局地址执行 **1 次** `atomicAdd`。

---

### 2.3 共享地址空间 vs 消息传递：2D 网格求解器逐行解剖（Slides 7–8）

Slides 7–8 取自 Culler、Singh、Gupta 经典教材，用同一个 2D 五点模板迭代求解器（5-Point Stencil Grid Solver，见 [Lecture 06](../06_progbasics/)）并排展示共享地址空间与消息传递在通信、同步与容错边界上的本质差异：

| 对比维度 | 共享地址空间求解器（Slide 7） | 消息传递求解器（Slide 8） |
| :--- | :--- | :--- |
| **地址空间视图** | 所有线程共享单一全局数组 `A[n+2][n+2]` | 每个进程仅持有私有子块 `localA[rows_per_thread+2][N+2]`，首尾各多分配 1 行作 **Ghost Rows** |
| **边界通信机制** | **隐式通信**：访问边界行 `A[i±1, j]` 时由硬件缓存一致性协议自动跨核拉取缓存行 | **显式通信**：每轮计算前显式调用 `send` / `recv` 与 `tid - 1`、`tid + 1` 交换长度为 `N + 2` 的边界行 |
| **全局收敛归约** | 本地私有 `myDiff` 累加 $\to$ 加锁合并至全局 `diff` $\to$ `barrier` 同步判断 `done` | 所有非 0 进程发送 `my_diff` 给 0 号进程 $\to$ 0 号进程求和判断 `done` 并逐一广播 |
| **核心性能与正确性隐患** | 锁竞争、循环内三重 `barrier` 同步延迟、边界缓存行一致性失效 | 显式消息封包与拷贝开销、**同步 `send` 顺序不当引发全系统死锁** |

#### Slide 7 深度剖析：为什么循环内必须有 3 个 `barrier`？

Slide 7 的主循环结构精简如下：

```cpp
while (!done) {
    float myDiff = 0.f;
    diff = 0.f;                                // (A) 清零全局残差
    barrier(myBarrier, NUM_PROCESSORS);        // [Barrier 1]
    for (j = myMin to myMax) {
        for (i = red cells in this row) {
            float prev = A[i, j];
            A[i, j] = 0.2f * (A[i-1,j] + A[i,j-1] + A[i,j] + A[i+1,j] + A[i,j+1]);
            myDiff += abs(A[i, j] - prev);
        }
    }
    lock(myLock);
    diff += myDiff;                            // (B) 归约合并局部残差
    unlock(myLock);
    barrier(myBarrier, NUM_PROCESSORS);        // [Barrier 2]
    if (diff / (n * n) < TOLERANCE)            // (C) 检查全局收敛
        done = true;
    barrier(myBarrier, NUM_PROCESSORS);        // [Barrier 3]
}
```

**逐一验证每个 `barrier` 的不可替代性（期中最高频短答题之一）**：

- **删除 Barrier 1 的灾难（Write-After-Write 覆盖竞争）**：快线程 $T_a$ 已经算完本轮网格并执行了 `(B) diff += myDiff`，而慢线程 $T_b$ 才刚进入循环执行 `(A) diff = 0.f;`，直接把 $T_a$ 辛辛苦苦累加的残差清零！结果最终 `diff` 严重偏小，触发虚假提前收敛。
- **删除 Barrier 2 的灾难（Read-Before-Write 未完成归约）**：快线程 $T_a$ 刚加完自己的 `myDiff` 就立刻去执行 `(C) if (diff / (n*n) < TOLERANCE)`，此时其他线程尚未将各自的 `myDiff` 加入 `diff`。$T_a$ 看到不完整的部分和误判收敛，把 `done` 置为 `true`，导致迭代提前终止且解不收敛。
- **删除 Barrier 3 的灾难（跨轮次清零破坏收敛判断与屏障死锁）**：本轮尚未收敛（`diff / (n*n) >= TOLERANCE`），快线程 $T_a$ 判断完毕后立刻绕回 `while (!done)` 进入**下一轮**并执行 `(A) diff = 0.f;`；此时慢线程 $T_b$ **尚未执行本轮的 `(C)`**！$T_b$ 读到被清零的 `diff = 0.f < TOLERANCE`，立刻把 `done` 设为 `true` 并退出循环！更致命的是，$T_a$ 已经卡在下一轮的 `[Barrier 1]` 苦苦等待全部线程到达，而 $T_b$ 已经退出循环再也不会到来——**系统彻底永久死锁**！

**Slide 7 的性能与代码细节补充**：
- **锁粗化收益**：若把 `lock(myLock); diff += abs(...); unlock(myLock);` 放在内层循环，每轮每核加锁 $O(n^2 / P)$ 次，总锁争用 $O(n^2)$；先累加到栈私有变量 `myDiff` 后，每轮每核仅加锁 **1 次**，总锁争用暴跌至 $O(P)$。
- **原幻灯片伪代码瑕疵排查**：原 Slide 7 存在几处教学伪代码瑕疵：（1）`diff = 0.f;` 由所有线程重复写入同一共享变量，虽然在 Barrier 1 之前只写相同常数值 `0.f`，但在严格 C++ 内存模型下仍属 Data Race，工程上应由单线程 `if (threadId == 0) diff = 0.f;` 执行；（2）原代码第 191 行 `A[i+1,j], A[i,j+1]` 把加号笔误写成了逗号；（3）外层声明了 `float myDiff;` 又在 `while` 内重新声明同名局部变量遮蔽了外层变量。

#### Slide 8 深度剖析：同步 `send` 死锁、原代码 Bug 与通信计算比

1. **同步消息传递的经典全系统死锁**：
   Slide 8 在每轮计算前让**所有进程按相同顺序先连发两次 `send`，再连收两次 `recv`**：
   ```cpp
   if (tid != 0)                   send(&localA[1, 0], ..., tid - 1, MSG_ID_ROW);
   if (tid != num_threads - 1)     send(&localA[rows_per_thread, 0], ..., tid + 1, MSG_ID_ROW);
   if (tid != 0)                   recv(&localA[0, 0], ..., tid - 1, MSG_ID_ROW);
   if (tid != num_threads - 1)     recv(&localA[rows_per_thread + 1, 0], ..., tid + 1, MSG_ID_ROW);
   ```
   当一行数据体积 `sizeof(float) * (N + 2)` 超过底层 MPI 运行时的急切缓冲（Eager Buffer）阈值、切换为**同步握手协议**（Rendezvous Protocol）时，`send` 必须阻塞等待对端调用匹配的 `recv` 才能返回。此时所有 $P$ 个进程全部阻塞在 `send` 上，没有任何进程能走到 `recv`，**触发 100% 确定的环形死锁**！
   - **修复方案 A（奇偶交错配对）**：先处理横向配对（偶数 `tid` 先向 `tid + 1` 执行 `send`，再从 `tid + 1` 执行 `recv`；奇数 `tid` 先从 `tid - 1` 执行 `recv`，再向 `tid - 1` 执行 `send`），再反方向完成另一侧邻居交换。
   - **修复方案 B（非阻塞异步原语）**：全部改用非阻塞 `isend` / `irecv` 提交通信句柄，甚至可以趁消息在网上传输时先计算不依赖幽灵行的内部网格行（通信—计算重叠），最后再调用 `waitall` 后计算上下边界行。
2. **Slide 8 原代码隐藏的三处编译/逻辑 Bug（阅读代码查错高频点）**：
   - **严重逻辑 Bug（遗漏末号进程导致永久挂起）**：0 号进程收发循环写成了 `for (int i = 1; i < get_num_threads() - 1; i++)`！正确上界必须是 `i < get_num_threads()`。漏掉 `tid = P - 1` 会导致该进程的 `my_diff` 永不被接收，且它永远等不到 0 号进程发来的 `MSG_ID_DONE` 而永久挂起。
   - **变量/常量拼写错误**：第 236 行内层循环边界把 `N + 1` 错写成未定义的 `n + 1`；第 244 行把 `&my_diff` 错写成 `&mydiff`；第 255 行把 `MSG_ID_DONE` 错写成 `MSD_ID_DONE`。
3. **1D 条带划分 vs 2D 分块划分的通信—计算比严格推导**：
   对于 $N \times N$ 网格与 $P$ 个处理器，单核每轮更新的计算量恒为 $W_{\text{proc}} = \frac{N^2}{P}$ 个网格点。
   - **1D 按行条带划分**（Slides 7–8）：每核负责 $\frac{N}{P} \times N$ 的长条区域，上下各交换 1 条长度为 $N$ 的幽灵行，单核单向通信量 $C_{\text{1D}} = 2N$，通信—计算比为：
     $$\frac{C_{\text{1D}}}{W_{\text{proc}}} = \frac{2N}{N^2 / P} = \frac{2P}{N}$$
   - **2D 正方形分块划分**：每核负责 $\frac{N}{\sqrt{P}} \times \frac{N}{\sqrt{P}}$ 的子块，与上下左右四个邻居各交换一条边，总通信量 $C_{\text{2D}} = 4 \cdot \frac{N}{\sqrt{P}}$，通信—计算比为：
     $$\frac{C_{\text{2D}}}{W_{\text{proc}}} = \frac{4N / \sqrt{P}}{N^2 / P} = \frac{4\sqrt{P}}{N}$$
   - **定量结论**：比较 $\frac{4\sqrt{P}}{N} < \frac{2P}{N} \iff \sqrt{P} > 2 \iff P > 4$。只要核数超过 4，2D 分块的周长面积比就严格优于 1D 条带；在 $P = 64$ 时，2D 分块直接把单核边界通信量砍掉 $4\times$！

---

### 2.4 负载均衡、动态粒度折衷与分布式工作窃取（Slides 9–13）

![Slide 10：「半静态」任务分配示意图——左侧展示 N-Body 粒子模拟中随粒子空间聚集动态细分的四叉树区域划分；右侧展示流体力学绕翼型自适应网格（Adaptive Mesh），不同颜色代表分配给不同处理器的子区域](/assets/images/revision_exam1_s10.png)

并行性能的核心敌人之一是**负载不均衡**（Load Imbalance）：整体执行时间取决于最慢的那一颗核心。Slides 9–13 勾勒了从零开销到全自适应的完整调度谱系（详见 [Lecture 07](../07_progperf1/)）：

| 调度策略 | 适用负载特征 | 同步通信开销 | 负载均衡能力 | 典型工作负载 |
| :--- | :--- | :---: | :---: | :--- |
| **静态分配**（Slide 9） | 任务数与耗时在启动前可精确预知 | 极低（近似为 0，仅少量下标算术） | 均匀负载完美；不均匀负载极差 | 稠密矩阵乘法、规则 2D 网格求解 |
| **半静态分配**（Slide 10） | 负载随时间**缓慢演化**，近期历史是近未来的良好预测器 | 低（仅在周期性剖析与重划分节点产生） | 良好（重划分间隔内保持静态局部性） | N-Body 粒子模拟、自适应网格（AMR） |
| **集中式动态队列**（Slides 11–12） | 任务耗时或总量不可预测（如大数素性检测） | 中至高（共享计数器/锁随 $P$ 剧烈争用） | 优（受粒度 $G$ 尾部拖尾约束） | 独立任务池、不规则循环迭代 |
| **分布式工作窃取**（Slide 13） | 任务动态派生（分治树）且核数较大 | 极低（常见路径纯本地，仅空闲窃取通信） | 优，且天然保留生产者—消费者缓存局部性 | Cilk、Intel TBB、Rayon、不规则搜索树 |

> **Slide 9 概念澄清**：**静态分配（Static Assignment）不等于编译期确定（Compile-time）**！只要任务与线程的映射在并行循环开始前即可由公式预先敲定（哪怕依赖于运行时输入规模 $N$ 和运行时线程数 $P$），都属于静态分配。

#### Slides 11–12 深度剖析：原子指令陷阱与任务粒度 $G$ 量化折衷

1. **为什么 `atomic_incr(counter)` 不能根治集中式动态队列的扩展瓶颈？（Slide 11）**
   将 `lock(counter_lock); i = counter++; unlock(counter_lock);` 替换为硬件原子指令 `atomic_incr(counter)`（如 x86 `lock xadd`）确实带来两大收益：一是消除了显式加锁/解锁的两次访存开销；二是具备**无锁**（Lock-Free）特性，避免了持锁线程被操作系统抢占导致全机停转（Lock-Holder Preemption）。
   **但考场致命陷阱在于**：`atomic_incr` 丝毫没有减少共享变量 `counter` 上的**硬件缓存一致性争用**！当 $P$ 颗核高频执行 `atomic_incr` 时，`counter` 所在的那一条 64B 缓存行仍必须在所有核的 L1 缓存之间以 `M` 态剧烈乒乓迁移（Cache-line Ping-Ponging），单次自增延迟随 $P$ 恶化至数百周期。
2. **增大任务粒度 `GRANULARITY = G` 的数学折衷（Slide 12）**：
   设总迭代数为 $N$，处理器数为 $P$，单次进入临界区耗时 $t_{\text{sync}}$，单元素平均计算耗时 $\bar{t}$、最慢单元素耗时 $t_{\max}$：
   - **临界区串行总开销**：全程序共进入临界区 $\lceil N / G \rceil$ 次，串行同步时间下界为：
     $$T_{\text{sync}}(G) \approx \frac{N}{G} \cdot t_{\text{sync}} \propto \frac{1}{G}$$
     Slide 12 取 `GRANULARITY = 10`，直接使临界区进入次数和锁争用频次降低 **10 倍**。
   - **尾部负载不均衡上限（Tail Imbalance）**：当任务池耗尽时，最后一次领到任务的线程可能比其他已空闲线程多计算最多 $G$ 个元素，最坏拖尾耗时为：
     $$T_{\text{tail}}(G) \le G \cdot t_{\max} \propto G$$
   - **安全粒度区间与递减块思想**：固定粒度 $G$ 必须同时满足 $G \cdot \bar{t} \gg P \cdot t_{\text{sync}}$（防止临界区成为串行吞吐瓶颈）以及 $G \cdot t_{\max} \ll \frac{N \bar{t}}{P}$（防止尾部严重掉队）。工业界更优解是 **Guided Self-Scheduling**（递减块粒度）：任务初期分配大块（如剩余任务量的 $\frac{1}{2P}$）摊薄同步开销，末尾逐步收窄至 $G = 1$ 精密填平尾差。

#### Slide 13 深度剖析：Work-Stealing 双端队列与四大系统挑战

```text
   本地线程拥有者 (Owner)                          远程空闲窃取者 (Thief)
   Push / Pop (LIFO 栈底操作)                      Steal (FIFO 栈顶操作)
              |                                             |
              v                                             v
   +------------+------------+------------+------------+----+--------+
   | 新派生小任务 |   子任务    |   子任务    |  较大任务   | 最老最大子树 |
   +------------+------------+------------+------------+-------------+
     Bottom (热数据仍在本地 L1 Cache, 高局部性)        Top (粗粒度工作块, 偷 1 个管很久)
```

针对 Slide 13 列出的**四大实现挑战**，逐条给出 15-418 满分级系统设计答案：

1. **向谁窃取（Who to steal from?）**：采用**随机选择受害者**（Randomized Victim Selection）。若维护全局「谁的任务最多」的最大堆，会重新把集中式锁瓶颈请回来；Blumofe–Leiserson 定理严格证明，随机窃取在期望意义下总窃取次数受限于 $O(P \cdot D)$，足以保证接近最优的执行时间 $T_P = O(W/P + D)$。
2. **每次窃取多少（How much to steal?）**：
   - 对于**递归分治任务树**：从受害者双端队列的 **Top 端（最老的一端）窃取 1 个任务**。在深度优先生成树中，最老的任务对应规模最大的顶层子树，偷 1 个就能让窃取者自给自足很长时间，大幅压低跨核通信频率。
   - 对于**扁平独立任务袋**（无大小层级）：常一次窃取受害者队列中**一半**（Half）的任务，以 $O(\log P)$ 轮次迅速摊平全机负载。
3. **如何检测程序终止（How to detect program termination?）**：单个线程本地队列为空绝不能直接退出，因为其他忙碌线程随时可能 `spawn` 新任务。标准解法是维护**全局活跃任务/忙碌线程计数**（或分布式环形静止令牌检测），只有当全部 $P$ 个线程同时处于空闲状态且互连中没有任何在途任务时，才宣告全局终止。
4. **如何兼顾本地访问极快与跨核互斥（Fast local access + mutual exclusion）**：采用 **Chase–Lev 无锁双端队列**。本地拥有者在 **Bottom 端**按 LIFO 顺序压入/弹出（既最大化生产者—消费者时间局部性，又在队列元素数 $> 1$ 的常见路径下无需加锁，仅需轻量内存屏障）；远程窃取者只从 **Top 端**用原子 `CAS` 竞争窃取。拥有者与窃取者**仅在队列恰好只剩最后 1 个元素时**才会发生正面碰撞并通过 `CAS` 裁决胜负，把常见路径同步代价压缩至接近零。

---

### 2.5 缓存一致性形式化契约、MSI/MESI 状态机与多级缓存包容性（Slides 14–18）

#### Slide 14：缓存一致性的三大形式化条件

缓存一致性（Cache Coherence，详见 [Lecture 10](../10_cachecoherence/)）规范的是**单个内存地址 $X$** 在存在多份私有缓存副本时的可见性语义，必须同时满足三条硬性条件：

1. **条件 1 · 程序顺序**（Program Order）：若处理器 $P$ 先写地址 $X$ 后读地址 $X$（且期间无其他处理器写 $X$），该读操作必须返回 $P$ 刚刚写入的新值（与单核直觉一致）。
2. **条件 2 · 写传播**（Write Propagation）：若处理器 $P_1$ 写地址 $X$ 后，另一处理器 $P_2$ 在时间上「足够晚」之后读地址 $X$（且期间无其他写操作），$P_2$ 必须读到 $P_1$ 写入的新值。**关键考点**：一致性定义本身**并不规定写传播精确耗时多久才完成**，只保证最终必达。
3. **条件 3 · 写序列化**（Write Serialization）：对同一地址 $X$ 的所有写操作必须存在全局唯一的全序，所有处理器必须以**完全相同的先后顺序**观测到这些写操作（若 $X$ 先被写 1 后被写 2，绝不允许核 A 看到 `1 -> 2` 而核 B 看到 `2 -> 1`）。

> **核心不变量**：基于写失效（Write-Invalidation）的监听协议通过一条简洁的硬件法则强制实现上述三条条件——**写入任意缓存行前，必须先获取独占权**（即失效全部其他副本），由此保证全局时刻满足 **SWMR**（Single-Writer, Multiple-Reader）不变量。

#### Slides 15–16：MSI 状态转移全矩阵与 MESI 引入 `E` 态的动机

Slide 16 给出了标准写回式（Write-Back）MSI 监听协议状态机，采用 `触发事件 / 总线或控制动作`（`A / B`）记法：

| 当前状态 | 本地读 `PrRd` | 本地写 `PrWr` | 监听 `BusRd` | 监听 `BusRdX` |
| :---: | :--- | :--- | :--- | :--- |
| **`I`**（Invalid） | 发 `BusRd` $\to$ **`S`** | 发 `BusRdX` $\to$ **`M`** | 无动作 $\to$ **`I`** | 无动作 $\to$ **`I`** |
| **`S`**（Shared） | 本地命中（`--`）$\to$ **`S`** | 发 `BusRdX` $\to$ **`M`** | 无动作（`--`）$\to$ **`S`** | 本地失效（`--`）$\to$ **`I`** |
| **`M`**（Modified） | 本地命中（`--`）$\to$ **`M`** | 本地命中（`--`）$\to$ **`M`** | **`flush` 写回供数** $\to$ **`S`** | **`flush` 写回供数** $\to$ **`I`** |

- **为什么要从 MSI 升级到 MESI？**
  观察串行或线程私有数据的最常见访问模式：**先读 `LD X`，紧接着写 `ST X`**（例如 `x++`）。在 MSI 中，`LD X` 即使全系统没有其他核共享 `X`，也只能落入 `S` 态；随后执行 `ST X` 时，控制器无法确信是否有人共享，被迫从 `S -> M` 发起一次无谓的 **`BusRdX` 总线广播**！
  **MESI** 新增 **`E`**（Exclusive，独占且干净）状态：当首次 `LD X` 发 `BusRd` 且总线上共享信号线（Shared Line）无人拉高时，直接进入 `E` 态；随后 `ST X` 直接完成 **`E -> M` 静默升级，零总线事务**！

#### Slide 17（Assignment 2, Problem 3）：MSI 12 步执行轨迹完整推演与两大考场变式

初始状态：主存 `X = 0, Y = 0`，`X` 与 `Y` 位于**不同缓存行**，P0 与 P1 缓存全为空（`I`）：

| 步序 | 处理器操作 | 发起总线事务 | 远端监听动作 | 数据提供方 | P0: X | P0: Y | P1: X | P1: Y |
| :-: | :--- | :--- | :--- | :--- | :---: | :---: | :---: | :---: |
| 0 | Initial | — | — | — | `I` | `I` | `I` | `I` |
| 1 | `P0: LD X` | P0 发 `BusRd(X)` | 无（P1 为 `I`） | 主存（0） | **`S/0`** | `I` | `I` | `I` |
| 2 | `P1: LD X` | P1 发 `BusRd(X)` | P0 保持 `S` | 主存（0） | `S/0` | `I` | **`S/0`** | `I` |
| 3 | `P0: ST X ← 1` | P0 发 `BusRdX(X)` | P1 失效 `S → I` | 本地已有数据 | **`M/1`** | `I` | **`I`** | `I` |
| 4 | `P0: ST X ← 2` | **无（写命中 `M`）** | 无 | 本地写入 | **`M/2`** | `I` | `I` | `I` |
| 5 | `P1: ST X ← 3` | P1 发 `BusRdX(X)` | P0 **`flush(2)`** 且 `M → I` | P0 写回供数 | **`I`** | `I` | **`M/3`** | `I` |
| 6 | `P1: LD X` | **无（读命中 `M`）** | 无 | 本地读（3） | `I` | `I` | **`M/3`** | `I` |
| 7 | `P0: LD X` | P0 发 `BusRd(X)` | P1 **`flush(3)`** 且 `M → S` | P1 写回供数 | **`S/3`** | `I` | **`S/3`** | `I` |
| 8 | `P0: ST X ← 4` | P0 发 `BusRdX(X)` | P1 失效 `S → I` | 本地已有数据 | **`M/4`** | `I` | **`I`** | `I` |
| 9 | `P1: LD X` | P1 发 `BusRd(X)` | P0 **`flush(4)`** 且 `M → S` | P0 写回供数 | **`S/4`** | `I` | **`S/4`** | `I` |
| 10 | `P0: LD Y` | P0 发 `BusRd(Y)` | 无（P1 为 `I`） | 主存（0） | `S/4` | **`S/0`** | `S/4` | `I` |
| 11 | `P0: ST Y ← 1` | P0 发 `BusRdX(Y)` | 无（P1 为 `I`） | 本地升级（MSI 必发） | `S/4` | **`M/1`** | `S/4` | `I` |
| 12 | `P1: ST Y ← 2` | P1 发 `BusRdX(Y)` | P0 **`flush(1)`** 且 `M → I` | P0 写回供数 | `S/4` | **`I`** | `S/4` | **`M/2`** |

<div class="callout" markdown="1">
**Slide 17 两大高频考场变式与一个经典误区**

- **变式 A · 换用 MESI 协议会改变哪几步？**
  - **第 1 步 `P0: LD X`**：无人共享，P0 直接进 **`E/0`**（第 2 步 `P1: LD X` 时 P0 监听到 `BusRd` 后降级为 `S/0` 并拉高共享线）。
  - **第 10 步 `P0: LD Y`**：无人共享，P0 直接进 **`E/0`**。
  - **第 11 步 `P0: ST Y ← 1`**：P0 直接从 `E/0` **静默升级为 `M/1`，省去 1 次 `BusRdX(Y)` 总线事务**！
- **变式 B · 若 `X` 和 `Y` 恰好落在同一条缓存行（伪共享），第 10–12 步如何演变？**
  - 第 9 步结束时，P0 与 P1 都已持有包含 `(X=4, Y=0)` 的干净共享行 `S`。
  - **第 10 步 `P0: LD Y`**：直接本地读命中（Hit），零总线事务！
  - **第 11 步 `P0: ST Y ← 1`**：P0 发 `BusRdX` 升级为 `M/(4,1)`，**把 P1 缓存中的 `X=4` 连带打成 `I`**（伪共享危害）！
  - **第 12 步 `P1: ST Y ← 2`**：P1 发 `BusRdX`，P0 `flush(4,1)` 并整行失效为 `I`，P1 获得 `M/(4,2)`。
- **经典误区警示（第 5 步与第 12 步）**：为什么 `P1: ST X ← 3` 马上要覆盖 `X`，P0 却依然必须 `flush` 整条缓存行？因为一条缓存行通常宽 64 字节，而 `ST` 指令可能只改写其中 4 字节！如果不先把原拥有者 P0 的最新整行数据拿过来合并，该行其余 60 字节就会丢失最新修改。
</div>

#### Slide 18：多级缓存包容性（Inclusion Property）的两条硬件铁律

为了避免外部总线监听频繁打断极高速的 L1 缓存流水线，处理器常要求多级缓存满足**包容性**：离处理器更近的缓存内容必须是更远缓存的子集（$\text{L1} \subseteq \text{L2}$）。这样只需 **L2 单独监听总线**——只要某行不在 L2 中，硬件就能 100% 确定它绝不在 L1 中，直接过滤掉无效监听。

**高频考点**：为什么「L2 容量远大于 L1」并不能自动保证包容性？硬件必须额外强制以下两条规则（详见 [Lecture 12](../12_snoopimpl/)）：

1. **L2 驱逐时必须向 L1 发送反向失效（Back-Invalidation）**：
   假设 L1 与 L2 均使用 LRU 替换策略。某条热缓存行反复在 L1 命中，由于 L1 命中不访问 L2，在 L2 的 LRU 视角下该行长期无人问津而沦为最冷行并被率先驱逐！若不通知 L1 同步驱逐，该行留在 L1 却从 L2 消失，此后 L2 监听总线会彻底漏掉该行的失效请求。因此 L2 淘汰任何行时必须向 L1 发 **Back-Invalidation**（若 L1 中为脏，还需先将脏数据刷回 L2）。
2. **拥有态包容（Owned / Modified Inclusion，Slide 18 第二条）**：
   如果某行在 L1 中处于拥有/修改态（MSI/MESI 的 `M` 态），它在 L2 中**也必须被标记为拥有/修改态**。否则当 L1 在写回模式下静默由 `S` 升级为 `M` 而 L2 仍以为自己是 `S` 时，外部总线上出现 `BusRd` 后 L2 会误以为该行干净而袖手旁观，导致请求核从主存读到过期旧数据！强制 `L1 为 M ⇒ L2 必为 M` 后，L2 监听到总线请求时无需访问 L1 标签即可立刻判断必须向 L1 索要最新脏数据并 `flush` 到总线。

---

### 2.6 人为通信、伪共享与缓存行大小的影响（Slides 19–20）

![Slide 20：1 MB 缓存仿真中缓存行大小（8、16、32、64、128、256 字节）对四类典型并行应用未命中率的影响——左图（Y 轴 0–0.6%）为 Barnes-Hut 与 Radiosity；右图（Y 轴 0–12%）为 Ocean Sim 与 Radix Sort，按 Cold、Capacity/Conflict、True Sharing、False Sharing 与 Upgrade 五类堆叠](/assets/images/revision_exam1_s20.png)

并行程序跨核数据流量严格划分为两类（Slide 19，详见 [Lecture 08](../08_progperf2/)）：
- **固有通信**（Inherent Communication）：由算法逻辑与任务划分决定、在无限容量理想机器上也无法消除的必要数据交换（对应 **True Sharing** 真共享：核 A 写了字 $x$，核 B 读写同一个字 $x$）。
- **人为通信**（Artifactual Communication）：由真实硬件实现约束额外引入的冗余通信，包括有限缓存引起的容量/冲突重取、大缓存行带来的无用邻近字节预取（Over-fetching），以及最致命的 **False Sharing**（伪共享：核 A 写字 $x$，核 B 读写同一缓存行内互不相干的另一个字 $y$）。

#### Slide 20 四大应用曲线逐一深度诊断（看图解释必考题）

观察 Slide 20（注意左右两图 Y 轴量纲相差 20 倍！），当缓存行大小从 `8 B` 翻倍至 `256 B` 时，四类应用分化出截然不同的演化轨迹：

| 应用 | 8 B → 256 B 总体趋势 | 硬件访问模式与未命中成分拆解 |
| :--- | :--- | :--- |
| **Ocean Sim** | **单调锐减**（$2.5\% \to 0.5\%$） | 规则 2D 网格有限差分求解，线程按块顺序扫描行数据，**空间局部性极强**且几乎无行边界伪共享；缓存行每翻一倍，Cold、Capacity/Conflict 与 True Sharing 同步大幅下降。 |
| **Radix Sort** | **剧烈 U 形反弹**（$10.2\% \to 2.1\% \to 5.0\%$） | **8 B → 64 B**：顺序扫数组的空间局部性收益碾压一切，Cold 与 True Sharing 从 $>9.5\%$ 暴跌至 $\sim 1.3\%$。<br>**64 B → 256 B**：总未命中率反弹翻倍以上，图中几乎全部增量来自浅灰色的 **False Sharing**！在基数排序全局分散写回（Scatter）阶段，多核并发写入各自目标区域，大缓存行强行把多核互不相干的写目标打包进同一行，引发剧烈的一致性失效风暴。 |
| **Barnes-Hut** | **低位平缓 U 形**（$0.07\% \to 0.036\% \to 0.04\%$） | 大部分工作集可驻留 1 MB 缓存，总未命中率极低；64 B 处达到极小值，128 B 以上 False Sharing 与 Upgrade 略微抬头。 |
| **Radiosity** | **缓降后平台**（$0.21\% \to 0.115\%$） | 8 B → 256 B 过程中，True Sharing 稳步下降，但 False Sharing 几乎以相同速率稳步上升，两者在 64 B–256 B 区间相互抵消。 |

> **体系结构设计结论**：不存在「越大越好的缓存行」。现代通用 CPU 普遍停留在 **64 字节**（少数 GPU L2 扇区或特定处理器为 128 字节），正是为了在空间局部性收益（Ocean Sim）与伪共享及带宽浪费惩罚（Radix Sort）之间取得帕累托最优平衡。工程上消除伪共享的三大标配武器为：**线程私有栈变量局部累加**、**数据结构按缓存行填充对齐**（`alignas(64)`）、以及**将多线程交错写改为按大块分区写**。

---

### 2.7 可扩展目录一致性、写未命中消息流与存储开销压缩（Slides 21–24）

![Slide 23：基于目录的写未命中示例（Example 3）——P0 写入一条干净但驻留在 P1 与 P2 缓存中的行：步骤 1 P0 向宿主目录发 write miss；步骤 2 目录返回 sharer ids 与数据；步骤 3 P0 向 P1 与 P2 发两条 invalidate；步骤 4a/4b P2 与 P1 返回 ack，P0 收齐全部确认后方可执行写入](/assets/images/revision_exam1_s23.png)

#### Slides 21–22：监听协议为何撞墙？目录协议如何破局？

- **监听协议的扩展死穴**：每次缓存未命中向全部 $P - 1$ 核广播，系统总监听标签查询量以 $\Theta(P^2)$ 随核数爆炸，且共享总线物理带宽与仲裁延迟无法随 $P$ 扩展。
- **目录协议（Directory-Based Coherence）的核心翻转**（详见 [Lecture 11](../11_directorycoherence/)）：借助物理地址位段将内存行与对应的**目录表项**静态分布式映射到唯一**宿主节点**（Home Node）。在最基础的全位向量目录（Slide 22）中，主存每一条缓存行配一条目录项，包含 **$P$ 个存在位**（Presence Bits，标记哪些核持有副本）和 **$1$ 个脏位**（Dirty Bit，标记是否有唯一核持 `M` 态脏副本）。未命中时只需点对点查询宿主目录，再仅向真实共享者发单播消息——由于真实并行程序中写操作时的共享者数 $|S| \ll P$，一致性流量从广播 $O(P)$ 降至 $O(|S|)$；代价是更高的硬件状态机复杂度、目录存储开销，以及略长的点对点关键路径延迟。

#### Slide 23（Example 3: Write Miss）：写原子性证明与 4-Hop → 3-Hop 优化

结合上图 Slide 23 拆解写干净共享行的完整 4 步事务（图中宿主目录位于中间节点，更新后目录表项亮起 Dirty 位与 P0 存在位）：

1. **Step 1（Request）**：`P0 → Home` 发送 `write miss` 消息。
2. **Step 2（Response）**：`Home` 查表发现行干净但共享者集合为 `{P1, P2}`，更新目录拥有者为 `P0`（`Dirty = 1, Presence = {P0}`），向 `P0` 返回 **`sharer ids ({P1, P2}) + data`**。
3. **Step 3（Request）**：`P0` 依据共享者列表，并行向 `P1` 和 `P2` 各发送一条点对点 **`invalidate`** 消息（共 2 条）。
4. **Step 4a & 4b（Response）**：`P2` 与 `P1` 分别将本地行置为 `I` 后，各自向 `P0` 回复 **`ack`**。**只有当 P0 收齐全部 2 份 `ack` 之后，才允许提交本地写入！**

- **考场必考追问 1：第 2 步 P0 已经拿到数据和共享者列表，为什么不能立刻写，非要死等 4a 和 4b 的两个 `ack`？**
  - **反证法**：如果 P0 不等 `ack` 就在第 2 步立刻写入新值 $V_{\text{new}}$ 并对外可见（例如紧接着置位同步标志 `flag = 1`），此时发往 P1 的 `invalidate` 可能因网络拥塞仍在路上。P1 此时缓存中依然保留着状态为 `S` 的旧值 $V_{\text{old}}$！同一逻辑时刻系统内同时存在写者 P0（$V_{\text{new}}$）与有效读者 P1（$V_{\text{old}}$），直接击穿 **SWMR 不变量**与**写序列化**，导致 P1 看到 `flag == 1` 后却本地命中读出过期旧值 $V_{\text{old}}$！
- **考场必考追问 2：如何缩短 Slide 23 的关键路径跳数？**
  - Slide 23 展示的是 **4-Hop 协议**（Requester-Initiated Invalidations）：`P0 → Home → P0 → {P1, P2} → P0`。
  - 改为 **3-Hop 协议**（Home-Initiated Invalidations）：`Home` 在收到 Step 1 的 `write miss` 后，**并行**向 `P0` 回复 `data + ack_count (= 2)`，同时直接由 `Home` 向 `P1`、`P2` 发出 `invalidate`；`P1`、`P2` 失效后直接把 `ack` 回复给 `P0`。消除了 `Home → P0 → {P1, P2}` 的折返转发，写缺失关键路径从 **4 跳压缩为 3 跳**！

#### Slide 24：全位向量目录存储爆炸公式与四大压缩方案

设系统有 $P$ 个处理器，主存总缓存行数为 $M$，每条缓存行大小 $L$ 字节（即 $8L$ 比特）。全位向量目录总比特数为 $M(P + 1)$，主存总比特数为 $8ML$，则**目录存储开销占主存容量的精确比例**为：

$$\text{Directory Overhead} = \frac{M \cdot (P + 1)}{M \cdot 8L} = \frac{P + 1}{8L}$$

代入典型缓存行大小 $L = 64\text{ B}$（$8L = 512\text{ bits}$）：
- $P = 16$：开销 $= \frac{17}{512} \approx \mathbf{3.32\%}$（轻松承受）；
- $P = 64$：开销 $= \frac{65}{512} \approx \mathbf{12.70\%}$（成本显性化）；
- $P = 1024$：开销 $= \frac{1025}{512} \approx \mathbf{200.20\%}$（**目录占用的内存竟是整机主存的 2 倍**，彻底不可扩展）。

**直接作答 Slide 24 幻灯片上的原考题：「通过增大缓存行大小（减小 $M$ 项）来压缩目录开销，会带来哪些可能的问题？（结合上一讲的图表作答）」**：
虽然将 $L$ 从 `64 B` 扩至 `256 B` 能让公式分母变大 4 倍、目录占比直降为 $1/4$，但结合 **Slide 20 的仿真图表**，这会引爆三大严重副作用：
1. **伪共享失控**：正如 Slide 20 中的 **Radix Sort**，缓存行放大到 `128 B` / `256 B` 后，False Sharing 未命中率飙升，反而成倍推高跨节点的目录失效流量；
2. **互连带宽浪费**（人为通信 Over-fetching）：空间局部性弱的应用每次缺失被迫搬运 256 B 数据，绝大部分字节无人使用却挤占片上网络带宽；
3. **缓存槽位缩水导致冲突增加**：在总缓存容量固定（如 1 MB）时，行宽增至 4 倍意味着可容纳的独立缓存行数锐减至 $1/4$，加剧不规则访存的容量与冲突未命中。

**Slide 24 其余三大目录压缩正交方案对比**：

| 压缩方案 | 压制项 | 核心机制 | 代价与溢出/替换处理 |
| :--- | :---: | :--- | :--- |
| **层级化节点分组**（Hierarchical） | 压制 $P \to P/g$ | 每 $g$ 个核编为 1 个节点（节点内用总线/环形监听），全局目录只按节点记 1 个存在位 | 节点内恢复小范围监听；跨节点写失效抵达后须在节点内二次监听确认 |
| **有限指针方案**（Limited Pointer） | 压制 $P \to i\log_2 P$ | 利用「写时共享者极少」规律，每项仅存 $i$ 个共享者 ID（各占 $\log_2 P$ 位） | 共享者数超过 $i$ 时触发溢出：$\text{Dir}_i\text{B}$ 退化为写时广播；$\text{Dir}_i\text{NB}$ 强制失效踢出一名已有共享者；$\text{Dir}_i\text{CV}$ 复用位段切换为粗粒度位向量 |
| **稀疏目录**（Sparse Directory） | 压制 $M \to O(P \cdot C / L)$ | 绝大多数主存行当前并不在任何私有缓存中；将目录设计为类似 Cache 的组相联表（或片上 Snoop Filter），只登记当前被缓存的行 | 目录表发生组冲突/容量替换时，必须向被替换表项记录的所有共享者发送**提前反向失效**（Back-Invalidation）以维持目录包容性 |

---

## 三、互动实验与高阶工程自测题

### 3.1 互动实验：MSI / MESI 监听与 Directory 目录状态机事务对比

利用下方交互式状态机，切换四类经典一致性事务，重点对照 **Slide 16/17**（MSI `S -> M` 升级广播 vs MESI `E -> M` 静默升级）与 **Slide 21/23**（广播监听 vs 目录点对点 3-Hop 转发）在互连消息形态与扩展成本上的本质差异：

<div data-widget="cmu418-coherence-fsm"></div>

**动手验证建议**：
1. 点击 **`MSI: PrWr (S→M)`** 与 **`MESI: PrRd 独占 (I→E→M)`** 对比：对照 Slide 17 的第 10–11 步（`P0: LD Y` 紧接 `P0: ST Y ← 1`），确认 MESI 究竟省掉了哪一条总线事务。
2. 点击 **`Directory: 3-Hop 读脏行`**，再对照 Slide 23 的 4-Hop 写缺失图，思考为什么读脏行天然是 3 跳（`Req → Home → Owner → Req`），而 Slide 23 的写共享行需要改为 Home 发起失效才能同样压到 3 跳。

### 3.2 考前高阶工程自测思考题（可展开完整推导）

以下五道综合自测题严格对标 CMU 15-418 Exam 1 的简答题与计算分析题难度，覆盖 Slides 2–24 全部核心盲区。建议先在草稿纸上独立写下定量推导，再展开解析逐项核对。

<details class="problem-details">
<summary>自测题 1：ISPC 交错式/分块式与多核线程映射反转 + uniform 硬件影响诊断（Slides 2–3）</summary>
<div class="details-body" markdown="1">

**题目**：
某 8 核 x86 处理器，每核配备 8-wide AVX2 SIMD 单元（256-bit YMM 寄存器，每次可处理 8 个单精度 `float`），L1/L2 缓存行大小为 `64 B`。现需对长度为 $N = 1024 \times 1024$ 的数组计算 `sinx(N, terms, x, result)`：

1. 在单核 ISPC 模式下，将 Slide 2 交错式与 Slide 3 分块式分别编译运行，为什么 Slide 2 吞吐率远高于 Slide 3？请同时指出 Slide 3 在访存指令与 L1 Cache 映射上的两重惩罚。
2. 如果开发者误删了 Slide 2 代码中循环变量 `i`、`j` 和 `denom`、`sign` 上的 `uniform` 修饰符，程序输出会出错吗？执行性能为何下降？
3. 现在要同时利用全部 8 颗核心和每核的 8-wide SIMD（总并发度 64 通道）。请给出最优的两级索引映射公式，并解释如果反过来「跨核交错、核内分块」会发生什么硬件灾难。

---

**完整解答**：

1. **单核 ISPC 下交错式完胜分块式的两重硬件原因**：
   - **指令层惩罚**：Slide 2 同一周期内 8 个 SIMD 通道访问 `x[i + 0 .. i + 7]`，地址连续（Stride-1，共 32 字节），编译器发射单条高效连续向量加载指令 `vmovups`，且 8 个元素全部落在**同一条 64 B 缓存行**内；Slide 3 同一周期内 8 个通道访问 `x[0], x[131072], x[262144], ...`，跨度高达 $512\text{ KB}$，无法使用连续加载，被迫退化为昂贵的 **`vgatherdps` 收集指令**（每条需拆解为多次标量微操作），单次迭代触碰 8 条离散缓存行。
   - **L1 Cache 组冲突惩罚**：$512\text{ KB}$ 是典型 32 KB 8 路组相联 L1 Cache 容量的整数倍（2 的高次幂），导致这 8 个通道的地址的 Cache Set Index **完全相同**！8 个地址瞬间塞满同一个 Cache Set，若加上 `result` 数组映射至同一组，极易爆发剧烈的 **Conflict Misses**（组冲突抖动）。

2. **删除 `uniform` 的正确性与性能后果**：
   - **正确性不变**：`uniform` 在 ISPC 中纯粹是编译器优化提示。删除后变量退化为 `varying`，8 个通道各自保存一份相同数值并算出完全相同的数学结果。
   - **性能显著退化**：所有原本存放在标量通用寄存器（GPR）的变量全部涌入仅有 16 个槽位的 YMM 向量寄存器，极易导致向量寄存器溢出到栈内存（Spilling）；同时所有标量算术变为向量算术，循环控制流需要生成额外的 SIMD 掩码检测指令。

3. **最优两级混合映射（跨核分块 + 核内交错）**：
   设核心号 `tid ∈ [0, 7]`，每核负责的连续大块长度 `chunk = N / 8`（必为 64 B 缓存行整数倍），核内偏移 `base = tid * chunk`：
   ```cpp
   // 外层跨 8 核：Blocked 分块，每核独占连续 512 KB 区间
   // 内层单核 ISPC Gang：Interleaved 交错，每次步进 programCount (= 8)
   for (uniform int i = 0; i < chunk; i += programCount) {
       int idx = base + i + programIndex;
       // ... 连续向量读写 x[idx] 与 result[idx] ...
   }
   ```
   - **反例灾难（「跨核交错、核内分块」）**：既在核内丢失了连续向量加载被迫 Gather，又在跨核间让 8 颗核并发写同一条 64 B 缓存行引发剧烈的 **`BusRdX` 伪共享乒乓风暴**，属于「双重最坏组合」。

</div>
</details>

<details class="problem-details">
<summary>自测题 2：GPU SM 占用率四重瓶颈核算、合并访存与同步死锁诊断（Slides 4–6）</summary>
<div class="details-body" markdown="1">

**题目**：
某 GPU 单个 SM 具备如下硬性资源配额：最大同时驻留线程块数 $B_{\max} = 16$；最大同时驻留线程数 $T_{\max} = 2048$（Warp 大小 32，即最多 64 个活跃 Warp）；寄存器文件总量 $R_{\text{SM}} = 65536$ 个 32-bit 寄存器；共享内存总量 $S_{\text{SM}} = 64\text{ KB}$。

某 CUDA 核函数配置 `blockDim = (16, 16, 1)`（即每块 $T_b = 256$ 线程），编译后每线程占用 `40` 个寄存器，每块静态申请 `12 KB` 共享内存。

1. 计算该 SM 最多同时驻留多少个 Thread Block 和多少个活跃 Warp？当前 SM Occupancy 是多少？
2. 指出限制 Occupancy 的**唯一决定性瓶颈资源**。如果工程师花费两天重构代码，把每线程寄存器用量从 `40` 压缩到 `32`，SM Occupancy 会提升到多少？怎样改动才能真正把 Occupancy 推升至 `100%`？
3. 在 Slide 5 的 `matrixAdd` 核函数中，如果有人把 `C[j][i] = A[j][i] + B[j][i];` 误写成 `C[i][j] = A[i][j] + B[i][j];`（假设 `Nx = Ny = 4096`），全局内存事务数会如何变化？如果在核函数内部写了 `if (i < Nx) { ... __syncthreads(); ... }`，当 `Nx` 不是 `blockDim.x` 的整数倍时会发生什么？

---

**完整解答**：

1. **四重片上资源上限逐项核算**：
   - 每块线程数 $T_b = 16 \times 16 = 256$（即 $256 / 32 = 8$ 个 Warp）。
   - 最大块数上限：$B_1 = 16$。
   - 最大线程数上限：$B_2 = \lfloor 2048 / 256 \rfloor = 8$。
   - 寄存器总量上限：单块耗寄存器 $R_b = 256 \times 40 = 10240$，故 $B_3 = \lfloor 65536 / 10240 \rfloor = 6$。
   - 共享内存总量上限：单块耗共享内存 $S_b = 12\text{ KB}$，故 $B_4 = \lfloor 64 / 12 \rfloor = 5$。
   - **最终活跃块数**：
     $$B_{\text{act}} = \min(16,\, 8,\, 6,\, 5) = \mathbf{5\text{ 个 Block}}$$
   - 活跃 Warp 数 $= 5 \times 8 = \mathbf{40\text{ Warps}}$（1280 线程）；SM Occupancy $= \dfrac{40}{64} = \mathbf{62.5\%}$。

2. **瓶颈陷阱与正确优化路径**：
   - **决定性瓶颈**：是**共享内存**（$B_4 = 5$），而非寄存器（$B_3 = 6$）。
   - **仅降寄存器至 32 的后果**：寄存器上限升至 $B_3' = \lfloor 65536 / (256 \times 32) \rfloor = 8$，但因为共享内存仍死卡在 $B_4 = 5$，最终 $B_{\text{act}} = \min(16, 8, 8, 5) = 5$，**Occupancy 纹丝不动，依然是 `62.5%`**！
   - **推升至 100% Occupancy（8 块、64 Warp）的条件**：必须同时将单块共享内存压缩至 $\le 64 / 8 = \mathbf{8\text{ KB}}$，并将每线程寄存器数控制在 $\le 65536 / 2048 = \mathbf{32\text{ 个}}$。

3. **非合并访存放大与边界发散死锁**：
   - **非合并访存**：同一 Warp 内 `threadIdx.x` 连续变化（`i` 递增 1），访问 `A[i][j]` 时相邻线程地址间隔 `4096 * 4 B = 16 KB`，32 个线程落在 32 条完全不同的 128 B 缓存行中，内存事务数从合并时的 1 次暴增至 **32 次**，有效带宽损失高达 $96.9\%$。
   - **边界发散死锁**：当 `Nx` 不能被 `blockDim.x` 整除时，最右侧边界 Block 中满足 `i >= Nx` 的线程会跳过 `if` 分支，而满足 `i < Nx` 的线程会卡在分支内的 `__syncthreads()` 苦苦等待同块所有线程到达，导致**边界 Block 永久死锁**！正确写法必须把 `__syncthreads()` 移出依赖线程坐标的条件分支，或先用越界判断把无效线程的访存屏蔽掉后再在公共控制流点统一同步。

</div>
</details>

<details class="problem-details">
<summary>自测题 3：2D 求解器屏障删除反例构造、消息传递死锁修复与 1D/2D 通信量化（Slides 7–8）</summary>
<div class="details-body" markdown="1">

**题目**：
回顾 Slide 7（共享地址空间 2D 网格求解器）与 Slide 8（消息传递 2D 网格求解器）：

1. 构造一条只有 2 个线程（$T_0, T_1$）的精确执行交错时序，证明删除 Slide 7 循环末尾的 **第 3 个 `barrier`** 会同时引发**错误提前退出**与**永久死锁**。
2. 如何在保持单变量或极简改动的前提下，把 Slide 7 循环内部的屏障数从 3 个减少到 **2 个**？给出具体代码修改并论证正确性。
3. 在 $N = 4096$ 的二维网格上使用 $P = 64$ 个进程执行单精度 `float` 求解，分别计算 1D 按行条带划分与 2D 正方形分块划分下，**单个进程每轮迭代需要发送的幽灵边界字节数**与**通信—计算比**（Bytes/FLOP，每网格点算 5 次浮点运算）。

---

**完整解答**：

1. **删除 Barrier 3 的 2 线程灾难时序（设当前轮次真实全局 `diff / (n*n) = 0.5 >= TOLERANCE = 0.01`，本不该退出）**：
   - **t1**：$T_0$ 和 $T_1$ 均通过 Barrier 2，此时全局 `diff / (n*n) = 0.5`，`done = false`。
   - **t2**：快线程 $T_0$ 执行 `if (0.5 < 0.01)` 判假，没有 Barrier 3 阻拦，立刻绕回 `while (!done)` 进入下一轮，并执行 **`diff = 0.f;`**，随即停在下一轮的 **Barrier 1** 等待 $T_1$。
   - **t3**：慢线程 $T_1$ 此时才执行上一轮的 `if (diff / (n*n) < 0.01)`，读到被 $T_0$ 清零的 **`0.f < 0.01`**，判真并将 `done = true`！
   - **t4**：$T_1$ 回到 `while (!done)` 发现 `done == true`，**直接跳出循环退出函数**；而 $T_0$ 在下一轮的 **Barrier 1** 永远等不到 $T_1$——**结果不仅未收敛就被终止，且进程永久死锁**！

2. **将 3 个屏障缩减为 2 个的经典工程写法（双缓冲残差 `diff[2]`）**：
   ```cpp
   float diff[2] = {0.f, 0.f};
   int cur = 0;
   while (!done) {
       float myDiff = 0.f;
       // 本轮用 diff[cur] 累加, 顺便由单线程清空下一轮槽位 diff[1 - cur]
       if (threadId == 0) diff[1 - cur] = 0.f;
       // ... 执行网格计算累加 myDiff ...
       lock(myLock);
       diff[cur] += myDiff;
       unlock(myLock);
       barrier(myBarrier, NUM_PROCESSORS);        // [Barrier 1]: 确保本轮归约与下轮清零均完成
       if (diff[cur] / (n * n) < TOLERANCE)
           done = true;
       cur = 1 - cur;
       barrier(myBarrier, NUM_PROCESSORS);        // [Barrier 2]: 确保所有核读完 done 再进入下轮
   }
   ```
   因为下一轮写入的是独立的 `diff[1 - cur]`，不再存在覆盖当前轮 `diff[cur]` 的写后读竞态，且初始前已清零 `diff[0]`，因此安全省掉 1 个屏障（甚至若仅由 0 号线程写 `done` 并用 `Barrier 1` 后广播局部 `local_done`，在红黑交替更新中还可进一步精简；但单变量 `diff` 下必须 3 个）。

3. **$N = 4096, P = 64$ 的 1D vs 2D 通信量化对比**：
   - 单进程每轮计算量：$W_{\text{proc}} = \dfrac{4096^2}{64} \times 5\text{ FLOPs} = 262{,}144 \times 5 = \mathbf{1{,}310{,}720\text{ FLOPs}}$。
   - **1D 条带划分**（每进程分 $64 \times 4096$ 子块，向上下各发 1 行，每行 4096 个 `float`）：
     - 发送字节数 $= 2 \times 4096 \times 4\text{ B} = \mathbf{32{,}768\text{ Bytes}}$（32 KB）。
     - 通信—计算比 $= \dfrac{32{,}768}{1{,}310{,}720} = \mathbf{0.025\text{ Bytes/FLOP}}$。
   - **2D 分块划分**（$8 \times 8$ 进程网格，每进程分 $512 \times 512$ 子块，向上下左右各发 1 条 512 元素边）：
     - 发送字节数 $= 4 \times 512 \times 4\text{ B} = \mathbf{8{,}192\text{ Bytes}}$（8 KB）。
     - 通信—计算比 $= \dfrac{8{,}192}{1{,}310{,}720} = \mathbf{0.00625\text{ Bytes/FLOP}}$。
   - **对比结论**：2D 分块将单进程网络发送字节数精确压缩为 1D 条带的 $\frac{2}{\sqrt{64}} = \mathbf{1/4}$！

</div>
</details>

<details class="problem-details">
<summary>自测题 4：Roofline 瓶颈判定、动态任务粒度 G 安全区间与 Work–Span 界（Slides 9–13 + L08–L09）</summary>
<div class="details-body" markdown="1">

**题目**：
一台 8 核共享内存处理器，每核支持单精度 8-wide AVX2 FMA（每周期 1 条 FMA = 16 FLOPs/cycle），主频 $2.0\text{ GHz}$，共享主存峰值带宽 $B_{\text{peak}} = 64\text{ GB/s}$，缓存行大小 `64 B`。

1. 计算该处理器的单精度峰值算力 $P_{\text{peak}}$ 与 Roofline 拐点算术强度 $\text{AI}^*$。
2. 某并行循环对长度为 $N = 10^8$ 的 `float` 数组计算 `Y[i] = a * X[i] * X[i] + b * X[i] + c`（2 次 FMA = 4 FLOPs/element），采用常规写分配（Write-Allocate）策略且数组远大于缓存。求其算术强度 $\text{AI}$、Roofline 理论性能上限，并判断受限于算力还是带宽。
3. 另有一段 8 核动态任务池代码（如 Slide 12），共 $N = 10{,}000$ 个独立任务，单任务平均耗时 $\bar{t} = 10\text{ }\mu\text{s}$，最慢任务耗时 $t_{\max} = 80\text{ }\mu\text{s}$，单次临界区同步耗时 $t_{\text{sync}} = 2\text{ }\mu\text{s}$。若要求：（a）临界区串行同步总时间不超过理想并行计算时间 $\frac{N \bar{t}}{P}$ 的 $5\%$；（b）最坏尾部拖尾耗时不超过理想并行计算时间的 $5\%$。求任务粒度 `GRANULARITY = G` 必须满足的精确整数区间。

---

**完整解答**：

1. **峰值算力与 Roofline 拐点**：
   - 单核峰值 $= 16\text{ FLOPs/cycle} \times 2.0\text{ GHz} = 32\text{ GFLOP/s}$；
   - 8 核总峰值 $P_{\text{peak}} = 8 \times 32 = \mathbf{256\text{ GFLOP/s}}$；
   - 拐点算术强度：
     $$\text{AI}^* = \frac{P_{\text{peak}}}{B_{\text{peak}}} = \frac{256\text{ GFLOP/s}}{64\text{ GB/s}} = \mathbf{4\text{ FLOPs/Byte}}$$

2. **算术强度与 Roofline 性能判定**：
   - 每元素浮点运算数 $= 4\text{ FLOPs}$。
   - 每元素主存流量：读 `X[i]`（4 B）+ 写分配预读 `Y[i]` 所在行（4 B）+ 脏行写回 `Y[i]`（4 B）$= \mathbf{12\text{ Bytes}}$（若使用非临时流存储 `movntps` 绕过写分配则为 8 Bytes）。
   - 算术强度：
     $$\text{AI} = \frac{4}{12} = \frac{1}{3}\text{ FLOP/Byte} \ll \text{AI}^* = 4\text{ FLOPs/Byte}$$
   - **结论**：严重**内存带宽受限**（Memory-Bandwidth Bound），理论最高性能仅为：
     $$P_{\text{att}} = \frac{1}{3} \times 64 \approx \mathbf{21.33\text{ GFLOP/s}}$$
     仅发挥了峰值算力的 $8.3\%$。盲目做 SIMD 展开无法提速，必须靠算子融合（Kernel Fusion）或非临时存储减少主存读写字节。

3. **动态任务粒度 $G$ 的精确安全区间推导**：
   - 理想 8 核并行计算时间：
     $$T_{\text{ideal}} = \frac{N \cdot \bar{t}}{P} = \frac{10{,}000 \times 10\text{ }\mu\text{s}}{8} = 12{,}500\text{ }\mu\text{s}$$
   - $5\%$ 容忍预算 $= 0.05 \times 12{,}500 = 625\text{ }\mu\text{s}$。
   - **约束（a）同步开销下界**：
     $$\frac{N}{G} \cdot t_{\text{sync}} \le 625 \implies \frac{10{,}000 \times 2}{G} \le 625 \implies G \ge \frac{20{,}000}{625} = \mathbf{32}$$
   - **约束（b）尾部均衡上界**：
     $$G \cdot t_{\max} \le 625 \implies 80 G \le 625 \implies G \le \left\lfloor \frac{625}{80} \right\rfloor = \mathbf{7}$$
   - **深刻洞察**：算出的下界 $G \ge 32$ 与上界 $G \le 7$ **出现空集（$32 > 7$）**！这恰恰证明了在任务耗时方差极大（$t_{\max} = 8\bar{t}$）且临界区昂贵的场景下，**任何固定静态粒度 $G$ 都无法同时满足低同步与低尾差**——必须放弃固定粒度集中式队列，改用 **Guided Self-Scheduling（初期大块 $G \ge 32$、末尾缩小至 $G \le 7$）** 或 **Slide 13 的分布式 Work-Stealing 队列**！

</div>
</details>

<details class="problem-details">
<summary>自测题 5：目录协议 4-Hop vs 3-Hop 延迟核算与 1024 核目录存储预算（Slides 21–24）</summary>
<div class="details-body" markdown="1">

**题目**：
某 $P = 1024$ 核大型共享内存机器，总主存容量 $2\text{ TB}$，缓存行大小 $L = 64\text{ B}$，每核配 `1 MB` 私有 L2 缓存。假设点对点单跳网络传输耗时 $T_{\text{hop}} = 15\text{ ns}$，节点内目录/缓存查表处理耗时 $T_{\text{proc}} = 5\text{ ns}$。

1. 在 Slide 23 的场景（P0 写缺失一条干净行，宿主为 P1，当前共享者为 P1 和 P2，P0 与 P1、P2 均跨节点，忽略节点内自发自收差异按统一跳数模型估算，并明确区分 P1 既是宿主又是共享者的特殊点）中，对比 **4-Hop 协议**（Slide 23 原图：Requester 发起失效）与 **3-Hop 协议**（Home 并行发起失效）从 P0 发出请求到允许提交写入的**关键路径延迟**（以最远共享者 P2 的路径计）。
2. 分别计算以下四种目录架构在 $P = 1024, L = 64\text{ B}$ 下的**每行目录位宽**与**占总主存（2 TB）的容量百分比及绝对大小**：
   - 方案 A：原始全位向量目录（Full-Bit Vector）；
   - 方案 B：每 16 核组成 1 个片内监听节点（Hierarchical Node Grouping，$P' = 64$）；
   - 方案 C：有限指针目录 $\text{Dir}_4\text{CV}$（4 个核心指针 + 2 位状态/模式位）；
   - 方案 D：仅将方案 A 的缓存行扩大到 $L = 256\text{ B}$ 而不改结构——结合 Slide 20 说明为何该方案在架构评审中会被直接否决。

---

**完整解答**：

1. **4-Hop vs 3-Hop 关键路径延迟对比（追踪最远共享者 P2 路径）**：
   - **Slide 23 的 4-Hop 协议**（`P0 → Home → P0 → P2 → P0`）：
     包含 4 次网络单跳与 3 次中间节点处理（Home 查表、P0 解包发 Inv、P2 失效回 Ack）：
     $$T_{\text{4-Hop}} = 4 T_{\text{hop}} + 3 T_{\text{proc}} = 4 \times 15 + 3 \times 5 = \mathbf{75\text{ ns}}$$
   - **优化后的 3-Hop 协议**（`P0 → Home`，然后 Home 并行给 P0 发 `Data+Count`、给 P2 发 `Inv`，随后 `P2 → P0` 回 `Ack`）：
     关键路径为 `P0 → Home → P2 → P0`，包含 3 次网络单跳与 2 次中间节点处理（Home 查表发 Inv、P2 失效回 Ack）：
     $$T_{\text{3-Hop}} = 3 T_{\text{hop}} + 2 T_{\text{proc}} = 3 \times 15 + 2 \times 5 = \mathbf{55\text{ ns}}$$
   - **收益**：3-Hop 省去 1 次跨网折返与 1 次请求者转发处理，单次写缺失延迟直接降低 **$20\text{ ns}$（约 $26.7\%$）**！

2. **1024 核 2 TB 机器四种目录存储开销精确核算**（单核心指针宽 $\log_2 1024 = 10\text{ bits}$，64 B 行宽 $= 512\text{ bits}$）：
   - **方案 A（原始全位向量）**：
     - 位宽 $= 1024 + 1 = 1025\text{ bits/line}$；
     - 占比 $= \dfrac{1025}{512} \approx \mathbf{200.20\%}$，绝对容量 $\approx \mathbf{4.004\text{ TB}}$（目录比内存还大 2 倍，彻底不可行）。
   - **方案 B（16 核一簇层次化目录，$P' = 64$）**：
     - 位宽 $= 64 + 1 = 65\text{ bits/line}$；
     - 占比 $= \dfrac{65}{512} \approx \mathbf{12.70\%}$，绝对容量 $\approx \mathbf{260\text{ GB}}$（开销直降 $15.8\times$）。
   - **方案 C（有限指针粗向量 $\text{Dir}_4\text{CV}$）**：
     - 位宽 $= 4 \times 10 + 2 = 42\text{ bits/line}$；
     - 占比 $= \dfrac{42}{512} \approx \mathbf{8.20\%}$，绝对容量 $\approx \mathbf{168\text{ GB}}$（溢出时复用 40-bit 指针区作粗位向量，每 1 bit 约覆盖 $\lceil 1024 / 40 \rceil = 26$ 核，工程上可取 32-bit 粗向量每 bit 管 32 核）。
   - **方案 D（暴力将缓存行扩大至 $L = 256\text{ B}$）**：
     - 占比虽降至 $\dfrac{1025}{2048} \approx \mathbf{50.05\%}$（仍高达 1 TB 不可接受！），更致命的是结合 **Slide 20 的 Radix Sort 仿真曲线**，256 B 大缓存行会在离散写并行应用中引爆灾难性的 **False Sharing 未命中反弹**与无用字节带宽浪费，属于「省小失大」的负优化，在体系结构评审中必被否决；真正将 DRAM 目录开销归零的终极路线是进一步结合 **稀疏目录 / 片上 Snoop Filter**（仅跟踪全系统 $1024 \times 1\text{ MB} = 1\text{ GB}$ 私有缓存内的活跃行，与 2 TB 主存解耦）。

</div>
</details>

---

**关联精学回溯路径**：考前若对某一环节推导仍有卡顿，可按考点精准回查对应单讲精学导读——SIMD 与多线程基础见 [Lecture 03](../03_basicarch/)，GPU 与 CUDA 占用率见 [Lecture 05](../05_cuda_programming/)，2D 求解器与分解四步法见 [Lecture 06](../06_progbasics/)，Work-Stealing 调度见 [Lecture 07](../07_progperf1/)，伪共享与 Roofline 局部性见 [Lecture 08](../08_progperf2/) 与 [Lecture 09](../09_p_analysis/)，监听协议、包容性与目录压缩见 [Lecture 10](../10_cachecoherence/)、[Lecture 11](../11_directorycoherence/) 与 [Lecture 12](../12_snoopimpl/)。
