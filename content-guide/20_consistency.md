在共享内存并行计算机体系结构中，[Lecture 10 监听缓存一致性](../10_cachecoherence/)、[Lecture 11 目录协议](../11_directorycoherence/) 与 [Lecture 12 监听微架构实现](../12_snoopimpl/) 解决了“单一地址在多核私有缓存间如何保持统一视图”的问题，但它们仅完成了共享内存正确性的**前半场**。本讲 **Lecture 20：内存一致性模型**（Memory Consistency Model）聚焦**后半场**——当现代超标量乱序处理器（[Lecture 02 乱序执行与 ROB](../02_ilp/)）为隐藏访存延迟而引入写缓冲、乱序发射与推测加载后，**多个不同内存地址之间的全局可见顺序**如何定义、硬件为何必然打破直觉、以及软硬件如何通过同步契约（SC-for-DRF、Release Consistency 与内存屏障）在性能与正确性之间重新建立严格秩序。

<div class="guide-hero-grid">
  <div class="guide-card accent-blue">
    <div class="guide-card-title">维度 1 · 正确性直觉与正交边界</div>
    <p>打破“最新值等于物理时间最近写”的错觉，建立假设串行交错（HSO）模型，厘清 Cache Coherence（单地址）与 Memory Consistency（跨地址）的根本分界。</p>
  </div>
  <div class="guide-card accent-green">
    <div class="guide-card-title">维度 2 · 微架构根源与模型谱系</div>
    <p>拆解 Store Buffer、Coalescing Write Buffer、Invalidation Queue 与 ROB 如何诱发四类跨地址重排，系统对比 SC、TSO、PSO 与 ARM/POWER 弱序矩阵。</p>
  </div>
  <div class="guide-card accent-amber">
    <div class="guide-card-title">维度 3 · 经典 Litmus Test 逐周期推演</div>
    <p>手推 Store Buffering（SB）、Message Passing（MP）、WRC、IRIW 与 Load Buffering（LB）的逐周期总线与队列状态，定位双侧屏障与多副本原子性的本质约束。</p>
  </div>
  <div class="guide-card accent-red">
    <div class="guide-card-title">维度 4 · 弱序契约与工业级汇编映射</div>
    <p>打通数据竞争形式化定义、Weak Ordering、Release Consistency（单向渗透）到 C++11 原子内存序在 x86-64 与 ARMv8 上的精准指令映射与开销量化。</p>
  </div>
</div>

---

## 一、核心脉络与第一性原理直觉

### 1.1 什么是并行内存系统的“正确性”？从物理时间到假设串行交错

探讨内存层次结构的正确性时，首先需要确立一条观测公理（Slide 2）：**写入操作的副作用只能通过读取操作被观测到**。因此，定义并行内存系统的正确性，本质上就是严格界定“每一次读取（Load）允许返回哪些值”。

程序员的直觉答案往往脱口而出：“读一个内存位置，应当返回（任意线程）写入该位置的**最新值**（latest value）。”然而一旦追问“什么是最新”，直觉就会立即撞上物理定律的铁墙：
- **单线程内部**：先后次序由**程序序**（Program Order, `po`）唯一确定，毫无歧义。
- **跨线程之间**：能否将“最新”定义为**物理时间**（Wall-Clock Time）上最近的那次写入？**绝对不能！** 现代片上互连网络（[Lecture 15 互连网络](../15_interconnects/)）的核间通信延迟通常超过 $10\text{--}100$ 个时钟周期；物理上，Core 0 绝无可能瞬间获知 Core 1 在 2 个时钟周期之前刚刚修改了什么值。硬件不可能违背光速与信号传播延迟去维持全球同步的物理时间最新值。

为了给“最新”寻找一个硬件可实现、程序员可推理的数学定义，讲义（Slides 5–7）给出了经典的**奇偶交替写**思想实验：

```c
// 初始状态：X = 0（以下为全局对 X 的全部写操作）
// Thread 0                // Thread 1                // Thread 2
for (i = 0; i < N; i += 2) for (j = 1; j < N; j += 2) ...
    X = i; // 依次写偶数       X = j; // 依次写奇数       A = X;
                                                      ...
                                                      B = X;
                                                      ...
                                                      C = X;
```

考察 Thread 2 依次读到的三元组 `(A, B, C)`，判断以下三种结果是否合法：
1. **`(4, 8, 1)` — 合法！** 尽管 `1` 在数值上小于 `4` 和 `8`，但 `4` 与 `8` 来自 Thread 0（满足偶数递增序 $4 < 8$），`1` 来自 Thread 1（满足奇数递增序）。只需存在一种合法交错：Thread 0 先推进到 `X=4`（被读入 `A`）再推进到 `X=8`（被读入 `B`），随后较慢的 Thread 1 才执行到第一次写 `X=1`（被读入 `C`），即可完美自洽。
2. **`(9, 12, 3)` — 非法！** 抽取 Thread 1 写入的奇数子序列为 `(9, 3)`，数值发生了**倒退**，直接违背 Thread 1 内部的程序序（`X=3` 必先于 `X=9` 发生），没有任何线程交错方式能够产生此结果。
3. **`(7, 19, 31)` — 合法！** 所有观测值均来自 Thread 1 且严格单调递增（Thread 0 的写入要么尚未开始，要么恰好落在 Thread 2 两次采样之间并被后续奇数覆写）。

由此提炼出共享内存正确性的第一性原理抽象（Slides 6–7）——**单端口内存交错模型**：
- 每个线程严格按照自身的**程序序**逐步向前推进，但各线程的相对执行速率完全不可预测；
- 所有处理器仿佛通过一个单刀多掷开关连接到一块**单端口全局内存**，每次仅有一条访存指令通过开关原子完成；
- 读取返回“最新值”的严格含义，是存在至少一种满足上述模型的**假设串行交错序**（Hypothetical Serializable Order, HSO），使得每一次读都返回该交错序中此前对该地址的最近一次写入。

<div class="callout" markdown="1">
<strong>关键洞察 · “假设交错”不等于硬件真的串行执行（Slide 7）</strong>

HSO 是一套**外部可观测行为契约**，而非对微架构物理执行方式的硬性规定。只要底层硬件（配备多级缓存、乱序流水线、分布式内存体）产生的最终读值集合，**逻辑上等价于**某种合法的单端口交错序，处理器在物理时间上就可以任意并发、缓存与重叠执行。
</div>

### 1.2 Coherence 与 Consistency 的正交边界

学习本讲最容易混淆的概念，是把 **缓存一致性**（Cache Coherence）与 **内存一致性模型**（Memory Consistency Model，又称 Memory Ordering）混为一谈。讲义（Slide 8）将并行内存正确性明确拆分为两个相互正交的维度：

| 对比维度 | 缓存一致性（Cache Coherence） | 内存一致性模型（Memory Consistency Model） |
| :--- | :--- | :--- |
| **约束作用域** | **单一内存地址**（同一缓存块）上的全部读写操作 | **多个不同内存地址**（跨缓存块）之间的全局可见顺序 |
| **核心不变量** | SWMR（单写多读）与写序列化：所有核对同一地址的写序达成完全一致 | 规定单核程序序 `po` 中的哪几类跨地址访存顺序（`W→R`、`W→W`、`R→R`、`R→W`）必须跨核保留 |
| **硬件实现层** | 缓存控制器状态机（MSI / MESI / MOESI）、监听总线或目录控制器 | 核内乱序引擎（ROB / LSQ）、Store Buffer、Invalidation Queue、互连路由排序 |
| **对软件的可见性** | 几乎对程序员完全透明（仅通过伪共享等间接影响性能） | **直接暴露为 ISA 与高级语言内存模型契约**，决定锁、无锁算法与并发程序的正确性 |

<div class="intuition-box" markdown="1">
<div class="box-label">第一性原理直觉 · 为什么完美的 MESI 依然无法保证顺序一致性？</div>

MESI 协议（见下方交互状态机）严格确保：**对地址 `X` 的所有写操作存在唯一全局序**，且 **对地址 `Y` 的所有写操作也存在唯一全局序**。然而，MESI 从未承诺核 0 对 `X` 的写操作与核 0 随后对 `Y` 的读/写操作在全局呈现何种先后次序！原因在于，为了隐藏 `BusRd` / `BusRdX` 获取缓存行独占权时的漫长等待，微架构在核内流水线与 L1 缓存控制器之间架设了 **Store Buffer** 与 **Invalidation Queue**——这两个异步缓冲队列位于 MESI 一致性域的**外侧**，正是跨地址乱序的物理温床。
</div>

在深入核内乱序通路前，可以先回顾下方交互状态机，确认 MESI / Directory 事务（`BusRd`、`BusRdX`、3-Hop 目录转发）为何动辄消耗数十至上百周期——正是这些高昂的一致性通信延迟，迫使处理器设计者放宽内存一致性模型：

<div data-widget="cmu418-coherence-fsm"></div>

### 1.3 硬件微架构根源：延迟隐藏机制如何撕裂跨核序

在单核处理器中，内存模型极其简单（Slide 15）：硬件只需保证**单核内部的数据与控制依赖不被破坏**，就可以放手施展各种延迟隐藏绝技（Slides 9–13）：
1. **隐藏写延迟（Slide 10）**：加入 **写缓冲**（Store Buffer / Write Buffer）。处理器把 `write A` 扔进写缓冲后立即继续执行后续 `read B`；只要本地读操作先查写缓冲做 **写到读前递**（Store-to-Load Forwarding），单核语义就万无一失。
2. **隐藏读延迟（Slides 11–13）**：采用 **乱序执行流水线**（Out-of-Order Pipelining）与 **重排序缓冲**（Reorder Buffer, ROB）。当 `x = *p` 遭遇缓存缺失并阻塞依赖指令 `y = x + 1` 时，后续无依赖指令 `z = a + 2`、`b = c / 3` 立即乱序发射；遇到条件分支 `if (x != z)` 时，分支预测器直接**推测执行**（Speculative Execution），若预测失误则冲刷副作用。指令虽按程序序取指（Fetch）并按程序序退休（Graduate / Commit），但**实际访问内存的发射顺序早已面目全非**。
3. **编译器优化（Slide 15）**：寄存器分配、公共子表达式消除与指令调度（Code Motion）会在编译期直接重排或折叠内存访问。

在单核上，上述优化构成了完美的“按序执行幻觉”（Illusion of Program Order）。但在多核共享内存中，**其他核心观测到的不是某个核的退休序，而是访存请求真正抵达共享一致性域的物理时刻**！讲义 Slide 14 给出了一个令人拍案叫绝的物理类比——**长气球里的气体分子**（Gas Particles in Balloons）：

![Slide 14：气球中的气体分子类比——每个线程内的指令原本按 1 到 5 编号，但在乱序流水线与缓冲机制下宛如在长气球内自由碰撞漂移的气体分子；从外部线程视角看，另一线程的访存顺序几乎任意打乱，唯一能施加约束的手段是在气球上拧出“结”（内存屏障）](/assets/images/20_consistency_s14.png)

将气球类比还原为真实双核 CPU 的微架构数据通路，我们可以把导致跨地址重排的全部硬件模块精确画在同一张拓扑图中：

```text
+--------------------------------------+          +--------------------------------------+
|                Core 0                |          |                Core 1                |
|  +--------------------------------+  |          |  +--------------------------------+  |
|  |   OoO Execution Engine & ROB   |  |          |  |   OoO Execution Engine & ROB   |  |
|  | (Speculative Load / Load Queue)|  |          |  | (Speculative Load / Load Queue)|  |
|  +---------------+----------------+  |          |  +---------------+----------------+  |
|        | Load    | Store    ^        |          |        | Load    | Store    ^        |
|        |         v          |Bypass  |          |        |         v          |Bypass  |
|        |  +--------------+  |(Fwd)   |          |        |  +--------------+  |(Fwd)   |
|        |  | Store Buffer |--+        |          |        |  | Store Buffer |--+        |
|        |  | (FIFO or OOO)|           |          |        |  | (FIFO or OOO)|           |
|        |  +------+-------+           |          |        |  +------+-------+           |
|        v         | Drain (on M state)|          |        v         | Drain (on M state)|
|  +---------------+----------------+  |          |  +---------------+----------------+  |
|  |       L1 Data Cache (MESI)     |  |          |  |       L1 Data Cache (MESI)     |  |
|  +-------+----------------+-------+  |          |  +-------+----------------+-------+  |
|          |                ^          |          |          |                ^          |
|          | BusRd /        | Apply    |          |          | BusRd /        | Apply    |
|          | BusRdX         | Inv      |          |          | BusRdX         | Inv      |
|          |         +------+-------+  |          |          |         +------+-------+  |
|          |         | Invalidation |  |          |          |         | Invalidation |  |
|          |         |    Queue     |  |          |          |         |    Queue     |  |
|          |         +------+-------+  |          |          |         +------+-------+  |
+----------+----------------+----------+          +----------+----------------+----------+
           |                ^                                |                ^
===========+================+================================+================+===========
               Coherent Interconnect / Snoop Bus / Distributed Directory Network
                                             |
                                    +--------+--------+
                                    | Shared LLC/DRAM |
                                    +-----------------+
```

结合该硬件通路及 Slides 16–18，跨地址访存重排的全部五大微架构诱因一目了然：
1. **Store Buffer 引发 `W → R` 重排**：Core 0 执行 `Store X = 1` 时若 `X` 在本地 L1 不处于 `M` 态，需发 `BusRdX` / `BusUpgr` 获取独占权。Core 0 将 `(X, 1)` 暂存 **Store Buffer** 后即刻放行后续 `Load Y` 绕过写缓冲直接读 L1，导致 `Load Y` 的全局生效点早于 `Store X` 刷入 L1 的序列化点。
2. **Store-to-Load Forwarding（本地旁路）破坏严格写原子性**：若 Core 0 紧接着读**同一地址** `Load X`，硬件通过 CAM 检索 Store Buffer 将 `1` 提前前递给本核，维持了单核语义，但此时其他核尚不可见 `X = 1`。
3. **非 FIFO / 写合并写缓冲与分布式内存（Slide 17）引发 `W → W` 重排**：当写缓冲允许按缓存命中顺序乱序刷出（或对分属不同内存体、不同互连路径的 `A = 1` 与 `Ready = 1` 并行发射），较晚的 `Ready = 1` 可能先于 `A = 1` 抵达全局一致性域。
4. **Invalidation Queue 与多副本异步传播（Slide 18）引发 `R → R` 重排与非多副本原子性**：Core 1 收到 `Invalidate(A)` 后，为了立即回复 `Ack` 不拖累发送核，先将该失效请求压入 **Invalidation Queue** 而暂未擦除 L1 中 `A` 的旧副本。若 Core 1 随即通过 `BusRd` 读到新的 `Ready = 1`，再读 `A` 时却命中尚未失效的 L1 陈旧行，便观测到“先看到新标志、后读到旧数据”。
5. **乱序推测加载与非阻塞缓存引发 `R → R` 及 `R → W` 重排**：在 ROB 中，若较早的 Load 发生缺失，后续无依赖的 Load 可能提前命中 L1 绑定旧值；在极端弱序架构下，若较晚的 Store 在较早 Load 完成前提交至外部可见层，则触发 `R → W` 重排。

---

## 二、内存一致性模型谱系：从 SC 到 TSO、PSO 与 Relaxed

### 2.1 顺序一致性（SC）：形式化定义、完成语义与性能墙

为了给多线程程序员提供最符合直觉的编程契约，Leslie Lamport 于 1979 年正式定义了 **顺序一致性**（Sequential Consistency, SC，Slide 19）：

> 一个多处理器系统的执行结果是顺序一致的，当且仅当该结果与所有处理器的操作按某种**单一全局顺序**依次执行的结果相同，且每个独立处理器的操作在此全局顺序中均严格保持其**程序序**。

![Slide 19：Lamport（1979）顺序一致性（SC）模型抽象——P0 至 Pn 经由中央逻辑单端口开关轮流原子访问共享内存，程序员隐含依赖的一切访存先后次序均被严格保全](/assets/images/20_consistency_s19.png)

#### 如何在硬件上实现朴素 SC？（Slides 22–24）
实现严格 SC 需要同时满足两条硬件充分条件（Scheurich & Dubois 充分条件）：
1. **实现缓存一致性**（Cache Coherence）：确保所有处理器对同一内存地址的写入按相同顺序观测；
2. **每核串行化访存**：每个处理器必须**推迟下一条访存操作的启动，直到上一条访存操作完全完成**（即任意时刻每个处理器最多仅有 $1$ 条在途访存请求）。

这里必须精准定义“**访存何时算作完成**”（Slides 23–24）：
- **读操作完成（Read Completion）**：当该读操作的**返回值被最终绑定**（bound，即从缓存或主存中确定读出并不可再改）时，读操作完成。
- **写操作完成（Write Completion）**：当新写入的值对其他处理器变得 **“全局可见”**（visible）时，写操作完成。讲义 Slide 24 特别澄清了“可见”的准确含义——它**并不**要求其他处理器此刻已经去读过该值，而是指该写入已被**提交/序列化进假设串行序**（committed / serialized to HSO，在写失效协议中通常意味着写者已拿到 `M` 态且收齐所有 `Invalidate Ack`），使得在 HSO 中位于其后的任意读操作必然读到该新值或更晚的写值。

在气球类比中（Slide 25），朴素 SC 相当于在**每两个相邻的气体分子之间都死死拧上一道结**——`R→R`、`R→W`、`W→R`、`W→W` 四类重排全部被彻底封杀。

#### SC 的惨烈性能代价（Slide 26）
由于每次读写都必须原地停顿等待前一次访存彻底完成，朴素 SC 几乎废掉了写缓冲与乱序访存重叠的全部红利。讲义 Slide 26 引用了经典的 **Gupta et al. (ISCA '91)** 评测数据：即便配备硬件缓存，采用严格顺序一致性的多处理器中，**处理器有效计算利用率暴跌至仅 $17\%\text{--}42\%$**，超过一半甚至八成的时间全部浪费在等待访存完成停顿（Stall）上！

<div class="callout" markdown="1">
<strong>体系结构前沿补充 · 推测式 SC（Speculative SC）为何仍未取代弱序 ISA？</strong>

事实上，从 MIPS R10000 起，现代乱序核心可以通过 **推测加载 + 监听冲突回滚**（Load Speculation with Snoop-triggered Replay）在内部提前发出读请求：如果在 Load 退休前收到了针对同一缓存行的外部 `Invalidate`，ROB 就触发一次 **Memory Ordering Machine Clear** 冲刷流水线并重执行，从而在不违背表观顺序的前提下隐藏部分读延迟。然而，这种机制对 **写操作** 依然受限（写缓冲若想绕过仍会暴露 `W→R`），且大窗口 ROB 下的监听 CAM 功耗、重放惩罚以及**编译器端丧失跨访存代码移动自由度**，使得工业界主流 ISA 最终全面走向了**放松一致性模型**（Relaxed Consistency Models）。
</div>

### 2.2 四类重排矩阵与多副本原子性谱系

以 SC 为最严格锚点，各大主流硬件体系结构通过选择性松绑 `W→R`、`W→W`、`R→R`、`R→W` 四类不同地址间的程序序约束，演化出清晰的性能—复杂度光谱（Slides 27–28, 34）：

| 访存重排 / 核心微架构特性 | SC（顺序一致性） | TSO（x86-64 / SPARC TSO） | PSO（SPARC PSO） | Relaxed（ARMv8 / IBM POWER / RISC-V RVWMO） | 对应微架构物理诱因 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **`W → R`**（写后读，不同地址） | 禁止 | **允许** | **允许** | **允许** | 私有 Store Buffer 延迟写刷出，后续 Load 绕过直读 L1 |
| **`W → W`**（写后写，不同地址） | 禁止 | 禁止 | **允许** | **允许** | 非 FIFO / 写合并写缓冲（Coalescing / OOO Write Buffer）或分布式多路径互连 |
| **`R → R`**（读后读，不同地址） | 禁止 | 禁止 | 禁止 | **允许** | 乱序推测加载、非阻塞缓存乱序返回、Invalidation Queue 延迟生效 |
| **`R → W`**（读后写，不同地址） | 禁止 | 禁止 | 禁止 | **允许** | 较早 Load 缺失阻塞时，无依赖后续 Store 提前对外提交（含编译器重排） |
| **Store-Buffer Forwarding**（读自己写） | 不适用 | **允许** | **允许** | **允许** | Load 命中本核尚未刷出至 L1 的 Store Buffer 条目 |
| **Write Atomicity**（多副本原子性） | **强多副本原子** | **其他多副本原子**（Other-MCA） | **其他多副本原子**（Other-MCA） | **ARMv8.2+ / RISC-V：Other-MCA；IBM POWER / 旧版 ARMv7：非 MCA** | 写入是否必须经由全局单一序列化点后，才同时对除写者外的所有其他核可见 |

观察 Slide 28 的性能对比曲线（`Base` = SC，`WR` = TSO）：**仅仅放开 `W → R` 这一条约束**（允许挂接 FIFO 写缓冲，即 TSO），硬件便能将绝大部分写延迟完全隐藏在后台异步刷出中，处理器利用率相比 SC 迎来大幅跃升——这正是 Intel x86-64 数十年来坚守 TSO 的核心工程权衡：**仅牺牲一条最容易用 `XCHG`/`MFENCE` 局部封堵的约束，便换取了绝大部分写延迟隐藏收益，同时大幅减轻了软件开发者的心智负担**。

<div class="callout" markdown="1">
<strong>核心术语精析 · Multi-Copy Atomicity（MCA）与 Other-Multi-Copy Atomicity（Other-MCA）</strong>

- **严格 MCA** 要求一次写入必须在同一个逻辑瞬间对**包括写者自身在内的全体核心**同时可见。但只要微架构支持 Store-Buffer Forwarding，写者就能比其他核心更早观测到自己的写入，因此几乎所有现代商用处理器（含 x86-64）均不满足严格 MCA。
- **Other-MCA**（其他多副本原子性）是现代强架构与 ARMv8.2+ 共同采纳的黄金标准：允许写者通过本地 Store Buffer 提前读到自己刚写的值，但**一旦该写入对任意一个其他核心可见，就必须在逻辑上同时对所有其他核心可见**（绝不允许核心 2 已经看到写值、核心 3 却因互连或共享缓冲偏斜而倒退观测到旧值）。
</div>

---

## 三、四大经典 Litmus Test 周期级微架构推演

**石蕊测试**（Litmus Test）是检验内存一致性模型强弱的最小多线程探针程序。下面我们逐一推演讲义与工业界最经典的四大 Litmus Test，将抽象的模型矩阵彻底落到时钟周期与硬件队列上。

### 3.1 Store Buffering（`SB` / Dekker，对应 Slide 21）：x86 TSO 的标志性裂缝

```c
// 初始状态：want[0] = 0, want[1] = 0（位于不同缓存行）
// Core 0                          // Core 1
want[0] = 1;   // (a) Store X      want[1] = 1;   // (c) Store Y
x = want[1];   // (b) Load  Y      y = want[0];   // (d) Load  X
// 异常结果观测目标：x == 0 && y == 0
```

- **SC 判定**：**禁止**。反证法：若 `x == 0`，则必有 $b \to c$（$b$ 发生在 $c$ 修改 `want[1]` 之前）；结合程序序 $a \to b$ 与 $c \to d$，由传递性推出 $a \to b \to c \to d$，故 $d$ 必观测到 `want[0] == 1`，与 `y == 0` 矛盾。因此 SC 下仅允许 `(0,1)`、`(1,0)`、`(1,1)`。
- **x86-64 TSO 判定**：**允许！** 这是 x86 上最经典、最易在实机复现的非 SC 行为。

**逐周期微架构推演**（假设初始时 `want[0]` 与 `want[1]` 均以 `S` 态缓存在 Core 0 和 Core 1 的 L1 中）：

| 时钟周期 | Core 0（流水线 / Store Buffer `SB0` / L1） | Core 1（流水线 / Store Buffer `SB1` / L1） | 一致性总线 / 全局视图 |
| :---: | :--- | :--- | :--- |
| **T1** | 执行 `(a) want[0] = 1`；L1 中 `want[0]` 为 `S` 态无写权，将 `(want[0], 1)` 压入 `SB0`，发出 `BusUpgr(want[0])` | 执行 `(c) want[1] = 1`；L1 中 `want[1]` 为 `S` 态无写权，将 `(want[1], 1)` 压入 `SB1`，发出 `BusUpgr(want[1])` | 两条独占升级请求正在互连仲裁与传输 |
| **T2** | 执行 `(b) x = want[1]`；检索 `SB0` 无 `want[1]` 命中，**绕过 `SB0` 直读 L1**，命中 `S` 态旧值 **`x = 0`**！ | 执行 `(d) y = want[0]`；检索 `SB1` 无 `want[0]` 命中，**绕过 `SB1` 直读 L1**，命中 `S` 态旧值 **`y = 0`**！ | 两核的 Load 均已绑定旧值并完成 |
| **T3** | 收到 `BusUpgr(want[1])` 失效本地 `want[1]`；获得 `want[0]` 的 `M` 态，`SB0` 刷出 `want[0] = 1` 至 L1 | 收到 `BusUpgr(want[0])` 失效本地 `want[0]`；获得 `want[1]` 的 `M` 态，`SB1` 刷出 `want[1] = 1` 至 L1 | 内存最终均为 `1`，但寄存器已定格为 **`(x=0, y=0)`** |

**硬件修复机理**：在 Core 0 的 `(a)(b)` 之间与 Core 1 的 `(c)(d)` 之间**同时**插入 `MFENCE`（或用隐含 `LOCK` 前缀的 `XCHG` 执行写入）。执行 `MFENCE` 会强制阻塞流水线直到 `SB0` 彻底排空至 L1（获得 `M` 态且对方旧副本已被失效），随后才发射 Load，彻底消除 `(0, 0)`。

### 3.2 Message Passing（`MP`，对应 Slide 20 & 36）：双侧故障路径与屏障配对定律

```c
// 初始状态：A = 0, Ready = 0（位于不同缓存行）
// Core 0（生产者）                 // Core 1（消费者）
A = 1;         // (a) Store A      x = Ready;     // (c) Load Ready
Ready = 1;     // (b) Store Ready  y = A;         // (d) Load A
// 异常结果观测目标：x == 1 && y == 0
```

- **SC 判定**：**禁止**（$a \to b \to c \to d$ 与 $y = 0 \implies d \to a$ 构成有向环路矛盾）。
- **x86-64 TSO 判定**：**禁止！** 这是一个高频考点：x86 TSO 的 Store Buffer 严格按 **FIFO 顺序排空**（严格保持 `W→W`），且核心不延迟失效生效（若推测 Load 在提交前收到针对该行的外部失效，ROB 立即冲刷重放，严格保持 `R→R`）。因此在 x86-64 上，只要**编译器未重排指令**，`MP` 绝不会产生 `(1, 0)`。
- **PSO / ARMv8 / Weak Relaxed 判定**：**允许！** 更致命的是，存在**两条彼此完全独立的硬件故障路径**，任意一条单独触发即可制造 `(x=1, y=0)`：

1. **路径 A（发送端 `W → W` 重排：非 FIFO / 写合并写缓冲）**
   假设初始时 Core 0 的 L1 独占 `Ready`（`M` 态），而缺失 `A`（`I` 态，位于 Core 1 的 L1 中）：
   - **T1**：Core 0 执行 `(a) A = 1`，L1 缺失，将 `(A, 1)` 暂存写缓冲并发出 `BusRdX(A)`；
   - **T2**：Core 0 执行 `(b) Ready = 1`，直接命中本地 L1 的 `M` 态！在允许 `W→W` 重排的写缓冲中，`Ready = 1` 抢先提交至 L1 并对外可见；
   - **T3**：Core 1 执行 `(c) x = Ready`，经 `BusRd(Ready)` 从 Core 0 读得 **`x = 1`**；
   - **T4**：Core 1 执行 `(d) y = A`，此时 Core 0 的 `BusRdX(A)` 尚未送达，Core 1 直接命中本地 L1 陈旧副本，读得 **`y = 0`**！

2. **路径 B（接收端 `R → R` 重排：Invalidation Queue 延迟生效，哪怕发送端严格有序！）**
   假设 Core 0 严格按序完成了 `A = 1` 与 `Ready = 1`，但 Core 1 配备了 Invalidation Queue，且初始时 Core 1 的 L1 持有 `A = 0`（`S` 态）、缺失 `Ready`（`I` 态）：
   - **T1**：Core 0 写入 `A = 1`，向 Core 1 发送 `Invalidate(A)`；Core 1 立即回复 `Ack`，但仅把失效请求压入 **Invalidation Queue（IQ1）**，L1 中 `A = 0` 仍标记有效；
   - **T2**：Core 0 收齐 `Ack` 认定 `A = 1` 已完成，随即把 `Ready = 1` 写入 L1；
   - **T3**：Core 1 执行 `(c) x = Ready`，L1 缺失，通过 `BusRd(Ready)` 取得最新值 **`x = 1`**；
   - **T4**：Core 1 执行 `(d) y = A`，直接命中本地 L1 中尚未被 `IQ1` 清理的 `S` 态缓存行，读出陈旧值 **`y = 0`**！

<div class="callout" markdown="1">
<strong>双侧屏障配对定律 · 为何 Slide 36 必须在生产者与消费者两侧同时加屏障？</strong>

- 仅在发送端（`A = 1` 与 `Ready = 1` 之间）加写屏障（如 ARM `DMB ISHST` 或 `STLR`），只能堵死**路径 A**，对接收端 `IQ1` 或推测加载触发的**路径 B** 毫无约束力；
- 仅在接收端（`x = Ready` 与 `y = A` 之间）加读屏障（如 ARM `DMB ISHLD` 或 `LDAR`），只能排空 `IQ1` 堵死**路径 B**，无法阻止发送端触发**路径 A**；
- 唯有**发送端 Release 屏障**与**接收端 Acquire 屏障**成对配合，才能彻底封死两条故障路径！
</div>

### 3.3 `WRC`（Slide 18）与 `IRIW`：多副本原子性的终极试金石

讲义 Slide 18 展示了多级缓存多副本带来的三核传递性失效（即经典 Litmus Test **`WRC`**, Write-to-Read Causality），将其对称扩展为四核便是检验 **Other-Multi-Copy Atomicity** 的黄金标准 **`IRIW`**（Independent Reads of Independent Writes）：

```c
// === 测试 A：WRC（Slide 18，初始 A = 0, B = 0）===
// Core 0        // Core 1               // Core 2
A = 1;           r0 = A;  // wait(A==1)  r1 = B;  // wait(B==1)
                 B = 1;                  r2 = A;
// 异常目标：r0 == 1 && r1 == 1 && r2 == 0

// === 测试 B：IRIW（初始 X = 0, Y = 0）===
// Core 0        // Core 1        // Core 2              // Core 3
X = 1;           Y = 1;           r0 = X;   // (c)       r2 = Y;   // (e)
                                  r1 = Y;   // (d)       r3 = X;   // (f)
// 异常目标：r0 == 1 && r1 == 0 && r2 == 1 && r3 == 0
```

- **直觉含义**：在 `IRIW` 中，Core 2 观测到“先有 `X = 1`，后有 `Y = 1`”（`r0=1, r1=0`），而同时 Core 3 观测到“先有 `Y = 1`，后有 `X = 1`”（`r2=1, r3=0`）。两个独立写操作在全局根本不存在统一的生效先后次序！
- **x86-64 TSO 与 ARMv8.2+（加读序约束）为何严格禁止 `IRIW`？**
  证明：在满足 **Other-MCA** 的系统中，`X = 1` 存在唯一全局对外生效时刻 $t_X$，`Y = 1` 存在唯一全局对外生效时刻 $t_Y$。只要读核禁止 `R → R` 重排（x86 原生禁止；ARMv8.2+ 可用 `DMB ISHLD` 或 `LDAR` 禁止），则 Core 2 的 `(r0=1, r1=0)` 严格导出 $t_X < t_Y$，而 Core 3 的 `(r2=1, r3=0)` 严格导出 $t_Y < t_X$，逻辑矛盾！
- **非多副本原子架构（IBM POWER、旧版 ARMv7）为何允许 `IRIW`（哪怕读核毫无 `R → R` 重排）？**
  **微架构成因**：假设 Core 0 与 Core 2 共享同一物理核的 SMT 写缓冲（或位于同一 Socket 的共享 L2 节点内），Core 1 与 Core 3 位于另一 Socket。Core 0 的 `X = 1` 率先经由近端共享结构暴露给 Core 2（`r0 = 1`），尚未跨越片间互连广播至远端 Core 3（`r3 = 0`）；对称地，Core 1 的 `Y = 1` 率先暴露给同节点的 Core 3（`r2 = 1`），尚未抵达 Core 2（`r1 = 0`）。因此在 IBM POWER 上，轻量级屏障 `lwsync` **不足以**禁止 `IRIW`，必须动用全系统重量级同步指令 `sync`（`hwsync`）。

### 3.4 Load Buffering（`LB`）：弱序规范与编译器重排的隐形杀手

```c
// 初始状态：X = 0, Y = 0
// Core 0                    // Core 1
r0 = X;                      r1 = Y;
Y = 1;                       X = 1;
// 异常结果观测目标：r0 == 1 && r1 == 1
```

- **SC 与 x86-64 TSO 判定**：**禁止！** 若 `r0 = 1`，必有 `X=1` $\to$ `r0=X` $\to$ `Y=1` $\to$ `r1=Y`，形成因果闭环；且 x86 严格禁止 `R → W` 重排。
- **ARMv8 / IBM POWER / C++11 `memory_order_relaxed` 判定**：**规范层面允许！** 由于 `r0 = X` 与 `Y = 1` 之间既无数据依赖也无控制依赖，弱序模型允许 `R → W` 重排（将 `Y = 1` 提前至 `r0 = X` 之前）。尽管真实商用 CPU 硬件为杜绝“凭空生值”（Out-of-Thin-Air）悖论极少把未退休的推测 Store 提前暴露到外部缓存，但 **现代编译器（GCC / Clang / LLVM）** 在看到 `memory_order_relaxed` 时完全可能直接把 `Y = 1` 调度到 `r0 = X` 之前，从而在真实硬件上轻易复现 `(r0=1, r1=1)`！

---

## 四、同步驱动的内存模型：WO、RC、SC-for-DRF 与硬件汇编映射

### 4.1 形式化数据竞争与 Weak Ordering（WO）

既然严格 SC 令处理器利用率跌至 17%–42%，而把硬件重排细节直接暴露给业务开发者又无异于灾难，体系结构界提出了一个改变并行计算历史的核心洞察（Slides 29–31）：**绝大多数正确编写的并行程序都由“受同步保护的私有区段”与“显式同步点”交替组成**。例如在互斥锁保护的临界区内：

```c
// 线程 1                  // 线程 2
A = 1;                    lock(L);
B = 1;                    ... = A;
unlock(L);                ... = B;
```

在 `unlock(L)` 之前，`A = 1` 与 `B = 1` 是先写谁还是合并写回，对外部世界毫无影响——只要二者在释放锁 `unlock(L)` 之前全部完成即可！同理，线程 2 拿到锁 `lock(L)` 之后，读取 `A` 与 `B` 的相对先后顺序也完全可以自由乱序重叠。

为了将这种直觉严格数学化，讲义 Slide 30 给出了**数据竞争**（Data Race）的形式化定义：
1. **冲突访问**（Conflicting Accesses）：两次内存访问构成冲突，当且仅当（i）访问**同一内存地址**，且（ii）至少有一次是**写操作**。
2. **两类基本偏序**：
   - **程序序**（Program Order, `po`）：同一处理器上的先后指令顺序；
   - **依赖序**（Dependence Order, `do`）：若操作 `op2` 读取了操作 `op1` 写入的值，则记 $\text{op}_1 \xrightarrow{\text{do}} \text{op}_2$。
3. **数据竞争**（Data Race）：分属不同处理器的两次冲突访问，彼此之间**没有**被由 `po` 与 `do` 串联而成的介入访问链建立先后次序。
4. **正确同步程序**（Properly Synchronized / Data-Race-Free, DRF）：程序中所有同步操作均被显式标记，且任意跨线程的冲突普通数据访问均通过同步操作建立起有序因果链。

基于此，Dubois et al. 提出了 **弱序模型**（Weak Ordering, WO，Slide 32）：

![Slide 32：弱序模型（Weak Ordering, WO）——在相邻两个 SYNCH 同步操作之间，硬件与编译器可自由重排全部普通读写（仅保留单核依赖）；而在每次 SYNCH 操作前后，线程必须停顿排空所有先前访存，从而对正确同步程序提供与 SC 完全等价的执行结果](/assets/images/20_consistency_s32.png)

WO 的规则极其简洁：
- **在两个 `SYNCH` 之间**：全面解禁 `W→R`、`W→W`、`R→R`、`R→W` 四类重排，彻底释放乱序流水线、写缓冲与编译器调度的性能潜力；
- **在 `SYNCH` 紧前与紧后**：强制线程等待此前所有读写操作彻底完成，且不允许后续读写提前越过 `SYNCH` 启动（双向排空）。

### 4.2 Release Consistency（RC）：非对称同步与单向渗透模型

Gharachorloo et al. 进一步发现（Slide 37）：WO 把所有同步操作一视同仁地做成**双向屏障**仍然过于保守！事实上，同步操作天然具有**非对称性**：
- **`LOCK`（`ACQUIRE`）**：仅仅是**获取**对共享数据的访问权限；
- **`UNLOCK`（`RELEASE`）**：仅仅是**交出**对共享数据的访问权限。

由此诞生了现代并发硬件与高级语言内存模型的共同基石——**释放一致性**（Release Consistency, RC），其排序约束在工程界形象地称为 **单向渗透模型**（*Roach Motel* Semantics，即“只进不出”）：

```text
  [ 区段 1：临界区之前的访存 ]
        |   (在 RC 下允许向下沉入临界区！)
        v
  ==== ACQUIRE (单向屏障：严禁下方访存上浮) ====
        ^   (绝对禁止越过 ACQUIRE 上移！)
  [ 区段 2：临界区内部受锁保护的访存 ]
        v   (绝对禁止越过 RELEASE 下沉！)
  ==== RELEASE (单向屏障：严禁上方访存下沉) ====
        ^   (在 RC 下允许向上浮入临界区！)
        |
  [ 区段 3：临界区之后的访存 ]
```

- **为何允许区段 1 下移、区段 3 上移？** 把原本在锁外安全执行的无关操作拉进锁内执行，只会让它们额外享受互斥保护、缩小外部并发交错窗口，**绝不会**引入原本不存在的数据竞争，同时免去了 `LOCK` 之前等待区段 1 写缓冲排空和 `UNLOCK` 之后阻塞区段 3 发射的额外停顿。
- **为何严禁区段 2 逃逸？** 若临界区内的读写逃逸到 `ACQUIRE` 之前或 `RELEASE` 之后，就会在未持有锁的状态下裸奔暴露，瞬间酿成数据竞争！

### 4.3 硬件内存屏障真相：`MFENCE` / `LFENCE` / `SFENCE` 与高频误区

在指令集层面，硬件如何为软件提供“在气球上拧结”的能力？以 Intel x86-64 为例（Slides 33, 35, 38）：

![Slide 35：关于 MFENCE 的常见误区——MFENCE 绝非向其他线程广播推送新值的魔法同步指令，它仅仅停顿执行 MFENCE 的当前线程，在多线程时间轴上构造出跨核可观测的局部偏序分割线](/assets/images/20_consistency_s35.png)

务必彻底根除关于 `MFENCE` 的最大误解（Slide 35）：
- **错误认知**：执行 `MFENCE` 会把本核的最新数据“推送”给所有其他核心，让全系统所有线程立刻同步到最新状态。
- **微架构真相**：`MFENCE` 是一条**纯粹本地化的停顿与队列排空指令**，不会向其他核发送任何额外的“全局同步广播包”。它仅仅挂起本核后续访存发射，直到本核 **Store Buffer 全部刷入一致性域**（收齐 `Invalidate Ack` 并提交至 L1 `M` 态）且本核所有在途 `Load` 完成值绑定。由此在全局事件流中建立一道局部偏序切割线（Partial Order Cut）：本核屏障前的一切操作 $O_{\text{pre}}$ 必然全局先于屏障后的一切操作 $O_{\text{post}}$：
  $$O_{\text{pre}} \prec O_{\text{post}}$$

对照 Intel x86-64 的完整屏障与隐式屏障指令族（Slides 33, 38）：

| x86-64 指令 | 序列化约束范围 | 底层行为与实战定位 |
| :--- | :--- | :--- |
| **`MFENCE`** | 全向屏障（阻断 `W→R`、`W→W`、`R→R`、`R→W`） | 强制排空本地 Store Buffer 并等待先前 Load 完成；在 x86 TSO 上主要用于阻断 **`W → R`** 重排 |
| **`SFENCE`** | 仅序列化 Store（约束 `W→W`，不约束 Load） | 对普通 Write-Back（WB）内存几乎无用（TSO 本身已保证 `W→W`）；主要用于非临时写指令（`MOVNTI`）与 Write-Combining（WC）显存/I/O 区域 |
| **`LFENCE`** | 仅序列化 Load（不排空 Store Buffer） | 对普通 WB 内存的 `R→R` 排序在 TSO 下本已满足；现代工程中主要利用其“指令流序列化”副作用来阻断投机执行侧信道（如 Spectre v1 防护） |
| **`XCHG` / `LOCK` 前缀指令** | **隐式全向内存屏障**（等价 `MFENCE` + 原子 RMW） | 如 `xchg`、`lock cmpxchg`、`lock xadd`（Slide 33）；在许多微架构上 `lock add dword ptr [rsp], 0` 的延迟甚至低于 `MFENCE`，故 GCC/Clang 常用 `LOCK` 指令替代 `MFENCE` |

### 4.4 从 SC-for-DRF 到 C++11 内存序在 x86-64 与 ARMv8 上的汇编映射

Adve & Hill（1990）将 WO/RC 的保证升华为现代并发编程语言的最高宪法——**SC-for-DRF 定理**（Sequential Consistency for Data-Race-Free Programs）：

> 只要一个程序在顺序一致性（SC）语义下的所有可能执行路径中均不存在数据竞争（Data-Race-Free），那么该程序在遵循语言规范的任意弱序硬件平台上执行，其可观测结果**严格等价于在 SC 机器上执行**。

C++11 / C11 与 Rust 内存模型通过三条偏序关系把 SC-for-DRF 落地为精确的类型系统：
1. **Sequenced-Before**（`sb`）：单线程内按求值顺序建立的偏序；
2. **Synchronizes-With**（`sw`）：若线程 A 执行 `M.store(v, memory_order_release)`，且线程 B 执行 `M.load(memory_order_acquire)` 读到了值 `v`（或其主导的 Release Sequence 中的值），则建立跨线程同步边 $\text{Store}_A \xrightarrow{\text{sw}} \text{Load}_B$；
3. **Happens-Before**（`hb`）：由 `sb` 与 `sw` 复合形成的传递闭包：

$$a \xrightarrow{\text{sb}} b \;\land\; b \xrightarrow{\text{sw}} c \;\land\; c \xrightarrow{\text{sb}} d \;\implies\; a \xrightarrow{\text{hb}} d$$

理解**为什么同一份无锁代码在 x86-64 上健步如飞、移植到 ARMv8 服务器（如 AWS Graviton / Apple Silicon）却可能突然暴露隐蔽 Bug 或性能陡降**，关键就在下面这张 C++11 原子操作编译映射总表：

| C++11 原子操作 | 语义约束 | x86-64（TSO）典型汇编 | ARMv8（AArch64）典型汇编 | 微架构周期与硬件开销深度解析 |
| :--- | :--- | :--- | :--- | :--- |
| `load(relaxed)` | 仅单地址原子性，无跨地址序 | `MOV reg, [mem]` | `LDR reg, [mem]` | 零额外硬件屏障，仅保证对齐访存原子不撕裂 |
| `store(relaxed)` | 仅单地址原子性，无跨地址序 | `MOV [mem], reg` | `STR reg, [mem]` | 直接入写缓冲，允许完全乱序刷出 |
| `load(acquire)` | 阻断后续 `R`/`W` 上浮（禁 `R→R`, `R→W`） | **`MOV reg, [mem]`**（零硬件额外开销！） | **`LDAR reg, [mem]`**（Load-Acquire） | x86 TSO 硬件天生禁止 `R→R` 与 `R→W`，仅需阻止编译器重排；ARMv8 必须发射 `LDAR` 禁止后续访存提前 |
| `store(release)` | 阻断先前 `R`/`W` 下沉（禁 `R→W`, `W→W`） | **`MOV [mem], reg`**（零硬件额外开销！） | **`STLR reg, [mem]`**（Store-Release） | x86 TSO 天生禁止 `R→W` 与 FIFO 保证 `W→W`，零硬件指令开销；ARMv8 必须发射 `STLR` 等待先前访存完成 |
| `load(seq_cst)` | 全局 SC 单一全序 + Acquire | **`MOV reg, [mem]`**（与 `store(seq_cst)` 配套） | **`LDAR reg, [mem]`** | x86 只需在写端排空 Store Buffer 即可封死 `W→R`；ARMv8 依赖 `STLR → LDAR` 原生硬件保序 |
| `store(seq_cst)` | 全局 SC 单一全序 + Release + 禁 `W→R` | **`XCHG [mem], reg`**（或 `MOV + MFENCE`） | **`STLR reg, [mem]`** | **性能悬崖点**：x86 上 `store(seq_cst)` 必须执行隐含 `LOCK` 的 `XCHG` 或 `MFENCE` 排空 Store Buffer（开销约 **$20\text{--}40$ 周期**），而 `store(release)` 仅为免费 `MOV`！ |
| `atomic_thread_fence(seq_cst)` | 独立全向内存屏障 | **`MFENCE`**（或 `LOCK OR [rsp], 0`） | **`DMB ISH`** | 强行停顿本地流水线、排空 Store Buffer 并约束同步域 |

<div class="callout" markdown="1">
<strong>架构精妙设计 · 为什么 ARMv8 用单条 `STLR` / `LDAR` 就能实现 `seq_cst` 而无需全核 `DMB ISH`？</strong>

ARMv8 ISA 专门在硬件层面实现了 **RCsc**（Release Consistency with Sequentially Consistent Synchronization）：除了 `LDAR` 承担单向 Acquire、`STLR` 承担单向 Release 之外，ARMv8 架构规范**额外强约束程序序上 `STLR` 之后的 `LDAR` 绝不重排**（原生阻断 `STLR → LDAR` 的 `W → R` 越界）！此外，ARMv8.3 新增了更轻量的 `LDAPR`（对应 **RCpc** 语义，允许 `STLR → LDAPR` 重排），专门用于加速 C++11 的 `memory_order_acquire` 读操作，无需为 `acquire` 支付 `seq_cst` 的额外排序税。
</div>

<div class="callout" markdown="1">
<strong>致命工程陷阱 · 切勿在 C/C++ 中用 `volatile` 充当线程同步原语（Slide 39 警示延伸）</strong>

在 C/C++ 标准中，`volatile` 的唯一职责是告诉编译器“不要把该地址缓存到寄存器中，也不要消除或合并相邻的 `volatile` 读写”（专为硬件 MMIO 寄存器与 `sig_atomic_t` 信号处理设计）。它**完全不具备**跨线程同步能力：
1. 不保证跨缓存行或非对齐读写的原子性；
2. 绝不生成 `MFENCE`、`XCHG`、`LDAR`、`STLR` 或 `DMB` 硬件内存屏障；
3. **甚至不阻止编译器把普通非 `volatile` 变量越过 `volatile` 标志变量进行重排**！

因此，如讲义 Slide 39 强调的黄金法则：**永远不要用普通内存读写（含 `volatile`）手搓同步协议；请务必使用封装完备的同步库（如互斥锁、条件变量，详见 [Lecture 16 同步原语](../16_synchronization/)）或 C++11 `<atomic>` 原子原语（详见 [Lecture 17 无锁数据结构](../17_lockfree/)）。**
</div>

---

## 五、互动实验指导与工程自测思考题

在展开下列自测题前，建议先结合本文第一节的 **MSI / MESI 与 Directory 交互状态机** 完成一项思维对照实验：点击切换 `MSI: PrWr (S→M)`（发射 `BusRdX`）与 `Directory: 3-Hop 读脏行`，估算这两类跨核事务在片上网络中的延迟量级，然后反推：
1. 若 Core 0 每次 `PrWr (S→M)` 都要原地干等 `BusRdX` 收齐所有 `Invalidate Ack` 才能发射下一条 `Load`，处理器利用率为何必然跌向 Slide 26 的 17%–42%？
2. 若 Core 0 为掩盖该延迟把写请求放入 Store Buffer，哪些 Litmus Test（`SB`、`MP`、`WRC`、`IRIW`）会立刻开始暴露非 SC 结果，哪些依然保持安全？

完成思考后，依次挑战以下五道覆盖讲义全部难点的工程自测题（点击展开完整推导与解答）：

<details class="problem-details">
<summary>自测题 1（Slide 5 深化）：奇偶交错观测判定与单地址 Coherence vs 跨地址 Consistency 辨析</summary>
<div class="details-body" markdown="1">

**题目**：
回顾讲义 Slide 5 的三线程程序（初始 `X = 0`；Thread 0 依次向 `X` 写入偶数 `0, 2, 4, ...`；Thread 1 依次向 `X` 写入奇数 `1, 3, 5, ...`；Thread 2 依次读出 `A = X; B = X; C = X;`）：
1. 若系统满足顺序一致性（SC），观测结果 `(4, 4, 2)`、`(4, 8, 1)`、`(9, 12, 3)`、`(0, 1, 0)` 中哪些合法、哪些非法？请给出严格的交错序构造或反证。
2. 思考一个更深层的体系结构问题：上述三线程程序全程**仅访问了单个共享变量 `X`**。在一台**支持完美缓存一致性、但采用极弱内存一致性模型**（如允许全部四类重排的 ARMv8）的无屏障处理器上，Thread 2 是否可能观测到非法结果 `(9, 12, 3)`？为什么？

---

**解析与推导**：

1. **SC 合法性逐一判定**：
   - **`(4, 4, 2)` — 非法！** 偶数子序列为 `(4, 4, 2)`，发生了从 `4` 倒退回 `2` 的逆序，违背 Thread 0 的程序序。
   - **`(4, 8, 1)` — 合法！** 存在合法交错序：
     `T0: X=0 → T0: X=2 → T0: X=4 → T2: A=X(4) → T0: X=6 → T0: X=8 → T2: B=X(8) → T1: X=1 → T2: C=X(1)`。
   - **`(9, 12, 3)` — 非法！** 奇数子序列为 `(9, 3)`，违背 Thread 1 的程序序（`X=3` 必先于 `X=9`）。
   - **`(0, 1, 0)` — 合法吗？注意初始值陷阱！** 关键看 `0` 是初始值还是 Thread 0 在 `i=0` 时写入的 `X=0`！由于 Thread 0 的循环从 `i=0` 开始执行 `X = 0`，存在合法交错序：
     `[初始 X=0] → T2: A=X(0) → T1: X=1 → T2: B=X(1) → T0: X=0 → T2: C=X(0)`！
     如果 Thread 0 的循环改为从 `i=2` 开始（不再写 `0`），那么 `(0, 1, 0)` 才会变为非法（因为初始值被 `X=1` 覆写后绝不可能复活）。

2. **单地址在弱序 ARMv8 上是否会出现 `(9, 12, 3)`？答案：绝对不会！**
   - **本质原因**：所有线程只访问**同一个内存地址 `X`**！现代一切共享内存架构（包括最弱的 ARMv8 与 IBM POWER）都强制满足 **Per-Location Coherence**（单地址一致性，即单地址上的 SC）：
     - Thread 1 对同一地址 `X` 的两次写 `X=3` 与 `X=9` 在写缓冲中**绝不允许**乱序覆盖（同地址 `W→W` 必须保序，否则单核语义即崩塌）；
     - Thread 2 对同一地址 `X` 的连续读取必须遵守 **Read-Read Coherence**（同地址 `R→R` 绝不能倒退观测旧值）。
   - **重要教学结论**：Slide 5 用单变量 `X` 帮我们建立“线程交错序（HSO）”的直觉，但严格来说，**真正区分不同内存一致性模型（SC / TSO / PSO / Relaxed）的试金石，必然涉及至少两个不同的内存地址**（如 `A` 与 `Ready`，或 `want[0]` 与 `want[1]`）。

</div>
</details>

<details class="problem-details">
<summary>自测题 2（Slide 39 必做原题）：全平台修复 Peterson 互斥锁（x86-64 TSO vs ARMv8 vs C++11）</summary>
<div class="details-body" markdown="1">

**题目（对应讲义 Slide 39 读者练习）**：
考察经典的双线程 Peterson 互斥算法（线程 `i` 与对方线程 `j = 1 - i`，初始 `want[0] = want[1] = false, turn = 0`）：

```c
want[i] = true;                  // (1) Store want[i]
turn = j;                        // (2) Store turn
while (want[j] && turn == j)     // (3) Load want[j], (4) Load turn
    continue;
/* ... critical section ... */   // (5) 临界区读写
want[i] = false;                 // (6) Store want[i]
```

1. 在 **x86-64（TSO）** 上，哪一对访存重排会导致互斥彻底失效？应当在何处插入何种**最小开销**的硬件屏障？为什么 `SFENCE` 与 `LFENCE` 在此处均无能为力？
2. 在 **ARMv8（Relaxed）** 上，除了上述重排之外，如果仅仅在 `(2)` 和 `(3)` 之间加屏障、却允许 `(1) want[i] = true` 与 `(2) turn = j` 发生 `W → W` 重排，互斥依然会失效吗？请构造一条反例轨迹！
3. 给出跨平台完全正确、无数据竞争的 **C++11 `<atomic>`** 最小完备实现。

---

**解析与推导**：

1. **x86-64（TSO）失效分析与最小修复**：
   - **唯一致命硬件重排**：`(2) Store turn`（连同 `(1) Store want[i]`）与 `(3) Load want[j]` 之间构成跨地址 **`W → R` 对**！在 TSO 硬件上，线程 0 将 `want[0]=true` 与 `turn=1` 压入 Store Buffer 尚未刷出，就直接绕过写缓冲读到旧值 `want[1]==false`；对称地，线程 1 也绕过写缓冲读到旧值 `want[0]==false`。两线程同时跳出 `while` 循环闯入临界区（本质退化为 `SB` 异常）。
   - **其他序在 x86 TSO 下是否安全？** `(1)→(2)` 是 `W→W`、`(3)/(4)→(5)` 是 `R→R/W`、`(5)→(6)` 是 `R/W→W`，x86 TSO 硬件全部原生保证（但仍需加编译器屏障如 `asm volatile("" ::: "memory")` 防止编译器将临界区代码移出）。
   - **x86 最小硬件修复**：在 `(2)` 与 `(3)` 之间插入**一条 `MFENCE`**（或用 `XCHG` 执行 `(2) turn = j`）。
   - **为何 `SFENCE` 和 `LFENCE` 均无效？** `SFENCE` 只约束 `W→W`（无法阻止后续 `Load want[j]` 绕过 Store Buffer 提前读）；`LFENCE` 只约束 `R→R`（不等待先前的 `Store` 从 Store Buffer 排空）。唯有 `MFENCE`（或 `LOCK` 前缀指令）能排空写缓冲并阻断 `W → R`！

2. **ARMv8 上 `(1) → (2)` 发生 `W → W` 重排的互斥崩塌反例**：
   **必然失效！** 假设 `(1) want[0] = true` 被延迟到 `(2) turn = 1` 之后才对外可见，考察以下交错轨迹：
   - **Step 1**：线程 0 先对外暴露 `(2) turn = 1`（而 `want[0]` 仍滞留在写缓冲中，对外仍为 `false`）；
   - **Step 2**：线程 1 依次执行 `want[1] = true`、`turn = 0`（覆盖了 `turn`！），随后读取 `want[0]` 看到 **`false`**，立即进入临界区；
   - **Step 3**：线程 0 此时刷出 `want[0] = true`，再执行 `while (want[1] && turn == 1)`，读到 `turn == 0`（已被线程 1 改写），条件为假，**线程 0 也立即闯入临界区**！互斥宣告破产！
   - 因此，在弱序架构上，`(1) want[i] = true` **必须严格先于** `(2) turn = j` 对外可见，同时二者又必须严格先于 `(3) Load want[j]` 完成。

3. **跨平台 C++11 `<atomic>` 标准正确实现**：
   为了同时保证 `(1)→(2)` 有序、`(2)→(3)` 构成 `seq_cst` 互锁（禁止 `SB`）、`(3)/(4)→(5)` Acquire 保护与 `(5)→(6)` Release 保护，最简洁且高效的工业级写法为利用 `exchange(j, memory_order_seq_cst)`：
   ```cpp
   #include <atomic>

   std::atomic<bool> want[2] = {false, false};
   std::atomic<int>  turn{0};

   void lock(int i) {
       int j = 1 - i;
       // (1) relaxed 写 want[i]；下方 (2) 的 seq_cst RMW 兼具 release 语义，
       //     强制 want[i] = true 在 turn = j 之前对外可见！
       want[i].store(true, std::memory_order_relaxed);
       // (2) 原子交换写入 turn = j 并施加全向 seq_cst 屏障：
       //     既阻止 (1) 下沉，又与对方 (3) 的 seq_cst 读共同建立全局 SC 序，封死 W->R！
       turn.exchange(j, std::memory_order_seq_cst);
       // (3)(4) want[j] 需 seq_cst（匹配 SC 互锁且隐含 acquire 防止临界区上浮）；
       //        turn 在同一 seq_cst 屏障之后且与 turn.exchange 构成单地址一致性，relaxed 即可
       while (want[j].load(std::memory_order_seq_cst) &&
              turn.load(std::memory_order_relaxed) == j) {
           // busy wait
       }
   }

   void unlock(int i) {
       // (6) release 语义：确保临界区内全部读写完成之后再释放锁
       want[i].store(false, std::memory_order_release);
   }
   ```
   **验证**：在 x86-64 上，上述 `lock` 恰好编译为 1 条 `MOV` + 1 条 `XCHG` + 普通 `MOV` 循环，`unlock` 编译为 1 条免费 `MOV`——与手写最优汇编完全一致！在 ARMv8 上，`exchange(seq_cst)` 编译为 `SWPAL`/`LDAXR+STLXR`，`load(seq_cst)` 编译为 `LDAR`，`store(release)` 编译为 `STLR`，全平台零漏洞。

</div>
</details>

<details class="problem-details">
<summary>自测题 3（Slide 36 & 37 综合）：MP 六点屏障定位穷举反证与 `RELEASE → ACQUIRE` 单向穿透陷阱</summary>
<div class="details-body" markdown="1">

**题目**：
1. 在 Slide 36 的 `MP` 案例（`P0: [1] A=1; [2] Ready=1; [3]` 与 `P1: [4] x=Ready; [5] y=A; [6]`）中，证明为何在 `[1]`、`[3]`、`[4]`、`[6]` 四个位置插入 `MFENCE` 对阻止 `(x=1, y=0)` 毫无作用，且 `[2]` 与 `[5]` 缺一不可。
2. 考察同一线程连续执行两个独立临界区时，Release Consistency（纯 `acquire`/`release`，非 `seq_cst`）下的指令重排合法性：
   ```c
   // 临界区 1 尾声：
   X = 1;           // (a)
   RELEASE(L1);     // (b) 对应 store(memory_order_release)
   // 临界区 2 开端：
   ACQUIRE(L2);     // (c) 对应 load(memory_order_acquire)
   r = Y;           // (d)
   ```
   请问 `(c) ACQUIRE(L2)` 能否合法地重排到 `(b) RELEASE(L1)` 之前？如果能，这会破坏什么并发模式？

---

**解析与推导**：

1. **Slide 36 六个候选位置的穷举证明**：
   - **`[1]`（`A=1` 之前）**：仅隔离比 `A=1` 更早的访存，丝毫不阻止 `A=1` 与 `Ready=1` 之间的 `W→W` 重排；
   - **`[3]`（`Ready=1` 之后）**：屏障执行时，`Ready=1` 可能早已抢在 `A=1` 之前刷入 L1 并被 `P1` 读走，亡羊补牢为时已晚；
   - **`[4]`（`x=Ready` 之前）**：屏障执行结束后，`P1` 依然可以在读取 `Ready` 时乱序推测提前读取 `y=A`，或者从尚未排空的 Invalidation Queue 命中 `A` 的旧副本；
   - **`[6]`（`y=A` 之后）**：屏障到达时，`y` 的寄存器早已绑定旧值 `0`；
   - **唯一最小正确解**：必须同时在 **`[2]`**（阻断发送端 `A=1` 与 `Ready=1` 的 `W→W` 重排）与 **`[5]`**（阻断接收端 `x=Ready` 与 `y=A` 的 `R→R` 重排及排空 Invalidation Queue）放置屏障。

2. **`RELEASE` 紧跟 `ACQUIRE` 的“双向穿透”陷阱**：
   - **结论：完全合法！** 依据 Release Consistency 的单向渗透定义：
     - `RELEASE(L1)` 只阻挡**其上方的访存**（如 `X=1`）下沉到它之后，**并不阻挡**其下方的访存上浮到它之前；
     - `ACQUIRE(L2)` 只阻挡**其下方的访存**（如 `r=Y`）上浮到它之前，**并不阻挡**其上方的访存下沉到它之后！
   - 因此，在纯 **RCpc** 语义（以及 x86 TSO 将 `store(release)` 编译为普通 `MOV`、`load(acquire)` 编译为普通 `MOV` 的实现）下，`(c) ACQUIRE(L2)` 这条读指令可以合法地绕过 Store Buffer 中的 `(b) RELEASE(L1)` 写指令提前执行（即 `W→R` 重排），进而把整个临界区 2 的开端与临界区 1 的尾声交错重叠！
   - **工程后果**：
     - 若 `L1` 与 `L2` 保护互不相干的数据结构，这种重叠完全合法且提升吞吐（锁内保护只会更紧）；
     - 若双线程试图借助 `L1` 与 `L2` 构造类似 `SB` / Dekker 的跨锁全局顺序协议（线程 0 `RELEASE(L1)` 后立即探测 `ACQUIRE(L2)`，线程 1 `RELEASE(L2)` 后立即探测 `ACQUIRE(L1)`），仅靠 `acquire`/`release` 会出现双双读到旧值的非 SC 异常！此时必须将 `L1`/`L2` 的同步操作升级为 `memory_order_seq_cst`（在 x86 上插入 `XCHG`/`MFENCE`，在 ARMv8 上触发 `STLR → LDAR` 的 RCsc 硬件保序）来焊死 `RELEASE → ACQUIRE` 之间的裂缝。

</div>
</details>

<details class="problem-details">
<summary>自测题 4（微架构与性能量化）：破除 `MFENCE` 推送误区与 `seq_cst` vs `acq_rel` 跨平台开销核算</summary>
<div class="details-body" markdown="1">

**题目**：
某高性能无锁单生产者-单消费者环形队列（SPSC Ring Buffer）在每次入队（Enqueue）与出队（Dequeue）的临界路径上各包含 1 次原子写（更新 `tail` / `head`）与 1 次原子读（检查对方指针）。
1. 某工程师认为：“在 ARMv8 上，只要生产者在更新 `tail` 前执行一次重量级 `DMB ISH` 把数据推送给消费者，消费者读取 `tail` 后就不需要任何 `LDAR` 或 `DMB` 屏障了。”请用 Slide 35 的微架构原理解释该观点为何彻底错误。
2. 若将该 SPSC 队列的内存序从全套 `memory_order_seq_cst` 精确降级为 `memory_order_release`（写指针）+ `memory_order_acquire`（读指针），在 **x86-64** 与 **ARMv8.2** 两类服务器上分别会产生怎样的汇编变化与吞吐量收益？

---

**解析与推导**：

1. **反驳“单边重屏障推送”谬误（Slide 35）**：
   - 如 Slide 35 所示，`MFENCE` / `DMB ISH` **绝不会**向消费者核心主动推送新值，也不会强制消费者排空其自身的 Invalidation Queue 或取消其乱序推测加载！
   - 生产者端的 `DMB ISH` 仅在**生产者本地气球**上拧了一道结，保证 `buffer[slot] = data` 的写操作先于 `tail = next` 进入全局一致性域；但**消费者本地气球上没有结**——消费者完全可能推测性地提前从本地 L1 读出旧的 `buffer[slot]`（或者从尚未被 Invalidation Queue 清理的陈旧缓存行读出旧数据），然后再读到新的 `tail = next`！
   - 只要消费者侧缺少 Acquire 约束（`LDAR` 或 `DMB ISHLD`），SPSC 队列就会发生静默数据损坏。

2. **`seq_cst` 降级为 `acq_rel` 的跨平台量化收益对比**：
   - **在 x86-64（TSO）上 — 收益极其巨大！**
     - `seq_cst` 版本：每次 `tail.store(next, seq_cst)` 与 `head.store(next, seq_cst)` 都会编译为 `XCHG`（或 `MOV + MFENCE`），强行排空整条 Store Buffer 并阻塞乱序发射，单次入队/出队凭空多出约 **$20\text{--}40$ 个时钟周期**的序列化停顿；
     - `acq_rel` 版本：由于 x86 TSO 原生保证 `W→W`、`R→R` 与 `R→W`，`store(release)` 与 `load(acquire)` 均退化为**零额外硬件开销的普通 `MOV`**！在高吞吐微基准测试中，单核 SPSC 吞吐量往往可直接提升 **$2\times \text{--} 4\times$**！
   - **在 ARMv8.2（AArch64）上 — 收益较小（需到 ARMv8.3 `LDAPR` 才显露）**：
     - ARMv8.2 中，`load(seq_cst)` 与 `load(acquire)` 均编译为 `LDAR`，`store(seq_cst)` 与 `store(release)` 均编译为 `STLR`——二者生成的**机器码完全一致**，因此吞吐几乎无差异；
     - 在支持 ARMv8.3（`FEAT_LRCPC`）的处理器上，`load(acquire)` 可进一步降级为轻量级 `LDAPR`（RCpc 语义，不再等待前一条 `STLR` 排空），从而在高频读写交替的环形队列上进一步释放延迟隐藏空间。

</div>
</details>

<details class="problem-details">
<summary>自测题 5（高级 Litmus 诊断）：三核 `WRC`（Slide 18）与四核 `IRIW` 的硬件对比与 C++11 传递链修复</summary>
<div class="details-body" markdown="1">

**题目**：
回顾本文第三节的 `WRC`（`C0: A=1`；`C1: r0=A; B=1`；`C2: r1=B; r2=A`；目标 `r0=1, r1=1, r2=0`）与 `IRIW`（`C0: X=1`；`C1: Y=1`；`C2: r0=X; r1=Y`；`C3: r2=Y; r3=X`；目标 `r0=1, r1=0, r2=1, r3=0`）。
1. 为什么在 C++11 中，给 `WRC` 的三个核心配置成对的 `release` / `acquire` 即可在**包括非多副本原子架构 IBM POWER 在内的全部硬件平台**上彻底禁止 `(1, 1, 0)`？请写出各操作的最小内存序与 `happens-before` 推导链。
2. 若在 `IRIW` 中，仅将 `C0`、`C1` 的写设为 `memory_order_release`，并将 `C2`、`C3` 的全部读设为 `memory_order_acquire`，C++11 内存模型能否禁止 `(1, 0, 1, 0)`？请说明理由并给出正确修复方案。

---

**解析与推导**：

1. **`WRC` 的 C++11 最小修复与累积传递性（Cumulativity）**：
   - **最小完备内存序**：
     - Core 0：`A.store(1, std::memory_order_release);`
     - Core 1：`r0 = A.load(std::memory_order_acquire);` 随后 `B.store(1, std::memory_order_release);`
     - Core 2：`r1 = B.load(std::memory_order_acquire);` 随后 `r2 = A.load(std::memory_order_relaxed);`
   - **Happens-Before 严格推导**：
     当观测到 `r0 == 1` 且 `r1 == 1` 时，必有：
     $$(\text{C0: } A=1) \xrightarrow{\text{sw}} (\text{C1: } r_0=A) \xrightarrow{\text{sb}} (\text{C1: } B=1) \xrightarrow{\text{sw}} (\text{C2: } r_1=B) \xrightarrow{\text{sb}} (\text{C2: } r_2=A)$$
     由 `happens-before` 的传递性直接导出 $(\text{C0: } A=1) \xrightarrow{\text{hb}} (\text{C2: } r_2=A)$，因此 `r2` 必然读到 `1`，彻底封杀 `(1, 1, 0)`！
   - **为何连非 MCA 的 IBM POWER 也能被 `release`/`acquire` 封杀？** 在 IBM POWER 上，C++11 的 `store(release)` 会编译为 **`lwsync + st`**。`lwsync` 具备**累积性**（A-cumulativity）：当 Core 1 读到 Core 0 的 `A=1` 后执行 `lwsync`，硬件保证 Core 0 的 `A=1` 必须在 Core 1 的 `B=1` 对任何其他核（包括 Core 2）可见之前先向全系统传播可见！

2. **`IRIW` 用纯 `release` / `acquire` 为何依然无法禁止 `(1, 0, 1, 0)`？**
   - **核心原因**：在 `IRIW` 中，Core 0 写入 `X=1` 与 Core 1 写入 `Y=1` 彼此完全独立，**二者之间没有任何 `synchronizes-with` 边相连**！
     - `C0: X=1 (release)` 与 `C2: r0=X (acquire)` 只建立了 `C0 → C2` 的同步；
     - `C1: Y=1 (release)` 与 `C3: r2=Y (acquire)` 只建立了 `C1 → C3` 的同步；
     - 两条同步链彼此平行，**C++11 的 `release`/`acquire` 语义根本不要求两个无因果关系的独立写入在全球所有观察者眼中呈现一致的先后次序**！因此，在非多副本原子架构（如 IBM POWER）上，编译器将 `release`/`acquire` 映射为 `lwsync` 后，依然合法地允许 `IRIW` 产出 `(1, 0, 1, 0)`！
   - **正确修复方案**：必须将四核涉及的 `X`、`Y` 读写全部升级为 **`std::memory_order_seq_cst`**！此时 C++11 强约束所有 `seq_cst` 操作纳入单一全局全序 $S$（在 IBM POWER 上编译器会发射重量级 `sync` 指令），确保 `X=1` 与 `Y=1` 在全局全序 $S$ 中必居其一在前，从而彻底禁止 `IRIW` 异常。

</div>
</details>
