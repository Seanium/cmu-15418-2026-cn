如果说 [Lecture 07](../07_progperf1/) 解决的是并行计算**算力侧的负载均衡与调度开销**，那么本讲（Lecture 08；原课件封面编号为 Lecture 7：*Performance Optimization Part II: Locality, Communication, and Contention*）则直击现代多核 CPU、GPU 与分布式集群的头号性能墙——**数据移动代价、存储局部性与共享资源争用**。当所有处理器核心都已分配到均衡任务后，决定程序加速比上限的不再是指令数量，而是**每完成一次有效计算需要跨存储层次搬运多少字节**，以及**并发访存是否触发了缓存行失效风暴或热点锁排队雪崩**。

<div class="guide-hero-grid">
  <div class="guide-card accent-blue">
    <div class="guide-card-title">维度 1 · 通信模型与延迟隐藏</div>
    <p>将寄存器、多级缓存、主存与网络统一为扩展存储层次；用启动开销、占用时间与带宽延迟积量化传输代价，靠流水线与异步重叠隐藏延迟。</p>
  </div>
  <div class="guide-card accent-green">
    <div class="guide-card-title">维度 2 · 固有通信与人为通信</div>
    <p>算法分解决定固有通信下界（2D 分块优于 1D 分块）；缓存行粒度、写分配、有限容量与跨核一致性则制造大量可消除的人为通信。</p>
  </div>
  <div class="guide-card accent-amber">
    <div class="guide-card-title">维度 3 · 时空局部性与数据布局</div>
    <p>通过缓存分块、循环融合与任务共置压低工作集；借助奇步长填充、4D 分块布局、SoA 与缓存行隔离根除冲突缺失与伪共享。</p>
  </div>
  <div class="guide-card accent-red">
    <div class="guide-card-title">维度 4 · 资源争用与无锁重构</div>
    <p>热点资源在突发到达下会引发排队延迟非线性爆炸；通过树形归约、局部副本与数据并行排序扫描彻底瓦解锁竞争。</p>
  </div>
</div>

---

## 一、核心脉络与第一性原理直觉

### 1.1 将整个并行系统统一为扩展存储层次

在高性能系统工程中，切忌把“通信”狭义地等同于分布式集群里的 MPI `send` / `recv`。站在单个处理器核心的视角（Slide 28），凡是未能命中当前最快局部存储的读写访问，都会沿着**扩展存储层次**（Extended Memory Hierarchy）向下触发一次跨层级数据搬运：

```text
层级                    典型延迟 (Cycles)     典型带宽             容量量级           底层通信机制
──────────────────────────────────────────────────────────────────────────────────────────────────────
Registers (寄存器)       1                    > 10 TB/s           ~KB / Core        指令操作数直连
Local L1 Cache          3–5                  ~200–500 GB/s/Core  32–64 KB          核心私有 SRAM
Local L2 Cache          10–15                ~100–200 GB/s/Core  256 KB–2 MB       核心私有 SRAM
Peer L2 / Shared L3     30–80                ~50–100 GB/s/Core   16–128 MB         片上互连 + 一致性协议
Local DRAM              150–300              50–400 GB/s (整机)   64 GB–1 TB        内存控制器多通道
Remote NUMA (1 Hop)     400–1,000+           40–200 GB/s         跨路内存          UPI / Infinity Fabric
Cluster Node (N Hops)   3,000–50,000+        10–100 GB/s         机架级集群        InfiniBand / RDMA
```

<div class="intuition-box" markdown="1">
<div class="box-label">第一性原理直觉 · 所有通信遵循同一套物理铁律</div>

单核的 L1/DRAM 缓存未命中、多核间的 L2-to-L2 缓存行一致性迁移，以及集群节点间的网络数据包传输，在物理本质上完全同构——越远离计算单元的存储层级，容量越大，但延迟越高、带宽越稀缺、每比特搬运能耗呈数量级攀升。因此，无论是单核调优还是万卡分布式训练，核心原则高度统一：**最大化近端数据复用（少搬运）、放大单次有效载荷（摊开销）、用并发重叠掩盖往返延迟（藏延迟）、避免多路挤占同一通道（消争用）**。
</div>

### 1.2 消息传递求解器剖析：显式通信与死锁破解

为了把隐藏在缓存一致性协议背后的隐式流量暴露在阳光下，课件开篇（Slides 3–9）用**消息传递模型**（Message Passing）重写 2D 五点模板求解器（Grid Solver）。由于每个线程拥有完全独立的私有地址空间，数据不再默认共享，必须通过**数据复制**在本地数组上下各开辟一行**幽灵单元**（Ghost Cells），用于暂存相邻线程持有的边界行（Slides 4–5）。

#### 阻塞式通信死锁与奇偶着色法

在同步阻塞式（Synchronous）消息传递中（Slide 7），`send()` 必须等到数据拷贝至接收方地址空间并收到确认（ACK）后才返回，`recv()` 必须等到数据就位并回发 ACK 后才返回。若所有线程都如 Slide 6 所示统一执行“先 `send` 上下邻居、再 `recv` 上下邻居”：

```c
// Slide 6 朴素写法：在严格同步阻塞语义下必然触发全局死锁！
if (tid != 0)                send(&localA[1, 0], bytes, tid - 1, MSG_ID_ROW);
if (tid != num_threads - 1)  send(&localA[rows, 0], bytes, tid + 1, MSG_ID_ROW);
if (tid != 0)                recv(&localA[0, 0], bytes, tid - 1, MSG_ID_ROW);
if (tid != num_threads - 1)  recv(&localA[rows + 1, 0], bytes, tid + 1, MSG_ID_ROW);
```

此时除两端边界外，所有线程同时阻塞在第一条 `send()` 上，互相等待对方进入 `recv()`，在等待依赖图上形成闭环死锁。此外，细读 Slide 6 归约部分的伪代码还能发现两处经典细节：原课件 `for (int i=1; i<get_num_threads()-1; i++)` 存在漏掉最后一个线程 `tid = P - 1` 的边界笔误（正确上界应为 `i < get_num_threads()`），且全部 $P-1$ 个线程把 `my_diff` 集中发给 Thread 0，正是后文将剖析的扁平单点争用雏形。

破解同步死锁的标准手法是**奇偶着色法**（Even-Odd Staggering，Slide 8）：将一维邻居链按线程号奇偶二着色，偶数线程先发后收、奇数线程先收后发，把双向环拆分为两轮无环匹配：

```c
// Slide 8 无死锁版本：将相邻通信拆解为无环配对阶段
if (tid % 2 == 0) {
    sendDown(); recvDown();   // 阶段 1：偶数向下发，与下方奇数 recvUp 配对
    sendUp();   recvUp();     // 阶段 2：偶数向上发，与上方奇数 recvDown 配对
} else {
    recvUp();   sendUp();     // 阶段 1：奇数向上收，再回复上方偶数
    recvDown(); sendDown();   // 阶段 2：奇数向下收，再回复下方偶数
}
```

#### 非阻塞异步通信与“先算内部、再补边界”范式

同步阻塞不仅容易死锁，还会让 CPU 在等待网络往返期间彻底空转。改为**非阻塞异步收发**（Non-blocking `Isend` / `Irecv`，Slide 9）后，`send()` 与 `recv()` 仅登记 DMA/网络库意图并立即返回句柄 `h1`、`h2`，数据传输在后台与应用程序并发推进。高效 MPI 模板求解器的标准编排模式如下：

1. **迭代启动即发起异步通信**：先发出 `Irecv` 贴好接收缓冲区，再发出 `Isend` 投递本地首尾边界行。
2. **计算与通信深度重叠**：在幽灵行传输期间，CPU 立刻遍历并更新**不依赖幽灵行的内部区域**（`i = 2 .. rows_per_thread - 1`）。
3. **句柄同步与边界收尾**：调用 `checkrecv` / `wait` 确认幽灵行全部抵达后，再仅更新首行（`i = 1`）与末行（`i = rows_per_thread`）。

<div class="callout" markdown="1">
<strong>高频并发陷阱（Pitfall）：异步发送缓冲区的过早覆写</strong>

非阻塞 `send(buf)` 返回仅代表“发送请求已提交给通信库”，绝不代表 `buf` 中的字节已经被拷贝到网卡或对端！在通过 `checksend(h1)` / `MPI_Wait` 确认发送完成之前，应用程序**严禁修改 `buf` 中的任何数据**，否则将导致对端收到半新半旧的撕裂数据（Torn Message），引发难以复现的数值漂移。
</div>

---

## 二、通信代价建模：延迟、带宽、流水线与延迟隐藏

### 2.1 吞吐量提升的三条正交物理路径

评估通信系统必须严格区分两个独立维度（Slide 16）：
- **延迟**（Latency, $L$）：单个操作从发起到彻底完成所耗费的时间（如缓存缺失访存 200 周期、网络包往返 20 ms）。
- **带宽 / 吞吐率**（Bandwidth / Throughput, $B$）：系统单位时间内能够完成的总操作量或总字节数（如内存带宽 25 GB/s、通信链路 10M msg/s）。

如果公路上任意时刻只允许 1 辆车行驶（完全非流水化串行，Slide 17），那么吞吐率必然被锁死在延迟的倒数：$\text{Throughput} = 1 / L$（例如 40 小时车程对应每小时仅 1/40 人）。为了打破这一魔咒，计算机体系结构提供了三条正交的吞吐提升路径（Slides 15–23）：

1. **缩短单路延迟（提高单车速度）**：对应单核提频或升级低延迟链路，但物理功耗墙和光速延迟使其很快触顶。
2. **复制并行通道（扩建多车道，空间并行）**：对应多核 CPU、宽 SIMD 向量单元、多通道内存控制器与多链路互连，在单次延迟不变的情况下按通道数线性放大吞吐。
3. **流水线深度细化（缩短车距，时间并行）**：如洗衣服（洗 45 min → 烘 60 min → 叠 15 min，单批延迟 2 h，但流水化后稳态吞吐达 1 批/小时，且不增加洗衣机/烘干机副本）与 4 级指令流水线（`IF → D → EX → WB`，单指令延迟 4 周期，稳态吞吐 1 指令/周期，Slide 22）。将长链路拆分为更细粒度的串行子阶段，能成倍增加管线内同时在途的操作数，在不复制整套硬件的前提下倍增吞吐。

![Slide 15：提升吞吐量的两种正交机制。上方方法一通过提高单车速率（100 → 150 km/hr）缩短单程延迟、将吞吐增至 150 人/小时；下方方法二保持单车速度 100 km/hr 不变，通过扩建 3 条并行车道将吞吐跃升至 300 人/小时——对应并行架构中“复制多核/多通道”的根本思路。](/assets/images/08_progperf2_s15.png)

![Slide 23：流水线粒度细化提升稳态吞吐量的抽象类比。保持总路程与车速 100 km/hr 不变，将子阶段间距从 1 km 细化至 500 m 后，公路上同时在途的车辆数翻倍，稳态吞吐从 100 人/小时翻倍至 200 人/小时（吞吐等效于 1 km 间距下车速翻倍）。](/assets/images/08_progperf2_s23.png)

### 2.2 非流水线半带宽长度、通用三段式模型与延迟隐藏下界

课件 Slides 24–27 逐步构建了并行系统通信代价的完整定量框架，每一项参数都直接对应真实的硬件微架构瓶颈：

<div class="formula-card" markdown="1">
<div class="box-label">核心定量公式 · 通信时间、有效带宽与重叠代价模型</div>

**1. 非流水线传输时间与半带宽特征长度 $n_{1/2}$（Slide 24）**

设固定启动延迟（首比特到达时间）为 $T_0$，消息长度为 $n$ 字节，链路峰值带宽为 $B$，则单次传输耗时与有效带宽为：

$$T(n) = T_0 + \frac{n}{B}, \qquad B_{\text{eff}}(n) = \frac{n}{T(n)} = \frac{B}{1 + \dfrac{B \cdot T_0}{n}}$$

令有效带宽达到峰值一半，即 $B_{\text{eff}}(n_{1/2}) = \frac{1}{2} B$，解得**半带宽消息长度**：

$$n_{1/2} = B \cdot T_0$$

**2. 通用三段式通信时间与流水线稳态吞吐（Slides 25–26）**

$$\text{Total Communication Time} = \text{Overhead} + \text{Occupancy} + \text{Network Delay}$$

- **Overhead（处理器开销）**：发送/接收端处理器亲自耗费在 API 调用、协议封包与缓冲区拷贝上的时间（期间处理器无法干别的计算）。
- **Occupancy（瓶颈占用时间）**：数据流过路径上最慢单一硬件部件（如带宽最低的链路或网卡注入引擎）所占据的时间，决定流水线稳态速率上限：$\text{Rate}_{\max} = \dfrac{1}{\text{Occupancy}}$。
- **Network Delay（其余网络延迟）**：除上述两项之外的线缆传播、交换机转发等飞行时间。

**3. 通信有效代价与 Little 定律延迟隐藏下界（Slides 27, 62）**

$$\text{Total Communication Cost} = \text{Total Communication Time} - \text{Overlap}$$

要靠异步重叠或硬件多线程完全掩盖延迟为 $L$、带宽为 $B$ 的通信通道，应用必须暴露足够多的独立并发操作，使系统同时处于在途状态的字节/请求数满足 **Little 定律**（带宽-延迟积下界）：

$$N_{\text{in-flight}} \ge B \times L$$

</div>

由上述公式可以立即得出三条关键工程推论：

1. **消息合并（Message Coalescing）的定量判据**：$n_{1/2} = B \cdot T_0$ 恰好等于链路的**带宽-延迟积**（BDP）。若一条高速互连链路的 $B = 25\text{ GB/s}$、$T_0 = 2\,\mu\text{s}$，则 $n_{1/2} = 50\text{ KB}$。如果程序逐个发送 64 B 的零碎消息，有效带宽仅剩峰值的 $0.13\%$！只有将零碎小消息打包聚合至 $n \gg n_{1/2}$，才能把启动延迟 $T_0$ 充分摊薄。
2. **流水线背压停顿（Backpressure Stall，Slide 26）**：当处理器以高于 $1 / \text{Occupancy}$ 的速率突发注入消息时，消息会先在有限容量的网络发送缓冲区中积压（例如 Slide 26 所示容量为 2 条消息的缓冲区）；一旦缓冲区写满，发送端即刻被硬件反压阻塞，实际发包速率被迫回落至 $1 / \text{Occupancy}$。
3. **延迟隐藏需要“超额并发”**：Overlap 既可以是“计算与通信重叠”（异步消息、软硬件预取、乱序执行），也可以是“多次通信彼此重叠”（流水线发包、GPU 海量 Warp 交错访存）。无论哪种机制，前提都是**应用暴露的并发度显著高于物理执行单元数量**（Slide 62）。

---

## 三、固有通信、人为通信与 4C 缓存缺失机理

### 3.1 固有通信的表面积-体积缩放推导

在选定并行算法与任务分配方案后，即使假设底层机器拥有**无限大容量的缓存、任意小粒度的零开销传输**，为了满足算法数据依赖而**不可避免发生的数据搬运**称为**固有通信**（Inherent Communication，Slides 30, 34）。衡量程序抗带宽瓶颈能力的核心指标是**算术强度**（Arithmetic Intensity，Slide 31）：

$$\text{Arithmetic Intensity (AI)} = \frac{1}{\text{Communication-to-Computation Ratio}} = \frac{\text{Amount of Computation}}{\text{Amount of Communication}}$$

现代并行硬件的算力增速远超内存/网络带宽增速（芯片的峰值算力与带宽之比极高），唯有高算术强度的算法才能喂饱算力单元。

考察在 $P$ 个处理器上求解 $N \times N$ 五点模板网格（Slides 32–33）。若将每个处理器分到的区域设为高 $r$、宽 $c$ 的连续矩形子块，则单核计算元素数为面积 $r \cdot c = \frac{N^2}{P}$，单核每轮需与邻居交换四条边界上的幽灵单元，总固有通信元素数为周长 $2(r + c)$。由均值不等式（AM-GM Inequality）：

$$M_{\text{comm}}(r, c) = 2(r + c) \ge 4\sqrt{r \cdot c} = 4\sqrt{\frac{N^2}{P}} = \frac{4N}{\sqrt{P}}$$

当且仅当 $r = c = \frac{N}{\sqrt{P}}$（**正方形 2D 分块**）时取到全局极小值！这就是三维/二维物理仿真中经典的**表面积-体积效应**（Surface-to-Volume Effect）：

| 任务分配方案 | 单核区域形态 | 单核计算量 | 单核固有通信量 | 算术强度 $\text{AI} = \dfrac{\text{Comp}}{\text{Comm}}$ | 全机总固有通信量 |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **1D 交错（Interleaved）** | 间隔分布的 $N/P$ 行 | $N^2 / P$ | $2 N^2 / P$ | $\dfrac{1}{2} = O(1)$ | $2 N^2$ |
| **1D 分块（Blocked）** | $(N/P) \times N$ 连续条带 | $N^2 / P$ | $2 N$ | $\dfrac{N}{2P} = O\!\left(\dfrac{N}{P}\right)$ | $2 N P$ |
| **2D 分块（Blocked）** | $(N/\sqrt{P}) \times (N/\sqrt{P})$ 方块 | $N^2 / P$ | $\dfrac{4 N}{\sqrt{P}}$ | $\dfrac{N}{4\sqrt{P}} = O\!\left(\dfrac{N}{\sqrt{P}}\right)$ | $4 N \sqrt{P}$ |

**强扩展（Strong Scaling）洞察**：固定网格规模 $N$ 并增加核心数 $P$ 时，1D 分块的单核通信量恒为 $2N$ 不降反稳，导致全机总通信量随 $P$ 线性暴涨；而 2D 分块捕获了算法的二维空间局部性，单核通信量随 $\frac{1}{\sqrt{P}}$ 缩小，全机总通信量仅按 $\sqrt{P}$ 亚线性增长。当 $P = 64$ 时 2D 分块的算术强度是 1D 分块的 $4\times$，当 $P = 1024$ 时优势扩大至 $16\times$！

### 3.2 人为通信的四大根源与 4C 工作集曲线

真实机器测得的总数据流量永远满足：

$$\text{Total Communication} = \text{Inherent Communication} + \text{Artifactual Communication}$$

由底层硬件实现约束而非算法本身额外制造出的流量，称为**人为通信**（Artifactual Communication，Slides 34–35）。在工程实战中，人为通信的规模经常数倍乃至数十倍于固有通信，其四大根源如下：

1. **最小传输粒度放大（Minimum Transfer Granularity）**：读取 1 个 4 字节 `float`，硬件必须从 DRAM 搬运整条 64 字节缓存行，带来 **$16\times$ 带宽放大**。
2. **写回缓存的写分配规则（Write-Allocate / RFO）**：程序顺序写入 16 个连续 `float` 以完全覆写一条 64 B 缓存行，但在标准写回缓存（Write-Back, Write-Allocate）下，首次写缺失会先触发 **Read-For-Ownership（RFO）** 从 DRAM 读入即将被丢弃的旧缓存行，后续逐出时再写回主存，凭空制造 **$2\times$ 内存流量**（Slide 35）。对于大数组初始化或纯写输出流，底层高性能库常采用 **Non-Temporal Streaming Store**（如 x86 `_mm256_stream_ps`）绕过缓存直写内存以彻底消除 RFO 读流量。
3. **分布式/NUMA 内存放置错位（Poor Data Placement）**：在多路 NUMA 服务器上，若由主线程串行初始化大数组，Linux 默认的 **First-Touch 策略**会把全部物理页分配在 Socket 0 的本地 DRAM 上，导致 Socket 1 的核心每次访存都要跨越互连链路承受远程高延迟与低带宽。正确做法是由各工作线程并行初始化各自负责的分区。
4. **有限缓存容量与映射冲突（Finite Replication Capacity）**：缓存太小无法把两次访问之间需要复用的数据留在片上，导致同一份数据被反复从下级存储拉取。

在并行体系结构中，经典单核 3C 缓存缺失模型扩展为 **4C 模型**（Slide 36）：
- **Cold Miss（冷缺失）**：数据首次被访问，串行程序不可避免。
- **Capacity Miss（容量缺失）**：活跃工作集超过缓存容量，可通过扩大缓存或软件分块消除。
- **Conflict Miss（冲突缺失）**：组相联映射策略与访问步长碰撞导致，可通过提高相联度或调整数据布局/步长消除。
- **Communication Miss（通信缺失，并行新增）**：并行系统中因固有通信（真共享数据传递）或人为通信（伪共享、跨核一致性失效）引发的缺失。

#### 工作集曲线的双重视角（Slide 37）

以存储层级容量为横轴、数据流量为纵轴绘制**工作集曲线**（Working Set Curve），曲线往往呈现明显的阶梯式陡降：
- **第一拐点（First Working Set）**：容量刚好装下最内层高频循环的活跃子集（如 2D 模板求解器中相邻 3 行数据或分块子矩阵），流量首次断崖式下跌。
- **第二拐点（Second Working Set）**：容量装下整个本地分区，容量与冲突流量归零，曲线贴近由 **Cold Miss + Inherent Communication** 构成的水平理论下界。
- **架构师 vs. 程序员的双向奔赴**：硬件架构师观察该曲线以决定 L1/L2/L3 应造多大才能跨过性价比拐点；并行程序员则反过来通过软件分块，把程序的活跃工作集“捏小”到现有硬件缓存容量拐点以内。

---

## 四、时空局部性优化：缓存分块、循环融合与 Tiled GEMM 推导

### 4.1 2D 网格求解器的时间局部性崩塌与条带分块

考察 Slides 40–43 的 2D 行主序网格求解器教学模型：设每条缓存行包含 4 个网格元素，缓存总容量为 24 个元素（即 6 条缓存行）。采用朴素行主序逐行扫描时，更新第 1 行每个红色元素需要读取其上、下、左、右及自身共 5 个元素；但当扫到第 1 行最右侧时，缓存里仅剩下最晚访问的 6 条缓存行（蓝色阴影），第 0 行与第 1 行最左侧元素早已被 LRU 替换策略驱逐！

![Slide 41：2D 网格求解器行主序遍历的缓存驻留状态。网格按行主序存储，缓存行宽 4 元素、总容量 24 元素（6 条缓存行）。处理完第 1 行末端后，蓝色区域显示缓存中仅存留最右侧的 6 条缓存行，左侧数据已提前被逐出，导致处理第 2 行开头时必须重新从下级存储加载旧数据。](/assets/images/08_progperf2_s41.png)

由此引发了严重的**容量缺失**（Slide 42）：
- **行主序遍历的带宽浪费**：只要网格宽度满足 $3 N \cdot \text{sizeof(float)} > C_{\text{cache}}$（相邻 3 行装不进缓存），每扫完一行就会把上一行彻底冲刷干净。在第 2 行扫描时，刚刚在第 1 行读过的上邻行与当前行都得重新加载，程序平均**每更新 4 个元素就需要加载 3 条缓存行**（每个元素被重复搬运 $3\times$）。
- **条带分块遍历（Blocked Iteration Order / Strip-Mining，Slide 43）**：将外层循环按列切分为宽度为 $B_x$ 的窄条带，满足 $3 B_x \cdot \text{sizeof(float)} \le C_{\text{cache}}$，优先沿垂直方向自上而下扫完一条窄带，再切换到下一条窄带。在 Slide 43 的 6 缓存行模型中，按列宽 4 元素的窄带向下推进时，刚刚加载的当前行与下行在下一行更新时仍热驻缓存，访存瞬间降至**每更新 8 个元素仅加载 3 条缓存行**（流量立减 $2\times$；在大网格上每个元素趋近仅加载 1 次，削减接近 $3\times$）。

### 4.2 循环融合（Loop Fusion）与任务共置（Co-location）

#### 循环融合：把中间数组消灭在寄存器里（Slide 44）

对比计算向量表达式 $E = D + (A + B) \times C$ 的两种实现：

```c
// 版本 A：模块化数组库写法（如未融合的 NumPy 逐算子调用）
add(n, A, B, tmp1);   // 读 A, B，写 tmp1：3 次访存 / 1 FLOP -> AI = 1/3
mul(n, tmp1, C, tmp2);// 读 tmp1, C，写 tmp2：3 次访存 / 1 FLOP -> AI = 1/3
add(n, tmp2, D, E);   // 读 tmp2, D，写 E：3 次访存 / 1 FLOP -> AI = 1/3
// 总计：9 次主存访问 / 3 FLOPs -> 整体 AI = 1/3

// 版本 B：循环融合（Loop Fusion / Kernel Fusion）
void fused(int n, float* A, float* B, float* C, float* D, float* E) {
    for (int i = 0; i < n; i++)
        E[i] = D[i] + (A[i] + B[i]) * C[i];
}
// 总计：4 次读 + 1 次写 = 5 次主存访问 / 3 FLOPs -> 整体 AI = 3/5（提速 1.8x）
```

当数组长度 $n$ 远超缓存容量时，版本 A 不仅额外消耗了 `tmp1` 和 `tmp2` 的内存占用，还迫使中间结果在写回 DRAM 后又立刻被下一个函数重新读回（无谓增加 $4n \times 4 = 16n$ 字节主存往返）；版本 B 将 `tmp1`、`tmp2` 的整个生命周期锁死在 CPU 浮点寄存器内，算术强度直接提升 $1.8\times$（这正是现代深度学习编译器如 TorchInductor、XLA、TVM 做 **Operator Fusion** 的第一性原理）。

#### 任务共置（Co-location）：用协作共享削减固有通信（Slide 45）

除了调整单核循环顺序，还可以通过**将访问同一数据的并发任务调度到同一物理核心**来消除核间固有通信。典型典范是 CUDA 的 **Thread Block** 抽象（详见 [Lecture 05](../05_cuda_programming/)）：硬件调度器保证同一 Thread Block 内的全部线程永远驻留在同一颗 SM 上，从而能把全局显存数据协作搬入片上 **Shared Memory** 并反复复用，将跨芯片通信转化为亚周期级的片上共享访问。

### 4.3 深度定量推导：Tiled GEMM 如何将算术强度推升至 $\Theta(\sqrt{C_{\text{cache}}})$

稠密矩阵乘法 $C = A \times B$（$A, B, C \in \mathbb{R}^{N \times N}$，单精度 FP32 每元素 4 B，总计算量恒为 $2N^3\text{ FLOPs}$）是缓存分块将带宽受限程序转化为计算受限程序的终极范例。

#### 1. 朴素三重循环的带宽瓶颈

假设矩阵远大于缓存（$4N^2 \gg C_{\text{cache}}$），但单行尚可放入缓存（$4N < C_{\text{cache}}$）：
- **经典 `i-j-k` 顺序**：内层沿列扫描 `B[k*N + j]`，步长为 $4N$ 字节。每次加载 64 B 缓存行仅消费 4 B 便被逐出，极端情况下 $B$ 的实际 DRAM 读取量高达 $64 N^3$ 字节，算术强度跌至 $\frac{2N^3}{64N^3} = 0.03125\text{ FLOP/B}$！
- **循环重排为 `i-k-j` 顺序**：虽然恢复了 $B$ 和 $C$ 的行连续空间局部性，但对每个外层 $i$，仍须把整块 $4N^2$ 字节的 $B$ 从 DRAM 流式读取一遍，总主存流量约 $4N^3 + 12N^2 \approx 4N^3$ 字节，算术强度依然被锁死在常数级：
  $$\text{AI}_{\text{naive (i-k-j)}} = \frac{2N^3\text{ FLOPs}}{4N^3\text{ Bytes}} = 0.5\text{ FLOP/B} = O(1)$$
  面对现代 CPU 单核脊点（~8–16 FLOP/B）或 GPU 脊点（~50–300 FLOP/B），处理器超 $94\%$ 的周期都在空等 DRAM。

#### 2. 分块矩阵乘法（Tiled GEMM）的工作集约束与算术强度跃迁

将 $A, B, C$ 均切分为边长为 $B$ 的正方形子块（每维度 $N/B$ 块）：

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
每从下级存储加载 1 对 (A_ik, B_kj) 共 8B² Bytes，在缓存内复用 B 次、执行 2B³ FLOPs！
```

<div class="formula-card" markdown="1">
<div class="box-label">核心定量推导 · Tiled GEMM 访存下界与算术强度缩放</div>

**1. 工作集驻留条件**（确保内层子块乘加 `C_ij += A_ik * B_kj` 零容量驱逐）：

$$3 \cdot B^2 \cdot 4\text{ Bytes} \le C_{\text{cache}} \implies B \le \sqrt{\frac{C_{\text{cache}}}{12}}$$

*(工程中需为冲突缺失、指令与硬件预取预留安全系数 $\alpha \in [0.5, 0.8]$，取 $B \approx \sqrt{\alpha C_{\text{cache}} / 12}$。)*

**2. 全局下级存储总搬运字节数**：
- 全部 $(N/B)^2$ 个输出子块 `C_ij` 仅首读一次、末写一次，总流量 $8N^2$ 字节；
- 每个 `C_ij` 沿 $k$ 维遍历 $N/B$ 对输入子块 `(A_ik, B_kj)`，每对耗时搬运 $2 \times 4B^2 = 8B^2$ 字节；
- 汇总总流量与算术强度：

$$\text{Bytes}_{\text{tiled}} = \left(\frac{N}{B}\right)^2 \cdot \left[\frac{N}{B} \cdot 8B^2 + 8B^2\right] = \frac{8N^3}{B} + 8N^2$$

$$\text{AI}_{\text{tiled}} = \frac{2N^3}{\dfrac{8N^3}{B} + 8N^2} = \frac{B}{4\left(1 + \dfrac{B}{N}\right)} \xrightarrow{N \gg B} \frac{B}{4} = \Theta\!\left(\sqrt{C_{\text{cache}}}\right)$$

</div>

| 存储层级 | 典型容量 $C_{\text{cache}}$ | 理论最大 $B_{\max} = \lfloor\sqrt{C/12}\rfloor$ | 工程安全分块 $B$ | 算术强度 $\text{AI} \approx B/4$ | 较朴素 `i-k-j` 流量削减 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **L1D Cache** | 32 KB | 52 | 32–48 | 8.0–12.0 FLOP/B | $16\times\text{–}24\times$ |
| **L2 Cache** | 256 KB | 147 | 96–128 | 24.0–32.0 FLOP/B | $48\times\text{–}64\times$ |
| **L3 Cache** | 16 MB | 1182 | 多核切分后 512 | ~128 FLOP/B | ~$256\times$ |

工业级线性代数库（OpenBLAS、BLIS、cuBLAS）均采用**多级嵌套分块**（L3 → L2 → L1 → SIMD 寄存器微内核）：外层大块保 DRAM 不成瓶颈，内层小块把数据钉在 L1 与寄存器堆中喂饱 FMA 单元。

---

## 五、空间局部性陷阱：伪共享、2 的幂次冲突缺失与数据布局重构

### 5.1 缓存行粒度引发的两类人为通信：边界读放大与伪共享

Slide 46–48 揭示了现代缓存以固定大小缓存行（通常 $L = 64\text{ B}$）为最小传输与一致性粒度所导致的两种隐蔽性能杀手：

#### 杀手 1：非连续边界访问的空间浪费（Slide 47）

在 2D 行主序数组中，即使已采用 2D 分块任务分配，处理器访问**上、下幽灵行**时元素内存连续（空间利用率 $100\%$）；但访问**左、右幽灵列**时相邻元素跨度为整行宽度，每读取 1 个 4 B 边界元素都会被迫拉取整条 64 B 缓存行（Slide 47 示意 4 元素行即放大 $4\times$，真实 64 B 行放大 **$16\times$**）。**反直觉推论**：在其他条件不变时，增大硬件缓存行尺寸反而会加剧不规则/跨步访问的人为通信！

#### 杀手 2：伪共享引发的一致性失效乒乓（False Sharing，Slide 48）

观察以下多线程并行计数器代码——Core 0 只写 `counts[0]`，Core 1 只写 `counts[1]`，逻辑上毫无共享、固有通信严格为零，但在真实多核 CPU 上却往往比单线程**慢 $3\times\text{–}10\times$**：

```c
// 致命性能陷阱：逻辑上零共享，物理上共享同一条 64 字节缓存行！
int counts[2] = {0, 0};

void worker(int tid) { // Core 0 运行 tid=0，Core 1 运行 tid=1
    for (int i = 0; i < 100000000; i++) {
        counts[tid]++;
    }
}
```

**硬件微架构根因**（衔接 [Lecture 10：监听缓存一致性](../10_cachecoherence/)）：多核 CPU 以整条 64 B 缓存行为单位执行写失效协议（MSI/MESI）的 **SWMR（单写多读）不变量**。任何核心要修改缓存行中的哪怕 1 个字节，都必须广播读独占请求 `BusRdX`（RFO）并把所有其他核心私有缓存里的副本强制失效为 `I` 态。由于 `counts[0]`（偏移 `0x00`）与 `counts[1]`（偏移 `0x04`）挤在同一条 64 B 缓存行里，两核并发自增退化为剧烈的**跨核乒乓迁移**：

```text
同一条 64-Byte Cache Line (物理地址 0x1000 ~ 0x103F)
┌────────────┬────────────┬────────────────────────────────────────────────────┐
│ counts[0]  │ counts[1]  │                  未使用字节 (56 Bytes)              │
│ (Core 0写) │ (Core 1写) │                                                    │
└────────────┴────────────┴────────────────────────────────────────────────────┘

时间轴 (Cycles)   Core 0 (L1/L2 状态)          片上互连总线 (Coherence Bus)          Core 1 (L1/L2 状态)
──────────────────────────────────────────────────────────────────────────────────────────────────────
t = 0            I (Invalid)                  ──▶ 发出 BusRdX (0x1000)             I (Invalid)
t = 1..50        升级为 M，写入 counts[0]++                                         保持 I
t = 51           M (Modified, 含脏数据)        ◀── 收到 Core 1 的 BusRdX ──────────  写缺失！发出 BusRdX
t = 52..100      被强制失效为 I，冲刷脏行 ──────▶ 跨核传输整条 64B 缓存行 ──────────▶ 升级为 M，写入 counts[1]++
t = 101          写缺失！发出 BusRdX ──────────▶ 收到 Core 0 的 BusRdX ────────────▶ 被强制失效为 I，冲刷脏行
t = 102..150     升级为 M，写入 counts[0]++    ◀── 跨核传输整条 64B 缓存行 ──────────  保持 I
```

原本 1–4 周期即可完成的私有 L1 写入，每次都变成 40–100+ 周期的跨核一致性事务，且所有写操作被迫在总线/目录串行点上彻底排队！

<div class="compare-grid">
  <div class="compare-card" markdown="1">
    <h4>修复方案 A · 缓存行对齐填充（Padding）</h4>
    <p>用 <code>alignas(64)</code>（在带相邻行预取器的现代 x86 上推荐 128 B，即 C++17 <code>std::hardware_destructive_interference_size</code>）强行将热写对象隔开到不同缓存行。</p>
    <p><strong>适用场景</strong>：必须原地高频更新的每线程并发结构体数组（如每线程工作队列的 <code>top</code> / <code>bottom</code> 指针）。代价是放大数组内存占用，降低缓存空间利用率。</p>
  </div>
  <div class="compare-card" markdown="1">
    <h4>修复方案 B · 线程私有局部累加器（推荐）</h4>
    <p>在热循环内仅操作线程私有栈变量 <code>int local_count = 0;</code>（编译后直接锁死在寄存器中，零缓存行访问），待循环结束后仅执行一次 <code>counts[tid] = local_count;</code>。</p>
    <p><strong>适用场景</strong>：规约、直方图、统计计数类任务。彻底消除伪共享的同时，不浪费一字节 L1 缓存容量。</p>
  </div>
</div>

### 5.2 2 的幂次步长冲突缺失与奇步长填充

即便单线程程序也可能因缓存硬件映射规则触发灾难性的**冲突缺失**（Conflict Miss）。考察一颗典型的 $C = 32\text{ KB}$、$W = 8$ 路组相联、缓存行大小 $L = 64\text{ B}$ 的 L1D 缓存：
- 块内偏移位数：$b = \log_2 64 = 6\text{ bits}$（`Addr[5:0]`）
- 总组数：$S_{\text{sets}} = \frac{C}{W \cdot L} = \frac{32768}{8 \times 64} = 64\text{ sets}$
- 组索引位数：$s = \log_2 64 = 6\text{ bits}$（`Addr[11:6]`）

任意两个字节地址 $A_1, A_2$ 落入**同一个缓存组**（Set）的充要条件为：

$$A_1 \equiv A_2 \pmod{S_{\text{sets}} \cdot L} \iff A_1 \equiv A_2 \pmod{\frac{C}{W}}$$

代入本例 L1D 参数，临界同余周期恰好为：

$$P_{\text{critical}} = \frac{C}{W} = \frac{32\text{ KB}}{8} = 4096\text{ Bytes} = 4\text{ KB}$$

如果程序声明 `float M[1024][1024];`，每行恰好占 $1024 \times 4 = 4096\text{ B} = P_{\text{critical}}$！当循环按列访问 `M[0][j], M[1][j], ..., M[15][j]` 时，所有地址的 Set Index 完全一致，全部撞进同一个 Set！该组仅有的 8 路瞬间溢出，其余 63 个组完全闲置，32 KB 缓存的有效可用容量暴跌至 $8 \times 64 = 512\text{ B}$（**损失 $98.4\%$ 缓存容量**）！

**工程破解——奇步长行填充（Row Padding）**：将数组改为 `float M[1024][1024 + 16]`（每行多补 1 条 64 B 缓存行）。行步长变为 $4160\text{ B} = 65 \times 64\text{ B}$，因为 $\gcd(65, 64) = 1$，相邻行的组索引严格按 `+1 mod 64` 递增，64 次连续列访问均匀铺满整个缓存的全部 64 个组，冲突缺失彻底清零。

### 5.3 任务分块 $\ne$ 内存分块：4D Block-Major 与 AoS/SoA

Slide 49 特别强调了一个极易混淆的系统概念：**任务的分块分配（Blocked Work Assignment）与内存的分块布局（Blocked Data Layout）是两件完全不同的事**。

- **2D 行主序数组 + 2D 任务分块**：虽然每个处理器领到了正方形子块，但在物理内存地址空间中，同一行相邻处理器的边界元素地址紧挨着，一条 64 B 缓存行直接**骑跨在两个处理器的分区边界上**，既引发伪共享写失效，又浪费缓存行载荷。
- **4D 分块主序布局（Block-Major Layout）**：将二维坐标 `(i, j)` 重映射为四维数组 `grid[block_row][block_col][local_row][local_col]`。此时每个处理器拥有的子块占据一段**物理上完全连续且独立的地址区间**（边界对齐到 64 B），彻底切断跨区缓存行骑跨，根除边界伪共享并显著提升内部遍历的预取效率。

同理，对于包含多属性的结构化对象（如 3D 粒子系统），**AoS**（Array of Structures）与 **SoA**（Structure of Arrays）的选择直接左右空间局部性与 SIMD 效率：

| 对比维度 | AoS (`struct Particle p[N]`) | SoA (`struct Particles { float x[N], y[N], ... }`) |
| :--- | :--- | :--- |
| **物理内存排布** | `[x0,y0,z0,vx0,vy0,vz0,m0,c0], [x1,y1,...]` | `[x0,x1,...,xN], [y0,y1,...,yN], ...` |
| **热字段子集遍历（如只算 `x, y`）** | 冷字段塞满缓存行，有效载荷低至 $25\%$，人为流量放大 $4\times$ | 每条 64 B 行装满 16 个连续 `x` 或 `y`，空间利用率 $100\%$ |
| **向量化与 GPU 合并访存** | 跨步加载迫使 CPU 用昂贵 Gather 指令、GPU 拆分为多次显存事务 | CPU 单条对齐 `VMOVAPS`；GPU 32 线程完美合并为单次 128 B 事务 |
| **最佳适用场景** | 随机访问极少数离散粒子的全部字段（如树结构末端采样） | 批量流式物理仿真、数值 PDE、深度学习张量与 GPU 数据并行核函数 |

---

## 六、资源争用建模与 GPU 粒子网格五方案架构权衡

### 6.1 争用的排队论本质与三大消解杠杆

任何共享资源（内存控制器、网络链路、共享任务队列、全局互斥锁、单个原子变量，乃至答疑办公室的教授）都有固定的最大服务速率 $\mu$（Slides 50–53）。当大量请求在狭窄时间窗口内集中涌入（局部到达率 $\lambda$ 逼近或超过 $\mu$）时，该资源沦为**热点**（Hot Spot），排队等待时间迅速反超实际处理时间，导致系统尾部延迟与总代价失控恶化。

![Slide 52：共享资源热点争用引发的排队延迟放大模型。5 名学生在 3:00–3:20pm 无预约窗口集中涌向单一答疑资源（黄色为 5 分钟步行，灰色为排队等待，红色为 5 分钟实际处理）：错峰访问时每次总耗时仅 10 分钟，而集中争用下尾部同学的排队等待主导全流程，总耗时飙升至 23 分钟。](/assets/images/08_progperf2_s52.png)

并行架构与算法消除争用的三大正交杠杆（Slides 53–54, 62）：
1. **层级树形扇入（Tree-Structured Communication，Slide 53）**：将 $P$ 个线程争抢更新同一个共享变量的 $O(P)$ 扁平拓扑，改写为深度 $O(\log P)$ 的树形归约。这里存在经典的**无争用延迟 vs. 高并发吞吐权衡**：若只有 1 个线程访问，树形结构要多跳几层（延迟略高）；但在高并发下，树形拓扑将单点争用从 $O(P)$ 指数级压降至 $O(1)$（同样应用于 [Lecture 16](../16_synchronization/) 的组合树屏障与 MCS 队列锁）。
2. **资源复制与局部化（Replication & Privatization，Slide 54）**：摒弃全机共享一把锁的集中式任务队列，改为每线程独享一条本地双端队列，仅在本地空闲时跨核窃取（Work Stealing，见 [Lecture 07](../07_progperf1/)）；在 GPU 上则用每个 Thread Block 私有的片上 Shared Memory 局部直方图替代全局显存原子加。
3. **错峰调度与无锁数据并行重构（Staggering & Data-Parallel Reformulation）**：打散同时抵达热点的访问节拍，或用规则的全局排序、前缀和扫描（Sort & Scan）彻底取代不规则的并发加锁追加。

### 6.2 经典案例：GPU 粒子空间网格构建的五方案全景对比

在 NVIDIA GTX 980 GPU（16 个 SMM 核心 × 每核最多 2048 活跃线程 = **32,768 个并发硬件线程**）上，需要将 100 万（1M）个二维点粒子插入 $4 \times 4 = 16$ 个均匀空间网格单元中，以支持 N-body 物理仿真中“仅搜索半径 $R$ 周围邻格”的快速邻域查询（Slides 55–56）。课件逐级演化出五种截然不同的并行算法（Slides 57–61），堪称并行架构设计权衡的教科书：

| 方案 | 并行分解维度 | 暴露并发度 | 计算工作效率 | 同步争用程度 | 额外显存/带宽代价 | GPU 实战评定 |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **1. 按单元格并行** | 16 个 Cell | 16（严重不足） | 极差（$16\times$ 冗余扫描） | **零争用** | 无 | 严重欠饱和，浪费 $> 99.9\%$ 算力 |
| **2. 按粒子 + 单全局锁** | 1M 粒子 | 1M（极高） | 最优（$1\times$） | **灾难性（32K 线程抢 1 锁）** | 无 | 彻底串行化，比单核 CPU 更慢 |
| **3. 按粒子 + 每格细锁** | 1M 粒子 | 1M（极高） | 最优（$1\times$） | 高（均匀分布仅降 $16\times$，仍数千线程互抢，怕粒子聚集） | 16 把锁 | 在 GPU 万级线程下仍严重阻塞 |
| **4. 局部网格 + 归并** | $N$ 个 Block | 高（匹配 SM 数） | 略增（需末期 Merge） | 低（争用再降 $N\times$，且局部同步在片上 Shared Memory） | **$N\times$ 局部网格显存** + 归并读写 | 单元格很少（16 格）时极具竞争力；若网格达百万格则局部副本内存爆炸 |
| **5. 排序 + 边界扫描** | 1M 粒子全并行 | 1M（极高） | $O(M \log M)$ 或 $O(M)$ 基数排序 | **零细粒度锁争用** | 键值数组 + **多趟全局显存读写带宽** | **GPU 工业界标准解法**，无缝扩展至百万级网格且天然提升后续邻域局部性 |

#### 方案 5（数据并行排序与边界扫描）代码与数据流精析

方案 5 用三步完全无锁的数据并行核函数取代了链表追加与细粒度锁（Slide 61）：

```text
输入 (6 个粒子，格号乱序):
  particle_index : [ 0,  1,  2,  3,  4,  5 ]
  grid_index     : [ 9,  6,  6,  4,  6,  4 ]

Step 2: 以 grid_index 为键做并行 Radix Sort（同步置换 particle_index）
  index          :   0   1   2   3   4   5
  grid_index     : [ 4,  4,  6,  6,  6,  9 ]
  particle_index : [ 3,  5,  1,  2,  4,  0 ]
                     ▲       ▲           ▲   ▲
                     │       │           │   └─ index==5 (M-1): cell_ends[9] = 6
                     │       │           └───── grid[5]!=grid[4]: cell_starts[9]=5, cell_ends[6]=5
                     │       └───────────────── grid[2]!=grid[1]: cell_starts[6]=2, cell_ends[4]=2
                     └───────────────────────── index==0: cell_starts[4] = 0

Step 3 并行扫描输出左闭右开区间 [start, end)（每格仅被至多 2 个边界线程写一次，零锁零冲突！）:
  Cell 4 ──▶ particle_index[0..2) = {3, 5}
  Cell 6 ──▶ particle_index[2..5) = {1, 2, 4}
  Cell 9 ──▶ particle_index[5..6) = {0}
```

Step 3 的每粒子并行边界检测逻辑简洁而犀利：

```cpp
// 每个线程处理唯一一个排序后的下标 index ∈ [0, numParticles)
int cell = grid_index[index];
if (index == 0) {
    cell_starts[cell] = index;
} else if (cell != grid_index[index - 1]) {
    cell_starts[cell] = index;
    cell_ends[grid_index[index - 1]] = index;
}
if (index == numParticles - 1) {
    cell_ends[cell] = index + 1;
}
```

<div class="callout" markdown="1">
<strong>GPU 实战隐藏陷阱与二次红利</strong>

1. **空单元格初始化陷阱（Pitfall）**：若某个网格单元（如上例中的 Cell 5、7、8）不包含任何粒子，Step 3 永远不会向对应的 `cell_starts[c]` 和 `cell_ends[c]` 写入任何值！在启动 Step 3 之前，必须将 `cell_starts` 与 `cell_ends` 统一清零（或初始化为相同哨兵值，使空区间满足 `start == end`），否则 N-body 邻域循环会读到未初始化垃圾值并越界崩溃。
2. **意料之外的空间局部性红利**：方案 5 虽付出了基数排序的额外显存带宽，但它把同属一个物理空间单元格的粒子聚拢到了连续下标区间。如果在排序后顺手做一次按 `particle_index` 重排粒子坐标数组（Gather Reorder），后续 N-body 邻域力计算（占总运行时间大头）的显存访问将全部转化为高命中率的合并连续访存！
</div>

### 6.3 通信代价优化全栈决策清单

综合本讲全部内容（Slides 62–63），面对任何通信或访存受限的并行程序，都可以从以下四个正交维度系统化出击：

| 优化目标 | 软件 / 算法工程师抓手 | 硬件微架构师抓手 |
| :--- | :--- | :--- |
| **降开销（Reduce Overhead）** | 减少消息条数、合并小消息（$n \gg n_{1/2}$）、批量化锁与同步 | 零拷贝 RDMA、用户态网卡旁路、硬件聚合指令 |
| **降延迟 / 减流量（Reduce Delay & Traffic）** | 2D/3D 分块提高 $\text{AI}$、缓存分块、循环融合、4D 布局、SoA、奇步长填充、任务共置 | 更深/更大片上缓存、更短互连直径、NUMA 本地化控制器 |
| **消争用（Reduce Contention）** | 树形归约、局部副本 + 归并、分布式 Work-Stealing 队列、排序扫描无锁化、访问错峰 | 硬件目录一致性、高对分带宽片上网络、细粒度内存通道与 Bank 交错 |
| **增重叠（Increase Overlap）** | 非阻塞异步通信（先算内部再算边界）、软件预取、双缓冲（Double Buffering） | 深度流水线、硬件预取器、乱序执行（OoO）、细粒度硬件多线程（SMT / GPU Warps） |

---

## 七、工程诊断实验与自测思考题

### 7.1 通信与局部性四步诊断清单

在分析多核 CPU 或 GPU 程序的扩展性退化时，建议配合 [Lecture 09：并行性能量化分析](../09_p_analysis/) 按以下四步逐层排查：

1. **先算理论固有通信与 Roofline 位置**：核算核心迭代的 FLOPs 与固有传输字节数，计算理论 $\text{AI}$；若远低于硬件脊点，优先检查是否存在未融合循环、缺失缓存分块或退化的 1D 任务切分。
2. **用硬件性能计数器抓“人为放大倍数”**：对比 `perf stat`（CPU）或 Nsight Compute（GPU）测得的真实 DRAM 读写字节数与理论固有字节数。若实测流量是理论值的 $2\times$ 以上，重点排查 RFO 写分配、跨步读导致缓存行利用率暴跌、以及超出 L1/L2 工作集拐点的容量驱逐。
3. **排查缓存行一致性乒乓与冲突抖动**：观察 `cache-misses`、跨核 `HITM`（Hit Modified，伪共享的铁证）及组冲突指标；审查多线程写入的紧凑数组是否缺局部累加器或 `alignas(64)`，审查二维数组列维是否为 2 的幂次（如 1024、2048、4096）。
4. **定位热点争用与隐藏并发缺口**：检查锁等待占比、原子指令吞吐饱和以及在途请求数是否达到 $B \times L$；若核心处于高停顿且总线未打满，需提高异步重叠度或并发线程/Warp 数量。

### 7.2 高质量工程自测思考题（点击展开完整推导）

<details class="problem-details">
<summary>自测题 1：通信模型定量计算——半带宽长度 $n_{1/2}$、流水线背压与异步重叠收益</summary>
<div class="details-body" markdown="1">

**题目**：某分布式集群节点间互连链路的峰值带宽为 $B = 20\text{ GB/s}$，单次非流水线消息发送的固定启动延迟为 $T_0 = 2.5\,\mu\text{s}$。

1. 计算该链路的半带宽特征消息长度 $n_{1/2}$。若某程序以非流水线方式逐条发送长度为 $n = 2\text{ KB}$ 的幽灵边界消息，实际有效带宽是多少？带宽利用率仅占峰值的百分之多少？
2. 若在通用三段式模型中，发送单个数据包需耗费处理器开销 $\text{Overhead} = 0.4\,\mu\text{s}$，瓶颈链路占用时间 $\text{Occupancy} = 1.0\,\mu\text{s}$，其余网络飞行延迟 $\text{Network Delay} = 1.6\,\mu\text{s}$。
   - 计算单个消息的总通信时间（Total Communication Time）；
   - 在流水线连续发包模式下，稳态最大发包速率是多少（msg/s）？为什么即便 CPU 每 $0.4\,\mu\text{s}$ 就能准备好一条新消息，长期吞吐也无法达到 $2.5 \times 10^6\text{ msg/s}$？
3. 在一个 2D 网格求解器迭代中，单核更新网格内部区域（Interior Cells）耗时 $12\,\mu\text{s}$，更新四条边界行耗时 $2\,\mu\text{s}$，交换四条幽灵边界的总通信时间为 $10\,\mu\text{s}$（其中 CPU 亲自参与发起与等待的纯 Overhead 合计 $1.5\,\mu\text{s}$）。对比“完全同步阻塞通信”与“非阻塞异步通信（边传幽灵边界边算内部）”两种方案的单轮迭代总耗时与通信有效代价（Communication Cost）。

---

**解析与推导**：

1. **半带宽消息长度 $n_{1/2}$ 与小消息带宽崩塌**：
   $$n_{1/2} = B \cdot T_0 = 20 \times 10^9\text{ B/s} \times 2.5 \times 10^{-6}\text{ s} = 50{,}000\text{ Bytes} \approx \mathbf{48.8\text{ KB}}$$
   当单条消息仅 $n = 2\text{ KB} = 2{,}048\text{ B}$ 时，实际传输耗时为：
   $$T(2048) = 2.5\,\mu\text{s} + \frac{2048}{20 \times 10^9}\,\text{s} = 2.5\,\mu\text{s} + 0.1024\,\mu\text{s} = 2.6024\,\mu\text{s}$$
   有效带宽与利用率分别为：
   $$B_{\text{eff}} = \frac{2048\text{ B}}{2.6024\,\mu\text{s}} \approx \mathbf{0.787\text{ GB/s}}, \qquad \text{利用率} = \frac{0.787}{20} \approx \mathbf{3.93\%}$$
   超过 $96\%$ 的链路带宽被固定启动开销吞噬，必须通过消息合并（Coalescing）放大单次传输载荷。

2. **三段式通信时间与流水线稳态吞吐**：
   - 总通信时间：
     $$T_{\text{comm}} = \text{Overhead} + \text{Occupancy} + \text{Network Delay} = 0.4 + 1.0 + 1.6 = \mathbf{3.0\,\mu\text{s}}$$
   - 流水线稳态最大发包速率受最慢瓶颈部件占用时间决定：
     $$\text{Rate}_{\max} = \frac{1}{\text{Occupancy}} = \frac{1}{1.0\,\mu\text{s}} = \mathbf{1.0 \times 10^6\text{ msg/s}}$$
   - 虽然 CPU 每 $0.4\,\mu\text{s}$ 可注入一条消息，但每条消息占据瓶颈链路 $1.0\,\mu\text{s}$；持续突发注入很快就会填满有限容量的网络发送缓冲区并触发**背压阻塞（Backpressure Stall）**，将长期平均发包率硬性压制在 $1.0\text{ M msg/s}$。

3. **同步阻塞 vs. 异步重叠的单轮迭代耗时**：
   - **同步阻塞方案**：通信与计算完全串行（$\text{Overlap} = 0$）：
     $$T_{\text{sync}} = T_{\text{comm}} + T_{\text{interior}} + T_{\text{boundary}} = 10 + 12 + 2 = \mathbf{24\,\mu\text{s}}$$
     通信有效代价为 $10\,\mu\text{s}$。
   - **非阻塞异步重叠方案**：CPU 付出 $1.5\,\mu\text{s}$ 发起异步请求（Overhead 无法与自身计算重叠），剩余 $10 - 1.5 = 8.5\,\mu\text{s}$ 的网络占用与飞行时间全部隐藏在 $12\,\mu\text{s}$ 的内部网格计算中（$\text{Overlap} = \min(8.5, 12) = 8.5\,\mu\text{s}$）：
     $$T_{\text{async}} = 1.5 + \max(8.5,\; 12) + 2 = \mathbf{15.5\,\mu\text{s}}$$
     此时通信有效代价从 $10\,\mu\text{s}$ 断崖式降至 $\text{Cost} = 10 - 8.5 = \mathbf{1.5\,\mu\text{s}}$（仅剩不可隐藏的处理器 Overhead），整轮迭代直接提速 $1.55\times$！

</div>
</details>

<details class="problem-details">
<summary>自测题 2：Tiled GEMM 最优分块尺寸、精确访存量与 Roofline 脊点判定</summary>
<div class="details-body" markdown="1">

**题目**：某单核处理器配备 $32\text{ KB}$ L1D 缓存与 $256\text{ KB}$ L2 缓存，单核 FP32 峰值算力为 $128\text{ GFLOP/s}$，单核实测可用 DRAM 带宽为 $16\text{ GB/s}$。现计算两个 $N \times N$（$N = 4096$）单精度 FP32 矩阵乘法 $C = A \times B$。

1. 分别计算面向 L1D 与面向 L2 进行单级缓存分块时，满足工作集约束 $3 B^2 \cdot 4 \le C_{\text{cache}}$ 的最大理论分块边长 $B_{\text{L1}}$ 与 $B_{\text{L2}}$（并给出便于整除的工程安全 2 的幂次取值）。
2. 若仅做单级 L1 分块（取 $B = 32$，忽略 L2 复用），计算总 DRAM 搬运字节数与算术强度 $\text{AI}$，基于 Roofline 模型判断程序处于 **Memory-Bound** 还是 **Compute-Bound**，并估算性能上限。
3. 若改为面向 L2 分块（取 $B = 128$），重新计算算术强度与性能上限，并说明为何实际 BLAS 仍需在 $128 \times 128$ 块内部嵌套 L1/寄存器分块。

---

**解析与推导**：

1. **工作集约束与安全分块尺寸**：
   - **L1D（$32{,}768\text{ B}$）**：
     $$B_{\text{L1}} \le \sqrt{\frac{32768}{12}} \approx 52.26$$
     取安全 2 的幂次 **$B_{\text{L1}} = 32$**（三块合计 $12 \times 32^2 = 12\text{ KB}$，留足余量容忍冲突与预取）。
   - **L2（$262{,}144\text{ B}$）**：
     $$B_{\text{L2}} \le \sqrt{\frac{262144}{12}} \approx 147.80$$
     取安全 2 的幂次 **$B_{\text{L2}} = 128$**（三块合计 $12 \times 128^2 = 192\text{ KB} < 256\text{ KB}$）。

2. **单级 L1 分块（$B = 32$）的 Roofline 评估**：
   - 总计算量：$\text{FLOPs} = 2 \times 4096^3 = 137.44\text{ GFLOPs}$。
   - 总 DRAM 流量：
     $$\text{Bytes} = \frac{8 \times 4096^3}{32} + 8 \times 4096^2 \approx 17.18\text{ GB} + 0.134\text{ GB} = \mathbf{17.31\text{ GB}}$$
   - 算术强度与硬件脊点：
     $$\text{AI}_{B=32} = \frac{137.44}{17.31} \approx \mathbf{7.94\text{ FLOP/B}}, \qquad \text{AI}_{\text{ridge}} = \frac{128\text{ GFLOP/s}}{16\text{ GB/s}} = \mathbf{8.0\text{ FLOP/B}}$$
   - 因 $7.94 < 8.0$，程序紧贴脊点处于**微弱 Memory-Bound**，性能上限为 $7.94 \times 16 \approx \mathbf{127.0\text{ GFLOP/s}}$。

3. **L2 分块（$B = 128$）与多级嵌套的必要性**：
   - 总 DRAM 流量骤降 4 倍至：
     $$\text{Bytes} = \frac{8 \times 4096^3}{128} + 8 \times 4096^2 \approx 4.295 + 0.134 = \mathbf{4.43\text{ GB}}$$
   - 算术强度跃升至 $\text{AI}_{B=128} = \frac{137.44}{4.43} \approx \mathbf{31.03\text{ FLOP/B}} \gg 8.0\text{ FLOP/B}$，彻底进入 **Compute-Bound** 区（DRAM 不再构成瓶颈，上限达 $128\text{ GFLOP/s}$）。
   - **为何必须嵌套 L1/寄存器分块**：$128 \times 128$ 的三个子块占 192 KB，远超 32 KB L1D；若不在 L2 块内再做 L1 与寄存器微内核分块，L2→L1 之间会退化为朴素流式访存（$\text{AI}_{\text{L2}} \approx 0.5\text{ FLOP/B}$），立刻被 L2 带宽卡死！

</div>
</details>

<details class="problem-details">
<summary>自测题 3：同时诊断伪共享（False Sharing）与 2 的幂次冲突缺失（Conflict Miss）</summary>
<div class="details-body" markdown="1">

**题目**：某工程师在多核 CPU（每核私有 32 KB、8 路组相联、64 B 缓存行 L1D）上编写了两阶段并行直方图程序：

```c
// 每个 bin 为 4 字节 int；共 T 个线程（T=8 或 T=16），每线程 1024 个 bin
int local_hist[T][1024];
int global_hist[1024];

// 阶段 1：各线程并行统计各自数据分片
void phase1(int tid, const int* data, int start, int end) {
    for (int i = start; i < end; i++)
        local_hist[tid][data[i] & 1023]++;
}

// 阶段 2：各线程并行按 bin 归约（跨全部 T 行累加）
void phase2(int tid) {
    int bins_per_thread = 1024 / T;
    int b0 = tid * bins_per_thread;
    for (int b = b0; b < b0 + bins_per_thread; b++) {
        int sum = 0;
        for (int t = 0; t < T; t++)
            sum += local_hist[t][b];
        global_hist[b] = sum;
    }
}
```

1. 阶段 1 在原布局 `local_hist[T][1024]` 下是否存在伪共享？若改为 `local_hist[1024][T]` 并执行 `local_hist[b][tid]++`，会发生什么？
2. 核算每行字节跨度，分析当 $T = 16$ 时阶段 2 的内层循环在 L1D 中会触发何种灾难性缓存缺失。
3. 给出仅改动数组声明即可同时根除两种隐患的优雅方案，并用同余关系严格验证。

---

**解析与推导**：

1. **伪共享诊断**：
   - 在原布局 `local_hist[T][1024]` 下，每行占 $1024 \times 4 = 4096\text{ B} = 64$ 条完整缓存行。只要数组首地址 64 B 对齐，不同线程 `tid` 的写区域完全隔离在不同缓存行中，**阶段 1 零伪共享**。
   - **若转置为 `local_hist[1024][T]`**，同一 bin 的 $T$ 个线程计数器紧挨着排列（$T=8$ 时仅 32 B、$T=16$ 时恰好 64 B），全部落入**同一条 64 B 缓存行**！一旦多个线程统计到相同或相邻 bin，立即引爆全核 `BusRdX` 失效乒乓风暴。

2. **$T = 16$ 时阶段 2 的 2 的幂次冲突缺失抖动**：
   - L1D 组数 $S = \frac{32768}{8 \times 64} = 64$，临界同余周期 $P_{\text{critical}} = \frac{32\text{ KB}}{8} = 4096\text{ B}$。
   - `local_hist[16][1024]` 的行步长**正好等于 $4096\text{ B}$**！因此在阶段 2 内层循环 `for (int t = 0; t < 16; t++)` 访问 `local_hist[t][b]` 时，全部 16 条缓存行拥有**完全相同的 Set Index**，疯狂挤撞同一个仅 8 路的缓存组！
   - 第 9–16 行会把刚加载的第 1–8 行无情逐出，而这些被逐出的缓存行里其余 15 个相邻 bin（`b+1 .. b+15`）尚未被外层循环消费！结果每次 `b` 递增都会触发 **100% 冲突缺失抖动（Thrashing）**，将阶段 2 的缓存流量凭空放大 **$16\times$**！

3. **奇步长对齐填充修复**：
   ```c
   // 每行 1024 + 16 = 1040 个 int = 4160 Bytes = 65 条缓存行
   alignas(64) int local_hist[T][1024 + 16];
   ```
   - **零伪共享校验**：行宽 $4160\text{ B}$ 是 $64\text{ B}$ 的精确整数倍，且首地址 64 B 对齐，不同线程严格独享独立缓存行集合。
   - **零冲突缺失校验**：$4160 / 64 = 65 \equiv 1 \pmod{64}$，因此 `local_hist[t][b]` 随 `t` 递增依次映射到 16 个互不冲突的相邻缓存组 `Set (k + t) mod 64`，同一条缓存行内的 16 个连续 bin 在外层循环推进时全部 L1 命中，流量瞬间回落 $16\times$。

</div>
</details>

<details class="problem-details">
<summary>自测题 4：2D Stencil 固有通信 vs. 人为通信核算与 4D Block-Major 边界陷阱</summary>
<div class="details-body" markdown="1">

**题目**：在 $P = 16$ 个核心上采用 $4 \times 4$ 的 2D 分块分配求解 $N \times N$（$N = 1024$）FP32 五点模板网格（每元素 4 B，缓存行 $L = 64\text{ B}$ 含 16 个 `float`）。考察位于网格中央、同时拥有上下左右 4 个邻居的内部核心：

1. 该核心负责的子块尺寸与单轮**固有通信字节数**各是多少？
2. 若全网格按 **2D 行主序**存储，计算该核心读取四条幽灵边界时因缓存行粒度引发的**实际总传输字节数**、**人为通信字节数**与**流量放大倍数**。
3. 若改为 Slide 49 的 **4D 分块主序布局** `A[4][4][256][256]`，读取左、右两条幽灵列的缓存行传输字节数会下降吗？如果不会，4D 分块布局究竟消除了哪两类人为通信？若想进一步消除左右幽灵列的 $16\times$ 读放大，工程上应如何处理？

---

**解析与推导**：

1. **子块尺寸与固有通信量**：
   - 子块边长 $B = 1024 / 4 = 256$，单核计算 $256 \times 256 = 65{,}536$ 个元素。
   - 四条幽灵边各需 256 个 `float`，共 1024 个元素：
     $$\text{Inherent Bytes} = 1024 \times 4 = \mathbf{4{,}096\text{ Bytes} = 4\text{ KB}}$$

2. **2D 行主序下的实际传输量与放大倍数**：
   - **上下两条幽灵行**：每条 256 个连续 `float` 占满 $256 / 16 = 16$ 条缓存行，利用率 $100\%$，合计 $2 \times 16 \times 64 = 2{,}048\text{ B}$。
   - **左右两条幽灵列**：每条 256 个元素在内存中步长为 $1024 \times 4 = 4096\text{ B}$，每个元素落在独立缓存行（每读 4 B 搬运 64 B，$16\times$ 放大），合计 $2 \times 256 \times 64 = 32{,}768\text{ B}$。
   - **汇总**：
     $$\text{Total} = 2{,}048 + 32{,}768 = \mathbf{34{,}816\text{ B}\;(34\text{ KB})}, \qquad \text{Artifactual} = \mathbf{30\text{ KB}}, \qquad \text{放大倍数} = \frac{34}{4} = \mathbf{8.5\times}$$
     仅左右两列的人为浪费就占了全部通信流量的 $88.2\%$！

3. **4D 分块布局的精准辨析与工程进阶解法**：
   - **左右列读放大不会直接消失**：在 `A[4][4][256][256]` 中，子块内部仍按行主序排布（每行宽 $256 \times 4 = 1024\text{ B} = 16$ 条缓存行），因此读取邻居子块的左/右列时，相邻列元素仍相距 1024 B，依然每次拉取整条 64 B 缓存行（总流量仍为 34 KB）。
   - **4D 布局真正消除的两大灾难**：
     1. **彻底根除边界伪共享**：在 2D 行主序下，若子块宽度不是缓存行整数倍（或地址未对齐），左右边界的缓存行横跨两个核心的写区域；4D 布局保证每个核心拥有的子块独占整批独立缓存行，核心更新自己内部（含边界）元素时绝不触发跨核伪共享写失效。
     2. **极大改善块内预取与冲突特征**：单块行步长从 $4096\text{ B}$（恰好撞上 32 KB/8-way L1D 的 $P_{\text{critical}}$！）缩至 $1024\text{ B}$，并且整块物理地址连续紧凑，TLB 页表缺失大幅降低。
   - **进一步消除左右列 $16\times$ 读放大的工程解法**：在共享内存或分布式消息传递中引入**显式打包幽灵缓冲区（Ghost Halo Packing）**——由各核心在每轮计算结束、数据仍热驻 L1 缓存时，把本块最左/最右列顺手拷入各自独立的连续一维数组 `left_halo[256]` / `right_halo[256]`，供邻居以 $100\%$ 空间利用率连续读取，将左右列通信从 32 KB 压回理论极小值 2 KB！

</div>
</details>

<details class="problem-details">
<summary>自测题 5：GPU 粒子网格构建（方案 4 vs. 方案 5）的显存带宽与空单元格边界剖析</summary>
<div class="details-body" markdown="1">

**题目**：回到 Slides 55–61 的 GPU 粒子空间哈希网格构建问题，设粒子总数 $M = 10^6$，粒子坐标与网格索引均为 32 位整型/浮点型（4 B）。对比**方案 4（$N = 64$ 个 Thread Block 各自在局部构建网格再归并）**与**方案 5（全局 Radix Sort + 并行边界扫描）**：

1. 当网格单元格数从 $G = 16$ 暴增至 $G = 262{,}144$（$512 \times 512$ 精细网格，大规模 N-body 仿真常态）时，为何方案 4 会瞬间崩溃，而方案 5 依然从容扩展？
2. 考察 Slide 61 方案 5 的 Step 3 边界扫描代码。若输入 6 个粒子排序后的 `grid_index` 恰好为 `[4, 4, 6, 6, 6, 9]`，写出执行完毕后 `cell_starts[0..10]` 与 `cell_ends[0..10]` 的准确值（假设事先已统一初始化为 `0`），并验证对**空单元格**（`c = 5`）执行循环 `for (int i = cell_starts[c]; i < cell_ends[c]; i++)` 时为何绝对安全；如果不做预先初始化又会发生什么？
3. 假设某 32-bit 键值的并行 Radix Sort 每处理 4 bit 需对键值对（每粒子 8 B）完成 1 趟全局显存读 + 1 趟全局显存写。若网格数 $G = 2^{16} = 65{,}536$（键值仅需 16 bit），估算仅排序阶段消耗的全局显存总读写流量是多少 MB。

---

**解析与推导**：

1. **网格规模扩张下的架构分水岭**：
   - **方案 4 的局部内存爆炸**：每个 Thread Block 必须维护一套独立的 $G$ 单元格直方图/链表头尾数组。当 $G = 16$ 时，每 Block 仅需 $16 \times 4 = 64\text{ B}$，轻松塞进每个 SM 仅 48–100 KB 的片上 Shared Memory。一旦 $G = 262{,}144$，单份局部表就需要 $1\text{ MB}$，远超片上 Shared Memory 容量被迫溢回全局显存，且 $64$ 个 Block 的总局部表与归并流量膨胀至数百 MB，失去低延迟局部同步优势。
   - **方案 5 的粒度无关性**：方案 5 的主数组 `grid_index[M]` 与 `particle_index[M]` 大小只取决于粒子数 $M$，与总单元格数 $G$ 几乎无关！即使存在百万个空单元格，排序只处理 $M$ 个有效粒子，Step 3 也仅对非空边界执行 $O(1)$ 次写入，完美支持高分辨率稀疏网格。

2. **边界扫描轨迹与空单元格安全性验证**：
   - 预置 `cell_starts[0..10] = 0`、`cell_ends[0..10] = 0` 后，Step 3 仅修改出现过的单元格：
     - `cell_starts[4] = 0, cell_ends[4] = 2`（包含下标 `0, 1` → 粒子 `{3, 5}`）
     - `cell_starts[6] = 2, cell_ends[6] = 5`（包含下标 `2, 3, 4` → 粒子 `{1, 2, 4}`）
     - `cell_starts[9] = 5, cell_ends[9] = 6`（包含下标 `5` → 粒子 `{0}`）
     - 其余空单元格（如 `c = 0,1,2,3,5,7,8,10`）保持 `cell_starts[c] = 0, cell_ends[c] = 0`。
   - 对空单元格 `c = 5` 执行 `for (int i = 0; i < 0; i++)`，循环体精确执行 **0 次**，安全无误；若未初始化（或保留上一时间步旧值），`cell_starts[5]` 与 `cell_ends[5]` 将残留过期区间或随机垃圾值，导致邻域力计算把无关粒子甚至越界内存卷入计算！

3. **16-bit 基数排序全局显存流量估算**：
   - 16 bit 键值按 4 bit/趟拆分，恰好需要 $16 / 4 = 4$ 趟基数排序（比完整 32 bit 的 8 趟省一半带宽！）。
   - 每粒子键值对占 $4 + 4 = 8\text{ B}$，$10^6$ 粒子单遍数据量约 $8\text{ MB}$；每趟需 1 读 + 1 写共 $16\text{ MB}$（忽略体积远小于 1 MB 的直方图前缀和元数据）。
   - 4 趟总显存搬运量约为 $4 \times 16 = \mathbf{64\text{ MB}}$——在现代 1–3 TB/s 带宽的 GPU 上，仅耗时数十微秒即可零锁完成百万粒子的空间网格构建！

</div>
</details>

---

**延伸阅读与后续衔接**：掌握了本讲的通信代价模型、4C 缺失与争用消解法则后，下一讲 [Lecture 09：并行性能量化分析](../09_p_analysis/) 将把这些优化手段上升为严格的可扩展性数学模型（强/弱扩展与 Roofline 系统剖析）；而 [Lecture 10：监听缓存一致性协议](../10_cachecoherence/) 与 [Lecture 16：硬件同步原语与锁实现](../16_synchronization/) 将从硬件电路层彻底揭开伪共享 `BusRdX` 失效风暴与高争用锁队列的底层真相。
