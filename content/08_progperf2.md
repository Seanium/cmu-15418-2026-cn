本讲对应 **CMU 15-418 / 15-618（Fall 2026）** 课件 `08_progperf2.pdf`（原课件封面标注为 Lecture 7：*Performance Optimization Part II: Locality, Communication, and Contention*，共 63 页）。继上一讲探讨任务分配（静态与动态调度、负载均衡与调度开销的权衡，以及“先简单实现、再剖析调优”的工程原则）之后，本讲将聚焦并行程序性能优化的另一核心维度：**最小化通信代价（Communication Cost）、挖掘数据局部性（Locality）以及消除资源争用（Contention）**。

---

## 一、显式通信回顾：消息传递网格求解器（Slides 1–9）

为了清晰剖析并行程序中的通信行为，我们首先回顾**消息传递模型（Message Passing Model）**下的 2D 网格求解器（Grid Solver），因为该模型会将所有跨线程通信以 `send` / `recv` 调用的形式显式暴露出来。

### 1.1 私有地址空间与幽灵单元（Ghost Cells）

在消息传递编程模型中，每个线程运行在各自独立的地址空间中。假设有 4 个线程协作计算一个 $N \times N$ 网格，网格数据被划分为 4 块独立分配的内存区域（即 4 个每线程私有的局部数组 `local_data`）。

由于网格模板更新（Stencil Update）需要读取上下左右相邻格点的值，跨越线程分区的边界元素必须在本地地址空间中进行**数据复制（Data Replication）**，程序才能正确执行：

- **幽灵单元（Ghost Cells）**：从远程线程地址空间复制而来的边界网格单元。通常称幽灵单元中的数据“归属于（owned by）”其他线程。
- 例如在红黑（Red-Black）网格求解中，当所有红色单元更新完成后，Thread 1 与 Thread 3 分别向 Thread 2 发送相邻边界行；Thread 2 接收到这两行最新的红格数据后，才能在下一阶段正确更新其本地的黑色单元。

Thread 2 的局部内存分配与接收幽灵行逻辑如下（Slide 5）：

```c
float* local_data = allocate(N+2, rows_per_thread+2);
int tid = get_thread_id();
int bytes = sizeof(float) * (N+2);
// receive ghost row cells (white dots)
recv(&local_data[0,0], bytes, tid-1);
recv(&local_data[rows_per_thread+1,0], bytes, tid+1);
// Thread 2 now has data necessary to perform
// future computation
```

### 1.2 消息传递网格求解器完整伪代码（Slide 6）

下面给出完整的消息传递网格求解器伪代码（源自 Culler, Singh, and Gupta）。其整体结构与共享地址空间版本相似，但所有数据交换与全局规约都显式体现在消息收发中：

```c
int N;
int tid = get_thread_id();
int rows_per_thread = N / get_num_threads();
float* localA = allocate(rows_per_thread+2, N+2);
// assume localA is initialized with starting values
// assume MSG_ID_ROW, MSG_ID_DONE, MSG_ID_DIFF are constants used as msg ids
//////////////////////////////////////
void solve() {
    bool done = false;
    while (!done) {
        float my_diff = 0.0f;
        if (tid != 0)
            send(&localA[1,0], sizeof(float)*(N+2), tid-1, MSG_ID_ROW);
        if (tid != get_num_threads()-1)
            send(&localA[rows_per_thread,0], sizeof(float)*(N+2), tid+1, MSG_ID_ROW);
        if (tid != 0)
            recv(&localA[0,0], sizeof(float)*(N+2), tid-1, MSG_ID_ROW);
        if (tid != get_num_threads()-1)
            recv(&localA[rows_per_thread+1,0], sizeof(float)*(N+2), tid+1, MSG_ID_ROW);

        for (int i=1; i<rows_per_thread+1; i++) {
            for (int j=1; j<n+1; j++) {
                float prev = localA[i,j];
                localA[i,j] = 0.2 * (localA[i-1,j] + localA[i,j] + localA[i+1,j] +
                                     localA[i,j-1] + localA[i,j+1]);
                my_diff += fabs(localA[i,j] - prev);
            }
        }

        if (tid != 0) {
            send(&mydiff, sizeof(float), 0, MSG_ID_DIFF);
            recv(&done, sizeof(bool), 0, MSG_ID_DONE);
        } else {
            float remote_diff;
            for (int i=1; i<get_num_threads()-1; i++) {
                recv(&remote_diff, sizeof(float), i, MSG_ID_DIFF);
                my_diff += remote_diff;
            }
            if (my_diff/(N*N) < TOLERANCE)
                done = true;
            for (int i=1; i<get_num_threads()-1; i++)
                send(&done, sizeof(bool), i, MSD_ID_DONE);
        }
    }
}
```

> **代码流程说明**（注：原课件伪代码中保留了 `n+1`、`mydiff`、`MSD_ID_DONE` 及规约循环上界等手写简记形式）：
> 1. **边界交换**：向相邻线程发送本地首行/末行，并接收对方的边界行存入本地幽灵行。
> 2. **本地计算**：与共享地址空间版求解器完全一致，在本地数组上执行五点模板迭代并累加误差 `my_diff`。
> 3. **收敛规约**：所有非零线程将 `my_diff` 发给 Thread 0；Thread 0 汇总全局误差、判定是否满足 `< TOLERANCE`，再将布尔标志 `done` 广播回其余线程。

### 1.3 同步（阻塞）收发语义与死锁消除（Slides 7–8）

在**同步阻塞式（Synchronous / Blocking）**消息传递语义下：

- `send(foo)`：发送方将缓冲区 `foo` 中的数据拷入网络缓冲区并发出消息，直到**收到接收方已将数据完整放入其地址空间的确认（ACK）**后，`send()` 才会返回。
- `recv(bar)`：接收方收到消息后将数据拷入地址空间的缓冲区 `bar`，并向发送方回发确认（ACK），随后 `recv()` 返回。

```text
Sender:   Call SEND(foo) ─▶ 拷贝 foo 至网络缓冲区 ─▶ 发送消息 ─────────────────▶ 收到 ACK ─▶ SEND() 返回
                                                      │                             ▲
Receiver:                        Call RECV(bar) ─────▶ 接收消息 ─▶ 拷贝数据至 bar ─▶ 发送 ACK ─▶ RECV() 返回
```

在上述阻塞语义下，Slide 6 的代码会发生**死锁（Deadlock）**：所有线程先齐刷刷调用 `send()`，都在等待邻居调用 `recv()` 返回 ACK，导致没有任何线程能推进到 `recv()` 语句。

修复方案是采用**奇偶错峰配对（Even-Odd Staggering）**：偶数号线程先发后收，奇数号线程先收后发（Slide 8）：

```c
int N;
int tid = get_thread_id();
int rows_per_thread = N / get_num_threads();
float* localA = allocate(rows_per_thread+2, N+2);
// assume localA is initialized with starting values
// assume MSG_ID_ROW, MSG_ID_DONE, MSG_ID_DIFF are constants used as msg ids
//////////////////////////////////////
void solve() {
    bool done = false;
    while (!done) {
        float my_diff = 0.0f;
        if (tid % 2 == 0) {
            sendDown(); recvDown();
            sendUp();   recvUp();
        } else {
            recvUp();   sendUp();
            recvDown(); sendDown();
        }
        ...
    }
}
```

在时间轴上，所有相邻线程对（如 `T0↔T1`、`T2↔T3`、`T4↔T5`）首先完成第一轮无环配对收发，再依次完成跨奇偶边界（如 `T1↔T2`、`T3↔T4`）的配对收发，彻底消除了循环等待死锁。

### 1.4 非阻塞（异步）收发与计算-通信重叠（Slide 9）

为了避免处理器在等待网络传输期间空转，消息传递库通常提供**非阻塞异步（Non-blocking Asynchronous）**接口：

- `h1 = send(foo)`：立即返回句柄 `h1`。由于底层消息库会与应用程序线程**并发地**把 `foo` 拷入网络缓冲区并发送，在调用 `checksend(h1)` 确认发送完成前，应用线程**不得修改**缓冲区 `foo`；但线程可以在此期间执行其他无关计算。
- `h2 = recv(bar)`：立即登记接收意图并返回句柄 `h2`。应用线程可以继续执行其他工作，在需要读取 `bar` 之前调用 `checkrecv(h2)` 确认数据已由消息库拷贝到位。

```text
Sender:   h1 = SEND(foo) ─▶ [应用继续做其他计算 ‖ 后台拷贝 foo 并发送消息] ─▶ CHECKSEND(h1) (此后可安全修改 foo)
                                                            │
Receiver: h2 = RECV(bar) ─▶ [应用继续做其他计算 ‖ 后台接收并拷贝至 bar   ] ─▶ CHECKRECV(h2) (此后可安全读取 bar)
```

---

## 二、延迟、带宽与流水线通信模型（Slides 10–28）

### 2.1 延迟（Latency）与吞吐量/带宽（Throughput / Bandwidth）回顾（Slides 10–17）

课件以“从旧金山驾车前往匹兹堡（距离约 $4{,}000\text{ km}$）”的经典直观示例来区分**延迟**与**吞吐量**：

- 若单车时速为 $100\text{ km/hr}$，单人从旧金山抵达匹兹堡的**延迟（Latency）**为 $40\text{ 小时}$。
- 若公路上每隔 $1\text{ km}$ 有一辆车连续行驶，则每 $\frac{1}{100}\text{ 小时}$ 就有一辆车抵达匹兹堡，**吞吐量（Throughput）**为 $100\text{ 人/小时}$。

提升吞吐量有两条基本路径（Slide 15）：
1. **方法一：提升单路速度（降低单次操作延迟）**——将车速提升至 $150\text{ km/hr}$（保持车距 $1\text{ km}$），吞吐量升至 $150\text{ 人/小时}$。
2. **方法二：增加并行通道（空间并行）**——保持车速 $100\text{ km/hr}$，将公路扩建为 3 条车道，吞吐量直接翻三倍至 $300\text{ 人/小时}$。

![Slide 15：提升吞吐量的两种路径对比。上方方法一通过提高单车行驶速度（150 km/hr）将吞吐量提升至 150 人/小时；下方方法二保持车速 100 km/hr 不变，通过扩建至 3 条并行车道将吞吐量提升至 300 人/小时。](/assets/images/08_progperf2_s15.png)

将上述概念严格映射回计算机系统与网络领域（Slide 16）：

| 性能指标 | 定义 | 计算机系统典型实例 |
| :--- | :--- | :--- |
| **延迟（Latency）** | 完成**单个**操作所需的全部时间 | 一次缓存未命中（Cache Miss）访存耗时 $200\text{ cycles}$；一个网络包从本机发往 Google 耗时 $20\text{ ms}$；在 Piazza 上提问后 $10\text{ 分钟}$ 得到回复 |
| **带宽 / 吞吐量（Bandwidth / Throughput）** | 单位时间内能够完成的**操作速率** | 内存子系统向处理器供数速率为 $25\text{ GB/s}$；通信链路每秒可发送 $1{,}000\text{ 万}$ 条消息；助教每天在 Piazza 上回答 $50$ 个问题 |

**非流水线瓶颈（Slide 17）**：如果系统规定同一时刻公路上**只能有一辆车**（必须等前一辆车到达匹兹堡后，下一辆车才能从旧金山出发），那么吞吐量会急剧退化为延迟的倒数：
$$\text{Throughput} = \frac{1}{\text{Latency}} = \frac{1}{40}\text{ 人/小时}$$

### 2.2 流水线化（Pipelining）（Slides 18–23）

**流水线（Pipelining）**是将单个长操作拆分为多个串行子阶段，使不同任务重叠占用不同硬件部件，从而**在不成倍复制执行资源的前提下大幅提升吞吐量**：

- **洗衣流程示例（Slides 19–21）**：单批衣物需经过洗衣（45 分钟）、烘干（60 分钟）、叠衣（15 分钟），单批总延迟为 $2\text{ 小时}$。若通过复制硬件（两台洗衣机 + 两台烘干机）来提升吞吐，资源开销翻倍（2× 资源换取 $1\text{ 批/小时}$）；而采用流水线重叠执行，仅需**单台洗衣机 + 单台烘干机**即可达到 $1\text{ 批/小时}$ 的稳态吞吐量（单批延迟仍为 $2\text{ 小时}$）。
- **四级指令流水线（Slide 22）**：将每条指令拆分为取指（`IF`）、译码与读寄存器（`D`）、执行（`EX`）、写回（`WB`）四个子阶段。单条指令延迟为 $4\text{ cycles}$，但稳态吞吐量可达 $1\text{ instruction/cycle}$（注：相邻指令存在数据依赖时必须处理冒险以保证正确性）。将指令拆分为更短、更简单的步骤还能大幅提高主频（例如 Intel Core i7 的可变深度流水线约为 15–20 级）。
- **细化流水线级数的等效效应（Slide 23）**：回到高速公路类比，将行驶任务划分为更小的子区间——车速仍为 $100\text{ km/hr}$，但将车间距离从 $1\text{ km}$ 压缩至 $500\text{ m}$，吞吐量便从 $100\text{ 人/小时}$ 翻倍至 $200\text{ 人/小时}$，其吞吐效果等同于保持 $1\text{ km}$ 车距但将车速提高一倍至 $200\text{ km/hr}$。

![Slide 23：流水线粒度细化与吞吐量提升的直观类比。上方将任务划分为每段 1 km，车速 100 km/hr 时吞吐量为 100 人/小时；下方将子阶段细化为每段 500 m，车速不变但并发在途车辆翻倍，吞吐量达到 200 人/小时（等效于 1 km 间距下车速翻倍）。](/assets/images/08_progperf2_s23.png)

### 2.3 通信时间与通信代价的分析模型（Slides 24–27）

#### （1）简单非流水线通信模型（Slide 24）

设发送一条大小为 $n$ 字节的消息，链路的启动延迟（Start-up Latency，即首个比特到达目的地所需时间）为 $T_0$，链路传输带宽为 $B$，则总传输延迟为：
$$T(n) = T_0 + \frac{n}{B}$$

如果处理器必须等上一条消息完全发送完毕后才能发出下一条消息，则该链路的**有效带宽（Effective Bandwidth）**为：
$$B_{\text{eff}}(n) = \frac{n}{T(n)} = \frac{n}{T_0 + n/B}$$

由此可见，有效带宽强依赖于单次传输的数据量 $n$：**大消息能够摊销（Amortize）固定的启动延迟 $T_0$**，使 $B_{\text{eff}}$ 趋近于峰值带宽 $B$；而频繁发送小消息会导致绝大部分时间浪费在 $T_0$ 上。

#### （2）通用三段式通信模型与流水线通信（Slides 25–26）

在更真实的系统（如包含多跳异构带宽链路的网络，源自 Culler, Singh, and Gupta）中，发送一条 $n$-bit 消息的完整时间可分解为三个部分：

$$\text{Total Communication Time} = \text{Overhead} + \text{Occupancy} + \text{Network Delay}$$

1. **开销（Overhead）**：处理器自身参与通信所消耗的时间（如调用发送/接收 API、将消息拷贝进/出网络缓冲区）。
2. **占用时间（Occupancy）**：数据通过系统中**最慢瓶颈部件**所占用的时间（例如通过慢速链路 Link 1 耗时 $n / B_{\text{small}}$）。
3. **网络延迟（Network Delay）**：其余所有传输时间（包括传播启动延迟 $T_0$ 以及通过其余较快链路的时间）。

当通信采用**流水线化（Pipelined Communication）**连续发送多条消息时（Slide 26）：

- **稳态通信速率完全由瓶颈部件的占用时间决定**：$\text{Message Rate} = \frac{1}{\text{Occupancy}}$。
- 当发送端突发（Burst）发送消息的速率高于 $1/\text{Occupancy}$ 时，来不及发出的消息会暂存在网络缓冲区中（假设缓冲区最多容纳 2 条消息）；一旦缓冲区满，背压机制将**阻塞（Block）**发送端，直至瓶颈链路腾出空位。

#### （3）“代价（Cost）”与重叠隐藏（Overlap）（Slide 27）

在性能优化语境下，**代价（Cost）**特指操作对程序最终执行时间（或能耗等目标指标）产生的**实际净影响**。例如，“内存带宽受限的 `saxpy` 导致 ALU 利用率极低”本质上是在支付等待内存数据的代价。

因此，真正拖慢程序运行的**总通信代价**应当扣除能够与其他工作并行重叠的部分：
$$\text{Total Communication Cost} = \text{Communication Time} - \text{Overlap}$$

其中 **Overlap（重叠部分）** 既可以是通信与**计算**的重叠（例如使用异步 `send`/`recv`），也可以是**多条通信彼此之间**的重叠（例如流水线发送）。

### 2.4 将并行系统视为扩展的存储层次结构（Slide 28）

本课程要求以极为广义的视角来理解“**通信**”：处理器与本地缓存之间、处理器与本地主存之间、处理器与其他核心私有缓存之间、乃至处理器与集群远程节点内存之间的数据移动，本质上都是通信。从单个处理器的视角出发，整个并行系统构成一个**扩展存储层次结构（Extended Memory Hierarchy）**：

```text
自顶向下：延迟越来越高 ↑ ｜ 带宽越来越低 ↓ ｜ 容量越来越大 ↑
────────────────────────────────────────────────────────
  Processor Registers (寄存器)
     ▼
  Local L1 Cache (本地一级缓存)
     ▼
  Local L2 Cache (本地二级缓存)
     ▼
  L2 Cache of Another Core (其他核的二级缓存) / Shared L3 Cache (共享三级缓存)
     ▼
  Local Memory (本地主存 DRAM)
     ▼
  Remote Memory — 1 Network Hop (单跳远程节点内存)
     ▼
  Remote Memory — N Network Hops (多跳远程节点内存)
```

任何无法在当前本地层级命中的访存请求，都会触发与下一层级的“通信”。因此，**局部性管理（Managing Locality）在存储层次的每一个层级上都至关重要**。

---

## 三、固有通信、人为通信与缓存缺失 4C 模型（Slides 29–38）

从成因来看，并行程序中的一切通信都可以严格划分为两类：**固有通信（Inherent Communication）**与**人为通信（Artifactual Communication）**。

### 3.1 固有通信与算术强度（Slides 30–33）

**固有通信（Inherent Communication）**是指在给定并行算法与任务分配方案下，为了保证算法正确性而**从根本上必须发生**的数据交换（假设拥有无限大容量的缓存、最小粒度的精确传输等理想硬件条件）。例如，在消息传递网格求解器中，向邻居交换幽灵行就是固有通信。

为量化通信相对计算的比重，我们定义**通信计算比（Communication-to-Computation Ratio）**：
$$\text{Communication-to-Computation Ratio} = \frac{\text{通信量（例如字节数 Bytes）}}{\text{计算量（例如指令数或浮点操作数）}}$$

若分母替换为计算耗时，该比值直接给出了代码所需的**平均带宽需求**。将通信计算比取倒数，即得到更直观且越大越好的**算术强度（Arithmetic Intensity, AI）**：
$$\text{Arithmetic Intensity} = \frac{1}{\text{Communication-to-Computation Ratio}} = \frac{\text{计算量}}{\text{通信量}}$$

由于现代并行处理器的计算吞吐与访存带宽之比极高（回想第 2 讲中的逐元素向量乘法），程序必须具备**高算术强度（低通信计算比）**才能充分喂饱算力单元。

#### 通过优化任务分配降低固有通信（Slides 32–33）

以 $P$ 个处理器求解 $N \times N$ 网格的五点模板问题为例，不同的任务分配方式会带来截然不同的固有通信缩放规律：

| 分配策略 | 每处理器计算元素数 | 每处理器通信元素数（幽灵边界） | 算术强度（$\text{计算}/\text{通信}$） | 扩展性特征 |
| :--- | :---: | :---: | :---: | :--- |
| **1D 交错分配（1D Interleaved）** | $\approx \dfrac{N^2}{P}$ | $\approx 2 \cdot \dfrac{N^2}{P}$ | $= \dfrac{1}{2}$ | 常数级极低算术强度；每行上下邻居均归属其他处理器 |
| **1D 分块分配（1D Blocked）** | $\approx \dfrac{N^2}{P}$ | $\approx 2N$ | $\propto \dfrac{N}{P}$ | 通信量与网格边长 $N$ 成正比，但算术强度随 $P$ 线性下降 |
| **2D 分块分配（2D Blocked）** | $\approx \dfrac{N^2}{P}$ | $\approx 4 \cdot \dfrac{N}{\sqrt{P}}$ | $\propto \dfrac{N}{\sqrt{P}}$ | **渐近最优的二维局部性**：单核通信量随 $P$ 亚线性缩放（$\propto 1/\sqrt{P}$），总通信量 $\propto N\sqrt{P}$ 优于 1D 的 $NP$ |

### 3.2 人为通信及其典型来源（Slides 34–35）

**人为通信（Artifactual Communication）**是指除固有通信之外的**所有其他通信**，它完全源于实际机器体系结构的工程实现细节：

1. **最小传输粒度限制（Minimum Transfer Granularity）**：程序可能只需要读取单个 4 字节 `float`，但硬件必须以整条 64 字节缓存行（Cache Line）为单位从主存搬运——造成高达 **16× 的冗余通信**。
2. **硬件运行规则导致的额外流量（System Rules of Operation）**：例如写分配（Write-Allocate）缓存策略下，程序即使连续写入覆盖整整 16 个 4 字节 `float`（正好一整条 64 字节缓存行），硬件仍可能先将该缓存行从主存读入缓存，修改后再写回主存，产生 **2× 带宽开销**。
3. **分布式内存数据放置不当（Poor Data Placement）**：数据未存放在访问最频繁的处理器本地节点内存（NUMA 远端访问）。
4. **有限的缓存复制容量（Finite Replication Capacity）**：缓存容量不足以在两次访问之间留存同一份数据，导致相同数据被反复驱逐并重新从下级存储拉取。

### 3.3 缓存缺失的 4C 分类与工作集视角（Slides 36–38）

在串行计算机系统（CMU 15-213）经典的 **3C 模型**基础上，并行体系结构新增了第四个 C——**通信缺失（Communication Miss）**，构成 **4C 模型**：

| 缺失类型 | 英文名称 | 产生原因与缓解手段 |
| :--- | :--- | :--- |
| **冷缺失 / 强制缺失** | **Cold Miss** | 首次访问某数据时必然触发，在串行程序中不可避免。 |
| **容量缺失** | **Capacity Miss** | 程序活跃工作集（Working Set）大于缓存容量；可通过增大缓存容量或缩小算法工作集（如分块）来缓解。 |
| **冲突缺失** | **Conflict Miss** | 由缓存映射与替换策略（如有限组相联度）引发；可通过提高相联度或调整应用访存步长/布局（如数组填充）来缓解。 |
| **通信缺失（新增）** | **Communication Miss** | 并行系统中由**固有通信**或**人为通信**（如缓存一致性失效、跨核数据迁移）引发的缺失。 |

从**工作集视角（Working Set Perspective，Slides 37–38）**观察任意存储层级的数据流量随缓存容量变化的曲线：

- 曲线底部的水平基线由 **冷缺失（Cold Misses） + 固有通信（Inherent Communication）** 决定，无论缓存多大都无法消除。
- 随着缓存容量增大，当容量分别跨越程序的**第一工作集（First Working Set）**与**第二工作集（Second Working Set）**拐点时，由容量不足与冲突引发的数据流量（Cache Capacity-Generated Traffic）会出现断崖式下跌。
- 这条阶梯状拐点曲线与 CMU 15-213 中的经典“存储山（Memory Mountain）”/工作集容量曲线如出一辙，直接回答了体系结构设计师的关键问题：“**针对目标工作负载，各级缓存应当配置多大容量才最具性价比？**”

---

## 四、降低通信开销的核心优化技术（Slides 39–49）

### 4.1 通过改变遍历顺序提升时间局部性：缓存分块（Cache Blocking / Loop Tiling）（Slides 40–43）

考虑一个在**行主序（Row-Major）**布局的 $N \times N$ 网格上执行的五点模板求解器。假设每条缓存行容纳 **4 个网格元素**，缓存总容量为 **24 个网格元素（即 6 条缓存行）**。

1. **常规行主序遍历的问题（Slides 40–42）**：
   - 更新第 1 行的红色内部元素时，必须加载第 0 行、第 1 行与第 2 行的对应缓存行。
   - 当扫完第 1 行末尾时，缓存中仅能留存该行右侧末尾的 6 条缓存行（如图中蓝色阴影所示），而行首左侧曾经加载过的元素如 $(0,2)$ 和 $(1,1)$ 已被全部逐出缓存！
   - 当循环折返开始处理第 2 行时，不得不重新从主存加载第 1 行与第 2 行行首的数据——这是典型的**容量缺失（Capacity Miss）**，根源在于**对同一数据的两次访问时间间隔过长**。
   - 在此遍历顺序下，**每更新 4 个元素就需要从主存加载 3 条缓存行**。

![Slide 41：2D 网格求解器行主序遍历的缓存驻留状态图。网格按行主序存储，缓存行宽 4 个元素，缓存总容量 24 个元素（6 条缓存行）。处理完第一行全部红色节点后，蓝色区域显示缓存中仅保留了最右侧的 6 条缓存行，左侧较早访问的数据已被驱逐。](/assets/images/08_progperf2_s41.png)

2. **分块遍历顺序（Blocked Iteration Order / Loop Tiling，Slide 43）**：
   - 借鉴 15-213 Cache Lab 的思想，将遍历顺序改为按窄列条带/子块推进：在缓存行被逐出之前，趁热打铁继续向下更新下一行对应的元素。
   - 借助这种时间局部性复用，加载同样的缓存行可以支撑更多行的更新，上述示例中访存开销立即减半至**每更新 8 个元素仅加载 3 条缓存行**（缓存命中率大幅提升）。

### 4.2 通过循环融合（Loop Fusion）提升时间局部性（Slide 44）

当多个逐元素数组算子串联执行时，将它们**融合（Fuse）**进同一个循环可以消除中间数组的读写流量，直接提升算术强度。考虑计算 $E = D + (A + B) \times C$：

**版本 A：模块化分步调用（如 Python 的 `numarray` / NumPy 风格）**

```c
void add(int n, float* A, float* B, float* C) {
    for (int i=0; i<n; i++)
        C[i] = A[i] + B[i];
}

void mul(int n, float* A, float* B, float* C) {
    for (int i=0; i<n; i++)
        C[i] = A[i] * B[i];
}

float* A, *B, *C, *D, *E, *tmp1, *tmp2;
// assume arrays are allocated here
// compute E = D + ((A + B) * C)
add(n, A, B, tmp1);
mul(n, tmp1, C, tmp2);
add(n, tmp2, D, E);
```

- 每个子函数每次算术操作都需要 **2 次读 + 1 次写**，单步算术强度仅为 $\frac{1}{3}$，三步合计共 $6$ 次读 $+ 3$ 次写 $= 9$ 次访存完成 $3$ 次算术运算，整体算术强度仍为 $\frac{3}{9} = \frac{1}{3}$（如果数组超过缓存容量，中间结果 `tmp1` 和 `tmp2` 必须完整落盘到主存后再被读回）。

**版本 B：循环融合（Fused Loop）**

```c
void fused(int n, float* A, float* B, float* C, float* D, float* E) {
    for (int i=0; i<n; i++)
        E[i] = D[i] + (A[i] + B[i]) * C[i];
}

// compute E = D + (A + B) * C
fused(n, A, B, C, D, E);
```

- 中间值 `A[i] + B[i]` 与 `(A[i] + B[i]) * C[i]` 完全驻留在寄存器中消费，无需写入或重读内存。
- 总共仅需 **4 次读 + 1 次写 = 5 次访存**完成 **3 次算术操作**，算术强度从 $\frac{1}{3}$ 跃升至 $\frac{3}{5}$（在内存带宽受限时可带来最高约 $1.8\times$ 的加速！）。这也揭示了高性能编程中**模块化抽象与内存局部性之间的典型权衡**。

### 4.3 通过共享数据提升算术强度（Slide 45）

除了单线程循环重排，在多线程调度层面也可以**利用数据共享（Exploit Sharing）**来降低固有通信：

- **协同调度（Co-location）**：将同时操作同一数据结构的多个线程调度到**同一处理器核心**（或共享同一低级缓存的核组）上并发执行，直接把跨核通信转化为片上共享缓存复用。
- **典型实例：CUDA Thread Block（线程块）**：CUDA 通过线程块这一抽象将彼此协作的计算局部化；同一线程块内的线程经常通过极高速的片上 **CUDA Shared Memory** 交换数据与同步，因此 GPU 硬件调度器始终保证**同一个 Thread Block 内的所有线程被调度在同一个 GPU 核心（SM）上执行**。

### 4.4 空间局部性、缓存行粒度引发的人为通信与伪共享（Slides 46–49）

通信粒度（传输粒度与缓存一致性粒度）若与数据布局不匹配，会诱发严重的人为通信：

1. **2D 分块在行主序布局下的边界效应（Slide 47）**：
   - 假设采用 2D 分块分配，且网格按行主序存储，每条缓存行含 4 个元素。
   - 访问**上下幽灵行**时具有良好的空间局部性（读入的一条缓存行内 4 个元素全都是所需要的）。
   - 但访问**左右幽灵列**时空间局部性极差：算法本质上只需要左右邻居各 1 个元素，但硬件不得不搬运整条包含 4 个元素的缓存行！
   - 推论：**在此类访问模式下，缓存行越大，人为通信量反而越高**。
2. **伪共享（False Sharing）（Slide 48）**：
   - 假设数据按列对半切分给运行在核心 `P1` 和 `P2` 上的两个线程，两线程只读写各自分配的元素，**算法上不存在任何固有通信**。
   - 然而在行主序布局下，跨越列切分边界的那条缓存行同时包含了归属 `P1` 和归属 `P2` 的元素。
   - 当 `P1` 和 `P2` 并发写入各自元素时，真实硬件由于以**缓存行粒度**维护缓存一致性（详见后续缓存一致性讲义），会不断在两核之间夺取该缓存行的独占所有权，引发剧烈的**人为一致性通信**。
3. **消除跨界人为通信：分块数据布局（4D Block-Major Layout）（Slide 49）**：
   - 对比左侧的 **2D 行主序数组布局**（连续内存地址横向跨越多个线程分区的边界）与右侧的 **4D 分块主序数组布局（Block-Major Layout）**（连续内存地址严格收束在单个线程分区内部）。
   - **关键区分**：切勿混淆**工作的分块分配（Blocked Assignment of Work）**（左右两种方案均为分块分配）与**地址空间中的分块数据布局（Blocked Data Layout）**（仅右侧满足）。采用 4D 分块布局后，每个线程负责的子块在物理地址上连续，彻底消除了跨分区边界的伪共享，并显著提升了空间局部性与预取效率。

> **延伸工程注记（AoS vs. SoA 布局与缓存行利用率）**：上述“消除缓存行内无用载荷以减少人为通信”的思想同样直接指导着结构化数据的 **结构体数组（AoS, Array of Structures）** 与 **数组结构体（SoA, Structure of Arrays）** 选型。当并行核函数仅需遍历粒子数组中某 1–2 个字段（如 `pos_x`, `pos_y`）而结构体包含 64 字节的冗余属性（速度、颜色、质量等）时，AoS 布局会导致每条 64 字节缓存行大部分被冷字段占据（人为流量放大，并迫使 SIMD 执行昂贵的 Gather 指令）；转换为 SoA 布局后，热字段在内存中紧密连续排列，单条缓存行 100% 为有效载荷，直接最大化有效内存带宽与 SIMD 向量吞吐。

---

## 五、资源争用与 GPU 粒子网格构建案例研究（Slides 50–61）

### 5.1 争用（Contention）的本质与缓解架构（Slides 50–54）

任何硬件或软件资源（内存通道、互连链路、共享锁、服务器、乃至答疑时间的教授）在单位时间内能处理的事务吞吐量都是有限的。当大量请求在极短时间窗口内集中涌向同一资源时，该资源便成为**热点（Hot Spot）**，引发**争用（Contention）**，导致排队等待时间剧增、单次操作总耗时大幅拉长。

课件以教授答疑时间（Office Hours）作定量对比（Slides 51–52）：
- **错峰预约（无争用，Slide 51）**：两名学生分别预约 3:00pm 与 4:30pm，步行 5 分钟 + 答疑 5 分钟，排队 0 分钟，每人总时间代价均为 $10\text{ 分钟}$。
- **集中无预约答疑（高争用，Slide 52）**：5 名学生在 3:00–3:20pm 集中抵达，虽然 Student 1 仍仅耗时 $10\text{ 分钟}$，但后续学生陷入长队列，Student 4 的总时间代价飙升至 $23\text{ 分钟}$（超过一半时间耗费在排队等待中）。

![Slide 52：共享资源争用导致的排队延迟放大示意图。5 名学生在 3:00–3:20pm 无预约窗口集中访问单一答疑资源（黄色为 5 分钟步行，灰色为排队等待，红色为 5 分钟实际处理），Student 1 耗时 10 分钟，而 Student 4 因排队阻塞总耗时暴增至 23 分钟。](/assets/images/08_progperf2_s52.png)

并行系统中缓解争用的两大经典结构模式（Slides 53–54）：
1. **扁平通信 vs. 树形通信（Flat vs. Tree-Structured Communication，Slide 53）**：以多线程更新共享变量为例，所有线程直接读写同一地址的**扁平通信**在无争用时延迟最低，但在高并发下争用极高；而**树形归约通信**虽在无争用时多跳延迟更高，却能将热点扇入度分散到 $O(\log P)$ 层级，大幅消除争用。
2. **分布式工作队列与工作窃取（Distributed Work Queues，Slide 54）**：为了消除单全局共享任务队列的锁争用，为每个工作线程配备专属本地队列（从自己的队列取任务、把新任务推入自己的队列）；仅当本地队列为空时，才向其他线程的队列发起**窃取（Steal）**。

### 5.2 实战案例：在 GPU 上构建 2D 粒子均匀网格（Slides 55–61）

**问题定义（Slides 55–56）**：在一台大型并行机器（例如 **NVIDIA GTX 980 GPU**：16 个 SMM 核心，每个 SMM 最多支持 2048 个并发 CUDA 线程，总计可活跃高达 32,768 个线程）上，将 **100 万（1M）个 2D 点粒子**按空间位置分配到 **$4 \times 4 = 16$ 个单元格**的均匀网格中，构造一个“链表/列表的 2D 数组”。

该数据结构是 **N-body 物理仿真**的核心基础设施：为了快速查找距离某粒子半径 $R$ 内的所有邻居，只需建立边长为 $R$ 的均匀网格，随后仅检查当前格与周边邻格内的粒子即可。

以下对比 **5 种并行化设计方案**在并行度、工作量效率、争用程度与内存带宽上的权衡：

#### 方案 1：按网格单元并行（Parallelize over Cells，Slide 57）

每个线程负责一个单元格，独立遍历全部 100 万个粒子并收集落入该格的粒子：

```c
list cell_lists[16];      // 2D array of lists
for each cell c           // in parallel
    for each particle p   // sequentially
        if (p is within c)
            append p to cell_lists[c]
```

- **优点**：完全不需要同步，**零争用**。
- **致命缺陷**：
  1. **并行度严重不足**：只有 16 个并行任务，远不足以喂饱需要数万线程隐藏延迟的 GPU。
  2. **工作量低效（Work Inefficient）**：每个粒子被重复判定了 16 次，总计算量是串行算法的 **16 倍**。

#### 方案 2：按粒子并行 + 单全局锁（Parallelize over Particles，Slide 58）

为每个粒子分配一个 CUDA 线程，计算其所属格号后，通过全局互斥锁原子追加到共享网格：

```c
list cell_list[16];       // 2D array of lists
lock cell_list_lock;
for each particle p       // in parallel
    c = compute cell containing p
    lock(cell_list_lock)
    append p to cell_list[c]
    unlock(cell_list_lock)
```

- **优点**：拥有 100 万级超高并行度，且计算工作量最优（每个粒子仅算一次所属格号）。
- **致命缺陷**：**灾难性争用**——数万个并发线程全部挤在唯一一把全局锁 `cell_list_lock` 上完全串行化执行。

#### 方案 3：细粒度每格独立锁（Finer-Granularity Locks，Slide 59）

将全局单锁拆分为 16 把按单元格隔离的细粒度锁：

```c
list cell_list[16];       // 2D array of lists
lock cell_list_lock[16];
for each particle p       // in parallel
    c = compute cell containing p
    lock(cell_list_lock[c])
    append p to cell_list[c]
    unlock(cell_list_lock[c])
```

- **分析**：假设粒子在 2D 空间均匀分布，争用程度较方案 2 降低约 **16×**。但面对数万级 GPU 并发线程，单格仍有数千线程争抢同一把锁；且一旦粒子分布倾斜（全部聚集在少数格内），性能将退化回方案 2。

#### 方案 4：局部计算 + 归并（Compute Partial Results + Merge，Slide 60）

将冲突热点通过**资源复制**进一步分散：启动 $N$ 个线程块（至少不少于 GPU 的 SM 核心数），每个线程块维护一份独立的“局部网格”（Partial Grid）：

- 同一线程块内的线程共同更新该块的局部网格——不仅总体争用再降 $N\times$，而且同步操作完全发生在极低延迟的块内 **CUDA Shared Memory** 中，大幅降低单次同步开销。
- **代价**：最后需要额外的**归并（Merge）**阶段把 $N$ 份局部网格合并为最终网格；同时需要 $N\times$ 的额外**内存占用（Memory Footprint）**来存放 $N$ 份局部列表。

#### 方案 5：纯数据并行排序法（Data-Parallel Approach，Slide 61）

彻底抛弃锁与细粒度原子追加，将不规则数据结构构建转化为完全规则的数据并行原语组合：

1. **Step 1（并行计算格号）**：对所有输入粒子并行计算所属单元格编号，得到数组 `grid_index`（如 `[9, 6, 6, 4, 6, 4]`）以及对应的粒子编号 `particle_index`（`[0, 1, 2, 3, 4, 5]`）。
2. **Step 2（按格号并行排序）**：以 `grid_index` 为键执行并行排序（如基数排序 Radix Sort），同时按相同置换重排 `particle_index`。排序后，同一单元格的所有粒子自动在内存中紧凑相邻：
   - `grid_index`：`[4, 4, 6, 6, 6, 9]`
   - `particle_index`：`[3, 5, 1, 2, 4, 0]`
3. **Step 3（并行边界扫描确定起止索引）**：为 `particle_index` 的每个下标 `index` 分配一个线程，仅通过比较相邻元素 `grid_index[index]` 与 `grid_index[index-1]`，即可无锁写出每个单元格的起始位置 `cell_starts` 与结束位置 `cell_ends`（左闭右开，不含终点）：

```c
// This code is run for each element of particle_index array
// (each invocation has a unique value of 'index')
cell = grid_index[index];
if (index == 0)
    cell_starts[cell] = index;
else if (cell != grid_index[index-1]) {
    cell_starts[cell] = index;
    cell_ends[grid_index[index-1]] = index;
}
if (index == numParticles-1) // special case for last cell
    cell_ends[cell] = index+1;
```

对上述 6 粒子示例，执行完毕后得到：Cell 4 对应区间 `[0, 2)`，Cell 6 对应区间 `[2, 5)`，Cell 9 对应区间 `[5, 6)`。

- **权衡总结**：方案 5 保持了极高的细粒度数据并行度，完全消除了锁同步争用，非常适合 GPU SIMT 架构；其付出的代价是一次并行排序以及对粒子数组的多次遍历（增加了额外的**内存带宽消耗**）。

---

## 六、降低通信代价的系统化方法论总结（Slides 62–63）

围绕公式 $\text{Cost} = (\text{Overhead} + \text{Occupancy} + \text{Delay}) - \text{Overlap}$，我们可以将所有并行通信与局部性优化手段归纳为四个正交方向：

1. **降低收发开销（Reduce Overhead）**：
   - 发送更少、更大的消息以摊销固定启动与软件协议栈开销；
   - 将大量小消息**合并（Coalesce）**为大块连续传输。
2. **降低传输延迟（Reduce Delay）**：
   - **应用程序员**：重构代码与数据布局以挖掘时间与空间局部性（如 2D 分块分配、Loop Tiling、Loop Fusion、4D 分块布局、共享数据协同调度），减少通信量并提高算术强度；
   - **硬件架构师**：改进互连拓扑与存储层次通信架构。
3. **降低资源争用（Reduce Contention）**：
   - 复制争用热点资源（如每线程本地工作队列、块内局部网格副本、细粒度锁、树形归约）；
   - 错峰安排对共享资源的访问（Stagger Access）。
4. **提高通信与计算的重叠度（Increase Overlap）**：
   - **应用程序员**：采用异步通信接口（非阻塞 `send`/`recv`）将通信延迟隐藏在计算背后；
   - **硬件架构师**：采用流水线（Pipelining）、硬件多线程（Multithreading / SMT / GPU Warp 切换）、硬件预取（Pre-fetching）与乱序执行（Out-of-Order Execution）；
   - **前提条件**：隐藏延迟要求应用程序提供**额外的并发度（Excess Concurrency）**——即并发任务数必须显著大于物理执行单元数量。

### 核心要点回溯（Slide 63）

- **固有通信 vs. 人为通信**：固有通信由问题分解与工作分配从根本上决定；人为通信取决于具体机器的硬件实现细节（缓存行粒度、写分配策略、有限容量、缓存一致性与内存布局），在实战中对性能的影响往往**与固有通信同等重要甚至更大**。
- **性能调优四原则**：识别并挖掘局部性以减少通信（提升算术强度）、合并大消息降低开销、分散热点消除争用、利用额外并发最大化通信与计算重叠（将延迟隐藏至零净代价）。
