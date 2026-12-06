在并行程序优化的完整工程链条中，上一讲（Lecture 07）解决的是**算力侧的负载均衡与调度开销**；本讲（Lecture 08）直击现代多核 CPU 与 GPU 的头号性能墙——**数据移动（Communication）、存储局部性（Locality）与共享资源争用（Contention）**。当所有计算核心都已分配到均衡任务后，决定程序加速比上限的不再是指令条数，而是**每执行一次浮点运算需要跨存储层次搬运多少字节（算术强度）**，以及**并发访存是否触发了缓存行失效风暴或锁队列串行化**。

<div class="callout announce" markdown="1">
**本讲在 CMU 15-418 知识栈中的定位**：本讲既是单核/多核程序调优（Cache Lab 思想向多核与 GPU 的全面跃迁）的方法论总纲，也是下一阶段硬件课程（Lecture 09 并行扩展模型、Lecture 10–12 监听与目录缓存一致性、Lecture 16 同步原语与锁争用）的直接伏笔——理解**人为通信（Artifactual Communication）**与**伪共享（False Sharing）**是读懂 MSI/MESI 状态机的前提。
</div>

---

## 一、广义通信模型与延迟隐藏的定量边界

### 1.1 将整个并行系统统一为扩展存储层次

在性能工程中，绝不能把“通信”狭义地理解为 MPI 的 `send`/`recv`。从单个计算核心（Core）出发，一切未能命中当前最快局部存储的数据访问，都会沿着**扩展存储层次（Extended Memory Hierarchy）**向下触发跨层级通信：

```text
层级                    典型延迟 (Cycles)     典型带宽            容量量级          通信机制
────────────────────────────────────────────────────────────────────────────────────────────────────
Registers (寄存器)       1                    > 10 TB/s          ~KB / Core       指令操作数直连
Local L1 Cache          3–5                  ~200–500 GB/s/Core  32–64 KB         核心私有 SRAM
Local L2 Cache          10–15                ~100–200 GB/s/Core  256 KB–2 MB      核心私有 SRAM
Peer L2 / Shared L3     30–80                ~50–100 GB/s/Core   16–128 MB        片上互连 + 一致性协议
Local DRAM              150–300              50–400 GB/s (整机)  64 GB–1 TB       内存控制器通道
Remote NUMA / 1-Hop     400–2,000+           20–100 GB/s         多节点内存        UPI/NVLink/RDMA 网络
```

**核心推论**：单核内的 L1/DRAM 缓存未命中、多核间的缓存一致性迁移（L2-to-L2）、以及分布式集群的跨节点消息传递，本质上遵循同一套优化法则——**减少跨层级传输字节数、增大单次传输有效载荷、隐藏下层访问延迟**。

### 1.2 延迟、带宽、流水线与 Little 定律

在分析通信与执行单元吞吐时，必须严格区分**单次操作延迟（Latency, $L$）**与**系统吞吐率/带宽（Throughput / Bandwidth, $B$）**。课件用两条正交机制揭示吞吐量的提升途径（Slide 15 与 Slide 23）：

1. **降低单通道延迟 vs. 扩展并行通道（空间并行）**：对应微架构中“提高单核主频（受限于功耗墙）”与“增加多核 / SIMD 向量宽度 / 多内存通道（现代并行架构主旋律）”的根本分叉。
2. **流水线深度细化（时间并行）**：将一条长指令或长通信链路拆分为 $k$ 个更短的串行阶段，在不增加硬件副本的前提下，允许 $k$ 个独立操作并发在途（In-Flight），使稳态吞吐量提升至 $\frac{1}{\text{单级瓶颈时间}}$。

![Slide 15：吞吐量提升的两种正交机制示意。上路对应提升单通道速率（延迟缩短、单路带宽提高）；下路对应保持单路速率不变而复制并行通道（多核、SIMD 宽向量或多通道内存架构的抽象模型）。](/assets/images/08_progperf2_s15.png)

![Slide 23：流水线粒度细化提升稳态吞吐量的抽象模型。保持总路径长度与传输速率不变，将单次任务切分为更细粒度的串行子阶段后，管线内并发在途任务数翻倍，稳态完成速率随之翻倍。](/assets/images/08_progperf2_s23.png)

#### 非流水线 vs. 流水线通信代价公式推导

1. **单次传输延迟与半带宽消息长度 $n_{1/2}$**：
   $$T(n) = T_0 + \frac{n}{B}, \qquad B_{\text{eff}}(n) = \frac{n}{T(n)} = \frac{B}{1 + \frac{B \cdot T_0}{n}}$$
   令 $B_{\text{eff}}(n_{1/2}) = \frac{1}{2} B$，立即解得**半带宽特征字节数**：
   $$n_{1/2} = B \cdot T_0$$
   - **硬件意义**：$n_{1/2}$ 正是链路**带宽延迟积（Bandwidth-Delay Product, BDP）**。只有当单条消息尺寸 $n \gg B \cdot T_0$ 时，固定启动开销 $T_0$ 才会被充分摊销；若 $n \ll B \cdot T_0$，链路利用率将趋近于零。例如在 $B = 25\text{ GB/s}$、$T_0 = 2\ \mu\text{s}$ 的高速网络上，$n_{1/2} = 50\text{ KB}$——任何小于数 KB 的零碎消息都必须**合并（Coalesce）**后再发。
2. **通用三段式通信代价与重叠（Overlap）**：
   $$\text{Total Communication Time} = \text{Overhead} + \text{Occupancy} + \text{Network Delay}$$
   $$\text{Total Communication Cost} = \text{Total Communication Time} - \text{Overlap}$$
   在流水线连续发包模式下，系统稳态吞吐率严格受限于瓶颈部件占用时间的倒数 $\frac{1}{\text{Occupancy}}$；一旦突发发送速率超过该上限，网络发送缓冲区填满并触发背压阻塞（Backpressure Stall）。
3. **Little 定律与隐藏延迟的并发度下界**：
   为了将高延迟通信（如 200 周期 DRAM 未命中或微秒级网络传输）通过异步重叠或硬件多线程完全隐藏，系统在途并发请求数（Excess Concurrency）必须满足：
   $$N_{\text{in-flight}} \ge B \times L$$
   这也是 Slide 62 强调“隐藏延迟要求应用暴露的并发度显著高于物理执行单元数量”的数学根源（例如 GPU 每个 SM 需驻留数十个 Warp 以掩盖 300+ 周期的全局显存延迟）。

### 1.3 消息传递中的阻塞死锁与非阻塞重叠

在阻塞式（Synchronous）消息传递中，若每个进程都按“先 `send`、后 `recv`”向左右邻居发送幽灵行，所有进程都会卡在 `send()` 等待对方的 `recv()` 返回 ACK，在资源依赖图上形成全局有向环导致死锁。

- **奇偶着色法（Even-Odd Staggering）**：将一维相邻拓扑按进程号奇偶二着色——偶数进程先发后收、奇数进程先收后发，将通信依赖图拆分为两个无环匹配阶段，彻底打破死锁。
- **异步非阻塞重叠（Non-blocking `Isend`/`Irecv`）**：在迭代开始时立刻发出边界幽灵行的异步收发请求，随后在等待网络 DMA 完成的同时**优先计算不依赖幽灵行的网格内部区域（Interior Cells）**，最后调用 `wait`/`checkrecv` 并仅更新边界行（Boundary Cells），实现真正的 $\text{Overlap} \approx \text{Communication Time}$。

---

## 二、固有通信、4C 缓存缺失与工作集拐点

### 2.1 固有通信的表面积-体积缩放推导

在 $P$ 个处理器上并行求解 $N \times N$ 五点模板网格，假设每个处理器分配到一个尺寸为 $r \times c$ 的矩形子块，其面积（计算元素数）满足 $r \cdot c = \frac{N^2}{P}$。每个子块每轮迭代需要向邻居交换四条边界上的幽灵单元，总固有通信元素数为子块周长：
$$M_{\text{comm}}(r, c) = 2(r + c)$$

由均值不等式（AM-GM Inequality）：
$$2(r + c) \ge 4\sqrt{r \cdot c} = 4\sqrt{\frac{N^2}{P}} = \frac{4N}{\sqrt{P}}$$
当且仅当 $r = c = \frac{N}{\sqrt{P}}$（即**正方形 2D 分块**）时取到全局最小值！对比三种分配方式的算术强度（每通信 1 个元素所能支撑的更新元素数）：

| 分配方案 | 子块形状 $(r \times c)$ | 单核计算量 | 单核固有通信量 | 算术强度 $\text{AI} = \frac{\text{Comp}}{\text{Comm}}$ | 全机总固有通信量 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **1D 交错（Interleaved）** | 分散的 $N/P$ 行（每行宽 $N$） | $N^2/P$ | $2 N^2 / P$ | $\dfrac{1}{2} = O(1)$ | $2 N^2$ |
| **1D 分块（Blocked）** | $(N/P) \times N$ | $N^2/P$ | $2N$ | $\dfrac{N}{2P} = O\!\left(\dfrac{N}{P}\right)$ | $2 N P$ |
| **2D 分块（Blocked）** | $(N/\sqrt{P}) \times (N/\sqrt{P})$ | $N^2/P$ | $\dfrac{4N}{\sqrt{P}}$ | $\dfrac{N}{4\sqrt{P}} = O\!\left(\dfrac{N}{\sqrt{P}}\right)$ | $4 N \sqrt{P}$ |

**工程洞察**：在强扩展（固定 $N$、增大 $P$）时，1D 分块的单核通信量恒定为 $2N$ 不减，导致总通信量随 $P$ 线性暴涨；而 2D 分块的单核通信量按 $1/\sqrt{P}$ 下降，算术强度比 1D 分块高出 $\frac{\sqrt{P}}{2}$ 倍（当 $P=64$ 时优势达 $4\times$，当 $P=1024$ 时优势达 $16\times$）。

### 2.2 人为通信与 4C 缓存缺失机理

实际机器的通信量永远大于等于固有通信：$\text{Total Traffic} = \text{Inherent} + \text{Artifactual}$。以下四类底层硬件约束制造了绝大部分**人为通信（Artifactual Communication）**：

1. **缓存行最小传输粒度（64B Line Amplification）**：读取 1 个 4B `float` 迫使内存控制器搬运整条 64B 缓存行（16× 流量放大）。
2. **写分配策略（Write-Allocate / Read-For-Ownership, RFO）**：主流写回缓存（Write-Back, Write-Allocate）在发生写缺失（Store Miss）时，即便程序即将把整条 64B 缓存行全部覆写，硬件仍会先从 DRAM 读取旧缓存行（RFO），再在后续驱逐时写回，凭空制造 **2× 内存带宽消耗**。在流式初始化/纯写输出数组场景下，底层库常采用 **Non-Temporal Streaming Store**（如 x86 `_mm256_stream_ps`）绕过缓存直写内存以消除 RFO 读流量。
3. **有限容量与映射冲突**：对应 4C 分类中的 **Capacity Miss** 与 **Conflict Miss**。
4. **并行一致性与 NUMA 跨节点放置**：对应 4C 分类中新增的 **Communication Miss**（含真共享与伪共享）。

<div class="callout takeaway" markdown="1">
**4C 缺失与工作集曲线（Working Set Curve）的架构判据**：当单核活跃工作集超过 L1/L2 容量时，容量缺失会使数据流量急剧跃升；而一旦通过分块把核心内循环工作集压进缓存容量拐点（First Working Set）以内，流量将断崖式跌落至 **Cold Miss + Inherent Communication** 的理论下界。
</div>

---

## 三、深度推导 I：缓存分块（Tiling）、循环融合与 Tiled GEMM 算术强度跃迁

### 3.1 2D 模板求解器的时间局部性崩塌与分块修复

回顾 Slide 41 的 2D 行主序网格求解器（每缓存行 4 元素，缓存容量 24 元素 = 6 行）：当按整行顺序扫完第 1 行后，第 0 行与第 1 行最左侧的数据早在扫到行尾前就被 LRU 逐出了缓存。

![Slide 41：行主序遍历 2D 网格时的容量缺失机理。缓存仅容纳 6 条缓存行（蓝色阴影），处理完第 1 行末端时行首缓存行已被驱逐，导致第 2 行启动时必须重新从下级存储加载已访问过的行首数据。](/assets/images/08_progperf2_s41.png)

如果网格宽度 $N$ 满足 $3N \cdot \text{sizeof(float)} > C_{\text{cache}}$（即相邻三行总大小超过缓存容量），行主序遍历每扫一行就会把上一行全部冲刷出缓存，每个网格元素在一次迭代中会被从下级存储**重复加载 3 次**（3 条缓存行 / 4 元素）；而改为列宽度 $B_x$ 满足 $3 B_x \cdot 4 \le C_{\text{cache}}$ 的**分块条带遍历（Strip-Mining / Cache Blocking）**后，三行窗口常驻缓存，每个元素仅需加载 1 次，访存流量直接缩减至接近理论极小值（Slide 43 示范中立降 2×）。

同样地，Slide 44 的 **Loop Fusion（循环融合）** 将 $E = D + (A + B) \times C$ 从 3 个独立数组遍历（9 次访存 / 3 FLOPs，$\text{AI} = \frac{1}{3}$ op/access）融合为 1 个循环（5 次访存 / 3 FLOPs，$\text{AI} = \frac{3}{5}$ op/access），本质上是把中间数组 `tmp1`、`tmp2` 的生命周期压缩到了**寄存器层级**（消除 $4N \cdot 4 = 16N\text{ Bytes}$ 的主存往返）。

### 3.2 完整推导：Tiled GEMM 如何将算术强度从 $O(1)$ 推升至 $O(\sqrt{C_{\text{cache}}})$

矩阵乘法 $C = A \times B$（$A, B, C \in \mathbb{R}^{N \times N}$，单精度 FP32 每元素 4 Bytes）是展示缓存分块威力的终极标尺。总计算量恒为 $N^3$ 次乘加，即 $2N^3\text{ FLOPs}$。

#### 1. 朴素三重循环 GEMM（`i-j-k` 顺序）的带宽瓶颈

```c
for (int i = 0; i < N; i++)
  for (int j = 0; j < N; j++) {
    float sum = C[i*N + j];          // 寄存器累加，忽略 Write-Allocate 仅计 2*4B/元素
    for (int k = 0; k < N; k++)
      sum += A[i*N + k] * B[k*N + j];
    C[i*N + j] = sum;
  }
```

假设矩阵远大于缓存容量（$N^2 \cdot 4 \gg C_{\text{cache}}$），但单行尚能放入缓存（$4N < C_{\text{cache}}$）：
- 对固定外层 $i$，遍历所有 $j \in [0, N)$ 时，整块矩阵 $B$（共 $4N^2\text{ Bytes}$）按列以步长 $4N$ 扫描一遍；由于 $4N^2 \gg C_{\text{cache}}$，每次切换 $i$ 时 $B$ 在缓存中已全部失效，必须重新从 DRAM 加载。
- 极端情况下（$B$ 按列步长访问，单条 64B 缓存行每次只用 4B 即被逐出），$B$ 的实际 DRAM 读取量甚至高达 $N^3 \times 64\text{ Bytes}$！即使假设经过 `i-k-j` 循环重排消除了 $B$ 的列步长浪费（每行连续读满 64B），每个 $i$ 迭代仍需完整流式读取一遍 $B$：
  $$\text{DRAM Bytes}_{\text{naive (i-k-j)}} \approx N \cdot (4N^2) + 4N^2 + 8N^2 \approx 4N^3\text{ Bytes}$$
- 于是朴素 GEMM 的算术强度被死死钉在常数级：
  $$\text{AI}_{\text{naive}} = \frac{2N^3\text{ FLOPs}}{4N^3\text{ Bytes}} = 0.5\text{ FLOP/Byte} = O(1)$$
  *(若连 $A$ 的单行也放不下缓存，则 $\text{AI} \approx 0.25\text{ FLOP/Byte}$，甚至在 `i-j-k` 列访问下低至 $\frac{2}{64} = 0.03125\text{ FLOP/Byte}$！)*

现代 CPU 单核峰值算力（例如 AVX-512 4 GHz 约 $128\text{ GFLOP/s}$）与单核可用 DRAM 带宽（约 $15\text{ GB/s}$）的 Roofline 拐点（Ridge Point）为 $\frac{128}{15} \approx 8.5\text{ FLOP/Byte}$；GPU（如 H100 FP32/TF32）的拐点更是高达上百 FLOP/Byte。$\text{AI} = 0.5$ 意味着处理器超过 **94% 的时间都在空等内存**！

#### 2. 分块矩阵乘法（Tiled GEMM）的工作集约束与复用推导

将 $A, B, C$ 均划分为大小为 $B \times B$ 的子块（共 $(N/B) \times (N/B)$ 个块）：

```text
          Matrix B (N × N)                         Cache Capacity C_cache
        ┌─────┬─────┬─────┐                   ┌───────────────────────────────┐
        │     │B_kj │     │                   │  Tile A_ik : B × B × 4 Bytes  │
        │     │(B×B)│     │                   │  Tile B_kj : B × B × 4 Bytes  │
        └─────┴─────┴─────┘                   │  Tile C_ij : B × B × 4 Bytes  │
                                              ├───────────────────────────────┤
Matrix A (N×N)     Matrix C (N×N)             │  Total Working Set = 12 B² B  │
┌───────────┐     ┌─────┬─────┬─────┐         │  Constraint: 12 B² ≤ C_cache  │
│   A_ik    │  ×  │     │C_ij │     │         └───────────────────────────────┘
│   (B×B)   │     │     │(B×B)│     │
└───────────┘     └─────┴─────┴─────┘
每加载 1 对 (A_ik, B_kj) 共 8B² Bytes，在缓存内执行完整 B×B×B 乘加 = 2B³ FLOPs！
```

- **工作集驻留条件（Working-Set Condition）**：为了确保内层三层小循环计算 `C_ij += A_ik * B_kj` 期间三个子块绝不发生容量逐出，必须同时在缓存中容纳 `A_ik`、`B_kj` 和 `C_ij`（FP32 每元素 4 Bytes）：
  $$3 \cdot B^2 \cdot 4\text{ Bytes} \le C_{\text{cache}} \implies 12 B^2 \le C_{\text{cache}} \implies B \le \sqrt{\frac{C_{\text{cache}}}{12}}$$
  *(工程中为预留部分缓存容忍冲突缺失与指令/预取占用，通常取有效系数 $\alpha \in [0.5, 0.8]$，即 $B \approx \sqrt{\frac{\alpha C_{\text{cache}}}{12}}$。)*

- **精确总 DRAM 访存字节数推导**：
  1. 输出矩阵 $C$ 共包含 $\left(\frac{N}{B}\right)^2$ 个子块 `C_ij`。每个 `C_ij` 在全部 $k$ 块累加完毕前一直驻留在缓存中，仅在开始时读入一次（$4B^2\text{ B}$）、结束时写回一次（$4B^2\text{ B}$），因此 $C$ 的全局流量仅为 $8N^2\text{ Bytes}$。
  2. 计算单个 `C_ij` 需要依次沿 $k$ 维度加载 $\frac{N}{B}$ 对子块 `(A_ik, B_kj)`，每对子块需从下级存储搬运 $2 \cdot B^2 \cdot 4 = 8B^2\text{ Bytes}$。
  3. 汇总全部 $\left(\frac{N}{B}\right)^2$ 个输出子块，全局从下级存储搬运的总字节数为：
     $$\text{Bytes}_{\text{tiled}} = \left(\frac{N}{B}\right)^2 \cdot \left[\frac{N}{B} \cdot (8B^2) + 8B^2\right] = \frac{8N^3}{B} + 8N^2\text{ Bytes}$$

- **算术强度跃迁结论**：
  $$\text{AI}_{\text{tiled}} = \frac{2N^3}{\frac{8N^3}{B} + 8N^2} = \frac{B}{4 \left(1 + \frac{B}{N}\right)} \xrightarrow{N \gg B} \frac{B}{4}\text{ FLOP/Byte}$$
  代入工作集上限 $B = \Theta\!\left(\sqrt{C_{\text{cache}}}\right)$，即证明了分块将 GEMM 的算术强度从 $O(1)$ 提升到了：
  $$\text{AI}_{\text{tiled}} = \Theta(B) = \Theta\!\left(\sqrt{C_{\text{cache}}}\right)$$

| 存储层级 | 典型容量 $C_{\text{cache}}$ | 理论最大分块 $B_{\max} = \lfloor\sqrt{C/12}\rfloor$ | 算术强度 $\text{AI} \approx B/4$ | 相比朴素 `i-k-j` 的流量削减倍数 |
| :--- | :---: | :---: | :---: | :---: |
| **L1D Cache** | $32\text{ KB}$ | $52$（工程取 $32\text{–}48$） | $8.0\text{–}13.0\text{ FLOP/B}$ | $16\times\text{–}26\times$ |
| **L2 Cache** | $256\text{ KB}$ | $149$（工程取 $96\text{–}128$） | $24.0\text{–}37.2\text{ FLOP/B}$ | $48\times\text{–}74\times$ |
| **L3 Cache** | $16\text{ MB}$ | $1182$（多核共享拆分） | $> 200\text{ FLOP/B}$ | $> 400\times$ |

由此可见，高性能 BLAS（如 OpenBLAS、BLIS、cuBLAS）必须采用**多级分块（Register Blocking + L1/L2/L3 Cache Blocking）**：外层分块确保数据驻留 L3/L2 喂饱 DRAM 带宽，内层微内核分块把数据锁在 L1 与 SIMD 寄存器堆中喂饱 FMA 算力单元。

---

## 四、深度推导 II：伪共享（False Sharing）的硬件机制与消除证明

### 4.1 为什么“完全独立的每线程写入”会在多核上发生负扩展？

考虑以下极其常见的多线程并行计数器代码（Slide 48 的典型具体化）：

```c
// 致命 Bug 版本：两个线程分别只写自己的数组下标，逻辑上零共享、零固有通信！
int counts[2] = {0, 0};

void worker(int tid) { // Core 0 运行 tid=0，Core 1 运行 tid=1
    for (int i = 0; i < 100000000; i++) {
        counts[tid]++;
    }
}
```

直觉上，Core 0 只访问 `counts[0]`（偏移 `0x00`），Core 1 只访问 `counts[1]`（偏移 `0x04`），两者毫无数据依赖，应当获得完美的 $2\times$ 加速。但实测往往比单线程**慢 3×–10×**！

#### 硬件微架构级证明（基于 64 字节缓存行与写失效一致性协议）

现代多核 CPU 通过**基于写失效（Write-Invalidate）的缓存一致性协议（MSI / MESI，详见 Lecture 10）**维护共享内存抽象，其关键铁律是：

1. **一致性维护粒度为整条缓存行（通常 $L = 64\text{ Bytes}$）**，硬件不追踪单个 4 字节 `int` 的归属。
2. **SWMR 不变量（Single-Writer, Multiple-Reader）**：任何核心要写入某条缓存行中的哪怕 1 个字节，必须先通过互连总线/片上网络广播 **读独占请求（`BusRdX` / Read-For-Ownership）**，将所有其他核心私有缓存中的该行副本强制**失效（Invalidate → 状态 `I`）**，自身升格为独占修改态（Modified → 状态 `M`）。

由于 `counts[0]` 与 `counts[1]` 地址仅差 4 字节，它们必然落入**同一条 64 字节缓存行**。两核并发执行 `counts[tid]++` 时，总线事务演变如下：

```text
同一条 64-Byte Cache Line (物理地址 0x1000 ~ 0x103F)
┌────────────┬────────────┬────────────────────────────────────────────────────┐
│ counts[0]  │ counts[1]  │                  未使用字节 (56 Bytes)              │
│ (Core 0写) │ (Core 1写) │                                                    │
└────────────┴────────────┴────────────────────────────────────────────────────┘
   0x1000       0x1004                                                      0x103F

时间轴 (Cycles)   Core 0 (L1/L2 状态)          片上互连总线 (Coherence Bus)          Core 1 (L1/L2 状态)
──────────────────────────────────────────────────────────────────────────────────────────────────────
t = 0            I (Invalid)                  ──▶ 发出 BusRdX (0x1000)             I (Invalid)
t = 1..50        升级为 M，写入 counts[0]++                                         保持 I
t = 51           M (Modified, 含脏数据)        ◀── 收到来自 Core 1 的 BusRdX ──────  写缺失！发出 BusRdX
t = 52..100      被强制降级为 I，冲刷脏行 ──────▶ 跨核传输整条 64B 缓存行 ──────────▶ 升级为 M，写入 counts[1]++
t = 101          写缺失！发出 BusRdX ──────────▶ 收到来自 Core 0 的 BusRdX ────────▶ 被强制降级为 I，冲刷脏行
t = 102..150     升级为 M，写入 counts[0]++    ◀── 跨核传输整条 64B 缓存行 ──────────  保持 I
     ...              (无限循环 Ping-Pong 乒乓失效，所有写操作彻底串行化！)
```

- **定量灾难**：原本仅需 **1–4 cycles** 的 L1 私有缓存命中写操作，因为 `BusRdX` 失效乒乓退化为每次写入必须支付 **40–100+ cycles** 的跨核一致性往返延迟；更糟糕的是，两核的写入在全局互连串行点上被迫交替排队，完全丧失并行性——**人为一致性通信彻底淹没了计算本身**。

### 4.2 两种标准工程修复方案对比

#### 修复方案 A：缓存行对齐填充（Cache-Line Padding）

强制每个线程写入的数据对象独占一条 64 字节缓存行（在带有相邻行硬件预取的现代 x86 处理器上，甚至推荐使用 128 字节对齐，即 C++17 `std::hardware_destructive_interference_size`）：

```c
struct alignas(64) PaddedCounter {
    int value;
    char padding[60]; // 补齐至 64 字节，保证 counts[0] 与 counts[1] 分属不同缓存行
};

PaddedCounter counts[NUM_THREADS];
```

#### 修复方案 B：线程私有栈累加器 + 循环外单次归约（推荐最佳实践）

在热循环内部完全不触碰共享数组，将累加操作锁死在各自核心的私有寄存器中，循环结束后仅执行一次写回：

```c
int counts[NUM_THREADS];

void worker(int tid) {
    int local_count = 0; // 驻留在核心私有寄存器（零缓存访问、零总线事务）
    for (int i = 0; i < 100000000; i++) {
        local_count++;
    }
    counts[tid] = local_count; // 整段并行执行仅发生 1 次写共享内存！
}
```

<div class="callout takeaway" markdown="1">
**Padding vs. 线程私有局部变量的工程抉择**：
- 当必须高频原地更新共享结构体数组（如每线程独立工作队列头尾指针 `head`/`tail`）时，使用 `alignas(64)` **Padding** 物理隔离缓存行。
- 当执行规约/直方图统计/累加任务时，**优先使用线程局部栈变量或局部变量副本**——不仅彻底消除伪共享，还避免了 Padding 对宝贵 L1 缓存容量的空间浪费（不会把有效缓存容量缩水 16 倍），并允许编译器将 `local_count` 直接放进硬件寄存器。
</div>

---

## 五、深度推导 III：2 的幂次步长冲突缺失与数据布局（4D Block-Major / AoS vs. SoA）

### 5.1 为什么 2 的幂次数组维度会触发灾难性冲突缺失（Conflict Miss）？

考虑一台典型的 $C = 32\text{ KB}$、$W = 8$ 路组相联（8-way Set-Associative）、缓存行大小 $L = 64\text{ Bytes}$ 的 L1D 缓存。其物理地址拆解如下：

- **行内偏移位数（Block Offset）**：$b = \log_2 L = \log_2 64 = 6\text{ bits}$（`Addr[5:0]`）
- **总组数（Number of Sets）**：$S_{\text{sets}} = \frac{C}{W \cdot L} = \frac{32768}{8 \times 64} = 64\text{ sets}$
- **组索引位数（Set Index）**：$s = \log_2 S_{\text{sets}} = \log_2 64 = 6\text{ bits}$（`Addr[11:6]`）
- **标志位（Tag）**：剩余高位 `Addr[63:12]`

**数学同余判据**：任意两个字节地址 $A_1$ 与 $A_2$ 映射到**同一个缓存组（Set Index 相同）**，当且仅当它们在位段 `[b+s-1 : b]` 上完全一致，等价于：
$$A_1 \equiv A_2 \pmod{S_{\text{sets}} \cdot L} \iff A_1 \equiv A_2 \pmod{\frac{C}{W}}$$

将上述 L1D 参数代入，临界周期为：
$$P_{\text{critical}} = \frac{C}{W} = \frac{32\text{ KB}}{8} = 4096\text{ Bytes} = 4\text{ KB}$$

现在观察一个极其普通的矩阵列访问代码：`float M[1024][1024];`。每一行占据 $1024 \times 4 = 4096\text{ Bytes}$，**恰好等于 $P_{\text{critical}}$**！

```text
列访问 M[0][j], M[1][j], M[2][j], ..., M[15][j] 的地址映射：
  &M[0][j] = Base + 0 × 4096 + 4j  ─▶ Set Index = (Base/64 + 0) mod 64 = k
  &M[1][j] = Base + 1 × 4096 + 4j  ─▶ Set Index = (Base/64 + 64) mod 64 = k   (完全撞组！)
  &M[2][j] = Base + 2 × 4096 + 4j  ─▶ Set Index = (Base/64 + 128) mod 64 = k  (完全撞组！)
  ...
  &M[8][j] = Base + 8 × 4096 + 4j  ─▶ Set Index = k  ──▶ 第 9 个元素直接把 M[0][j] 逐出！

结果：全部 64 个缓存组中，63 个组完全闲置，所有访问疯狂撞击同一个 Set k！
      32 KB 缓存的实际有效容量暴跌至 8 × 64 B = 512 Bytes（损失 98.4% 容量）！
```

**工程解法——奇步长行填充（Row Padding / Skewing）**：将数组声明改为 `float M[1024][1024 + 16]`（每行多填充 16 个 `float` = 64 Bytes = 1 条缓存行）。此时行步长变为 $4096 + 64 = 4160\text{ Bytes}$，相邻两行的组索引严格递增 1（`Set k, k+1, k+2, ..., k+63`），将 64 次连续列访问完美均匀地铺满整个 32 KB 缓存的全部 64 个组，冲突缺失瞬间归零！

### 5.2 数据布局革命：4D 分块布局（Slide 49）与 AoS vs. SoA

Slide 47–49 指出：**工作的分块分配（Blocked Work Assignment）**必须与**内存的分块布局（Blocked Data Layout）**相匹配，才能消除边界缓存行跨区带来的人为通信：

- **2D 行主序布局**下，即便把任务 2D 分块给 16 个处理器，左右边界的缓存行仍然横跨相邻处理器分区——不仅读左/右幽灵列时 75% 的缓存行数据是无用载荷（4 元素缓存行只用 1 个），而且边界写入极易触发伪共享。
- **4D 分块主序布局（Block-Major Layout）**将逻辑坐标 `(i, j)` 映射为四维索引 `[block_row][block_col][local_row][local_col]`，使每个处理器负责的子块在物理内存中连续紧凑排布，彻底隔断跨区缓存行共享。

同样，对于含多属性的结构化对象（如 3D 粒子系统），**AoS（Array of Structures）** 与 **SoA（Structure of Arrays）** 的选型直接决定空间局部性与 SIMD 效率：

| 对比维度 | AoS (`struct Particle p[N]`) | SoA (`struct Particles { float x[N], y[N], ... }`) |
| :--- | :--- | :--- |
| **内存排布** | `[x0,y0,z0,vx0,vy0,vz0,m0,c0], [x1,y1,...]` | `[x0,x1,...,xN], [y0,y1,...,yN], ...` |
| **仅遍历部分热字段（如只读 `x,y`）** | 每 64B 缓存行混入大量冷字段，**缓存行有效利用率仅 25%**，人为带宽放大 $4\times$ | 每 64B 缓存行装满 16 个连续 `x` 或 `y`，**有效利用率 100%** |
| **SIMD 向量化（AVX2 / GPU Warp 合并访存）** | 非连续步长访问，迫使 CPU 执行昂贵的 `VGATHERDPS` 或 GPU 产生多次非合并显存事务 | 单条连续对齐向量加载 `VMOVAPS`，GPU 32 线程完美合并为单次 128B 显存事务 |
| **适用场景** | 随机单点访问单个粒子的全部字段（如树遍历末端随机采样） | 批量流式数值计算、物理仿真、神经网络张量与 GPU 数据并行核函数 |

---

## 六、资源争用建模与 GPU 粒子网格 5 种架构权衡

### 6.1 争用的排队论本质

任何共享硬件或同步结构（全局互斥锁、原子变量、单一内存通道、单一任务队列）都有固定的最大服务速率 $\mu$（事务/秒）。当并发到达率 $\lambda$ 在局部时间窗口逼近或超过 $\mu$ 时，等待队列长度与排队延迟呈非线性爆炸。Slide 52 直观刻画了无预约突发性到达导致的排队延迟放大效应——同一套资源在错峰访问下每次事务耗时 $10\text{ 单位}$，而在集中热点争用下尾部延迟飙升至 $23\text{ 单位}$。

![Slide 52：共享资源热点争用时序模型。当多个请求在狭窄时间窗口内集中抵达固定吞吐率的单一服务资源时，灰色排队等待时间迅速超越实际处理时间，导致系统尾部延迟与整体完成代价显著恶化。](/assets/images/08_progperf2_s52.png)

并行体系结构消除争用的三大通用杠杆：
1. **层级化扇入（Tree-Structured Reduction）**：用 $O(\log P)$ 深度树形规约替代 $O(P)$ 扁平单点更新，牺牲极小的无争用延迟以换取指数级争用下降。
2. **资源复制与局部化（Replication & Privatization）**：用每线程私有工作队列 + Work Stealing（Slide 54）替代全局单锁队列；用每 Block 共享内存局部直方图替代全局显存原子累加。
3. **无锁数据并行重构（Data-Parallel Reformulation）**：用高度规则的全局排序（Sort）与前缀和/边界扫描（Scan）取代不规则并发指针追加。

### 6.2 GPU 粒子网格构建（1M 粒子 → 16 单元）五方案全景对比

在 NVIDIA GTX 980（16 个 SMM × 2048 并发线程 = 32,768 活跃线程）上构建粒子空间哈希网格，五种方案呈现了并行算法设计最经典的“**并行度 vs. 工作效率 vs. 争用 vs. 内存带宽**”四维权衡：

| 方案 | 并行维度 | 并发任务数 | 计算工作效率 | 同步争用程度 | 额外显存/带宽代价 | GPU 工程评价 |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **1. 按单元格并行** | 16 个 Cell | 16（严重不足） | 差（16× 冗余判定） | **零争用** | 无 | 严重欠饱和，浪费 99.9% GPU 算力 |
| **2. 按粒子并行 + 单锁** | 1M 粒子 | 1M（极高） | 最优（1×） | **灾难性（32K 线程抢 1 锁）** | 无 | 完全串行化，比单核 CPU 还慢 |
| **3. 按粒子 + 每格细锁** | 1M 粒子 | 1M（极高） | 最优（1×） | 高（均值降 16×，仍数千线程争抢，怕分布倾斜） | 16 把锁 | 细粒度锁在 GPU 万级线程下仍严重受阻 |
| **4. 局部网格 + 归并** | $N$ 个 Block | 高（匹配 SM 数） | 略增（需 Merge） | 低（争用再降 $N\times$，且锁在片上 Shared Memory） | **$N\times$ 局部网格内存** + 归并读写 | 单元格数少（16 格）时极具竞争力 |
| **5. 排序 + 边界扫描** | 1M 粒子全并行 | 1M（极高） | $O(M \log M)$ 或 $O(M)$ 基数排序 | **零细粒度锁争用** | 排序键/值数组 + **多趟全局显存带宽** | **GPU 工业界标准解法**，完美扩展至百万级网格单元 |

#### 方案 5（数据并行排序法）的内存数据流与边界扫描图解

```text
输入 (6 个粒子，所在格号无序):
  particle_index : [ 0,  1,  2,  3,  4,  5 ]
  grid_index     : [ 9,  6,  6,  4,  6,  4 ]

Step 2: 以 grid_index 为键并行 Radix Sort (携带 particle_index 一起置换)
  index          :   0   1   2   3   4   5
  grid_index     : [ 4,  4,  6,  6,  6,  9 ]
  particle_index : [ 3,  5,  1,  2,  4,  0 ]
                     ▲       ▲           ▲   ▲
                     │       │           │   └─ index=5 (numParticles-1): cell_ends[9] = 6
                     │       │           └───── grid[5]!=grid[4]: cell_starts[9]=5, cell_ends[6]=5
                     │       └───────────────── grid[2]!=grid[1]: cell_starts[6]=2, cell_ends[4]=2
                     └───────────────────────── index=0: cell_starts[4] = 0

Step 3 输出紧凑索引区间 [start, end)（无需链表指针，零锁写入！）:
  Cell 4 ──▶ particle_index[0..2) = {3, 5}
  Cell 6 ──▶ particle_index[2..5) = {1, 2, 4}
  Cell 9 ──▶ particle_index[5..6) = {0}
```

**为什么方案 5 在 GPU 上不仅消除了锁，还意外赚回了局部性？** 因为排序后，落入同一物理网格单元格的粒子不仅区间连续，而且若随后按 `particle_index` 重排粒子坐标数组（Gather Reorder），后续 N-body 邻居力计算阶段的显存读取也将变成高度连续的合并访问（Coalesced Access）！

---

## 七、深度推导与自测思考题

{% details 自测思考题 1：Tiled GEMM 最优分块尺寸、精确访存量与 Roofline 瓶颈判定 %}
**题目**：某单核处理器配备 $32\text{ KB}$ L1D 缓存、$256\text{ KB}$ L2 缓存，单核 FP32 峰值算力为 $128\text{ GFLOP/s}$，单核实测可用 DRAM 带宽为 $16\text{ GB/s}$。现计算两个 $N \times N$（$N = 4096$）单精度 FP32 矩阵乘法 $C = A \times B$。

1. 分别计算面向 L1D 与面向 L2 进行单级缓存分块时，满足工作集约束 $3 B^2 \cdot 4 \le C_{\text{cache}}$ 的最大整数分块边长 $B_{\text{L1}}$ 与 $B_{\text{L2}}$（为便于整除，向下取最接近的 2 的幂次或 16 的倍数即可）。
2. 若忽略 L2 仅看 L1 分块（取 $B = 32$），计算总 DRAM 传输字节数与实际算术强度 $\text{AI}$，并基于 Roofline 模型判断程序当前是 **Memory-Bound** 还是 **Compute-Bound**，估算最高可达性能（GFLOP/s）。
3. 若改为面向 L2 分块（取 $B = 128$），重新计算算术强度与最高可达性能。

---

**参考解答**：

1. **计算工作集约束下的最大分块尺寸**：
   - **L1D（$C_{\text{L1}} = 32{,}768\text{ B}$）**：
     $$B_{\text{L1}} \le \sqrt{\frac{32768}{12}} = \sqrt{2730.67} \approx 52.26$$
     取工程安全 2 的幂次或 16 倍数：$B_{\text{L1}} = 32$（占用 $12 \times 32^2 = 12\text{ KB}$，留足余量防冲突）或 $48$（占用 $27\text{ KB}$）。
   - **L2（$C_{\text{L2}} = 262{,}144\text{ B}$）**：
     $$B_{\text{L2}} \le \sqrt{\frac{262144}{12}} = \sqrt{21845.33} \approx 147.80$$
     取工程安全值：$B_{\text{L2}} = 128$（占用 $12 \times 128^2 = 192\text{ KB} < 256\text{ KB}$）。

2. **L1 单级分块（$B = 32$）的 Roofline 分析**：
   - 总计算量：$\text{FLOPs} = 2 N^3 = 2 \times 4096^3 = 137.44\text{ GFLOPs}$。
   - 总 DRAM 搬运字节数：
     $$\text{Bytes} = \frac{8 N^3}{B} + 8 N^2 = \frac{8 \times 4096^3}{32} + 8 \times 4096^2 \approx 17.18\text{ GB} + 0.134\text{ GB} \approx 17.31\text{ GB}$$
   - 算术强度：
     $$\text{AI}_{B=32} = \frac{137.44\text{ GFLOPs}}{17.31\text{ GB}} \approx 7.94\text{ FLOP/Byte} \quad \left(\approx \frac{32}{4} = 8\right)$$
   - Roofline 拐点（Ridge Point）：
     $$\text{AI}_{\text{ridge}} = \frac{128\text{ GFLOP/s}}{16\text{ GB/s}} = 8.0\text{ FLOP/Byte}$$
   - 由于 $7.94 < 8.0$，程序刚好处于 **微弱 Memory-Bound（紧贴拐点）**，性能上限为 $7.94 \times 16 \approx 127.0\text{ GFLOP/s}$。

3. **L2 分块（$B = 128$）的 Roofline 分析**：
   - 总 DRAM 搬运字节数降至：
     $$\text{Bytes} = \frac{8 \times 4096^3}{128} + 8 \times 4096^2 \approx 4.295\text{ GB} + 0.134\text{ GB} \approx 4.43\text{ GB}$$
   - 算术强度跃升至：
     $$\text{AI}_{B=128} = \frac{137.44}{4.43} \approx 31.03\text{ FLOP/Byte} \gg 8.0\text{ FLOP/Byte}$$
   - 此时程序彻底摆脱 DRAM 带宽瓶颈，进入 **Compute-Bound** 区域（最高可达算力天花板 $128\text{ GFLOP/s}$）——但前提是内层仍需配合 L1/寄存器微内核分块，避免 L2→L1 带宽成为新的次级瓶颈。
{% enddetails %}

{% details 自测思考题 2：同时诊断伪共享（False Sharing）与 2 的幂次冲突缺失（Conflict Miss） %}
**题目**：某工程师在 8 核 CPU（每核私有 32 KB、8 路组相联、64 字节缓存行 L1D）上编写了一段并行直方图统计代码，发现 8 线程运行速度不仅没有加速，反而比 1 线程慢了 5 倍。核心代码如下：

```c
// 假设每个 bin 存一个 4 字节 int；共 8 个线程，每个线程有 1024 个 bin
int local_hist[8][1024]; // 按行主序存储，sizeof(int) = 4

// 阶段 1：8 个线程并行统计各自的数据分片
void phase1(int tid, const int* data, int start, int end) {
    for (int i = start; i < end; i++) {
        int b = data[i] & 1023;
        local_hist[tid][b]++;
    }
}

// 阶段 2：8 个线程并行按 bin 归约（每个线程负责 128 个 bin，跨 8 行累加）
int global_hist[1024];
void phase2(int tid) {
    int b_start = tid * 128;
    for (int b = b_start; b < b_start + 128; b++) {
        int sum = 0;
        for (int t = 0; t < 8; t++)
            sum += local_hist[t][b];
        global_hist[b] = sum;
    }
}
```

请分析：
1. `phase1` 是否存在伪共享？为什么？若将数组声明改为 `int local_hist[1024][8]` 且索引改为 `local_hist[b][tid]++`，会发生什么？
2. 在原代码 `local_hist[8][1024]` 中，计算每行的字节大小，并分析 `phase2` 内层循环 `for (int t = 0; t < 8; t++)` 访问 `local_hist[t][b]` 时在 L1D 缓存中会产生什么硬件现象（假设另有一份 `local_hist[16][1024]` 扩展至 16 线程时会发生什么）？
3. 给出彻底消除上述两种隐患的数据结构修改方案。

---

**参考解答**：

1. **伪共享诊断**：
   - 在原布局 `local_hist[8][1024]` 中，每一行大小恰好为 $1024 \times 4 = 4096\text{ Bytes}$，是 64 字节缓存行的整数倍（64 条缓存行）。只要数组首地址 64 字节对齐，不同 `tid` 的行落在完全互不相交的缓存行集合中，因此**原 `phase1` 不存在伪共享**。
   - **但如果改为 `local_hist[1024][8]` 并执行 `local_hist[b][tid]++`**，对同一个 `b`，全部 8 个线程的计数器占据 $8 \times 4 = 32\text{ Bytes}$，**全部挤在同一条 64 字节缓存行内**！只要多个线程碰巧统计到相同的 bin（或相邻的两个 bin），立刻触发剧烈的 8 核 `BusRdX` 失效乒乓风暴，性能崩溃。

2. **2 的幂次步长冲突缺失分析**：
   - 32 KB、8 路组相联、64B 行的 L1D 缓存有 $S_{\text{sets}} = \frac{32768}{8 \times 64} = 64$ 个组，同余步长为 $P_{\text{critical}} = 64 \times 64 = 4096\text{ Bytes}$。
   - `local_hist[8][1024]` 的行步长正好等于 $4096\text{ Bytes}$！因此对固定 `b`，`local_hist[0][b], local_hist[1][b], ..., local_hist[7][b]` 的 **Set Index 完全相同**，全部 8 条缓存行挤进同一个 Cache Set！
   - 在 8 线程下，刚好填满该组的全部 8 路（若连带其他栈变量或 `global_hist[b]` 也撞到同组，立刻开始驱逐）；**一旦扩展到 16 线程（`local_hist[16][1024]`）**，16 条缓存行全部映射至同一 8 路组，超过 8 路相联度，每访问一个 `b` 都会把刚加载的缓存行（其中其余 15 个相邻 bin 的数据尚未被外层 `b+1..b+15` 消费！）无情驱逐，引发**100% 冲突缺失抖动（Thrashing）**，将原本每 16 个 bin 只需读 1 次缓存行的流量放大 16 倍！

3. **彻底修复方案**：
   - 保持行主序按线程隔离（防伪共享），同时在第二维增加 **1 条缓存行的奇步长填充（Padding）**：
     ```c
     // 每行 1024 + 16 = 1040 个 int = 4160 Bytes = 65 条缓存行（与 64 互质！）
     alignas(64) int local_hist[NUM_THREADS][1024 + 16];
     ```
   - 校验：行步长 $4160\text{ B}$ 是 64B 的整数倍（仍严格保证不同线程不跨缓存行，零伪共享），同时 $4160 / 64 = 65 \equiv 1 \pmod{64}$，因此 `local_hist[t][b]` 随 `t` 递增依次均匀分布到不同的缓存组 `Set (k+t) mod 64`，彻底根除冲突缺失！
{% enddetails %}

{% details 自测思考题 3：2D Stencil 固有通信 vs. 人为通信的定量核算 %}
**题目**：在 $P = 16$ 个核心上采用 $4 \times 4$ 的 **2D 分块分配**求解 $N \times N$（$N = 1024$）FP32 五点模板网格（每元素 4 Bytes）。缓存行大小为 $L = 64\text{ Bytes}$（即每条缓存行容纳 16 个连续 `float`）。考察位于网格正中央的一个内部核心（同时拥有上、下、左、右 4 个邻居）：

1. 该核心负责的子块尺寸是多少？每轮迭代的**固有通信量**是多少字节？
2. 若整个 $1024 \times 1024$ 网格按 **2D 行主序**连续存储，且该核心仅需要读取四条幽灵边界上的数据，计算其由于缓存行最小传输粒度而实际触发的**总通信字节数**及**人为通信放大倍数**。
3. 若改为 **4D 分块主序布局（Block-Major Layout）**，对左、右幽灵列的访问流量能否下降？若不能，为何 Slide 49 仍强调 4D 分块布局能够显著降低人为通信？

---

**参考解答**：

1. **子块尺寸与固有通信量**：
   - 子块边长 $B = \frac{N}{\sqrt{P}} = \frac{1024}{4} = 256$，每核心负责 $256 \times 256 = 65{,}536$ 个内部元素。
   - 上、下、左、右四条幽灵边各需 256 个 `float`，固有通信元素数为 $4 \times 256 = 1024$ 个元素，即：
     $$\text{Inherent Bytes} = 1024 \times 4 = 4{,}096\text{ Bytes} = 4\text{ KB}$$

2. **2D 行主序布局下的实际传输字节数与放大倍数**：
   - **上、下两条幽灵行**：每条包含 256 个在内存中**连续存放**的 `float`，恰好占满 $\frac{256}{16} = 16$ 条缓存行，空间利用率 100%。两行合计传输：$2 \times 16 \times 64 = 2{,}048\text{ Bytes}$。
   - **左、右两条幽灵列**：每条包含 256 个元素，但在行主序布局中相邻两个列元素相距 $1024 \times 4 = 4096\text{ Bytes}$，**每个列元素都独立落在一条不同的 64B 缓存行中**！读取 1 个 4B 元素必须搬运整条 64B 缓存行（16× 放大）。两列合计传输：$2 \times 256 \times 64 = 32{,}768\text{ Bytes}$！
   - **总通信量**：$2{,}048 + 32{,}768 = 34{,}816\text{ Bytes} = 34\text{ KB}$。
   - **人为通信量**：$34\text{ KB} - 4\text{ KB} = 30\text{ KB}$，整体流量被放大了 $\frac{34}{4} = \mathbf{8.5\times}$！（仅左右两列的人为浪费就占了总流量的 88%！）

3. **4D 分块主序布局的真正收益**：
   - 在 4D 分块主序布局中，每个 $256 \times 256$ 子块内部仍按局部行主序存储，因此读取左、右邻居块边界上的 256 个列元素时，相邻行依然相距 $256 \times 4 = 1024\text{ Bytes} > 64\text{ Bytes}$，**对左右幽灵列的读放大（每元素 1 缓存行）依然存在**（除非进一步显式打包边界缓冲区或采用 Z-order/Morton 曲线）。
   - 但 4D 分块布局消除了另外两大致命人为通信：
     1. **彻底消除伪共享**：即使子块宽度不是 16 的倍数（如 $B = 250$），4D 布局确保每一块的内存地址区间严格独立，绝不存在横跨左右两个处理器分区的共享缓存行（不会在写入本地右边界时与右邻居写入本地左边界互相 `BusRdX` 失效！）。
     2. **提升本地子块的空间局部性与 TLB 命中率**：整个子块连续排布在 $256\text{ KB}$ 连续虚拟/物理页内（仅需 64 个 4KB 页而非跨越 256 个分散页），大幅降低 TLB Miss 与硬件流预取器断流开销。
{% enddetails %}
