本讲对应 **CMU 15-418 / 15-618**（Fall 2026）课件 `12_snoopimpl.pdf`（原课件封面标注为 Lecture 14：*A Basic Snooping-Based Multi-Processor Implementation*，共 49 页）。在前面两讲 [缓存一致性协议](../10_cachecoherence/) 与 [基于目录的缓存一致性](../11_directorycoherence/) 从抽象协议层面梳理了状态机与通信消息之后，本讲深入真实硬件微架构，系统剖析如何**高效且正确地实现基于失效的监听缓存一致性协议**：从原子共享总线上的基础实现切入，揭示标签争用、监听结果上报、写回缓冲区、非原子状态转换带来的竞态条件以及死锁、活锁与饥饿问题；进而过渡到现代高性能系统采用的**拆分事务总线**（Split-Transaction Bus）逐周期流水线微架构、请求冲突处理与流控机制，以及**多级缓存层次**中通过分离请求/响应队列彻底消除缓冲区死锁的核心设计思想。下文严格按原课件第 1 至 49 页逐页对照展开完整中文精译与图示解析。

---

## 一、课程引入与缓存一致性实现背景（Slides 01–08）

### Slide 01 · 课程封面：基于监听的基础多处理器实现

![Slide 01：课程封面——基于监听的基础多处理器实现](/assets/slides/12_snoopimpl/slide-01.jpg)

**第 14 讲（Lecture 14）**
**基于监听的基础多处理器实现**（*A Basic Snooping-Based Multi-Processor Implementation*）

并行计算机体系结构与编程（*Parallel Computer Architecture and Programming*）
CMU 15-418 / 15-618，2026 年秋季学期（Fall 2026）

---

### Slide 02 · 课程提醒

![Slide 02：课程提醒——作业与第一次期中考试安排](/assets/slides/12_snoopimpl/slide-02.jpg)

**课程提醒**（*Reminders*）

- **Assignment 2** 即将截止（due）。
- **Assignment 3** 即将发布（out soon）。
- **Exam 1** 将于**周五**（9/25）举行：
  - 允许携带 **1 张双面笔记纸**（1 double-sided sheet of notes）。

---

### Slide 03 · 今日主题：实现缓存一致性

![Slide 03：今日主题——在真实机器中高效实现基于失效的缓存一致性协议](/assets/slides/12_snoopimpl/slide-03.jpg)

**今日主题：实现缓存一致性**（*Today: implementing cache coherence*）

- 等等……我们之前不是已经讨论过这个话题了吗？
- 之前我们讨论的是缓存一致性**协议**（*protocols*）：
  - 但先前的讨论高度抽象（very abstract）：
    - 我们只描述了需要发送哪些消息/事务；
    - 我们默认假设这些消息/事务都是**原子的**（atomic）。
- **今日内容**：我们将探讨如何**高效地实现**（*efficiently implementing*）一种基于失效（invalidation-based）的一致性协议。
- **今日核心观点**：在真实机器中……高效地保障缓存一致性是非常复杂的。

**右侧图示说明**：图中再次展示了经典的四状态 MESI 状态转换图（M、E、S、I 四个状态圆圈，以及本地处理器读写事件与总线监听事件触发的状态跃迁箭头），作为从“抽象协议”迈向“硬件微架构实现”的对照锚点。

---

### Slide 04 · 超越硬件实现：并行系统设计的通用理念

![Slide 04：本讲概念超越硬件实现——同样适用于并行程序编写](/assets/slides/12_snoopimpl/slide-04.jpg)

**今日课程的概念远远超出了单纯的硬件实现范畴**（*The concepts in today’s lecture span much more than just hardware implementation*）

- 我们今天所讨论的挑战与技术（包括**简洁性与性能之间的权衡**，以及**并行系统中保障正确性的挑战**）同样完全适用于编写并行程序。

---

### Slide 05 · 回顾：MESI 状态转换图

![Slide 05：回顾 MESI 状态转换图——完整展示处理器事件与总线监听事件的所有转换路径](/assets/slides/12_snoopimpl/slide-05.jpg)

**回顾：MESI 状态转换图**（*Review: MESI state transition diagram*）

图中包含四个稳定状态节点：**M（Modified，已修改）**、**E（Exclusive，独占）**、**S（Shared，共享）** 与 **I（Invalid，无效）**。图中采用“事件 / 动作”格式标注转换边，其中**黑色实线**表示由本地处理器访存事件（`PrRd`、`PrWr`）引发的状态转换与发出的总线事务，**蓝色虚线**表示由监听到其他处理器的总线事务（`BusRd`、`BusRdX`、`BusUgr`）引发的状态转换与响应动作（`--` 表示无总线事务或无刷出动作，`flush` 表示将脏缓存行数据刷出到总线上）：

| 当前状态 | 触发事件 | 动作 / 发出的总线事务 | 目标状态 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| **I (Invalid)** | `PrRd`（无其他缓存拉高 shared 信号） | `BusRd` | **E** | 无其他共享副本，直接进入独占态 |
| **I (Invalid)** | `PrRd`（有其他缓存拉高 shared 信号） | `BusRd` | **S** | 存在其他缓存副本，进入共享态 |
| **I (Invalid)** | `PrWr` | `BusRdX` | **M** | 请求独占读写权限并失效其他副本 |
| **S (Shared)** | `PrRd` | `--` | **S** | 本地读命中，保持共享态 |
| **S (Shared)** | `PrWr` | `BusUgr` | **M** | 发出总线升级信号，失效其他副本并转为已修改态 |
| **S (Shared)** | `BusRd` | `--` | **S** | 监听到其他核读请求，保持共享态（并拉高 shared 信号） |
| **S (Shared)** | `BusUgr` 或 `BusRdX` | `--` | **I** | 其他核获取写权限，本地共享副本失效 |
| **E (Exclusive)** | `PrRd` | `--` | **E** | 本地读命中，保持独占态 |
| **E (Exclusive)** | `PrWr` | `--` | **M** | 静默升级为已修改态，无需发起总线事务 |
| **E (Exclusive)** | `BusRd` | `--` | **S** | 其他核发起读请求，从独占态降级为共享态 |
| **E (Exclusive)** | `BusRdX` | `--` | **I** | 其他核发起独占读，本地副本直接失效 |
| **M (Modified)** | `PrRd` / `PrWr` | `--` | **M** | 本地读写均直接命中 |
| **M (Modified)** | `BusRd` | `flush` | **S** | 刷出最新脏数据以响应请求并降级为共享态 |
| **M (Modified)** | `BusRdX` | `flush` | **I** | 刷出最新脏数据以响应请求并失效本地副本 |

---

### Slide 06 · 现实情况：多级缓存层次结构（Intel Core i7 示例）

![Slide 06：现实中的多级缓存层次结构——以 Intel Core i7 为例说明多级缓存监听的挑战与策略](/assets/slides/12_snoopimpl/slide-06.jpg)

**现实情况：多级缓存层次结构**（*Reality: multi-level cache hierarchies*）
**回顾 Intel Core i7 的缓存层次结构**（*Recall Intel Core i7 hierarchy*）

- **挑战**：在第一级缓存（L1）中对数据所做的修改，可能对负责监听互连总线的第二级缓存（L2）控制器**不可见**。
- **在多级缓存层次结构中，监听机制该如何运作？**
  1. **让所有层级的缓存都各自独立地监听互连总线？**（效率低下 / inefficient）
  2. **维持“包容性”**（Maintain “inclusion”），即保证 L1 中缓存的数据行也必然存在于 L2 中，从而利用外层缓存过滤大部分无关监听请求。

**左侧架构图解析**：展示了四核 Intel Core i7 的典型层次布局。自下而上依次为：4 个独立的计算核心（`Core`）→ 每个核心私有的 **L1 数据缓存**（`L1 Data Cache`）→ 每个核心私有的 **L2 缓存**（`L2 Cache`）→ 连接所有核心的片上**环形互连**（`Ring Interconnect`）→ 顶层的**共享 L3 缓存**（`Shared L3 Cache`，标注为 *One bank per core*，即每个核心对应一个切片/存储体，虚线分隔为 4 个 bank）。各层级之间通过双向数据/控制通路相连。

---

### Slide 07 · 缓存一致性实现的三大目标

![Slide 07：缓存一致性实现的三大目标——正确性、高性能与低硬件成本的权衡](/assets/slides/12_snoopimpl/slide-07.jpg)

**缓存一致性实现的目标**（*The goals of our coherence implementation*）

1. **保证正确**（Be **correct**）
   - 严格实现缓存一致性（Implements cache coherence）。
2. **实现高性能**（Achieve **high performance**）
3. **最小化“成本”**（Minimize “**cost**”，例如尽量减少实现一致性所需的额外硬件资源）

> **底部红色警示**：正如你即将看到的……**追求高性能的技术手段，往往会让确保正确性变得极其棘手。**（*As you will see... Techniques that pursue high performance tend to make ensuring correctness tricky.*）

---

### Slide 08 · 本部分学习要点（What you should know）

![Slide 08：第一部分学习要点——死锁活锁饥饿、总线机制及并行硬件心智模型](/assets/slides/12_snoopimpl/slide-08.jpg)

**你应当掌握的知识**（*What you should know*）

- 掌握 **死锁**（deadlock）、**活锁**（livelock）与 **饥饿**（starvation）的概念。
- 对 **总线如何工作**（how a bus works）有基本理解：
  - 但要牢记，**绝大多数现代互连网络都不是总线！**（most modern interconnects are NOT buses!）
- 理解 **为何维持一致性极具挑战性**（why maintaining coherence is challenging），即便是在非常简单的机器设计参数下：
  - 性能优化是如何让保证正确性变得困难的？（例如：在缓存一致性实现中，死锁、活锁与饥饿是如何发生的？又该如何避免这些问题？）
  - 你对硬件的 **心智模型**（mental model）应当是：**硬件内部有许多组件在同时并行运转（即便上层体系结构抽象并未显式暴露这一点）。**

---

## 二、第一部分：基于原子总线的监听实现（Slides 09–19）

### Slide 09 · 第一部分封面：基于原子总线的监听基础实现

![Slide 09：第一部分标题页——假设原子总线前提下的监听机制基础实现](/assets/slides/12_snoopimpl/slide-09.jpg)

**第一部分：监听机制的基础实现（假设采用原子总线）**
（*Part 1: A basic implementation of snooping (assuming an atomic bus)*）

---

### Slide 10 · 基础多处理器系统设计假设

![Slide 10：基础系统设计模型——双核、单级写回缓存与原子共享总线](/assets/slides/12_snoopimpl/slide-10.jpg)

**考虑一个基础的系统设计**（*Consider a basic system design*）

- 每个处理器同一时刻最多只有 **1 条未决访存请求**（One outstanding memory request per processor）。
- 每个处理器配备 **单级、写回缓存**（Single level, write-back cache per processor）。
- 缓存在执行一致性操作期间可以 **暂停（stall）处理器**。
- 系统互连是一条 **原子共享总线**（**atomic** shared bus），同一时刻仅允许一个缓存通过总线进行通信。

**下方架构图解析**：图中绘制了两套并列的“处理器 + 缓存”子系统。每个 `Processor` 下方连接一个私有 `Cache`，每个缓存内部明确划分为三部分阵列：`Tags`（标签）、`State`（一致性状态位）与 `Data`（数据行）。两个缓存共同连接到一条横向的 `Interconnect (shared bus)`（共享总线互连），总线下方连接共享的 `Memory`（主存）。

---

### Slide 11 · 原子总线上的事务流程

![Slide 11：原子总线上的四步串行事务流程](/assets/slides/12_snoopimpl/slide-11.jpg)

**原子总线上的事务**（*Transaction on an atomic bus*）

1. 客户端**获得总线访问权**（**granted bus** access，总线仲裁的结果）。
2. 客户端将**命令**（**command**）放到总线上（同时也可能将数据放到总线上）。
3. 另一个总线客户端将该命令的**响应**（**Response**）放到总线上。
4. 下一个客户端通过仲裁获得总线访问权。

**图示细节**：步骤 2 与步骤 3 之间绘制了一条醒目的**竖直双向箭头**，暗示从“发出命令”到“响应出现在总线上”之间存在不可忽视的等待时间窗口（后文第 30 页将专门指出这一间隙带来的总线空闲问题）。

---

### Slide 12 · 单处理器缓存缺失逻辑与多处理器原子总线语义

![Slide 12：单处理器缓存缺失七步逻辑与多处理器原子总线语义对比](/assets/slides/12_snoopimpl/slide-12.jpg)

**单处理器上的缓存缺失逻辑**（*Cache miss logic on a uniprocessor*）

1. 确定缓存**组**（**set**，利用内存地址中的相应组索引位）。
2. 检查缓存**标签**（**tags**，判断目标缓存行是否在缓存中）。
   - *［假设没有匹配的标签，必须从主存读取数据］*
3. 向总线发出**访问请求**（**request for access**）。
4. 等待**总线授权**（**bus grant**，由总线仲裁器决定）。
5. 在总线上发送**地址 + 命令**（**address + command**）。
6. 等待命令被接收确认（accepted）。
7. 从总线上**接收数据**（**Receive data**）。

**左下角总线示意**：画出两条平行粗黑线，细线代表 **Address**（地址总线），较粗的线代表 **Data**（数据总线，位宽更宽）。

**右下角红蓝文字：在多处理器场景下，“原子总线”意味着什么？**
- **`BusRd`、`BusRdX`**：在发出地址与接收返回数据之间，**不允许任何其他总线事务介入**。
- **`Flush`**：地址与数据**同时发送**，并且在允许任何其他事务开始之前，必须已被主存完整接收。

---

### Slide 13 · 多处理器缓存控制器行为与标签争用

![Slide 13：多处理器缓存控制器行为——处理器侧与监听侧对标签查询的争用](/assets/slides/12_snoopimpl/slide-13.jpg)

**多处理器缓存控制器行为**（*Multi-processor cache controller behavior*）
**挑战**：来自处理器的请求与来自总线的监听请求**都需要执行标签查询**（**tag lookup**）。
**这是资源争用（contention）的又一个典型案例！**

**左侧微架构图解析**：
- 缓存（`Cache`）向上连接处理器（`to processor`），向下连接总线（`to bus`）。
- 缓存内部包含 `Tags`、`State` 和 `Data` 三个存储阵列，以及上下两个虚线框所示的控制逻辑：
  - 上方为 **“处理器侧”控制器**（`"processor-side" controller`）；
  - 下方为 **“监听”控制器**（`"Snoop" controller *`，旁配一张说唱歌手 Snoop Dogg 的趣味头像彩蛋）。

**右侧优先级策略的两难困境**：
- **若赋予总线更高优先级**：在总线事务进行期间，处理器会被锁在自己的缓存之外，无法访问本地缓存。
- **若赋予处理器更高优先级**：在处理器访问本地缓存期间，缓存无法及时返回其监听结果（因此**即便处理器之间不存在任何形式的数据共享，也会拖慢其他处理器的访存进度**）。

> **底部脚注**：`* Snoop controller has its mind on the bus and the bus on its mind`（监听控制器心里只想着总线，总线上也满是它的心思——借用了 Snoop Dogg 经典歌词 *“with my mind on my money and my money on my mind”* 的双关梗）。

---

### Slide 14 · 缓解争用：允许处理器侧与监听控制器并发访问

![Slide 14：通过复制标签或多端口标签存储器缓解处理器侧与监听控制器的争用](/assets/slides/12_snoopimpl/slide-14.jpg)

**缓解争用：允许处理器侧控制器与监听控制器同时访问**（*Alleviate contention: allow simultaneous access by processor-side and snoop controllers*）

- **方案 1**：缓存**复制标签**（cache **duplicate tags**）。
- **方案 2**：采用**多端口**标签存储器（**multi-ported** tag memory）。
- **注意事项**：为确保正确性，两份标签必须保持同步；因此当其中一个控制器**更新标签**时，仍然需要阻塞另一个控制器（不过相比于频繁的标签查询，修改标签的频率要低得多）。
- **切记**：无论采用哪种方案，换取额外性能的代价都是**额外的硬件资源开销**（芯片面积、连线与功耗）。

**左侧微架构图解析**：与上一页相比，缓存（`Cache`）内部现在拥有两套独立的 `Tags | State` 阵列——上方一套专供 `"processor-side" controller` 使用，下方一套专供 `"Snoop" controller` 使用，中间则共享 `Data` 阵列，从而实现了常规读查标签时的并行无阻塞访问。

---

### Slide 15 · MESI 协议中监听结果的上报需求

![Slide 15：MESI 协议中上报监听结果的协议需求——判断脏状态与共享状态](/assets/slides/12_snoopimpl/slide-15.jpg)

**MESI 协议中上报监听结果**（*Reporting snoop results protocol in MESI*）

- 假设发生了一次缓存读缺失（发出 `BusRd`）。
- 所有缓存的**集体响应**（collective response）必须呈现在总线上：
  - **该缓存行是否为脏（dirty）？** 若是，主存不应响应。（右侧红字箭头指向此处：**主存需要知道该如何行动** / *Memory needs to know what to do*）
  - **该缓存行是否被共享（shared）？** 若是，发起加载的缓存应将该行装入 **S** 状态，而不是 **E** 状态。（右侧红字箭头指向此处：**发起加载的缓存需要知道该如何行动** / *Loading cache needs to know what to do*）

**由此引出两个核心实现问题**：
- 监听结果**如何**通信？（**How** are snoop results communicated?）
- 监听结果**何时**通信？（**When** are snoop results communicated?）

---

### Slide 16 · 上报监听结果：如何通信（How）

![Slide 16：通过三条额外的线或总线信号线（Shared、Dirty、Snoop-pending）上报监听结果](/assets/slides/12_snoopimpl/slide-16.jpg)

**上报监听结果：如何实现**（*Reporting snoop results: how*）

图中展示了总线（`Bus`）的信号线组成：除了原有的两条黑色总线（`Address` 地址线与更宽的 `Data` 数据线）外，下方新增了**三条红色专用信号线**（虚线箭头注释：**这三条信号线属于额外的总线互连硬件！**）：

| 信号线名称 | 硬件汇聚逻辑 | 语义说明 |
| :--- | :--- | :--- |
| **`Shared`** | 所有处理器结果的逻辑 **OR**（线或） | 只要有任意一个其他缓存持有该行，该线即被拉高为 1 |
| **`Dirty`** | 所有处理器结果的逻辑 **OR**（线或） | 只要有某个缓存持有该行的脏副本（M 态），该线即被拉高为 1 |
| **`Snoop-pending`** | 所有处理器结果的逻辑 **OR**（线或） | 任意缓存尚未完成监听查表时保持为 1；**当值为 0 时，表明所有处理器均已完成响应** |

---

### Slide 17 · 上报监听结果：何时通信（When）

![Slide 17：上报监听结果的时机策略——投机访问主存或等待监听结果有效](/assets/slides/12_snoopimpl/slide-17.jpg)

**上报监听结果：何时进行**（*Reporting snoop results: when*）

关于主存控制器何时启动访问，存在两种典型的时序设计权衡：

- **策略一（投机启动 + 按需抑制）**：主存控制器可以**立即开始访问 DRAM**；但如果其他缓存的监听结果表明某缓存持有最新数据副本，主存就放弃响应，即**抑制响应**（squelch response）：
  - 此时应由持有最新数据的缓存来提供数据，而不是主存。
- **策略二（保守等待）**：在监听结果变得有效之前，主存可以先**假定某个缓存会服务此次请求**（如果监听结果表明没有任何缓存持有该数据，再由主存启动并响应）。

---

### Slide 18 · 处理写回操作（Write Backs）与写回缓冲区

![Slide 18：利用写回缓冲区隐藏脏行写回延迟](/assets/slides/12_snoopimpl/slide-18.jpg)

**处理写回操作**（*Handling write backs*）

- 当缓存缺失需要替换出一个脏缓存行时，写回过程涉及**两次总线事务**（two **bus transactions**）：
  1. **迁入行**（Incoming line）：处理器本次请求加载的新缓存行。
  2. **迁出行**（Outgoing line）：缓存中被驱逐的、必须刷回主存的脏缓存行。
- 理想情况下，我们希望处理器能够**尽快继续执行**（它不应该被迫干等脏行刷回主存完成）。
- **解决方案：写回缓冲区**（**write-back buffer**）
  - 先将被驱逐、待刷出的脏行暂存进写回缓冲区；
  - 立即加载处理器请求的新缓存行（使处理器能够尽快恢复执行）；
  - 在稍后的空闲时刻再将写回缓冲区中的内容刷回主存。

---

### Slide 19 · 带写回缓冲区的缓存微架构

![Slide 19：带写回缓冲区的缓存微架构框图——监听控制器必须同时比对写回缓冲区地址](/assets/slides/12_snoopimpl/slide-19.jpg)

**带写回缓冲区的缓存**（*Cache with write-back buffer*）

**右侧问题与规则**：
- **如果总线上出现了针对写回缓冲区中数据地址的请求，该怎么办？**
- 监听控制器除了检查缓存标签阵列之外，**还必须检查写回缓冲区中的地址**。
- **如果命中了写回缓冲区**（write-back buffer match）：
  1. **直接用写回缓冲区中的数据响应总线请求**，而不是从主缓存阵列中读取；
  2. **取消该脏行原先挂起的（用于写回主存的）总线访问请求**。

**左侧完整微架构框图解析**（图源：*Culler, Singh, and Gupta*）：
- 顶部为处理器 `P`，中央为 `Cache data RAM`（缓存数据存储器），底部横向为 `System bus`（系统总线）。
- **右侧绿色虚线框（处理处理器相关请求的硬件组件）**：包含专供处理器侧使用的 `Tags and state for P`、`Processor-side controller`（接收来自 `P` 的 `Addr` 与 `Cmd`），以及向下输出到总线的 `Addr`、`Cmd` 锁存器。处理器缺失拉回的数据经由底部 `Data buffer` 写入 `Cache data RAM`。
- **左侧橙色虚线框（处理总线监听相关任务的硬件组件）**：包含专供监听使用的 `Tags and state for snoop`、`Bus-side controller`、以及连接总线的 `Snoop state`、`Addr` 和 `Cmd` 接口。
- **写回缓冲区与双重比较器**：位于 `Cache data RAM` 下方的 `Write-back buffer` 自带独立的 `Tag` 字段，数据可从 `Cache data RAM` 迁入并最终输出至 `System bus`。总线监听地址 `Addr` 会同时送入两个比较器（`Comparator`）：上方比较器核对 `Tags and state for snoop`，下方被**红色虚线圈出重点强调的 `Comparator`** 则核对 `Write-back buffer` 的 `Tag`，并将命中信号送往 `Bus-side controller`，确保暂存于写回缓冲区中的最新脏数据不会在一致性协议中“隐身”。

---

## 三、非原子状态转换与并发正确性挑战（Slides 20–27）

### Slide 20 · 现实中的状态转换并非原子操作

![Slide 20：现实中状态转换并非原子操作——单次访存操作跨越多个非原子硬件步骤](/assets/slides/12_snoopimpl/slide-20.jpg)

**在实践中，状态转换并不是原子的**（*In practice state transitions are not atomic*）

- 缓存一致性协议的状态转换图（如下方所示的 MESI 图）隐含假设状态之间的跃迁是**原子完成的**。
- 截至目前，我们虽假设了**总线事务本身**是原子的，但由一条访存操作触发的**所有系统操作**整体上并不是原子的：
  - 例如：查询标签、仲裁总线、等待其他缓存控制器的响应动作，等等……
- 因此，硬件实现必须极其小心地妥善处理各类**竞态条件**（race conditions）。

**下方图示说明**：展示了带有红/蓝/黑状态跃迁箭头的 MESI 缩略状态机图，提醒读者抽象状态机中的单根连线在真实硬件中对应一段包含等待与竞争的时间跨度。

---

### Slide 21 · 竞态条件示例：双核同时写入共享行

![Slide 21：竞态条件示例——P1 与 P2 同时对共享缓存行 A 发起写升级（BusUpg）](/assets/slides/12_snoopimpl/slide-21.jpg)

**一个竞态条件示例**（*An example race condition*）

- 处理器 **P1 和 P2 同时向处于有效（且共享）状态的缓存行 A 执行写操作**（两者都需要发出 `BusUpg` 以将缓存行 A 从 S 状态升级为 M 状态）。
- **步骤 1**：**P1 “赢得”了总线访问权**（由总线仲裁器裁定），P1 在总线上发出 `BusUpg`。
- **步骤 2**：**P2 正在等待总线访问权**（准备发送它自己的 `BusUpg`），但由于总线被 P1 占用，P2 暂时无法推进。
- **步骤 3**：**P2 监听并收到来自 P1 的 `BusUpg`**，按照 MESI 协议，P2 必须将本地缓存行 A **置为无效（invalidate）**。
- **步骤 4（红字强调）**：**P2 还必须将其自身处于等待中的 `BusUpg` 请求修改为 `BusRdX`！**（因为本地副本已经失效，不能只做无数据转移的升级，必须重新获取包含 P1 最新写入结果的数据行。）

> **右下角红色总结框（带双箭头指向步骤 3 与步骤 4）**：缓存在等待获取总线期间，**必须既能够处理来自总线的监听请求，又能够动态修改自身尚未发出的挂起请求**（*Cache must be able to handle requests while waiting to acquire bus AND be able to modify its own outstanding requests*）。

---

### Slide 22 · 获取死锁（Fetch Deadlock）

![Slide 22：获取死锁示例——P1 持脏行 B 并等待发 A 的 BusRdX 时，总线上出现对 B 的 BusRd](/assets/slides/12_snoopimpl/slide-22.jpg)

**获取死锁**（*Fetch deadlock*）

- **P1** 持有缓存行 **B** 的已修改（Modified）副本。
- **P1** 正在等待总线使用权，以便针对缓存行 **A** 发出 `BusRdX` 请求。
- 就在 P1 等待期间，总线上出现了另一处理器针对缓存行 **B** 发出的 `BusRd` 请求（该事务占据着原子总线，必须等 P1 刷出脏行 B 后才能结束并释放总线）。
- 如果 P1 在自己请求未发出前拒绝响应外部监听，双方将陷入互相等待的死锁循环。

> **红色核心结论**：**为避免死锁，P1 在等待发出自身请求的同时，必须能够服务来自总线的传入事务。**（*To avoid deadlock, P1 must be able to service incoming transactions while waiting to issue requests*）

---

### Slide 23 · 活锁（Livelock）

![Slide 23：活锁示例——双核交替发出 BusRdX 导致双方都无法完成本地写入](/assets/slides/12_snoopimpl/slide-23.jpg)

**活锁**（*Livelock*）

- 两个处理器（P1 与 P2）同时试图写入同一个缓存行 **B**：
  1. **P1** 获得总线，发出 `BusRdX`。
  2. **P2** 将本地缓存行 B 失效。
  3. **在 P1 真正完成其本地缓存行更新之前**，**P2** 重新获得总线，发出 `BusRdX`。
  4. **P1** 被迫将本地缓存行 B 失效（写入尚未执行）。
  5. 如此循环往复，周而复始……双方虽然一直在忙碌地通信与切换状态，却没有任何实质进展。

> **红色核心结论**：**为避免活锁，一旦某次写操作获得了独占所有权，必须允许该写操作*完成*（*complete*），然后才能让出独占所有权。**（*To avoid livelock, a write that obtains exclusive ownership must be allowed to complete before exclusive ownership is relinquished.*）

---

### Slide 24 · 自测：一次写操作何时“提交”（Commit）？

![Slide 24：自测——区分写操作的提交（Commit）与完成（Complete），以及写回缓冲区为何不影响提交时机](/assets/slides/12_snoopimpl/slide-24.jpg)

**自我检测：一次写操作在何时“提交”？**（*Self check: when does a write “commit?”*）

- **当一次独占读事务（read-exclusive transaction，如 `BusRdX` / `BusUpg`）出现在总线上并得到所有其他缓存的确认（acknowledged）时，该写操作即告提交（commit）**：
  - *（红字）* 至此，该写操作即已“**提交**”（committed）。
  - *（红字）* 此后的所有读操作都将反映出此次写入的值（即便处理器 P 的新数据此时尚未真正写入 P 的脏缓存行中，也尚未写回主存）。
  - **核心思想**：总线上的事务出现顺序，定义了并行程序中所有写操作的全局顺序，即**写序列化**（write serialization）。
- **提交 $\neq$ 完成（`Commit != complete`）**：只有当更新后的数值真正写入缓存行内部时，一次写操作才算**完成**（complete）。
- **思考题**：**为什么写回缓冲区不会影响写操作的提交时间？**
  - *解析要点*：写回缓冲区只是延迟了被驱逐脏行刷回主存的物理时机；该脏行中的写操作早在最初获得独占所有权（总线事务被全体确认）时就已提交，且在滞留写回缓冲区期间依然受监听控制器保护（见 Slide 19），任何后续读请求都会从写回缓冲区读到最新值，因此写操作的全局提交顺序与可见性丝毫不受影响。

---

### Slide 25 · 饥饿（Starvation）与总线仲裁公平性

![Slide 25：总线竞争中的饥饿问题与公平仲裁策略](/assets/slides/12_snoopimpl/slide-25.jpg)

**饥饿**（*Starvation*）

- **多个处理器竞争总线访问权**：
  - 必须谨慎避免（或尽可能降低）发生**饥饿**的概率。
  - 例如：如果仲裁策略规定始终由“编号最小（lowest id）”的处理器获胜，那么高编号处理器在总线繁忙时就可能无限期饿死。
- **能够实现更高公平性的仲裁策略示例**：
  - **先进先出仲裁**（FIFO arbitration）；
  - **基于优先级的启发式策略**（Priority-based heuristics，例如频繁使用总线的处理器其优先级会动态降低）。

---

### Slide 26 · 第一部分设计问题小结

![Slide 26：原子总线监听实现中涌现的五大核心设计问题小结](/assets/slides/12_snoopimpl/slide-26.jpg)

**设计问题汇总**（*Design issues*）

- **缓存控制器与标签阵列的设计**（以同时支持来自处理器和来自总线的访问）
- **如何在总线上以及何时呈现监听结果**
- **如何处理写回操作**（Write backs）
- **如何处理非原子状态转换**
- **如何避免死锁、活锁与饥饿**

> **底部红色警示**：*即便我们仅仅是在一个**非常基础的**基于失效、写回式系统上做了寥寥几项优化，上述所有棘手问题就已经全部浮现出来了！*
> *（前提条件仍然只是：原子总线、每个处理器仅 1 条未决访存请求、单级缓存）*

---

### Slide 27 · 上半讲总结：并行性与并发性是复杂度的根源

![Slide 27：上半讲总结——硬件组件并行运转、操作拆分与正确性代价](/assets/slides/12_snoopimpl/slide-27.jpg)

**上半讲总结：一致性实现中的并行性与并发性是复杂性的根源**（*First-half summary: parallelism and concurrency in coherence implementation are sources of complexity*）

- **处理器、缓存与总线都是并行运转的硬件资源**：
  - 它们经常争用共享资源：
    - 处理器与总线争用缓存；
    - 各个缓存之间争用总线访问权。
- 那些被体系结构**抽象**（**abstracted**）为原子的“访存操作”（例如 load、store 指令），在底层是通过涉及上述全部硬件组件的多个事务来**实现**（**implemented**）的。
- 性能优化通常意味着**将单个操作拆分为若干个更小的子事务**（**splitting operations into several, smaller transactions**）：
  - 将工作拆分为更小的事务可以暴露出更多的并行性（回想流水线技术 / pipelining）；
  - **代价 1**：需要投入更多硬件资源来利用这些额外的并行性；
  - **代价 2**：必须格外小心地维护上层抽象依然成立（确保整台机器的正确性）。

---

## 四、第二部分：基于非原子拆分事务总线的系统设计（Slides 28–42）

### Slide 28 · 第二部分封面：围绕非原子总线事务构建系统

![Slide 28：第二部分标题页——围绕非原子总线事务构建多处理器系统](/assets/slides/12_snoopimpl/slide-28.jpg)

**第二部分：围绕非原子总线事务构建系统**
（*Part 2: Building the system around non-atomic bus transactions*）

---

### Slide 29 · 本部分学习要点（What you should know）

![Slide 29：第二部分学习要点——原子总线性能瓶颈、拆分事务总线组件与队列作用](/assets/slides/12_snoopimpl/slide-29.jpg)

**你应当掌握的知识**（*What you should know*）

- 原子总线事务存在哪一项**主要性能缺陷**，促使我们转向更复杂的非原子总线系统？
- 你应当掌握**拆分事务总线**（split-transaction bus）的主要硬件组成，以及一次总线事务是如何被拆分为**请求**（requests）与**响应**（responses）两部分的。
- 理解**队列（queues）在并行系统中的关键作用**（今天的课程是又一个经典实例）。

---

### Slide 30 · 回顾原子总线事务的性能瓶颈

![Slide 30：回顾原子总线事务——响应等待期间总线完全空闲导致有效带宽下降](/assets/slides/12_snoopimpl/slide-30.jpg)

**回顾：原子总线上的事务**（*Review: transaction on an atomic bus*）

1. 客户端获得总线访问权（仲裁结果）。
2. 客户端将命令放到总线上（也可能同时放置数据）。
3. 另一个总线客户端将针对该命令的响应放到总线上。
4. 下一个客户端获得总线访问权（仲裁）。

**步骤 2 与步骤 3 之间的双向箭头旁标出核心缺陷**：
- **问题**：**在等待响应返回期间，总线处于完全空闲状态**（**bus is idle while response is pending**），这大幅降低了总线的有效带宽（effective bus bandwidth）。
- 这一点非常糟糕，因为在多处理器系统中，互连总线是一种**稀缺的共享资源**。
- *（红字强调）* **因此，尽可能高效地利用互连总线至关重要。**

---

### Slide 31 · 拆分事务总线（Split-Transaction Bus）

![Slide 31：拆分事务总线工作原理与 P1 读缺失/P2 升级交错执行时间线示例](/assets/slides/12_snoopimpl/slide-31.jpg)

**拆分事务总线**（*Split-transaction bus*）

**总线事务被拆分为两个独立事务**（**split into two transactions**）：
1. **请求事务**（The request）
2. **响应事务**（The response）

**其他事务可以穿插在某一笔事务的请求与响应之间。**（*Other transactions can intervene between a transaction’s request and response.*）

**左下角架构图**：处理器 `P1`（配私有 `Cache`）与 `P2`（配私有 `Cache`）共同接入一条 `Split-Transaction Bus`（拆分事务总线），下方连接共享 `Memory`。

**右侧交错执行示例**：
- **考虑如下场景**：
  - `P1` 对缓存行 `A` 发生读缺失（Read miss to A by P1）；
  - `P2` 对缓存行 `B` 发起总线升级（Bus upgrade of B by P2）。
- **拆分事务总线上一种可能的事件时间线**：
  1. `P1` 获得总线访问权；
  2. `P1` 发送 `BusRd` 命令；
     - *［主存从此刻开始异步读取数据……］*
  3. `P2` 获得总线访问权（趁主存读 A 的空隙插入总线！）；
  4. `P2` 发送 `BusUpg` 命令；
  5. 主存准备好数据后获得总线访问权；
  6. 主存将缓存行 `A` 的数据放到总线上，完成 `P1` 的响应。

---

### Slide 32 · 拆分事务引入的四大新问题

![Slide 32：拆分事务引入的四大微架构挑战——请求响应匹配、冲突处理、流控与监听上报时机](/assets/slides/12_snoopimpl/slide-32.jpg)

**拆分事务引发的新问题**（*New issues arise due to split transactions*）

1. 如何**将请求与响应正确配对**（**match requests with responses**）？
2. 如何处理总线上**相互冲突的请求**（**conflicting requests**）？考虑以下情形：
   - `P1` 在总线上有一条针对缓存行 `A` 的未决请求；
   - 在针对 `P1` 的响应返回之前，`P2` 也发出了针对缓存行 `A` 的请求。
3. **流量控制**（**Flow control**）：同一时刻系统内最多允许存在多少条未决请求？当缓冲区被填满时应该怎么办？
4. **监听结果何时上报**（**When are snoop results reported**）？是在请求阶段上报，还是在响应阶段上报？

---

### Slide 33 · 拆分事务总线的基础设计参数

![Slide 33：拆分事务总线基础设计——最多 8 条未决请求、乱序响应与基于 NACK 的流控](/assets/slides/12_snoopimpl/slide-33.jpg)

**一种基础设计方案**（*A basic design*）

- 全系统范围内同一时刻最多允许 **8 条未决请求**（Up to eight outstanding requests at a time, system wide）。
- 响应**不必**（**need not**）按照与请求相同的顺序返回：
  - 但**请求的发出顺序确立了整个系统的全序关系**（total order for the system）。
- **通过否定确认（NACK）实现流量控制**（Flow control via negative acknowledgements）：
  - 当某个接收缓冲区已满时，客户端可以对一笔事务发出 **NACK**，从而触发发起方稍后**重试**（retry）。

---

### Slide 34 · 发起请求：双总线视图与请求表（Request Table）

![Slide 34：拆分事务总线的双总线视图（请求总线与响应总线）及 8 项请求表结构](/assets/slides/12_snoopimpl/slide-34.jpg)

**发起一条请求**（*Initiating a request*）

可以将拆分事务总线**视作两条独立的总线**（**two separate buses**）：一条**请求总线**（request bus）与一条**响应总线**（response bus）。

**中左部总线位宽示意**：
- **请求总线（Request bus）**：传输 `cmd + address`（细黑线表示命令，粗黑线表示地址）。
- **响应总线（Response bus）**：
  - `data`（粗黑线）：位宽 **256 bits**（32 字节/周期）；
  - `Response tag`（红色细线）：位宽 **3 bits**（恰好可编码 $2^3 = 8$ 个不同的事务标签，对应 8 条未决请求）。

**发起请求的三个步骤**：
- **Step 1**：请求方（Requestor）申请请求总线的访问权。
- **Step 2**：总线仲裁器授予访问权，并为该笔事务分配一个**标签**（tag）。
- **Step 3**：请求方将命令与地址放到请求总线上。

**右侧请求表（Request Table）图示解析**：
- 注释说明：*假设每个总线客户端（例如每个缓存）都在本地维护一份该请求表的副本。*
- 表中共有 **8 行条目**（索引 `0..7`，恰好由 3-bit 事务标签索引——箭头标注：**事务标签其实就是请求表的索引号** / *Transaction tag is just the index into the request table*）。
- 每行包含三列：`Requestor`（请求方，示例第 0 行为 `P0`）、`Addr`（地址，示例为 `0xbeef`）与 `State`（状态）。

---

### Slide 35 · 读缺失逐周期总线行为（阶段 1：请求与监听提交）

![Slide 35：读缺失逐周期总线时序（阶段 1）——请求总线的 ARB/RSLV/ADDR/DCD/ACK 五个时钟周期](/assets/slides/12_snoopimpl/slide-35.jpg)

**读缺失：逐周期总线行为（阶段 1）**（*Read miss: cycle-by-cycle bus behavior (phase 1)*）

顶部的时钟轴（`Clocks`）以 5 个时钟周期为一组，依次标为 **`ARB`、`RSLV`、`ADDR`、`DCD`、`ACK`**。本页展示 **Request Bus (Addr/cmd)** 上第一笔事务的 5 个周期（橙色方块）：

| 周期阶段 | 请求总线动作 | 详细硬件行为说明 |
| :--- | :--- | :--- |
| **1. `ARB`** | `Addr req` | **请求仲裁**（Request arbitration）：缓存控制器向总线提交地址总线访问请求（同一周期内可能有多个缓存同时申请）。 |
| **2. `RSLV`** | `Grant` | **请求裁决**（Request resolution）：地址总线仲裁器向其中一个请求方授予访问权；为该请求分配一个请求表条目（见上一页）；专用仲裁线指明分配给该请求的事务标签（tag）。 |
| **3. `ADDR`** | `Addr` | 总线“胜出者”将命令与地址放到请求总线上。 |
| **4. `DCD`** | *（无总线流量）* | 各缓存执行**监听操作**：查询标签、更新缓存状态等。**（红字强调）访存操作在此刻正式提交！（Memory operation commits here!）** 此时总线上无通信流量（NO BUS TRAFFIC）。 |
| **5. `ACK`** | `Addr Ack` | 各缓存确认本周期监听结果已就绪（或者在此处发信号表明无法按时完成监听，例如拉高抑制线 / raise inhibit wire）。 |

---

### Slide 36 · 读缺失逐周期总线行为（阶段 2：数据响应仲裁）

![Slide 36：读缺失逐周期总线时序（阶段 2）——响应总线的数据仲裁阶段（Data req / Grant / Tag check）](/assets/slides/12_snoopimpl/slide-36.jpg)

**读缺失：逐周期总线行为（阶段 2）**（*Read miss: cycle-by-cycle bus behavior (phase 2)*）

紧接阶段 1 的第 5 个周期（`ACK`）之后，图中展开了下方独立划分的 **Response Bus**，并进一步细分为 **Data Arbitration**（数据仲裁信道）与 **Data**（数据传输信道）。在第 6 至第 8 个时钟周期（对应第二组时钟的 `ARB`、`RSLV`、`ADDR` 周期），响应总线的数据仲裁信道依次执行三个橙色方块步骤：

| 周期位置 | 响应仲裁信道动作 | 详细硬件行为说明 |
| :--- | :--- | :--- |
| **周期 6（`ARB`）** | `Data req` | **数据响应仲裁**（Data response arbitration）：响应方（responder）表达准备响应标签为 `T` 的请求的意图（同一周期内可能有多个缓存或主存同时发起数据响应申请）。 |
| **周期 7（`RSLV`）** | `Grant` | 数据总线仲裁器将总线使用权授予其中一个响应方。 |
| **周期 8（`ADDR`）** | `Tag check` | 原始请求方发信号表明自己是否已准备好接收响应数据（如果请求方此刻正忙，则发出未就绪/流控信号）。 |

---

### Slide 37 · 读缺失逐周期总线行为（阶段 3：数据传输与条目释放）

![Slide 37：读缺失逐周期总线时序（阶段 3）——在 256 位数据总线上历时 4 周期传输 128 字节缓存行](/assets/slides/12_snoopimpl/slide-37.jpg)

**读缺失：逐周期总线行为（阶段 3）**（*Read miss: cycle-by-cycle bus behavior (phase 3)*）

在完成周期 8 的 `Tag check` 并间隔 1 个周期（周期 9 的 `DCD`）后，从周期 10（`ACK`）开始，**Data** 信道连续占用 **4 个时钟周期**（四个连续的橙色 `Data` 方块）完成响应数据传输：

- **响应方将响应数据放到数据总线上**（Responder places response data on data bus）。
- **各缓存随同数据一起呈递该请求的监听结果**（Caches present snoop result for request with the data，例如 `Shared` 标志，以告知加载方装入 S 还是 E 状态）。
- **释放对应的请求表条目**（Request table entry is freed），该 3-bit 事务标签可重新分配给后续新请求。
- **传输周期数计算**：此处假设缓存行大小为 **128 字节**，数据总线宽度为 **256 bit（即 32 字节/周期）**，因此传输整行数据需要：
  $$\frac{128\text{ bytes}}{256\text{ bits/cycle}} = \frac{128\text{ bytes}}{32\text{ bytes/cycle}} = 4\text{ cycles}$$

---

### Slide 38 · 流水线化事务（两笔事务重叠执行）

![Slide 38：流水线化总线事务——事务 1 的响应仲裁与事务 2 的地址请求在同一周期并行重叠](/assets/slides/12_snoopimpl/slide-38.jpg)

**流水线化事务**（*Pipelined transactions*）

图中用两种颜色展示了两笔连续访存事务在拆分事务总线上的并行流水执行：
- **橙色方块** = 访存事务 1（memory transaction 1）
- **浅蓝色方块** = 访存事务 2（memory transaction 2）

**时序重叠解析**：
- 事务 1 在周期 1–5 占用 **Request Bus**（`Addr req` → `Grant` → `Addr` → 空闲 `DCD` → `Addr Ack`）。
- 刚进入周期 6，**事务 1 移交至 Response Bus 进行数据仲裁**（周期 6–8：`Data req` → `Grant` → `Tag check`），**而事务 2 立刻在同一批周期（周期 6–10）占用已空闲的 Request Bus** 发起自己的地址/命令请求！
- 随后事务 1 在周期 10–13 占用 **Data** 信道传输 4 拍数据；同时事务 2 在周期 11–13 占用 **Data Arbitration** 信道完成响应仲裁，并在周期 15 起连续传输其 `Data` 数据拍。请求总线、响应仲裁线与数据总线形成了高度重叠的流水线。

> **底部注释**：**注意：写回操作（write backs）和总线升级（`BusUpg`）事务没有响应部分**（写回操作在“请求”阶段就同时获取请求地址总线和数据总线的访问权，以直接发出地址和脏数据）。

---

### Slide 39 · 流水线化事务（四笔事务与乱序完成）

![Slide 39：四笔流水线化事务时序图——清晰展示不同响应延迟下的乱序完成（Out-of-Order Completion）](/assets/slides/12_snoopimpl/slide-39.jpg)

**流水线化事务**（*Pipelined transactions*）

图中将并发流水线扩展到 **4 笔访存事务**，以不同颜色区分：
- **橙色** = 访存事务 1（memory transaction 1）
- **浅蓝色** = 访存事务 2（memory transaction 2）
- **绿色** = 访存事务 3（memory transaction 3）
- **红色** = 访存事务 4（memory transaction 4）

**关键时序现象解析**：
- **Request Bus** 上 4 笔事务背靠背紧凑流水发出：事务 1（周期 1–5）、事务 2（周期 6–10）、事务 3（周期 11–15）、事务 4（周期 16–20）。
- 事务 1 与事务 2 均很快获得了数据响应（分别在周期 10–13 和周期 15–18 传完数据）。
- 然而，**事务 3（绿色）的数据响应明显延迟**——直到周期 21–23 才启动数据仲裁，周期 25 才开始传出第 1 拍数据；而**事务 4（红色）在周期 20 即已完成其请求/确认阶段**（例如它是一笔无需数据响应的 `BusUpg` 或写回事务，或更早完成响应），从而先于事务 3 结束。
- **图中高亮提示**：**注意这里出现了乱序完成（out-of-order completion）！** 虽然各笔事务完成响应的时间顺序可能打乱，但系统全局一致性顺序依然由它们在 Request Bus 上提交的先后顺序严格确立。

---

### Slide 40 · 亟待解决的核心问题：请求冲突与流量控制

![Slide 40：拆分事务总线中请求冲突避免策略与基于 NACK 的流量控制机制](/assets/slides/12_snoopimpl/slide-40.jpg)

**亟待解决的关键问题**（*Key issues to resolve*）

- **冲突请求**（**Conflicting requests**）
  - 通过**直接禁止冲突请求上总线**来规避冲突。
  - 每个缓存都在本地维护一份**请求表（request table）的副本**。
  - **简洁策略**：缓存不得发出与当前请求表中任何未决请求相冲突的新请求。
- **流量控制**（**Flow control**）
  - 各缓存和主存内部均配有用于接收总线数据的缓冲区。
  - 如果缓冲区被填满，客户端会对相关的请求或响应发出 **NACK**（NACK = 否定确认 / negative acknowledgement）。
  - 收到 NACK 会触发发送方**稍后重试**（Triggers a later retry）。

---

### Slide 41 · 场景 1：P1 读缺失 X 时，总线上已有针对 X 的未决读事务

![Slide 41：场景 1——P1 读 X 缺失而请求表中已有 P2 对 X 的未决 BusRd，直接搭便车监听响应即可](/assets/slides/12_snoopimpl/slide-41.jpg)

**场景 1：P1 对地址 X 发生读缺失，而总线上已有一条涉及 X 的未决读事务**
（*Situation 1: P1 read miss to X, read transaction involving X is outstanding on bus*）

**图示解析**：
- 右侧系统图中，`P1` 上方红字标出 `read X`，`P1` 与 `P2` 经由各自 `Cache` 连接到 `Split-Transaction Bus` 与 `Memory`。
- 左侧的 **P1 请求表**（`P1 Request Table`）第 0 行记录为：`Requestor = P2`，`Addr = X`，`State = Op: BusRd , share`（其中 `, share` 用红字标出，表示 P1 标记共享并准备搭便车监听该事务）。

**处理规则**：
- **如果未决请求（outstanding request）是一次读请求，则不存在冲突。** P1 无需在总线上发起新的读请求，只需直接监听针对该未决读事务返回的响应数据即可（顺带将响应行以共享态载入本地缓存，既省了一次总线事务又降低了延迟）。

---

### Slide 42 · 场景 2：P1 读缺失 X 时，总线上已有针对 X 的未决写事务

![Slide 42：场景 2——P1 读 X 缺失而请求表中已有 P2 对 X 的未决 BusRdX，P1 必须暂缓请求直到冲突解除](/assets/slides/12_snoopimpl/slide-42.jpg)

**场景 2：P1 对地址 X 发生读缺失，而总线上已有一条涉及 X 的未决写事务**
（*Situation 2: P1 read miss to X, write transaction involving X is outstanding on bus*）

**图示解析**：
- 右侧 `P1` 同样发起 `read X`。
- 左侧 `P1 Request Table` 第 0 行记录为：`Requestor = P2`，`Addr = X`，`State = Op: BusRdX`（表明 P2 正在获取 X 的独占写权限，即将修改 X 的值）。

**处理规则**：
- **如果通过查询本地请求表发现存在冲突的未决请求，缓存必须暂缓（hold）自己的请求**，直到该冲突事务完成并从请求表中清除后，再重新发起请求。

---

## 五、多级缓存层次结构与队列死锁消除（Slides 43–47）

### Slide 43 · 多级缓存层次结构中的跨核缺失服务路径

![Slide 43：多级缓存层次结构中跨核服务缓存缺失的 8 步完整队列流转路径](/assets/slides/12_snoopimpl/slide-43.jpg)

**多级缓存层次结构**（*Multi-level cache hierarchies*）
**图中数字标示了左侧处理器发生一次缓存缺失、并由右侧缓存提供服务时的完整步骤。**（*Numbers indicate steps in a cache miss from processor on left. Serviced by cache on right.*）

**架构图与 8 步流转路径解析**（图源：*Culler, Singh, and Gupta*）：
图中左右各有一套包含 `Processor`、私有 `L1 $` 与私有 `L2 $` 的处理器节点，底部共享一条 `Bus`（总线）。在 `L1 $` 与 `L2 $` 之间以及 `L2 $` 与 `Bus` 之间，均成对配置了上行与下行缓冲区队列（`Response/request from L1 to L2`、`Response/request from L2 to L1`、`Request/response to bus`、`Response/request from bus`）。一次由左侧核发起、右侧核写回型 L1 缓存服务的缺失请求，必须历经以下 **8 个队列跳步**：

1. **步骤 ①**：左侧 `Processor` 发起请求，在 `L1 $` 缺失，请求进入左侧 **L1→L2 队列**。
2. **步骤 ②**：左侧 `L2 $` 亦缺失，请求向下进入左侧 **L2→Bus 队列**，最终发往共享总线。
3. **步骤 ③**：右侧节点从总线监听到该请求，进入右侧 **Bus→L2 队列**。
4. **步骤 ④**：右侧 `L2 $` 查表发现最新脏副本位于其 `L1 $` 中，于是将干预请求向上送入右侧 **L2→L1 队列**。
5. **步骤 ⑤**：右侧 `L1 $` 响应干预，将最新脏数据向下送入右侧 **L1→L2 队列**。
6. **步骤 ⑥**：右侧 `L2 $` 将响应数据向下送入右侧 **L2→Bus 队列**，放到总线上返回。
7. **步骤 ⑦**：左侧节点从总线接收到响应数据，进入左侧 **Bus→L2 队列**。
8. **步骤 ⑧**：左侧 `L2 $` 填入数据并将响应向上送入左侧 **L2→L1 队列**，最终回填左侧 `L1 $` 并交付给左侧 `Processor`。

---

### Slide 44 · 再议多级缓存中的获取死锁问题

![Slide 44：多级缓存层次显著拉长响应延迟并加剧获取死锁风险](/assets/slides/12_snoopimpl/slide-44.jpg)

**回顾获取死锁（fetch-deadlock）问题**（*Recall the fetch-deadlock problem*）

本页复用了上一页的多级缓存 8 步路径框图（图源：*Culler, Singh, and Gupta*），并在此基础上提出进一步思考：

- **假设每个处理器最多仅有 1 条未决访存请求。**
- **审视获取死锁问题**：缓存在等待自身请求响应返回的同时，必须能够继续服务来自外部的监听请求——而**多级缓存层次结构进一步拉长了请求的响应延迟**（hierarchies increase response delay），使得请求在各级队列中驻留时间更长、并发交错的窗口更大。

---

### Slide 45 · 队列满导致的循环依赖死锁

![Slide 45：L1 与 L2 之间双向队列均满时产生的循环依赖死锁示意图](/assets/slides/12_snoopimpl/slide-45.jpg)

**队列满导致的死锁**（*Deadlock due to full queues*）

**前提假设**：假设缓冲区容量按最大仅能容纳 **1 条消息** 来配置（`buffer size = 1`）。

**左侧队列示意图与右侧死锁推演**：
- 图中自上而下依次为 `to processor` ↔ `L1 Cache` ↔ 两条并行反向队列（左侧下行 **`L1→L2 queue`** 与右侧上行 **`L2→L1 queue`**）↔ `L2 Cache` ↔ `to bus`。
- **此刻发生如下并发拥塞**：
  - 左侧 `L1→L2 queue` 被一条**向外发出的读请求**（Outgoing read request，由本地处理器发起）占满；
  - 右侧 `L2→L1 queue` 同时被一条**向内传入的读请求**（Incoming read request，由其他缓存经总线触发 `**`）占满。
- **循环依赖形成**：
  - `L2 Cache` 想处理 `L1→L2` 里的读请求并把结果发回 `L1`，需要占用 `L2→L1 queue` 的空间——但 `L2→L1 queue` 已经满了！
  - `L1 Cache` 想处理 `L2→L1` 里的传入读请求并把脏数据刷回 `L2`，需要占用 `L1→L2 queue` 的空间——但 `L1→L2 queue` 也已经满了！
  - **两条请求所产生的响应都各自需要对方队列中的空闲槽位，由此形成经典的循环依赖死锁（circular dependency）！**

> **左下角脚注**：`** will only occur if L1 is write back`（仅当 L1 采用**写回**策略时才会出现这种情况；若 L1 为写通策略，L2 始终持有最新数据，外部读请求无需上溯查询 L1）。

---

### Slide 46 · 暴力解法：按最大未决事务数扩容缓冲区及其代价

![Slide 46：通过按总线最大未决请求数扩容全部缓冲区来避免死锁及其高昂硬件成本](/assets/slides/12_snoopimpl/slide-46.jpg)

**多级缓存层次结构**（*Multi-level cache hierarchies*）

继续基于前页多级缓存队列模型（图源：*Culler, Singh, and Gupta*）：
- 假设每个处理器最多 1 条未决访存请求。
- 考虑获取死锁问题：缓存在等待自身请求的响应期间，必须能继续服务其他请求（多级层次拉长了响应延迟）。
- **红色高亮结论**：**将所有缓冲区的容量都扩大到足以容纳总线上*最大数量*（*maximum number*）的未决请求，是避免此类死锁的一种解决方案——但这种方案的硬件成本极为高昂！**（*Sizing all buffers to accommodate the maximum number of outstanding requests on bus is one solution to avoiding deadlock. But a costly one!*）

---

### Slide 47 · 根本解法：分离请求队列与响应队列以消除死锁

![Slide 47：通过分离请求队列与响应队列彻底打破循环依赖，从根源消除缓冲区死锁](/assets/slides/12_snoopimpl/slide-47.jpg)

**利用分离的请求/响应队列避免缓冲区死锁**（*Avoiding buffer deadlock with separate request/response queues*）

**左侧微架构改造图示**：
在 `L1 Cache` 与 `L2 Cache` 之间，原本的 2 条混合队列被拆分为 **4 条按消息类型严格隔离的专用队列**：
- 下行方向（L1→L2）：独立的 **`L1→L2 request queue`**（请求队列）与 **`L1→L2 response queue`**（响应队列）；
- 上行方向（L2→L1）：独立的 **`L2→L1 request queue`**（请求队列）与 **`L2→L1 response queue`**（响应队列）。

**右侧核心原理说明**：
- 系统将所有事务严格分类为 **请求**（requests）或 **响应**（responses）。
- **核心洞察**（Key insight）：**响应无需生成新的后续事务即可直接完成！**（*responses can be completed without generating further transactions!*）
  - *（红字对比）* **请求会增加队列长度**（Requests **INCREASE** queue length）；
  - *（红字对比）* **但响应会减少队列长度**（But responses **REDUCE** queue length）。
- 当缓存因试图发送某条请求而受阻停顿时，**它必须依然能够正常消费并服务响应队列中的响应**（While stalled attempting to send a request, cache must be able to service *responses*）。
- **死锁彻底打破**：**响应一定能够持续向前推进**（因为它们不产生任何新工作，因此不存在循环依赖），从而不断腾出缓冲区资源，最终让被阻塞的请求也得以顺利推进！

---

## 六、融会贯通：一条赋值语句背后的全栈硬件之旅（Slides 48–49）

### Slide 48 · 融会贯通：课堂练习题目（`int x = 10;`）

![Slide 48：课堂练习——描述执行 int x = 10; 这条写内存语句期间底层可能发生的一切](/assets/slides/12_snoopimpl/slide-48.jpg)

**融会贯通**（*Putting it all together*）
**课堂练习：请尽可能完整地描述在执行下面这条语句期间，计算机系统中可能会发生的一切。**

```c
int x = 10;  // 假设这是一次写入内存的操作（该值并非保存在寄存器中）
```

---

### Slide 49 · 课堂练习解析：`int x = 10;` 的 20 步底层硬件与系统执行流程

![Slide 49：课堂练习参考清单——int x = 10; 从虚拟地址翻译、总线监听到 DRAM 行激活的 20 个潜在步骤](/assets/slides/12_snoopimpl/slide-49.jpg)

**课堂练习：描述执行这条语句期间可能发生的一切 `*`**（*Class exercise: describe everything that might occur during the execution of this statement `*`*）

```c
int x = 10;
```

1. 虚拟地址到物理地址的转换（查询 **TLB** / TLB lookup）。
2. 发生 **TLB 缺失**（TLB miss）。
3. 更新 TLB（可能需要操作系统介入）。
4. 操作系统可能需要从磁盘换入页面（swap in page）以获取对应的页表（将数据从磁盘加载到物理内存地址）。
5. 查询本地缓存（标签核对 / cache lookup, tag check）。
6. 判定目标缓存行不在本地缓存中（需要生成一条 **`BusRdX`** 总线事务）。
7. 参与请求总线仲裁（Arbitrate for bus）。
8. 赢得总线访问权，将地址与命令放到总线上。
9. 所有缓存执行监听操作（例如将各自本地持有的相关缓存行副本置为无效）。
10. 另一个缓存或主存决定由自己负责响应（此处假设由主存响应）。
11. 访存请求被送往主存控制器（memory controller）。
12. 主存控制器本身也是一个复杂的调度器（scheduler）。
13. 主存控制器检查 DRAM 行缓冲区（row buffer）中当前激活的行（可能需要激活一个新的 DRAM 行；此处假设需要重新激活）。
14. DRAM 将对应行的数据读入行缓冲区。
15. 主存控制器参与数据总线仲裁（arbitrates for data bus）。
16. 主存赢得数据总线访问权。
17. 主存将目标数据放到数据总线上。
18. 发起请求的缓存抓取数据，更新缓存行内容与标签，并将该缓存行置入独占状态（exclusive state，随后写入新值 10 变为已修改状态）。
19. 通知处理器数据已经就绪。
20. 该条写入指令得以继续推进并完成。

> **右侧红字说明**：`* 这份清单当然远非完整，只是我信手拈来想到的主要环节。（顺便一提，这会是一道非常棒的技术面试题！）`（*\* This list is certainly not complete, it’s just what I came up with off the top of my head. (This would be a great job interview question!)*）
