本讲对应 CMU 15-418 / 15-618（Fall 2026）`10_cachecoherence.pdf`（课件编号 Lecture 12，共 62 页幻灯片），系统阐述共享内存多处理器中的**基于监听的缓存一致性**（Snooping-Based Cache Coherence）机制。内容依次涵盖单核缓存设计回顾、多核私有缓存与单核 DMA 引发的一致性问题、缓存一致性的形式化定义、写直达失效协议、写回式 **MSI / MESI / MESIF / MOESI** 协议演进、多级缓存层次中的包含性维护、面向程序员的**伪共享**性能分析，以及拓展专题中的 **Dragon** 写更新协议和 **NVIDIA GPU** 非一致 L1 缓存架构。

---

## 一、课程导言与单核缓存设计回顾（Slides 01–05）

### Slide 01 · 课程封面——基于监听的缓存一致性

![Slide 01：课程封面——基于监听的缓存一致性](/assets/slides/10_cachecoherence/slide-01.jpg)

- **课程名称**：Parallel Computer Architecture and Programming（并行计算机体系结构与编程）
- **课程编号与学期**：CMU 15-418 / 15-618，Fall 2026
- **本讲主题**：Lecture 12：基于监听的缓存一致性（Snooping-Based Cache Coherence）

---

### Slide 02 · 课程日程提醒

![Slide 02：课程日程提醒](/assets/slides/10_cachecoherence/slide-02.jpg)

**课程提醒（Reminders）**：

- **WA 1**（书面作业 1）：周二（Tuesday）截止。
- **CUDA Asst 2**（CUDA 编程作业 2）：周三（Wednesday）截止。
- **Exam 1**（第一次考试）：下周，9 月 25 日（9/25）。
  - 考试范围：截至考前讲授的全部内容（Everything up to exam）。

---

### Slide 03 · 学习目标

![Slide 03：学习目标](/assets/slides/10_cachecoherence/slide-03.jpg)

**本讲学习目标（Learning Objectives）**：

- **为什么缓存会使并行系统中的内存访问变得困难？**（Why do caches make memory accesses in a parallel system difficult?）
- **硬件如何提供协调机制，以维护软件对内存行为的预期？**（How does hardware provide coordination to preserve software expectations of memory?）
- **硬件抽象会在何时暴露给软件？**（When are the hardware abstractions exposed to software?）

---

### Slide 04 · 缓存设计回顾

![Slide 04：缓存设计回顾](/assets/slides/10_cachecoherence/slide-04.jpg)

**示例情境**：假设你的代码执行语句 `int x = 1;`（为简化起见，假设变量 `x` 对应主存地址 `0x12345604`，并未存放在寄存器中）。

**图示解析——单个缓存行（One cache line）结构**：

- 缓存行自左向右依次由三部分组成：
  1. **行状态位（Line state）**：最左侧单独标出的一位为**脏位（Dirty bit）**（图中以红色箭头标注）。
  2. **标签（Tag）**：用于标识该缓存行对应主存地址的高位部分。
  3. **数据区（Data）**：在现代 Intel 处理器上为 **64 字节**，从 **行内第 0 字节（Byte 0 of line）** 延伸至 **行内第 63 字节（Byte 63 of line）**。
- 由于 `x` 位于地址 `0x12345604`（偏移量为 4 字节）且采用小端序存储 32 位整数 `1`，图中偏移 4 至 7 的 4 个字节被高亮为橙色，其字节内容依次为 `1`、`0`、`0`、`0`。

**基础概念回顾（Review）**：

- **写回（write back）缓存与写直达（write-through）缓存的区别是什么？**
  - 写回缓存仅更新本地缓存行并置脏位，直到替换或被要求刷出时才写回主存；写直达缓存每次写操作都会同步将修改写入下级存储（主存）。
- **写分配（write-allocate，幻灯片原文简写为 allocate）与写不分配（write-no-allocate）缓存又有什么区别？**
  - 写分配缓存在发生写缺失时先将目标缓存行从主存调入本地缓存再执行修改；写不分配缓存在写缺失时直接写入下级存储而不在本地缓存分配行。

---

### Slide 05 · 单核写分配、写回缓存的写缺失行为回顾

![Slide 05：单核写分配、写回缓存的写缺失行为回顾](/assets/slides/10_cachecoherence/slide-05.jpg)

**回顾：写分配、写回缓存在写缺失时的行为（单处理器情形）**

**示例**：处理器执行 `int x = 1;`

1. 处理器向一个当前**未驻留在缓存中**的地址发起写操作。
2. 缓存在缓存阵列中选择一个位置用于安放该缓存行；如果该位置当前存放着一个**脏行（dirty line）**，则先将该脏行写回主存。
3. 缓存从主存中加载目标地址所在的完整缓存行（即“在缓存中分配该行”，allocates line in cache）。
4. 更新该缓存行内对应的 **32 位（32 bits）** 数据。
5. 将该缓存行标记为**脏（dirty）**。

**底部图示**：展示与上页一致的缓存行结构——左侧为包含**脏位**（Dirty bit）的**行状态**（Line state），中间为**标签**（Tag），右侧为 **64 字节数据区**（Data，现代 Intel 处理器标准）。

---

## 二、共享内存多处理器与缓存一致性问题（Slides 06–12）

### Slide 06 · 共享内存多处理器模型

![Slide 06：共享内存多处理器模型](/assets/slides/10_cachecoherence/slide-06.jpg)

- **处理器对共享变量进行读写**：
  - 更准确地说，各处理器向内存系统发射 `load`（加载）和 `store`（存储）指令。
- **对内存系统的合理预期（A reasonable expectation of memory）**：
  - 读取地址 `X` 处的值，应当返回**任意处理器**最后一次写入地址 `X` 的**最新值**（the last value written to address X *by any processor*）。

**架构图示**：四个处理器（Processor）通过一条共享互连（Interconnect）连接到统一的主存（Memory）与输入输出子系统（I/O），构成“四个处理器及其共享地址空间的简化视图”（A simple view of four processors and their shared address space）。

---

### Slide 07 · 缓存一致性问题与不一致追踪示例

![Slide 07：缓存一致性问题与不一致追踪示例](/assets/slides/10_cachecoherence/slide-07.jpg)

- **现实背景**：现代处理器会将主存中的内容复制到各自的本地缓存中。
- **核心问题**：不同处理器可能会对**同一个内存地址**观察到**不同的值**。

**架构图与前置假设**：

- 四个处理器（P1–P4）各自内置一个私有缓存（Cache），通过互连（Interconnect）访问共享主存（Memory），主存中存放变量 `int foo;`（存储于地址 `X`）。
- 右侧表格展示变量 `foo`（地址 `X`）在主存及各处理器私有缓存中的数值变化。
- 假设地址 `X` 的初始值为 `0`。
- 假设各处理器缓存采用**写回**（write-back）策略（且未启用一致性协议）。

**访存轨迹追踪表**：

| 动作（Action） | `P1 $` | `P2 $` | `P3 $` | `P4 $` | `mem[X]` | 图示标注与说明 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| 初始状态 | — | — | — | — | `0` | 仅主存保存初始值 `0` |
| `P1 load X` | **`0`**（红框 `miss`） | — | — | — | `0` | P1 缺失，从主存读入 `0` |
| `P2 load X` | `0` | **`0`**（红框 `miss`） | — | — | `0` | P2 缺失，从主存读入 `0` |
| `P1 store X` | **`1`**（红字） | `0` | — | — | `0` | P1 写入 `1`；写回缓存不更新主存 |
| `P3 load X` | `1` | `0` | **`0`**（红框 `miss`） | — | `0` | P3 缺失，从主存读到过期值 `0` |
| `P3 store X` | `1` | `0` | **`2`**（红字） | — | `0` | P3 写入 `2`；系统同时存在 `0`、`1`、`2` |
| `P2 load X` | `1` | **`0`**（红框 `hit`） | `2` | — | `0` | P2 本地命中，读出陈旧值 `0` |
| `P1 load Y`（假设该加载导致 `X` 被替换出缓存） | — | `0` | `2` | — | **`1`**（红字） | P1 替换脏行并写回主存，`mem[X]` 变为 `1`，而 P2 仍为 `0`、P3 仍为 `2` |

---

### Slide 08 · 缓存一致性并非互斥问题

![Slide 08：缓存一致性并非互斥问题](/assets/slides/10_cachecoherence/slide-08.jpg)

承接 Slide 07 的相同架构图与访存追踪表，页面右上角提出两个直击本质的问题并给出明确回答：

- **这是一个互斥（mutual exclusion）问题吗？**
- **你能通过在程序中加锁（adding locks）来修复这个问题吗？**
- **答案：不能！（NO!）**
  - 这一问题的根源在于地址 `X` 的数据被**复制到了各个本地缓存中**——这是底层**硬件实现细节**（a hardware implementation detail）所引发的副本不一致，单靠软件互斥锁将访存操作串行化，并不能消除各处理器本地缓存中已存在的过期副本。

---

### Slide 09 · 内存一致性问题的本质

![Slide 09：内存一致性问题的本质](/assets/slides/10_cachecoherence/slide-09.jpg)

- **内存系统的直觉行为**：读取地址 `X` 处的值，应当返回**任意处理器**最后一次写入地址 `X` 的值。
- **内存一致性问题之所以存在**，是因为系统中同时存在**全局存储**（主存，main memory）与**每处理器本地存储**（处理器缓存，processor caches），二者共同承载着单一共享地址空间的**抽象**（abstraction）。

---

### Slide 10 · Intel CPU（2024 年前）的缓存层次结构

![Slide 10：Intel CPU（2024 年前）的缓存层次结构](/assets/slides/10_cachecoherence/slide-10.jpg)

**架构总览**：以 2024 年之前的经典四核 Intel CPU 为例，全层级**缓存行大小均为 64 字节**（64 byte cache line size）。四个处理器核心（Core）自下而上依次连接各自的私有 L1 数据缓存、私有 L2 缓存，再通过**环形互连**（Ring Interconnect）接入整颗芯片共享的、按每核一个存储体（One bank per core）划分的 **共享 L3 缓存**（Shared L3 Cache）。

**各层级微架构参数汇总**：

| 缓存层级 | 共享范围 | 容量 | 组相联度与写/包含策略 | 吞吐带宽 | 访问延迟 | 最大未完成缺失数 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **L1**（L1 Data Cache） | 每核私有（private per core） | 32 KB | 8 路组相联，写回（write back） | 每周期 $2 \times 16\text{B}$ 读 + $1 \times 16\text{B}$ 写 | 4–6 周期 | 最多 10 个未完成缺失 |
| **L2**（L2 Cache） | 每核私有（private per core） | 256 KB | 8 路组相联，写回（write back） | 32 B / 周期 | 12 周期 | 最多 16 个未完成缺失 |
| **L3**（Shared L3 Cache） | 每芯片共享（per chip，每核 1 bank） | 8 MB | 16 路组相联，包含式（inclusive） | 每 bank 32 B / 周期 | 26–31 周期 | — |

**页面底部注释**：在 2024 年，Intel 引入了容量为 48 KB 的 **L0 数据缓存**，并将原先的“旧 L1”容量扩大至 192 KB。

---

### Slide 11 · 对共享内存行为的直觉预期

![Slide 11：对共享内存行为的直觉预期](/assets/slides/10_cachecoherence/slide-11.jpg)

- **内存系统的直觉行为**：读取地址 `X` 处的值，应当返回**任意处理器**最后一次写入地址 `X` 的值。
- **在单处理器（uniprocessor）上**，提供这种行为相当简单，因为写操作通常只来自**唯一一个客户端**：处理器本身。
  - **例外情况**：通过**直接内存访问**（DMA，Direct Memory Access）进行的设备 I/O。

---

### Slide 12 · 单 CPU 系统中的一致性问题（I/O 与 DMA）

![Slide 12：单 CPU 系统中的一致性问题（I/O 与 DMA）](/assets/slides/10_cachecoherence/slide-12.jpg)

**讨论场景**：考虑一个执行 DMA 数据传输的 I/O 设备（图示：带有本地 Cache 的单个 Processor、包含 Message Buffer 的 Memory，以及 Network Card 共同连接在 Interconnect 上）。

**两种典型不一致情形**：

- **情形 1（Case 1，发送方向）**：
  - 处理器向主存中的缓冲区（buffer）写入数据；
  - 处理器通知网卡（network card）异步发送该缓冲区；
  - **问题**：如果处理器的写操作仍滞留在本地缓存副本中而尚未刷回主存，网卡可能会发送出**陈旧数据（stale data）**。（注：原图英文拼写笔误 `many` 实为 `may`。）
- **情形 2（Case 2，接收方向）**：
  - 网卡收到网络消息；
  - 网卡通过 DMA 传输将消息拷贝至主存中的缓冲区；
  - 网卡通知 CPU 消息已收到、缓冲区就绪可读；
  - **问题**：如果网卡更新的这些主存地址恰好驻留在 CPU 缓存中，CPU 读取时会命中旧缓存行，从而读到**陈旧数据**。

**常见软件解决方案（Common solutions）**：

- CPU 使用**非缓存存储**（uncached stores）向共享缓冲区写入（例如在设备驱动程序代码中）。
- **操作系统支持（OS support）**：
  - 将包含共享缓冲区的虚拟内存页标记为**不可缓存（not-cachable）**；
  - 在 I/O 操作完成时，显式将相关页面从缓存中**刷出/清空（explicitly flush）**。
- **工程权衡**：在实践中，与频繁执行的 CPU `load`/`store` 指令相比，DMA 传输发生频率很低，因此采用上述较重量级的软件解决方案是可以接受的。

---

## 三、缓存一致性的形式化定义与实现路径（Slides 13–18）

### Slide 13 · 直觉预期面临的歧义问题

![Slide 13：直觉预期面临的歧义问题](/assets/slides/10_cachecoherence/slide-13.jpg)

- **直觉行为**：读取地址 `X` 处的值，应当返回**任意处理器**最后一次写入地址 `X` 的值。
- **核心追问：“最后（last）”究竟指什么？**
  - 如果两个处理器在**同一时刻**写入地址 `X`，怎么办？
  - 如果处理器 `P1` 的一次写操作与处理器 `P2` 的一次读操作在时间上相隔**极近**，物理上根本来不及把写事件的发生通知到 `P2`，怎么办？
- **在串行程序中，“最后”由程序序（program order）而非物理时间决定**：
  - 这一原则在并行程序的**单个线程内部**依然成立；
  - 但我们必须提出一种有意义的方式，来刻画并行程序中**跨线程**（across threads）的操作顺序。

---

### Slide 14 · 定义一——按内存地址的假想串行序

![Slide 14：定义一——按内存地址的假想串行序](/assets/slides/10_cachecoherence/slide-14.jpg)

**定义：一致性（Coherence）**

一个内存系统是**一致的（coherent）**，当且仅当：

并行程序的执行结果满足——对于**每一个内存地址（each memory location）**，都存在一个关于所有处理器对该地址执行的全部程序操作的**假想串行顺序（hypothetical serial order）**，它与实际执行结果相一致，并且满足：

1. 任意单个处理器发出的内存操作，在该顺序中按照**该处理器发出它们的顺序**（程序序）出现；
2. 每次读操作返回的值，等于该串行顺序中位于其之前**最近一次写操作**写入该地址的值。

**右侧时间线图示——地址 `X` 上的操作时序（Chronology of operations on address X）**：

自上而下沿时间轴依次排列：
1. `P0 write: 5`
2. `P1 read (5)`
3. `P2 read (5)`
4. `P0 read (5)`
5. `P1 write: 25`
6. `P0 read (25)`

---

### Slide 15 · 定义二——一致性的三条等价条件

![Slide 15：定义二——一致性的三条等价条件](/assets/slides/10_cachecoherence/slide-15.jpg)

**定义：一致性（换一种表述，said differently）**

一个内存系统是**一致的（coherent）**，当且仅当满足以下三条性质：

1. **单处理器程序序**：处理器 `P` 对地址 `X` 执行一次写操作之后，紧随其后由 `P` 发起的对地址 `X` 的读操作，应当返回 `P` 写入的值（假设期间没有其他处理器写入 `X`）。
2. **跨处理器写可见性**：处理器 `P2` 对地址 `X` 执行一次写操作之后，处理器 `P1` 对地址 `X` 的读操作应当返回该写入的值……前提是该读操作与写操作在时间上“**充分分离**（sufficiently separated）”（且假设期间没有其他对 `X` 的写操作发生）。
3. **写串行化**：对同一地址的写操作是串行化的——任意两个处理器对地址 `X` 发起的两次写操作，必须以**相同的顺序**被系统中的所有处理器观察到。
   - *示例*：如果值 `1` 随后值 `2` 被写入地址 `X`，那么没有任何处理器可以先观察到 `X` 的值为 `2` 再观察到值为 `1`。

**底部红字归类注解**：

- **条件 1**：遵循**程序序（program order）**（与单处理器系统的预期一致）。
- **条件 2**：“**写传播**”（write propagation）——写操作的通知最终必须传播到其他处理器。需注意：一致性的定义并**没有**规定写操作的信息精确在**何时**（when）传播到位。
- **条件 3**：“**写串行化（write serialization）**”。

---

### Slide 16 · 写串行化与违例反例

![Slide 16：写串行化与违例反例](/assets/slides/10_cachecoherence/slide-16.jpg)

**核心规则**：对**同一内存地址**（same location）的写操作是串行化的——任意两个处理器对地址 `X` 的两次写操作，必须以相同的顺序被所有处理器观察到。

- *示例*：如果某个处理器观察到 `X` 先取值 `1` 后取值 `2`，那么任何处理器都不能在观察到 `X` 为 `1` 之前先观察到 `2`。

**违例反例**：假设 `P1` 向 `X` 写入值 `a`，随后 `P2` 向 `X` 写入值 `b`。考虑处理器 `P3` 与 `P4` 观察到不同写顺序的情形：

| `P3` 观察到的顺序（Order observed by P3） | `P4` 观察到的顺序（Order observed by P4） |
| :--- | :--- |
| `ld X` $\rightarrow$ 返回 `"a"` | `ld X` $\rightarrow$ 返回 `"b"` |
| $\vdots$ | $\vdots$ |
| `ld X` $\rightarrow$ 返回 `"b"` | `ld X` $\rightarrow$ 返回 `"a"` |

**与第一条一致性定义的对应关系**：不存在任何关于地址 `X` 上加载与存储操作的**全局顺序**能够与该并行程序的执行结果相容（你无法将涉及 `X` 的这些内存操作排布到**同一条时间线**上，使两个处理器的观测结果同时与该时间线吻合）。

---

### Slide 17 · 一致性的实现方案概览

![Slide 17：一致性的实现方案概览](/assets/slides/10_cachecoherence/slide-17.jpg)

**实现缓存一致性的两类路径（Implementing coherence）**：

- **基于软件的方案（Software-based solutions）**：
  - 操作系统利用**缺页异常机制**（page-fault mechanism）来传播写操作；
  - 可用于在工作站集群（clusters of workstations）上实现分布式共享内存一致性；
  - 本课程不深入讨论此类软件方案。
- **基于硬件的方案（Hardware-based solutions）**：
  - **基于“监听”的一致性实现**（“Snooping”-based coherence implementations，**本讲主题**）；
  - **基于目录的一致性实现**（Directory-based coherence implementations，**下一讲主题**）。

---

### Slide 18 · 课堂检查点 1

![Slide 18：课堂检查点 1](/assets/slides/10_cachecoherence/slide-18.jpg)

**课堂检查点 1（Lecture Checkpoint 1）**：

- **为什么写回缓存（write-back caches）会引发内存一致性问题？**
  - *要点回顾*：多核将同一主存地址的数据复制到各自私有的写回缓存中；某核的修改仅写入本地缓存行而不立即同步到主存或其他核缓存，导致不同核在同一时刻对同一地址读出互不一致的数值。
- **一个一致的内存系统必须满足哪三条性质？**
  - *要点回顾*：（1）单核内的**程序序**；（2）跨核的**写传播**；（3）针对同一地址的**写串行化**。

---

## 四、监听式缓存一致性与写直达失效协议（Slides 19–25）

### Slide 19 · 共享缓存——天然实现一致性

![Slide 19：共享缓存——天然实现一致性](/assets/slides/10_cachecoherence/slide-19.jpg)

**共享缓存：让一致性变得轻而易举（Shared caches: coherence made easy）**

- **所有处理器共享唯一一个缓存**：
  - 直接消除了数据状态在多个私有缓存间复制的问题。
- **显著的可扩展性瓶颈**（毕竟缓存存在的意义就在于靠近处理器且高速访问）：
  - 大量处理器客户端同时访问单一缓存，会造成严重的**干扰与争用（interference / contention）**。
- **不过，共享缓存也具备独特优势**：
  - 有利于**细粒度数据共享**（工作集存在重叠，overlapping working sets）；
  - 一个处理器的 `load`/`store` 操作可能顺带为另一个处理器**预取**（pre-fetch）了所需缓存行。

**架构图示**：四个处理器（Processor）直接连接至同一个共享缓存（Cache），再经由互连（Interconnect）访问主存（Memory）与 I/O。

---

### Slide 20 · 基于监听的缓存一致性机制

![Slide 20：基于监听的缓存一致性机制](/assets/slides/10_cachecoherence/slide-20.jpg)

**监听式缓存一致性方案（Snooping cache-coherence schemes）**：

- **核心思想**：所有与一致性相关的活动都会被**广播**（broadcast）到系统中的所有处理器（更准确地说，是广播给各个处理器的**缓存控制器**）。
- **工作方式**：各个缓存控制器持续监视（即“**监听**”，they snoop）互连上的内存操作，并据此做出相应反应以维护内存一致性。

**架构图与双向响应标注（图中红字）**：

多个带有私有 Cache 的 Processor 通过共享 Interconnect 连接至 Memory。需特别注意：此时每个缓存控制器必须同时响应来自“**两端**（both ends）”的动作：

1. **上端**：来自本地处理器的 `LD`/`ST` 请求；
2. **下端**：通过芯片互连广播过来的一致性相关活动。

---

### Slide 21 · 极简写直达失效一致性实现

![Slide 21：极简写直达失效一致性实现](/assets/slides/10_cachecoherence/slide-21.jpg)

**前置假设**：

1. 采用**写直达**（Write-through）缓存；
2. 一致性的维护粒度为**缓存行（cache line）**。

**协议工作机制**：

- 当发生写操作时，缓存控制器在互连上广播一条**失效消息（invalidation message）**；
- 由此，其他处理器下一次读取该地址时会触发**缓存缺失（cache miss）**；
- 由于采用写直达策略，最新值已经写入主存，缺失的处理器可直接从主存获取更新后的数据。

**右侧架构图**：展示 `Processor P0`、省略号 `...`、`Processor P1` 各自带有私有 `Cache`，通过 `Interconnect` 连接 `Memory`。

**底部执行追踪表**：

| 动作（Action） | 互连活动（Interconnect activity） | `P0 $` | `P1 $` | 主存地址 `X`（`mem location X`） |
| :--- | :--- | :---: | :---: | :---: |
| 初始状态 | — | — | — | `0` |
| `P0 load X` | `cache miss for X` | `0` | — | `0` |
| `P1 load X` | `cache miss for X` | `0` | `0` | `0` |
| `P0 write 100 to X` | **`invalidation for X`**（红字标注） | `100` | *（已失效清空）* | `100` |
| `P1 load X` | `cache miss for X` | `100` | `100` | `100` |

---

### Slide 22 · 澄清说明——缓存控制器的协同逻辑

![Slide 22：澄清说明——缓存控制器的协同逻辑](/assets/slides/10_cachecoherence/slide-22.jpg)

**澄清说明（A clarifying note）**：

- 接下来要描述的状态机逻辑，是由**每一个处理器的缓存控制器**独立执行的，用于响应两类输入：
  - 本地处理器发起的 `load` 和 `store` 操作；
  - 从其他缓存接收到的总线/互连消息。
- 只要**所有缓存控制器**都严格按照所描述的协议运行，整个系统的一致性就能够得到保证：
  - 各个缓存通过“**协作**（cooperate）”共同维系内存一致性。

---

### Slide 23 · 写直达失效协议状态转换图

![Slide 23：写直达失效协议状态转换图](/assets/slides/10_cachecoherence/slide-23.jpg)

**协议要素定义**：

- **两种缓存行状态**（含义与单处理器缓存中的有效/无效相同）：
  - **无效（Invalid，I）**
  - **有效（Valid，V）**
- **两种处理器操作**（由本地处理器触发，图中以**黑色实线箭头**表示）：
  - `PrRd`（处理器读，read）
  - `PrWr`（处理器写，write）
- **两种总线事务**（来自远端缓存的一致性广播，图中以**蓝色虚线箭头**表示）：
  - `BusRd`（另一处理器意图读取该行）
  - `BusWr`（另一处理器意图写入该行）＊

**符号约定（Notation）**：

- `A / B`：若缓存控制器观测到事件 `A`，则执行动作 `B`（`--` 表示无需发起总线动作）。

**状态转换图完整汇总**：

| 当前状态 | 触发事件 / 执行动作 | 下一状态 | 触发来源与说明 |
| :--- | :--- | :---: | :--- |
| **I**（Invalid） | `PrRd / BusRd` | **V** | 本地读缺失，发起总线读并载入缓存行 |
| **I**（Invalid） | `PrWr / BusWr` ＊＊ | **I** | 本地写缺失，发起总线写；因写不分配而保持在 **I** |
| **V**（Valid） | `PrRd / --` | **V** | 本地读命中，无需总线事务 |
| **V**（Valid） | `PrWr / BusWr` | **V** | 本地写命中，写直达主存并广播失效，自身保持 **V** |
| **V**（Valid） | `BusWr / --`（蓝虚线） | **I** | 监听到远端总线写，立即将本地副本置为无效 **I** |

**底部脚注**：

- ＊ `BusWr` 在文献中也常被称为 `BusRdX`。
- ＊＊ 为简化状态图，此处假设采用**写不分配**（write no-allocate）策略。

---

### Slide 24 · 写直达失效协议的互连要求与简化假设

![Slide 24：写直达失效协议的互连要求与简化假设](/assets/slides/10_cachecoherence/slide-24.jpg)

左侧保留与 Slide 23 完全相同的两状态（`V` / `I`）写直达失效状态转换图；右侧阐明使该协议成立的底层前提条件：

**对互连网络的要求（Requirements of the interconnect）**：

1. 所有写事务必须对**所有缓存控制器可见**；
2. 所有写事务必须以**完全相同的顺序**被所有缓存控制器观察到。

**本模型所做的简化假设（Simplifying assumptions here）**：

1. 互连事务与内存事务是**原子的（atomic）**；
2. 处理器必须等待前一条内存操作**彻底完成**后，才发出下一条内存操作；
3. 失效操作在收到失效广播的同时**立即生效（applied immediately）**。

---

### Slide 25 · 写直达策略的低效性与写回缓存的动机

![Slide 25：写直达策略的低效性与写回缓存的动机](/assets/slides/10_cachecoherence/slide-25.jpg)

**写直达策略效率低下（Write-through policy is inefficient）**：

- **每一次写操作都必须发送到主存**：
  - 产生极高的主存与互连**带宽需求**。
- **写回缓存（Write-back caches）能将绝大多数写流量吸收为本地缓存命中**：
  - 显著降低对互连与主存带宽的消耗；
  - **新的挑战**：在写回缓存下，我们该如何保证**写传播**与**写串行化**？
  - 这需要设计更加精密的缓存一致性协议。

---

## 五、写回式失效协议：MSI 协议详解（Slides 26–35）

### Slide 26 · 回顾缓存行状态位

![Slide 26：回顾缓存行状态位](/assets/slides/10_cachecoherence/slide-26.jpg)

**回顾缓存行状态位（Recall cache line state bits）**：

图示再次展示单条缓存行的硬件布局：最左侧的**行状态位**（Line state）及其中的**脏位**（Dirty bit）、中间的**标签**（Tag），以及右侧 **64 字节数据区**（Data，现代 Intel 处理器）。在写回一致性协议中，我们将通过扩展“行状态位”的编码语义来实现多核协同。

---

### Slide 27 · 写回缓存中的独占所有权语义

![Slide 27：写回缓存中的独占所有权语义](/assets/slides/10_cachecoherence/slide-27.jpg)

**写回缓存中的缓存一致性（Cache coherence with write-back caches）**：

- **缓存行的“脏（Dirty）”状态如今意味着独占所有权（exclusive ownership）**：
  - **独占（Exclusive）**：该缓存是全系统中**唯一**持有该缓存行有效副本的缓存，因此本地处理器可以安全地对其进行写入修改；
  - **所有者（Owner）**：当其他处理器试图从内存加载该缓存行时，持有脏行的缓存负有**向其他处理器提供最新数据**的责任（否则，其他处理器若直接从主存加载，将会读到过期数据）。

**顶部示意图解析**：

- 右侧时序轴（Chronology of operations on address X）显示：先发生 `P0 write`，后发生 `P1 read`。
- 左侧硬件图显示：`Processor P0` 执行 `Write to X`，使其本地缓存中的行 `X` 变为脏状态（红底高亮）；随后当 `Processor P1` 执行 `Load X` 时，数据通过红色箭头路径从 `P0` 的缓存经由 `Interconnect` 供给 `P1`（而非由含旧数据的 `Memory` 提供）。

---

### Slide 28 · 基于失效的写回协议核心思想

![Slide 28：基于失效的写回协议核心思想](/assets/slides/10_cachecoherence/slide-28.jpg)

**基于失效的写回协议（Invalidation-based write-back protocol）——核心思想（Key ideas）**：

- 处于“**独占**（exclusive）”状态的缓存行可以在**不通知其他缓存**的情况下直接修改。
- 处理器**只能**向处于独占状态的缓存行执行写入：
  - 因此，当处理器想要写入某一行时，必须有一种机制告知其他缓存“我需要获取该行的独占访问权”；
  - 实现方式是向所有其他缓存广播消息。
- 当某个缓存控制器监听（snoop）到针对自身所含缓存行的**独占访问请求**时：
  - 它必须将自己本地缓存中的该行置为**无效（invalidate）**。

---

### Slide 29 · MSI 写回失效协议定义

![Slide 29：MSI 写回失效协议定义](/assets/slides/10_cachecoherence/slide-29.jpg)

**MSI 写回失效协议（MSI write-back invalidation protocol）**：

- **协议的两项核心任务（Key tasks of protocol）**：
  - 确保处理器在执行写操作前获得**独占访问权**；
  - 在发生缓存缺失时，定位该缓存行数据的**最新副本**。
- **三种缓存行状态（Three cache line states）**：
  - **无效（Invalid，I）**：与单处理器缓存中“无效”的含义相同；
  - **共享（Shared，S）**：该缓存行在**一个或多个**缓存中有效（且与主存一致）；
  - **已修改（Modified，M）**：该缓存行**仅在唯一一个**缓存中有效（又称“脏”或“独占”状态，主存数据已过期）。
- **两种处理器操作**（由本地 CPU 触发）：
  - `PrRd`（读，read）
  - `PrWr`（写，write）
- **三种与一致性相关的总线事务**（来自远端缓存）：
  - `BusRd`：获取缓存行副本，**无修改意图**；
  - `BusRdX`：获取缓存行副本，且**有修改意图**（读独占，Read Exclusive）；
  - `flush`：将脏缓存行**刷写回主存**（同时可供请求者获取）。

---

### Slide 30 · MSI 状态转换图

![Slide 30：MSI 状态转换图](/assets/slides/10_cachecoherence/slide-30.jpg)

**MSI 状态转换图（MSI state transition diagram）\***

**图例说明**：

- `A / B`：若缓存控制器观测到动作 `A`，则执行动作 `B`；
- **蓝色虚线箭头**：远端处理器（一致性协议）发起的事务；
- **黑色实线箭头**：本地处理器发起的事务；
- `flush` = 将脏缓存行刷写回主存（flush dirty line to memory）。

**完整状态转换表**：

| 当前状态 | 触发事件 / 执行动作 | 下一状态 | 事务类型与行为说明 |
| :--- | :--- | :---: | :--- |
| **I**（Invalid） | `PrRd / BusRd` | **S** | 本地读缺失：广播 `BusRd`，加载最新行进入共享态 |
| **I**（Invalid） | `PrWr / BusRdX` | **M** | 本地写缺失：广播 `BusRdX` 使他核失效，获取独占权并写入 |
| **S**（Shared） | `PrRd / --` | **S** | 本地读命中：直接返回数据，无总线活动 |
| **S**（Shared） | `PrWr / BusRdX` | **M** | 本地写共享行：广播 `BusRdX` 使其他共享副本失效，升级为 **M** |
| **S**（Shared） | `BusRd / --`（蓝虚线） | **S** | 远端读该行：继续保持共享态 **S** |
| **S**（Shared） | `BusRdX / --`（蓝虚线） | **I** | 远端读独占：将本地共享副本失效，转入 **I** |
| **M**（Modified） | `PrRd / --` | **M** | 本地读命中：静默返回最新值 |
| **M**（Modified） | `PrWr / --` | **M** | 本地写命中：静默原地修改，无需广播任何总线事务 |
| **M**（Modified） | `BusRd / flush`（蓝虚线） | **S** | 远端读该行：将脏行 `flush` 回主存（供给远端），降级为 **S** |
| **M**（Modified） | `BusRdX / flush`（蓝虚线） | **I** | 远端读独占：将脏行 `flush` 回主存（供给远端），自身失效转入 **I** |

**底部脚注**：\* 请牢记，系统中的**所有缓存**都在独立执行这套状态机逻辑，从而共同维护全局一致性。

---

### Slide 31 · MSI 协议执行示例（题目表）

![Slide 31：MSI 协议执行示例（题目表）](/assets/slides/10_cachecoherence/slide-31.jpg)

**执行示例（Example Execution）——课堂练习空白表**：

前提条件：执行开始时，地址 `X` 与 `Y` 在主存中的初始值均为 `0`（两变量位于不同缓存行）。下表列出 12 条依次执行的访存指令，初始状态下所有缓存行均为 **I**，首条指令 `P0: LD X` 已给出示例填入 `S/0`（表示状态为 `S`、值为 `0`）：

| 动作（Action） | `P0 X` | `P0 Y` | `P1 X` | `P1 Y` |
| :--- | :---: | :---: | :---: | :---: |
| `Initial` | `I` | `I` | `I` | `I` |
| `P0: LD X` | `S/0` | | | |
| `P1: LD X` | | | | |
| `P0: ST X ← 1` | | | | |
| `P0: ST X ← 2` | | | | |
| `P1: ST X ← 3` | | | | |
| `P1: LD X` | | | | |
| `P0: LD X` | | | | |
| `P0: ST X ← 4` | | | | |
| `P1: LD X` | | | | |
| `P0: LD Y` | | | | |
| `P0: ST Y ← 1` | | | | |
| `P1: ST Y ← 2` | | | | |

---

### Slide 32 · MSI 协议执行示例（完整状态追踪）

![Slide 32：MSI 协议执行示例（完整状态追踪）](/assets/slides/10_cachecoherence/slide-32.jpg)

**执行示例（Example Execution）——完整解答表**：

下表严格对应 Slide 32 填出的每一格状态与数据值（空白格表示该行在该步未发生变化，延续上一状态），并在最后一列补充总线事务解析：

| 动作（Action） | `P0 X` | `P0 Y` | `P1 X` | `P1 Y` | 触发的总线事务与协议说明 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `Initial` | `I` | `I` | `I` | `I` | 主存 `X = 0, Y = 0` |
| `P0: LD X` | `S/0` | | | | P0 发出 `BusRd(X)`，从主存加载 `0` |
| `P1: LD X` | `S/0` | | `S/0` | | P1 发出 `BusRd(X)`，P0 保持 `S/0`，P1 进入 `S/0` |
| `P0: ST X ← 1` | `M/1` | | `I` | | P0 发出 `BusRdX(X)`，P1 监听后失效为 `I`，P0 升为 `M/1` |
| `P0: ST X ← 2` | `M/2` | | | | P0 已在 `M` 态，静默写命中，无总线事务 |
| `P1: ST X ← 3` | `I` | | `M/3` | | P1 发出 `BusRdX(X)`，P0 `flush` 后失效为 `I`，P1 进入 `M/3` |
| `P1: LD X` | | | `M/3` | | P1 在 `M` 态本地读命中，无总线事务 |
| `P0: LD X` | `S/3` | | `S/3` | | P0 发出 `BusRd(X)`，P1 将 `3` 刷回主存并降级为 `S/3`，P0 进入 `S/3` |
| `P0: ST X ← 4` | `M/4` | | `I` | | P0 发出 `BusRdX(X)`，P1 失效为 `I`，P0 升为 `M/4` |
| `P1: LD X` | `S/4` | | `S/4` | | P1 发出 `BusRd(X)`，P0 `flush` 后降级为 `S/4`，P1 进入 `S/4` |
| `P0: LD Y` | | `S/0` | | | P0 发出 `BusRd(Y)`，独立于缓存行 `X` |
| `P0: ST Y ← 1` | `S/4` | `M/1` | `S/4` | | P0 发出 `BusRdX(Y)` 升为 `M/1`，不影响双方对 `X` 的 `S/4` 状态 |
| `P1: ST Y ← 2` | | `I` | | `M/2` | P1 发出 `BusRdX(Y)`，P0 将 `Y` 刷出并失效为 `I`，P1 进入 `M/2` |

---

### Slide 33 · MSI 协议总结

![Slide 33：MSI 协议总结](/assets/slides/10_cachecoherence/slide-33.jpg)

**MSI 协议总结（Summary: MSI）**：

- **处于 `M` 状态的缓存行可以在不通知其他缓存的情况下直接修改**：
  - 因为系统中没有其他缓存持有该行的有效副本，其他处理器在不发起内存读事务的前提下不可能读到这些数据。
- **处理器只能对处于 `M` 状态的缓存行执行写操作**：
  - 如果处理器试图写入一个尚未在本地缓存处于独占状态的缓存行，缓存控制器必须先广播一条**读独占**（read-exclusive，`BusRdX`）事务，使该行进入 `M` 状态；
  - 读独占事务意在向其他缓存宣告即将发生的写入（“你们不能再继续读了，因为我要写了”）；
  - 即使该缓存行在本地缓存中已经有效（但并非独占，即处于 `S` 状态），也仍然必须广播读独占事务（*思考：为什么？*——因为必须先使其他核的共享副本失效，否则无法保证写入后的独占性与写传播）；
  - 脏状态隐含独占权（Dirty state implies exclusive）。
- **当缓存控制器监听到针对自身所含行的“读独占”请求时**：
  - 必须立即将本地缓存中的该行置为**无效**；
  - 因为如果不失效，多个缓存就会同时保留该行副本，也就破坏了对方缓存的“独占”保证。

---

### Slide 34 · MSI 协议是否满足一致性定义

![Slide 34：MSI 协议是否满足一致性定义](/assets/slides/10_cachecoherence/slide-34.jpg)

**检验：MSI 协议是否满足一致性（Does MSI satisfy coherence?）**

- **写传播（Write propagation）**：
  - 通过两项机制的配合实现：发生写操作时借由 `BusRdX` 使所有其他缓存中的旧副本**失效**；随后当其他处理器发出 `BusRd` 或 `BusRdX` 时，处于 `M` 态的缓存将最新脏行**刷出（flush）**，从而确保新值传播到其他处理器。
- **写串行化（Write serialization）**：
  - 出现在互连上的写操作，按其出现在互连上的顺序（即 `BusRdX` 的全局广播序）定序；
  - 出现在互连上的读操作，按其出现在互连上的顺序（即 `BusRd` 的全局广播序）定序；
  - **未出现在互连上的写操作**（即对已处于 `M` 态的缓存行执行的本地 `PrWr`）：
    - 这一系列连续的本地写操作完整落在针对该行的**两次互连事务之间**；
    - 该序列中的所有写操作都由**同一个处理器 `P`** 执行（处理器 `P` 自身必然按正确的程序顺序观察到它们）；
    - 所有其他处理器只有在该行再次发生互连事务**之后**才会获知这些写入，因此这些写操作在全局序中全部位于该互连事务之前；
    - 综上所述，所有处理器对写操作的观察顺序完全一致。

---

### Slide 35 · 课堂检查点 2

![Slide 35：课堂检查点 2](/assets/slides/10_cachecoherence/slide-35.jpg)

**课堂检查点 2（Lecture Checkpoint 2）**：

- **说出可能引起 MSI 状态图发生状态变化的两个处理器事件**。
  - *要点回顾*：`PrRd`（本地处理器读）与 `PrWr`（本地处理器写）。
- **说出可能引起状态变化的两个总线事件**。
  - *要点回顾*：`BusRd`（远端读）与 `BusRdX`（远端读独占）。
- **画出完整的 MSI 状态转换图**。
  - *要点回顾*：包含 `M`、`S`、`I` 三个状态，区分本地触发的实线边与远端监听触发的虚线边，尤其注意 `M -> S`（`BusRd / flush`）与 `M -> I`（`BusRdX / flush`）的刷回动作。

---

## 六、协议演进：MESI、MESIF 与 MOESI（Slides 36–40）

### Slide 36 · MESI 失效协议的动机与 E 状态

![Slide 36：MESI 失效协议的动机与 E 状态](/assets/slides/10_cachecoherence/slide-36.jpg)

**MESI 失效协议（MESI invalidation protocol）**（*右上角趣味配图注*：“是 **MESI**，不是梅西 **Messi**！”）

- **MSI 协议的固有低效性**：对于“**先读取某地址，紧接着再写入该地址**”这一极为常见的访存模式，MSI 需要触发**两次**互连事务：
  - **事务 1**：发起 `BusRd`，将缓存行从 `I` 状态迁入 `S` 状态；
  - **事务 2**：发起 `BusRdX`，将缓存行从 `S` 状态升级至 `M` 状态。
- 哪怕整个应用程序**完全不存在任何跨核数据共享**（例如纯单线程或线程私有数据读写），这种多余的第二次总线事务也依然会发生。
- **解决方案**：引入额外状态 **`E`（“独占干净”，exclusive clean）**：
  - 含义：该缓存行尚未被修改，但全系统中**仅有当前这一个缓存**持有它的副本；
  - 本质：将“**独占性**（exclusivity）”与“**行所有权/脏状态**（line ownership）”解耦（由于该行并非脏行，主存中的副本仍是最新有效数据）；
  - 收益：后续从 `E` 升级到 `M` 时**不需要任何互连事务**（静默升级）。

---

### Slide 37 · MESI 状态转换图

![Slide 37：MESI 状态转换图](/assets/slides/10_cachecoherence/slide-37.jpg)

**MESI 状态转换图（MESI state transition diagram）**

与 MSI 相比，MESI 新增了 **`E`（Exclusive）** 状态，并依赖互连上的“共享信号线（shared signal）”判断其他缓存是否持有副本。图中红色箭头高亮标出了 MESI 相对 MSI 最关键的两条优化路径（`I -> E` 与 `E -> M`）。

**完整状态转换表**：

| 当前状态 | 触发事件 / 执行动作 | 下一状态 | 事务类型与行为说明 |
| :--- | :--- | :---: | :--- |
| **I**（Invalid） | `PrRd / BusRd`（**无其他缓存声明共享**，红实线） | **E** | 本地读缺失且独占：直接进入 **E**，为后续静默写升级铺路 |
| **I**（Invalid） | `PrRd / BusRd`（**有其他缓存声明共享**，黑实线） | **S** | 本地读缺失且存在共享者：进入共享态 **S** |
| **I**（Invalid） | `PrWr / BusRdX`（黑实线） | **M** | 本地写缺失：广播 `BusRdX` 获取独占权并写入 |
| **E**（Exclusive） | `PrRd / --`（黑实线） | **E** | 本地读命中：无总线事务 |
| **E**（Exclusive） | `PrWr / --`（**红实线，静默升级**） | **M** | 本地写命中：已独占该行，**无需总线事务**直接升级为 **M** |
| **E**（Exclusive） | `BusRd / --`（蓝虚线） | **S** | 远端读该行：声明共享并降级为 **S**（因数据干净无需 `flush`） |
| **E**（Exclusive） | `BusRdX / --`（蓝虚线） | **I** | 远端读独占：本地副本直接失效为 **I** |
| **S**（Shared） | `PrRd / --`（黑实线） | **S** | 本地读命中：无总线事务 |
| **S**（Shared） | `PrWr / BusRdX`（黑实线） | **M** | 本地写共享行：广播 `BusRdX` 使其他共享副本失效，升为 **M** |
| **S**（Shared） | `BusRd / --`（蓝虚线） | **S** | 远端读该行：继续保持共享态 **S** |
| **S**（Shared） | `BusRdX / --`（蓝虚线） | **I** | 远端读独占：将本地副本失效为 **I** |
| **M**（Modified） | `PrRd / --`、`PrWr / --`（黑实线） | **M** | 本地读/写命中：静默完成，无总线事务 |
| **M**（Modified） | `BusRd / flush`（蓝虚线） | **S** | 远端读该行：将脏行 `flush` 回主存（供给远端）并降级为 **S** |
| **M**（Modified） | `BusRdX / flush`（蓝虚线） | **I** | 远端读独占：将脏行 `flush` 回主存（供给远端）并失效为 **I** |

---

### Slide 38 · 底层实现抉择——谁来响应缓存缺失

![Slide 38：底层实现抉择——谁来响应缓存缺失](/assets/slides/10_cachecoherence/slide-38.jpg)

**底层设计抉择（Lower-level choices）**：

- **当发生缓存缺失且目标行正处于另一个缓存的 `E` 或 `S` 状态时，应当由谁来提供数据？**
  - 既可以从**主存**获取该缓存行的数据，也可以直接从**另一个缓存**获取；
  - 如果数据来源是另一个缓存，在存在多个共享缓存副本时，究竟应当由**哪一个缓存**来提供？
- **权衡取舍**：**缓存到缓存的直接传输**（Cache-to-cache transfers）会增加硬件实现复杂度，但在现代处理器中被广泛采用，因为它既能**降低数据访问延迟**，又能**减少应用程序对主存带宽的消耗**。

---

### Slide 39 · 提升效率与复杂度——MESIF 与 MOESI 协议

![Slide 39：提升效率与复杂度——MESIF 与 MOESI 协议](/assets/slides/10_cachecoherence/slide-39.jpg)

**进一步提升效率（同时伴随复杂度上升）**：

- **MESIF（5 状态基于失效的协议）**：
  - 与 MESI 类似，但在多个缓存共享同一行时，指定**唯一一个缓存**以 **`F` 状态**而非 `S` 状态持有该共享行（`F` = **Forward**，转发态）；
  - 当其他核发生缺失时，由持有 **`F` 状态**的缓存负责响应并转发数据；
  - 极大简化了“应由哪个缓存响应缺失”的仲裁决策（在基础 MESI 中，若启用缓存间直传，所有持有 `S` 的缓存都可能响应）；
  - 被 **Intel 处理器**采用。
- **MOESI（5 状态基于失效的协议）**：
  - 在 MESI 协议中，缓存行从 `M` 状态降级到 `S` 状态时，必须执行 `flush` 将脏数据写回主存；
  - MOESI 改为从 `M` 迁移至 **`O` 状态**（`O` = **Owned**，即“拥有但非独占”，owned, but not exclusive），且**不需要（do not）刷回主存**；
  - 其余共享该行的处理器将其维持在 `S` 状态，唯独一个处理器将其维持在 `O` 状态；
  - 此时主存中的数据仍是过期的，因此持有 **`O` 状态**的缓存必须负责响应后续的缓存缺失（并在替换时写回主存）；
  - 被 **AMD Opteron** 处理器采用。

---

### Slide 40 · 一致性状态属性分类与权限强度排序

![Slide 40：一致性状态属性分类与权限强度排序](/assets/slides/10_cachecoherence/slide-40.jpg)

**一致性状态属性图解（Coherence State Properties）**：

图示以正交分组框将六种常见状态（`I`、`M`、`E`、`S`、`O`、`F`）清晰地按三个维度归类：

| 状态 | 仅驻留于唯一缓存（`only in 1 $`） | 负责缓存到缓存直传（`$ to $ transfer`） | 脏/净属性（`dirty` / `clean`） | 权限含义 |
| :---: | :---: | :---: | :---: | :--- |
| **M** | 是 | （所有者可供给） | 脏（`dirty`） | 可读可写（`read/write`） |
| **E** | 是 | — | 干净（`clean`） | 静默升级写入（`silent upgrade`） |
| **O** | 否（可多核共享） | 是 | 脏（`dirty`） | 可读；仅在更新协议下可写且须更新他核（`read / (write only if update protocol, must update others)`） |
| **F** | 否（可多核共享） | 是 | 干净（`clean`） | 可读并向他核转发供给数据（`read / supply to others`） |
| **S** | 否（可多核共享） | 否 | 干净（`clean`） | 只读（`read only`） |
| **I** | 否（无效） | 否 | 无效 | 无权限（`none`） |

**权限强度排序（Permission strength）**：

$$M \;>\; E \;>\; O \;>\; F \;>\; S \;>\; I$$

等价语义排序为：
$$\text{可读/写} \;>\; \text{静默升级} \;>\; \text{可读（仅更新协议可写并须更新他核）} \;>\; \text{可读/供给他核} \;>\; \text{只读} \;>\; \text{无权限}$$

**底部致谢标注**：图表来源 Georgia Tech CS4290/6290，Prof. Tom Conte、Brian Railing 等。

---

## 七、多级缓存层次与包含性维护（Slides 41–46）

### Slide 41 · 现实架构——多级缓存层次结构

![Slide 41：现实架构——多级缓存层次结构](/assets/slides/10_cachecoherence/slide-41.jpg)

**现实情况：多级缓存层次结构（Reality: multi-level cache hierarchies）**

左侧重现 Intel Core i7 的四核多级缓存结构（每核配有私有 L1 数据缓存与私有 L2 缓存，通过环形互连共享分体式 L3 缓存）；右侧指出核心挑战与两种候选设计：

- **挑战**：在一级缓存（L1）中对数据所做的修改，对于负责监听互连的二级缓存（L2）控制器而言可能是**不可见的**。（注：幻灯片原文 `than snoops` 为 `that snoops` 笔误。）
- **在多级缓存层次中，监听机制应当如何工作？**
  1. 让**所有层级的所有缓存**各自独立监听互连？（效率低下，严重干扰 L1 访存带宽）
  2. 维护“**包含性（inclusion）**”属性。

---

### Slide 42 · 缓存的包含性（Inclusion）属性

![Slide 42：缓存的包含性（Inclusion）属性](/assets/slides/10_cachecoherence/slide-42.jpg)

**缓存的包含性属性（Inclusion property of caches）**：

- **数据包含**：所有位于更靠近处理器层级缓存中的缓存行，也必然同时存在于更远离处理器层级的缓存中：
  - 例如，L1 中的全部内容是 L2 内容的**子集**；
  - 因此，所有与 L1 相关的总线一致性事务必然也与 L2 相关，这样一来**只需由 L2 监听互连**就足够了（大大减轻 L1 的监听过滤负担）。
- **状态包含**：如果某缓存行在 L1 中处于**拥有状态**（如 MSI/MESI 中的 `M` 态），那么它在 L2 中也必须处于**拥有状态**：
  - 这使得 L2 无需向 L1 询问，就能直接判断某条总线事务是否正在请求一个位于 L1 中的已修改缓存行。

---

### Slide 43 · L2 容量大于 L1 就能自动保持包含性吗

![Slide 43：L2 容量大于 L1 就能自动保持包含性吗](/assets/slides/10_cachecoherence/slide-43.jpg)

**设问：只要 L2 容量大于 L1，包含性就会自动成立吗？答案：不会！（No!）**

**反例构造（Consider this example）**：

- 设 L2 缓存容量是 L1 缓存的 **2 倍**；
- 设 L1 与 L2 具有相同的缓存行大小，均为 **2 路组相联**（2-way set associative），且均采用 **LRU**（最近最少使用）替换策略；
- 设缓存行 `A`、`B`、`C` 映射到 L1 缓存的**同一个组（Set 0）**（且同样映射到 L2 的 Set 0）。

**分步演示与左侧缓存组图示**：

1. 处理器访问 `A`（L1 与 L2 均缺失）：`A` 同时载入 L1 的 Set 0 与 L2 的 Set 0；
2. 处理器访问 `B`（L1 与 L2 均缺失）：`B` 同时载入 L1 的 Set 0 与 L2 的 Set 0；
3. 处理器**多次反复访问 `A`**（全部在 **L1 中命中**）：L1 的 LRU 记录刷新，标记 `A` 为最近访问、`B` 为最久未用；但因为全部被 L1 命中拦截，**L2 根本没有看到这些对 `A` 的访问**，在 L2 的视角里 `A` 反而是最久未用的！
4. 处理器现在访问 `C`，触发 L1 与 L2 同时缺失。由于 L1 与 L2 看到的访问历史不同，二者会选择替换掉**不同的行**：
   - **L1（Set 0）**：替换掉 **`B`**（图中 `B` 处打红色叉号 `✘`），保留 `A` 和 `C`；
   - **L2（Set 0）**：替换掉 **`A`**（图中 `A` 处打红色叉号 `✘`），保留 `B` 和 `C`。
5. **结果**：`A` 存在于 L1 却已不在 L2 中——**包含性被破坏！**

---

### Slide 44 · 维护包含性——处理失效传播

![Slide 44：维护包含性——处理失效传播](/assets/slides/10_cachecoherence/slide-44.jpg)

**维护包含性：处理失效操作（Maintaining inclusion: handling invalidations）**

**图示与机制说明**：

- 架构自上而下为：`Processor` — `L1 Cache` — `L2 Cache` — `Interconnect`。
- 当 L2 缓存监听到来自其他缓存的 `BusRdX`（图中蓝虚线箭头 `BusRdX / --`）并导致 L2 中的缓存行 `X` 被失效（红叉 `✘`）时：
  - 必须同时将 L1 中的缓存行 `X` 也置为**无效**（图中 L2 指向 L1 的红色箭头 `Invalidate`，L1 中的 `X` 亦标红叉 `✘`）。
- **一种硬件实现方案**：在 L2 的每一条缓存行中增加一个额外的状态位——**“在 L1 中（in L1）”位**，用于指示该缓存行是否也存在于 L1 缓存中。
- 该状态位告诉 L2：当某缓存行因一致性流量（或 L2 替换）被失效时，是否需要将该失效操作向上传播至 L1（从而避免对不在 L1 中的行产生无谓的 L1 反向探测开销）。

---

### Slide 45 · 维护包含性——处理 L1 写命中与脏数据回溯

![Slide 45：维护包含性——处理 L1 写命中与脏数据回溯](/assets/slides/10_cachecoherence/slide-45.jpg)

**维护包含性：L1 写命中情形（Maintaining inclusion: L1 write hit）**

**图示与机制说明**：

- 假设 L1 是**写回**（write-back）缓存。处理器向缓存行 `X` 执行写入，并发生 **L1 写命中**。
- 此时，在一致性协议中，L2 缓存里的行 `X` 虽然处于**已修改（modified）状态**，但 L2 内部保存的数据副本实际上是**过期的（stale data）**（最新值仅在 L1 中）！
- 当一致性协议要求从 L2 刷出行 `X` 时（例如另一处理器加载 `X`，图中互连向 L2 发起蓝虚线 `BusRd / Flush X`），L2 缓存必须先向 L1 **请求最新的真实数据**（图中 L1 向 L2 发出红色箭头 `Flush X`）。
- **硬件扩展方案**：在 L2 的每条缓存行上再增加一个状态位——**“已修改但过期（modified-but-stale）”位**（图示 L2 行旁并列标注 `"in L1" bit` 与 `"modified-but-stale" bit`）。
  - 凡是刷出一个带有 `modified-but-stale` 标记的 L2 缓存行时，L2 控制器必须先从 L1 取回真实最新数据，再对外刷出。

---

### Slide 46 · 实现缓存一致性的硬件开销与架构取舍

![Slide 46：实现缓存一致性的硬件开销与架构取舍](/assets/slides/10_cachecoherence/slide-46.jpg)

**实现一致性的硬件影响（HW implications of implementing coherence）**：

- 每个缓存都必须持续监听并响应在互连上广播的**所有一致性流量**。
- 互连上会引入**额外的协议流量**：
  - 当系统扩展到**更高核心数**时，这部分广播开销可能变得极其显著。
- 绝大多数现代**多核 CPU** 都实现了硬件缓存一致性。
- 迄今为止，**独立 GPU**（discrete GPUs）通常不实现缓存一致性：
  - 长期以来，学术界与工业界认为对图形渲染与科学计算类负载而言，维护全缓存一致性的硬件开销得不偿失（NVIDIA GPU 采用单一共享 L2 缓存 + 全局原子内存操作来提供协调）；
  - 不过，最新的 **Intel 集成 GPU**（Integrated GPUs）已经实现了缓存一致性。

---

## 八、缓存一致性对程序员的影响与伪共享（Slides 47–54）

### Slide 47 · 专题引入——缓存一致性对程序员的影响

![Slide 47：专题引入——缓存一致性对程序员的影响](/assets/slides/10_cachecoherence/slide-47.jpg)

**章节过渡页**：**缓存一致性对程序员的影响（Implications of cache coherence to the programmer）**。

本节探讨底层的硬件缓存一致性抽象会在何种编程模式下“泄露”给软件开发者，并引发显著的性能退化。

---

### Slide 48 · 伪共享引发的人为通信

![Slide 48：伪共享引发的人为通信](/assets/slides/10_cachecoherence/slide-48.jpg)

**由伪共享引发的人为通信（Artifactual communication via false sharing）**

**问题 1：下面这段代码存在什么潜在的性能问题？**

```c
// allocate per-thread variable for local per-thread accumulation
int myPerThreadCounter[NUM_THREADS];
```

*解析*：每个 `int` 仅占 4 字节，而典型缓存行大小为 64 字节，因此相邻的最多 16 个线程的私有计数器会被紧凑地排布在**同一个缓存行**中。尽管逻辑上各线程各写各的变量、毫无数据共享，但在硬件层面却会频繁触发跨核缓存行失效与所有权争夺。

**问题 2：为什么下面这种写法会好得多？**

```c
// allocate per thread variable for local accumulation
struct PerThreadState {
    int myPerThreadCounter;
    char padding[CACHE_LINE_SIZE - sizeof(int)];
};
PerThreadState myPerThreadCounter[NUM_THREADS];
```

*解析*：通过填充数组 `padding` 将每个线程的状态结构体补齐到一整个 `CACHE_LINE_SIZE`（缓存行大小），迫使不同线程的计数器落在**彼此独立的缓存行**上，彻底消除了跨核缓存行乒乓争用。

---

### Slide 49 · 伪共享实测演示

![Slide 49：伪共享实测演示](/assets/slides/10_cachecoherence/slide-49.jpg)

**演示：伪共享（Demo: false sharing）**

各工作线程反复递增各自的线程私有计数器（右侧大括号标注：*threads update a per-thread counter many times*）：

```c
void* worker(void* arg) {
    volatile int* counter = (int*)arg;
    for (int i = 0; i < MANY_ITERATIONS; i++)
        (*counter)++;
    return NULL;
}
```

**对比实验一（`test1`——存在伪共享，紧凑数组）**：

```c
void test1(int num_threads) {
    pthread_t threads[MAX_THREADS];
    int counter[MAX_THREADS];

    for (int i = 0; i < num_threads; i++)
        pthread_create(&threads[i], NULL, &worker, &counter[i]);
    for (int i = 0; i < num_threads; i++)
        pthread_join(threads[i], NULL);
}
```

- 在 12 核系统上以 `num_threads = 12` 运行的耗时：**5.1 秒（5.1 sec）**。

**对比实验二（`test2`——消除伪共享，按缓存行填充对齐）**：

```c
struct padded_t {
    int counter;
    char padding[CACHE_LINE_SIZE - sizeof(int)];
};

void test2(int num_threads) {
    pthread_t threads[MAX_THREADS];
    padded_t counter[MAX_THREADS];

    for (int i = 0; i < num_threads; i++)
        pthread_create(&threads[i], NULL, &worker, &(counter[i].counter));
    for (int i = 0; i < num_threads; i++)
        pthread_join(threads[i], NULL);
}
```

- 在 12 核系统上以 `num_threads = 12` 运行的耗时：**2.1 秒（2.1 sec）**（仅通过结构体填充便取得约 $2.4\times$ 的加速！）。

---

### Slide 50 · 伪共享机理与二维划分示意

![Slide 50：伪共享机理与二维划分示意](/assets/slides/10_cachecoherence/slide-50.jpg)

**伪共享（False sharing）**：

- **定义**：两个处理器写入的是**完全不同的内存地址**，但这些地址恰好映射到**同一个缓存行**的情形。
- **硬件效应**：该缓存行在执行写操作的多个处理器缓存之间来回“**打乒乓（ping-pongs）**”，由缓存一致性协议引发海量额外通信流量。
- **通信本质**：程序逻辑中完全不存在**固有通信（inherent communication）**，这部分开销百分之百属于**人为通信（artifactual communication）**。
- **编程启示**：在面向缓存一致架构编写高性能并行程序时，伪共享是必须关注的重要性能因素。

**右侧图示解析**：一个二维网格按竖直中线划分为左半区 `P1` 与右半区 `P2`（按行主序存储时，同行相邻元素在内存中连续）。图中蓝色矩形框出跨越 `P1`/`P2` 边界的一条水平**缓存行（Cache line）**，其左侧元素归 `P1` 写入、右侧元素归 `P2` 写入，从而在划分边界处自然引发伪共享。

---

### Slide 51 · 缓存行大小对缺失率的影响

![Slide 51：缓存行大小对缺失率的影响](/assets/slides/10_cachecoherence/slide-51.jpg)

**缓存行大小对缺失率的影响（Impact of cache line size on miss rate）**

**实验设置**：对容量为 **1 MB** 的缓存进行仿真，横轴为缓存行大小（8、16、32、64、128、256 字节），纵轴为缺失率（Miss Rate %），柱状堆叠自下而上分解为五类缺失：**冷缺失（Cold）**、**容量/冲突缺失（Capacity/Conflict）**、**真共享缺失（True sharing）**、**伪共享缺失（False sharing）** 以及 **权限升级（Upgrade）**。

*原图注释*：因纵轴刻度差异悬殊，四款典型应用被拆分为左右两张子图展示（图源：Culler、Singh 与 Gupta）：

- **左图（纵轴范围 0%–0.6%）**：
  - **Barnes-Hut**：总缺失率极低（< 0.1%），随着缓存行从 8B 增至 64B，真共享与总缺失率先下降，至 128B–256B 时伪共享占比轻微抬头。
  - **Radiosity**：总缺失率从 8B 时的约 0.21% 随行长增大降至 64B–256B 时的约 0.11%–0.12%；行长增大有效削减了冷缺失与真共享缺失，但伪共享缺失占比随之增加。
- **右图（纵轴范围 0%–12%）**：
  - **Ocean Sim**：总缺失率从 8B 时的约 2.5% 一路单调下降至 256B 时的约 0.55%，大缓存行带来的空间局部性收益远超微小的伪共享增长。
  - **Radix Sort（基数排序）**：呈现最戏剧化的 U 型反转——8B 时冷缺失与真共享缺失极高（总缺失率超 10%）；随行长增至 64B 时降至最低点（约 2.1%）；但继续增大至 128B（约 3.5%）与 256B（约 5.0%）时，**伪共享缺失急剧暴涨**并几乎主导全部缺失率！

---

### Slide 52 · 并行基数排序中的伪共享案例

![Slide 52：并行基数排序中的伪共享案例](/assets/slides/10_cachecoherence/slide-52.jpg)

**$b$ 位整数的并行基数排序（Parallel radix sort of b-bit numbers）**

**问题规模与位划分图示**：

- 对包含 $N$ 个 $b$ 位整数的数组排序；本例中取基数 $\text{radix} = 2^4 = 16$（即每组 $r = 4$ 位）。
- 左侧位带图示将一个 $b$ 位数从最低有效位（LSB）到最高有效位切分为多个 $r$ 位分组：最右侧 $r$ 位作为第 `0` 轮迭代的排序键（sort key in iter 0），最左侧 $r$ 位作为第 $\lceil b/r \rceil - 1$ 轮迭代的排序键。

**并行算法伪代码（右侧）**：

```text
For each group of r bits: (serial loop)
    In parallel, on each processor:
        Sort elements by r-bit value
        Compute number of elements in each bin (2^r bins)
    Aggregate per-processor counts to compute bin starts
    Write elements to appropriate position
```

*(中文说明：外层按每个 $r$ 位分组串行迭代；每轮中各处理器并行按当前 $r$ 位值对本地元素排序并统计落入 $2^r$ 个桶的元素计数；随后汇总各处理器计数以计算每个桶的全局起始偏移；最后将元素写回输出数组对应位置。)*

**底部散射写入图示与伪共享成因**：

- 输入数组（Input）均匀切分给 `P0`、`P1`、`P2`、`P3`；在最后一步写回输出数组（Output）时，图中以彩色箭头展示 `P2` 将其持有的不同桶元素分散写入输出数组中各个桶的对应区段。
- 由于所有处理器同时向输出数组中相邻的桶区间（乃至同一桶内相邻的每处理器子区间）执行写操作，如果数组规模不大或桶内每个处理器分配的区间较短，不同处理器的写入极易落入**同一个缓存行**。
- **底部结论**：
  - 该步骤具有产生**大量伪共享**的潜力（Potential for lots of false sharing）；
  - 随着数组规模 $N$ 的增大，每个处理器在各个桶中占有的连续元素变多，**伪共享程度随之下降**（False sharing decreases with increasing array size）。

---

### Slide 53 · 应对伪共享的工程建议

![Slide 53：应对伪共享的工程建议](/assets/slides/10_cachecoherence/slide-53.jpg)

**关于伪共享的实践建议（False Sharing Advice）**：

- **对于许多实际工作负载而言，伪共享仅占缓存缺失的一小部分**：
  - 回想性能分析工具的使用原则：应当在**实测性能与理论预期出现显著偏差**时，再深入排查伪共享；
  - 治理伪共享往往需要细致权衡（例如过度填充会降低缓存有效容量、损害空间局部性）。
- **同步开销、固有通信、算法设计等因素在并行程序中依然占据举足轻重的地位**，切忌本末倒置。

---

### Slide 54 · 本讲总结——基于监听的缓存一致性

![Slide 54：本讲总结——基于监听的缓存一致性](/assets/slides/10_cachecoherence/slide-54.jpg)

**总结：基于监听的缓存一致性（Summary: snooping-based coherence）**：

- **缓存一致性问题之所以存在**，是因为“单一共享地址空间”的**抽象**并没有由单一物理存储单元来**实现**：
  - 存储物理上分布在主存与各处理器本地缓存之中；
  - 为了追求高性能，数据会被复制到各个本地缓存里。
- **基于监听的缓存一致性核心思想**：每当发生可能影响一致性的缓存操作时，缓存控制器就向**所有其他缓存控制器广播通知**（broadcasts a notification to all other cache controllers）：
  - **对硬件架构师的挑战**：最大限度降低一致性实现的硬件与流量开销；
  - **对软件开发者的挑战**：警惕由一致性协议引发的人为通信（例如**伪共享**）。
- **可扩展性天花板**：监听式实现的扩展能力受限于“向系统内所有缓存**广播**一致性消息”的能力！
  - **下讲预告**：下一讲将探讨如何通过**基于目录**（directory-based）的方法扩展缓存一致性。

---

## 九、进阶拓展：写更新协议与 GPU 缓存架构（Slides 55–62）

### Slide 55 · 拓展内容说明

![Slide 55：拓展内容说明](/assets/slides/10_cachecoherence/slide-55.jpg)

**拓展材料（Bonus Material）**：

- 面向课程大作业与项目实践，**不纳入考试范围**（For projects, not exams）。

---

### Slide 56 · 基于更新的一致性协议简介

![Slide 56：基于更新的一致性协议简介](/assets/slides/10_cachecoherence/slide-56.jpg)

**基于更新的一致性协议（Update-based coherence protocols）**：

- **此前讨论的均是基于失效（invalidation-based）的协议**：
  - 核心思想：为了写入某缓存行，缓存必须先取得该行的**独占**（exclusive）访问权（其他缓存将其副本失效）；
  - 潜在缺点：
    - 失效之后，其他缓存若再次访问必须重新加载**整条缓存行**（消耗带宽）；
    - 容易引发**伪共享**问题。
- **基于失效的协议是当今最主流的工业设计**：
  - 你应当理解“基于失效”与“基于更新”两类缓存一致性的核心差异（课程不要求背诵下一页 Dragon 更新协议的细节）；
  - 不过，为保证知识体系完整，下面我们仍介绍一种经典的基于更新的协议。

---

### Slide 57 · Dragon 写回更新协议定义

![Slide 57：Dragon 写回更新协议定义](/assets/slides/10_cachecoherence/slide-57.jpg)

**Dragon 写回更新协议（Dragon write-back update protocol）**：

- **四种状态**（没有专门的 Invalid 状态，但可以把首次加载之前的空槽位视作无效）：
  - **独占干净（Exclusive-clean，E）**：仅有唯一一个缓存持有该行，且主存数据是最新的；
  - **共享干净**（Shared-clean，SC）：多个缓存可能持有该行，主存数据**可能是也可能不是**（may or may not）＊＊ 最新的；
  - **共享已修改（Shared-modified，SM）**：多个缓存可能持有该行，主存数据**不是**最新的：
    - 针对同一缓存行，全系统**只能有一个缓存**处于 `SM` 状态（其他共享缓存处于 `SC` 状态）；
    - 处于 `SM` 状态的缓存是该数据的“**所有者（owner）**”，在缓存行被替换逐出（eviction）时必须将最新数据写回主存；
  - **已修改（Modified，M）**：仅有唯一一个缓存持有该行，该行是脏的，主存数据不是最新的：
    - 该缓存是数据所有者，在替换时必须更新主存。
- **处理器动作（Processor actions）**：`PrRd`、`PrWr`、`PrRdMiss`、`PrWrMiss`。
- **总线事务（Bus transactions）**：总线读（`BusRd`）、刷出供给（`flush`，provide line）、总线更新（`BusUpd`）。

**底部脚注**：＊＊ 为什么 `SC` 状态下主存“可能是也可能不是”最新的？因为如果所有持有该行的处理器都处于 `SC` 状态，主存**就是**最新的；但若存在另一个处理器将该行保持在 `SM` 状态，则主存数据**不是**最新的。

---

### Slide 58 · Dragon 写回更新协议状态转换图

![Slide 58：Dragon 写回更新协议状态转换图](/assets/slides/10_cachecoherence/slide-58.jpg)

**Dragon 写回更新协议状态转换图**

该图展示了 `E`、`SC`、`SM`、`M` 四个状态之间的所有本地处理器触发转换（黑实线）与远端监听转换（蓝虚线），以及首次缺失载入该行时的入口箭头：

**1. 缓存缺失载入入口（首次进入协议状态）**：

- `PrRdMiss / BusRd`（无其他共享者） $\rightarrow$ 进入 **E**
- `PrRdMiss / BusRd`（存在其他共享者） $\rightarrow$ 进入 **SC**
- `PrWrMiss / BusRd`（无其他共享者） $\rightarrow$ 进入 **M**
- `PrWrMiss / BusRd, BusUpd`（存在其他共享者） $\rightarrow$ 进入 **SM**

**2. 驻留状态间的完整转换表**：

| 当前状态 | 触发事件 / 执行动作 | 下一状态 | 触发来源与行为说明 |
| :--- | :--- | :---: | :--- |
| **E**（exclusive-clean） | `PrRd / --` | **E** | 本地读命中 |
| **E**（exclusive-clean） | `PrWr / --` | **M** | 本地写命中，静默升级为独占脏态 **M** |
| **E**（exclusive-clean） | `BusRd / --`（蓝虚线） | **SC** | 远端读该行，降级为共享干净 **SC** |
| **SC**（shared-clean） | `PrRd / --` | **SC** | 本地读命中 |
| **SC**（shared-clean） | `BusUpd / Update local line`（蓝虚线自环） | **SC** | 监听到远端写更新，原地更新本地副本并保持 **SC** |
| **SC**（shared-clean） | `PrWr / BusUpd`（存在其他共享者） | **SM** | 本地写命中：广播更新数据，并接管所有者身份转入 **SM** |
| **SC**（shared-clean） | `PrWr / BusUpd`（无其他共享者） | **M** | 本地写命中且已无其他共享者：广播后独占进入 **M** |
| **SM**（shared-modified） | `PrRd / --` | **SM** | 本地读命中 |
| **SM**（shared-modified） | `PrWr / BusUpd`（存在其他共享者） | **SM** | 本地写命中：广播更新所有共享副本，保持所有者 **SM** |
| **SM**（shared-modified） | `PrWr / BusUpd`（无其他共享者） | **M** | 本地写命中且已无其他共享者：转为独占 **M** |
| **SM**（shared-modified） | `BusRd / Flush`（蓝虚线自环） | **SM** | 远端读该行：由 `SM` 所有者提供最新行数据，自身保持 **SM** |
| **SM**（shared-modified） | `BusUpd / Update local line`（蓝虚线） | **SC** | 另一共享者发起写更新成为新所有者：更新本地副本并降级为 **SC** |
| **M**（modified） | `PrRd / --`、`PrWr / --` | **M** | 本地读/写命中，静默完成 |
| **M**（modified） | `BusRd / Flush`（蓝虚线） | **SM** | 远端读该行：提供最新行数据，且转为共享所有者 **SM**（不写回主存） |

**底部说明与思考题**：

- 图中未显式绘出：当发生缓存行替换（line replacement）时，若该行处于 **`SM`** 或 **`M`** 状态，缓存必须将其刷写回主存。
- *思考（Note: there's no invalid state here: why?）*：为什么 Dragon 协议中没有“无效”状态？因为写更新协议在任何核写入时都直接通过 `BusUpd` 将新值推送给所有共享副本，**从不主动失效**其他缓存中的有效行，副本只有在自身容量/冲突替换时才离开缓存。

---

### Slide 59 · 失效协议与更新协议的权衡比较

![Slide 59：失效协议与更新协议的权衡比较](/assets/slides/10_cachecoherence/slide-59.jpg)

**失效协议 vs. 更新协议（Invalidate vs. update-based protocols）**：

- **哪一种更好？**
- **直觉上**：如果共享数据的其他处理器在一次写操作发生后还会**继续访问**该数据，更新协议似乎更占优势（因为数据已提前送达其本地缓存，避免了后续缓存缺失）。
- **但更新协议在以下两类场景中会沦为纯粹的开销**：
  - 数据只是闲置在旧缓存中，**再也不会被其他处理器读取**（例如线程迁移或阶段性数据不再共享，却仍源源不断地广播无用更新）；
  - 应用程序在另一处理器下一次读取之前，对同一缓存行执行了**多次连续写入**（更新协议每次写都要广播，而失效协议只需首次失效，后续写入全部在本地静默吸收）。

---

### Slide 60 · 失效与更新协议评测——缺失率对比

![Slide 60：失效与更新协议评测——缺失率对比](/assets/slides/10_cachecoherence/slide-60.jpg)

**失效 vs. 更新协议评测：缺失率（Invalidate vs. update evaluation: miss rate）**

**实验配置**：仿真 1 MB 缓存、64 字节缓存行，对比四款应用在失效协议（`Inv`）与更新协议（`Upd`）下的缺失率（图源：Culler、Singh 与 Gupta），柱状堆叠自下而上依次为 `Cold`、`Capacity/Conflict`、`True Sharing`、`False Sharing`：

- **左图（纵轴 0%–0.5%+）**：
  - **LU**：`Inv` 与 `Upd` 缺失率几乎持平（约 0.07%），基本全为真共享缺失。
  - **Ocean Sim**：`Inv` 总缺失率约 0.57%，而 `Upd` 降至约 0.44%——更新协议大幅削减了真共享缺失，但同时略微推高了容量/冲突缺失（因为不失效旧行导致陈旧行继续占着缓存槽位）。
  - **Ray Trace**：`Upd` 总缺失率（约 0.29%）略低于 `Inv`（约 0.32%）。
- **右图（纵轴 0%–2.0%+）**：
  - **Radix Sort**：`Upd` 总缺失率（约 1.50%）明显低于 `Inv`（约 2.08%），主要得益于伪共享缺失大幅缩减。

**底部悬念设问**：仅看缺失率，似乎每款应用上更新协议都更低或持平——**“那么……更新协议真的更好吗？（So... is update better?）”**

---

### Slide 61 · 失效与更新协议评测——互连流量对比

![Slide 61：失效与更新协议评测——互连流量对比](/assets/slides/10_cachecoherence/slide-61.jpg)

**失效 vs. 更新协议评测：流量开销（Invalidate vs. update evaluation: traffic）**

**实验配置**：同样基于 1 MB 缓存、64 字节缓存行仿真，纵轴为**升级/更新率（Upgrade/update rate %）**，对比失效协议中的权限升级频率（`Inv`）与更新协议中的写更新广播频率（`Upd`）（图源：Culler、Singh 与 Gupta）：

- **左图（纵轴 0%–2.5%）**：
  - **LU**：两者均接近 0%。
  - **Ocean Sim**：`Inv` 升级率仅约 0.22%，而 `Upd` 更新率飙升至约 **2.25%**（高出一个数量级！）。
  - **Ray Trace**：`Inv` 约 0.07%，`Upd` 约 0.13%。
- **右图（纵轴 0%–8%）**：
  - **Radix Sort**：`Inv` 升级率仅约 0.15%，而 `Upd` 更新率暴涨至约 **7.8%**（高出约 50 倍！）。

**核心结论**：

- 当某核在另一核读取前执行多次写入时，更新协议会遭受**灾难性的高互连流量**冲击；
- 因此，**当前主流 AMD 与 Intel 处理器所实现的缓存一致性协议全部基于失效机制（invalidation based）**。

**底部脚注**：＊＊ 图表对比的是基于失效协议中的“升级（upgrades）”频率与基于更新协议中的“更新（updates）”频率。

---

### Slide 62 · NVIDIA GPU 的非一致缓存架构

![Slide 62：NVIDIA GPU 的非一致缓存架构](/assets/slides/10_cachecoherence/slide-62.jpg)

**NVIDIA GPU 不实现缓存一致性（NVIDIA GPUs do not implement cache coherence）**

- **核心结构特点**：
  - **非一致的 L1 缓存**（每个流多处理器 `SMM` 各自私有 L1，互不维护一致性）；
  - **单一、统一的共享 L2 缓存**（Single, unified L2 cache）。

**左侧硬件架构图**：自上而下依次为多个独立的 `SMM Core`（各自紧邻一个私有 `L1 Cache`），所有 SMM 共享下方一整块 `Shared L2 Cache`，最底层通过总线连接片外显存 `Memory (DDR5 DRAM)`。

**右侧 CUDA 编程语义与硬件行为细则**：

1. **原子操作绕过 L1**：CUDA 全局内存原子操作会“**绕过（bypass）**”L1 缓存，直接在共享 L2 上执行，因此原子操作总能观察到最新数据：
   ```c
   // this is a read-modify-write performed atomically on the
   // contents of a line in the L2 cache
   atomicAdd(&x, 1);
   ```
2. **默认写直达至 L2**：L1 缓存默认采用对 L2 **写直达**（write-through to L2）策略。
3. **`volatile` 限定符绕过 L1**：在 CUDA 中使用 `volatile` 限定符会促使编译器生成绕过 L1 缓存的加载指令（参见 PTX 中的 `ld.cg` 指令，即 Cache at Global level / L2）。
4. **核函数启动间的 L1 清空**：NVIDIA 图形驱动会在任意两次核函数（kernel）启动之间**清空 L1 缓存**，以确保前一个核函数的写操作对下一个核函数可见。试想如果驱动在两次核函数启动之间**没有**清空 L1 会发生什么：
   - **Kernel launch 1**：
     - `SMM core 0` 读取 `x`（于是 `x` 驻留在其私有 L1 中）；
     - `SMM core 1` 写入 `x`（更新后的数据写直达至共享 L2 中）。
   - **Kernel launch 2**：
     - `SMM core 0` 再次读取 `x`（**缓存命中！处理器观察到了陈旧数据！**，图中红字强调）。

**底部延伸阅读**：如对更多细节感兴趣，请参阅《NVIDIA PTX Manual》中的 “Cache Operators” 章节（Parallel Thread Execution ISA Version 4.1 第 8.7.6.1 节）。
