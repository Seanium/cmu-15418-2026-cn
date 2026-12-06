本讲对应 CMU 15-418/15-618（Fall 2026）官方课件 `20_consistency.pdf`（原课件编号 Lecture 19，共 40 页），系统剖析共享地址空间多核系统中的**内存一致性模型**（Memory Consistency Models，亦称 Memory Ordering）。在前面 [缓存一致性](../10_cachecoherence/) 解决了“针对同一缓存块的读写一致性”之后，本讲将深入讨论多核处理器在乱序执行、推测执行、写缓冲与分布式互连环境下，如何定义**跨不同内存地址**的访存可见性顺序，涵盖 Lamport 顺序一致性（SC）、全存储序（TSO）、偏存储序（PSO）、弱序模型（WO）、释放一致性（RC）、ARM 放松模型以及 Intel 内存屏障指令（`MFENCE` / `LFENCE` / `SFENCE`）与并发编程实践准则。

## 一、并行存储层次的正确性与直觉模型（Slides 01–08）

### Slide 01 · 课程封面：内存一致性

![Slide 01：Lecture 19 内存一致性课程封面](/assets/slides/20_consistency/slide-01.jpg)

- **第 19 讲：内存一致性**（Lecture 19: Memory Consistency）
- **课程名称**：并行计算机体系结构与编程（Parallel Computer Architecture and Programming）
- **课程编号与学期**：CMU 15-418/15-618, Fall 2026

---

### Slide 02 · 并行存储层次的正确行为是什么？

![Slide 02：并行存储层次的正确行为与“最新写入”的定义难题](/assets/slides/20_consistency/slide-02.jpg)

- **核心前提**：写操作的副作用只有在读操作发生时才可被观测到（side-effects of writes are only observable when reads occur）。
  - 因此，我们可以将研究焦点集中在**读操作返回的值**上。
- **直觉答案**：
  - 读取某个内存位置应当返回（任意线程）**最近一次写入**该位置的值（the latest value written）。
- **关键追问**：这里的“**最新**”（latest）究竟确切指什么？
  - 在**单个线程内部**，可以通过**程序序**（program order）清晰定义；
  - 但是**跨线程之间**该如何定义？
    - 是指**物理时间**（physical time）上最近的一次写入吗？
      - 希望不是——因为硬件根本无法做到这一点。
      - 例如：如果两个处理器之间的通信需要超过 10 个时钟周期，处理器 0 绝无可能知晓处理器 1 在 2 个时钟周期之前执行了什么写操作。
    - 还是基于**某种其他标准**来定义“最近”？
      - 值得进一步深思……

---

### Slide 03 · 物理时间的局限：单观测者星空图类比

![Slide 03：单观测者仰望星空的视觉类比——有限信号传播速度与物理时间延迟](/assets/slides/20_consistency/slide-03.jpg)

本页为一幅无正文文字的视觉引导插画：一名观测者独自坐在山丘之巅，仰望点缀着星座与弯月的浩瀚星空。

- **教学类比与核心含义**：承接 Slide 02 对“绝对物理时间”的质疑，本图借助天文学中的光速传播延迟现象说明多核通信延迟的本质。地球上的观测者此刻看到的星光，实际上是遥远恒星在数年甚至数万年前发出的，因此“眼下观测到的状态”并不等同于宇宙中同一绝对物理时刻的“最新状态”。在多核处理器中，电信号跨越片上网络与互联总线的传输同样需要有限个时钟周期，单个核心不可能瞬时感知远端核心刚刚完成的写入。

---

### Slide 04 · 多观测者视角：不存在统一的瞬时物理全局视图

![Slide 04：双窗口多观测者星空图——不同核心对共享事件观测时序的相对性](/assets/slides/20_consistency/slide-04.jpg)

本页为第二幅视觉引导插画：画面通过左右两扇并排的窗户呈现出两名处于不同山丘上的观测者，分别仰望不同的星区（左侧为繁星，右侧为旋涡星系），窗前下方则是坐在多台计算机显示器前的观察者们。

- **教学类比与核心含义**：在多处理器系统中，每个处理器核心都如同一个空间位置不同的独立观测者，各自透过局部窗口观察共享内存中的事件演化。由于不同核心到不同内存节点的信号传播延迟互不相同且受网络拥塞影响，两个核心可能以不同顺序感知到远端发生的写事件。由此可见，多核系统无法基于“全局绝对物理时间”来定义内存正确性，而必须转向一种独立于物理时间的抽象执行模型。

---

### Slide 05 · 提炼直觉：跨线程读写交错分析

![Slide 05：三线程并发读写变量 X 的合法与非法观测组合分析](/assets/slides/20_consistency/slide-05.jpg)

考察以下三个线程并发访问共享变量 `X` 的示例（假设初始时 `X = 0`，且这些是程序中**仅有的**对 `X` 的写操作）：

```c
// Thread 0：向 X 写入偶数
for (i = 0; i < N; i += 2) {
    X = i;
    ...
}

// Thread 1：向 X 写入奇数
for (j = 1; j < N; j += 2) {
    X = j;
    ...
}

// Thread 2：依次三次读取 X
...
A = X;
...
B = X;
...
C = X;
...
```

- **问题 1**：哪些 `(A, B, C)` 组合显然是**非法组合**（illegal combinations）？
- **问题 2**：如何看待以下三组候选观测结果？
  - `(4, 8, 1)`：**合法**。观测到的偶数序列呈递增（`4 -> 8`），而由于线程推进速率不可预测，Thread 1 完全可能在 Thread 0 写完 `8` 之后才执行到 `X = 1`。
  - `(9, 12, 3)`：**非法**。观测到的奇数序列先出现 `9`、后出现 `3`，违背了 Thread 1 自身单调递增的程序序。
  - `(7, 19, 31)`：**合法**。三个读结果均来自 Thread 1 且严格递增（Thread 0 的偶数写入可能尚未交错到读取点，或在两次读取间隙被覆盖）。
- **我们可以从中归纳出什么一般性规律？**
  - 来自任意**特定线程**的写操作必须与该线程的**程序序**（program order）保持一致；
    - 在本例中，观测到的偶数必须单调递增（奇数同理）。
  - **跨线程**之间：写操作必须与某种**合法的线程交错顺序**（a valid interleaving of threads）保持一致；
    - 绝不是物理时间！（程序员不能依赖物理时间）。

---

### Slide 06 · 将直觉可视化：单端口共享内存模型

![Slide 06：三个 CPU 通过单一内存端口交错访问共享内存的可视化模型](/assets/slides/20_consistency/slide-06.jpg)

**图示说明**：上方展示与 Slide 05 相同的 `Thread 0`、`Thread 1`、`Thread 2` 三段代码，分别对应下方的 `CPU 0`、`CPU 1`、`CPU 2`；三个核心发出的访存箭头汇聚至唯一的蓝色接口——**单一内存端口**（Single port to memory），再接入共享的 **Memory** 模块。

- **每个线程**严格按自身的**程序序**（program order）向前推进；
- 所有内存访问以**每次一个**（one at a time）的方式**交错**（interleaved）送入**单端口内存**（single-ported memory）；
  - 每个线程的推进速率是**不可预测的**（unpredictable）。

---

### Slide 07 · 重新审视正确性：假设性交错顺序

![Slide 07：基于单端口模型重新定义“最新写入”的假设性交错语义](/assets/slides/20_consistency/slide-07.jpg)

**图示说明**：沿用 Slide 06 的 `Thread 0/1/2` $\to$ `CPU 0/1/2` $\to$ `Single port to memory` $\to$ `Memory` 结构图。

- **回顾**：读取某个位置应当返回（任意线程）**最新**写入的值。
- $\to$ 这里的“**最新**”（latest）是指：**与符合上述单端口模型的某一种交错顺序保持一致**（consistent with some interleaving that matches this model）。
  - 这只是一个**假设性交错顺序**（hypothetical interleaving）——真实机器在底层并不一定真的这样按单端口串行执行！（只要最终对外可观测的结果等价于某一种合法交错即可）。

---

### Slide 08 · 内存正确性的第二部分：内存一致性模型

![Slide 08：内存正确性的两大支柱——缓存一致性与内存一致性模型](/assets/slides/20_consistency/slide-08.jpg)

并行存储系统的正确性分为两个层次：

1. **缓存一致性**（Cache Coherence）
   - 针对**某一个给定缓存块**（a given cache block）的所有加载（load）与存储（store）操作，其行为是否正确？
2. **内存一致性模型**（Memory Consistency Model，有时亦称为**内存定序 / Memory Ordering**）——*本页黄色高亮框重点*
   - 所有加载与存储操作——**即便访问的是彼此独立的多个缓存块**（even to separate cache blocks）——其行为是否正确？

- **回顾我们的直觉**（底部图示）：`CPU 0`、`CPU 1`、`CPU 2` 经由单一端口（Single port to memory）逐次交错访问共享 `Memory`。

---

## 二、微架构延迟隐藏与指令重排（Slides 09–18）

### Slide 09 · 为什么内存一致性如此复杂？

![Slide 09：访存高延迟、指令激进重排与跨线程程序序假象失效的根源](/assets/slides/20_consistency/slide-09.jpg)

- **根本问题**：
  - 即使在单处理器上，加载和存储操作也非常昂贵；
    - 动辄耗时数十至数百个时钟周期（10's to 100's of cycles）。
- **程序员的直觉预期**：
  - 处理器按照程序序，每次原子地执行一条指令。
- **实际情况**：
  - 如果处理器真的按这种方式运行，性能将会慢得令人痛苦（painfully slow）；
  - 相反，现代处理器会**激进地重排指令**（aggressively reorders instructions）以隐藏内存延迟。
- **最终结果（Upshot）**：
  - 在**给定线程内部**，处理器精心维持着“按程序序执行”的假象（program order illusion）；
  - 但这种假象与物理时间中真实发生的微架构事件毫无关系；
  - 从**其他线程的视角**来看，这种顺序保证彻底失效（all bets are off）！

---

### Slide 10 · 隐藏内存延迟对性能至关重要：写缓冲机制

![Slide 10：访存重叠时间线与单处理器写缓冲架构图](/assets/slides/20_consistency/slide-10.jpg)

- **核心思想**：将内存访问与其他访存及计算操作**重叠执行**（overlap memory accesses with other accesses and computation）。
  - **时间线图示（中部）**：左侧展示串行执行 `write A`（绿色长条）后再执行 `read B`（红色长条），总延迟等于两者之和；蓝色箭头指向右侧的重叠执行模式，发出 `write A` 后立即启动 `read B`，大幅缩短了总耗时。
- **在单处理器中隐藏写延迟非常简单**：
  - 增加一个**写缓冲**（write buffer）。
  - **微架构图示（右下）**：`Processor` 发出访存请求后分叉为两条通路——`READS` 通路直接连向 `Cache`，而 `WRITES` 通路先进入黄色的多槽位 `write buffer` 排队，再由写缓冲在后台刷入 `Cache`。
- **关键警示**：（但这种设计会直接影响多处理器系统的**正确性**）。

---

### Slide 11 · 如何隐藏内存读延迟？乱序执行流水线

![Slide 11：乱序执行流水线跳过缓存缺失与真数据依赖指令的示例](/assets/slides/20_consistency/slide-11.jpg)

- **乱序执行流水线**（"Out of order" pipelining）：
  - 当某条指令受阻停顿时，后续可能存在可以先行执行的独立指令。

```c
x = *p;        // <-- 遭遇高开销缓存缺失（suffers expensive cache miss）
y = x + 1;     // <-- 因真数据依赖（true dependence，依赖上一行 x）被迫阻塞等待
z = a + 2;     // \
b = c / 3;     //  } <-- 这些指令无需等待（these do not need to wait）
```

- **图示说明**：代码框中有一条粉红色箭头从第一行的 `x` 指向第二行的 `x`，标示二者之间的真数据依赖（RAW 依赖）；后两条语句用括号合并标注，说明硬件可直接绕过前两条阻塞指令先行执行。
- **重要推论**：**内存访问可能会被乱序执行！！！**（memory accesses may be performed out-of-order!!!）

---

### Slide 12 · 条件分支如何处理？分支预测与推测执行

![Slide 12：条件分支预测与推测执行示例](/assets/slides/20_consistency/slide-12.jpg)

- **问题**：我们是否必须等到条件分支的结果解析出来，才能继续向前执行？
  - **不需要！**只需**预测分支结果并继续推测执行**（predict the branch outcome and continue executing speculatively）。
    - 如果预测错误，只需冲刷（squash）推测执行产生的一切副作用，并沿着正确路径重新启动执行。

```c
x = *p;
y = x + 1;
z = a + 2;
b = c / 3;
if (x != z)        // <-- 若硬件猜测该条件为真（if hardware guesses that this is true）
    d = e - 7;     // <-- 则推测执行 then 分支（无需等待 x 或 z 就绪）
else d = e + 5;
...
```

---

### Slide 13 · 现代处理器中的乱序流水线工作原理

![Slide 13：现代乱序处理器中分支预测器、指令缓存与重排序缓冲（ROB）的工作流](/assets/slides/20_consistency/slide-13.jpg)

- **核心原则**：**按序取指与按序退休/提交，但乱序发射**（Fetch and graduate instructions in-order, but issue out-of-order）。
- **微架构工作流图示**：
  - 左侧的**分支预测器**（Branch Predictor）驱动更新程序计数器（当前显示 `PC 0x1c`），从**指令缓存**（Inst. Cache）按序取出指令，经虚线箭头顺序写入**重排序缓冲**（Reorder Buffer, ROB）。
  - 当前 ROB 中自底（最老指令）向上（最新指令）依次存放着四条指令及其发射状态：
    - `0x10: x = *p;` $\leftarrow$ 已发射，遭遇缓存缺失（`issue (cache miss)`）
    - `0x14: y = x + 1;` $\leftarrow$ 因依赖 `x` 无法发射（`can't issue`）
    - `0x18: z = a + 2;` $\leftarrow$ 乱序发射（`issue (out-of-order)`）
    - `0x1c: b = c / 3;` $\leftarrow$ 乱序发射（`issue (out-of-order)`）
  - ROB 上方仍有空闲槽位用于继续按序取入后续指令。
- **核心结论**：**线程内部的依赖关系得以保全，但内存访问顺序已经被重排！**（Intra-thread dependences are preserved, but memory accesses get reordered!）

---

### Slide 14 · 形象类比：长条气球中的气体粒子

![Slide 14：用长条魔术气球中随机弹跳的气体粒子类比跨线程观测到的访存乱序](/assets/slides/20_consistency/slide-14.jpg)

**图示说明**：左侧以向下的 `Time` 箭头标示时间流逝，并排展示四个彩色长条气球，分别代表 `Thread 0`（蓝色，内部粒子自上而下呈 `5, 1, 3, 4, 2` 乱序分布并带随机运动箭头）、`Thread 1`（粉色，`2, 5, 4, 3, 1`）、`Thread 2`（黄色，`5, 1, 3, 4, 2`）与 `Thread 3`（绿色，`2, 5, 4, 3, 1`）。右侧配有两张 wikiHow 图片，展示给长条魔术气球充气及将其拧成气球小狗的过程。

- 想象一个线程内的每条指令，都是装在一根长条魔术气球（twisty balloon）里的一个**气体粒子**；
- 这些粒子原本按顺序编了号，但很快就开始四处运动、碰撞弹跳；
- **当某个线程观测来自另一个线程的内存访问时**：
  - 这些内存访问几乎可能被**任意打乱混排**（almost arbitrarily jumbled around）；
    - 就像试图确定气球里某一个特定气体粒子此刻的确切位置一样困难。
- 正如我们稍后会看到的，我们唯一能做的，就是在气球上**拧出结**（put twists in the balloon）。

---

### Slide 15 · 单处理器内存模型

![Slide 15：单处理器内存模型的顺序语义与写缓冲地址匹配前递机制](/assets/slides/20_consistency/slide-15.jpg)

- **内存模型**（Memory model）规定了访存操作之间的**定序约束**（ordering constraints among accesses）。
- **单处理器模型**（Uniprocessor model）：内存访问表现为**原子的**（atomic）且**严格按程序序**（in program order）执行。
- **图示说明**：
  - 中部代码序列 `write A`、`write B`、`read A`、`read B` 旁画有两条弧形箭头：绿色箭头从 `write A` 指向 `read A`，紫色箭头从 `write B` 指向 `read B`，标示同地址的写后读数据依赖必须被维持；
  - 右侧为 `Processor` $\to$ `READS` / `WRITES`（经过 `write buffer`）$\to$ `Cache` 的通路图，并明确标注：**读操作会检查写缓冲中是否存在匹配的地址**（Reads check for matching addresses in write buffer），从而在写缓冲尚未刷入缓存时直接前递最新值。
- 为了保证正确性，底层其实**不必**维持物理上的顺序执行：
  - **硬件层面**：可采用缓冲（buffering）、流水线（pipelining）；
  - **编译器层面**：可采用寄存器分配（register allocation）、代码移动（code motion）。
- 对程序员而言**简单直观**（Simple for programmers）；
- 同时能够释放**高性能**（Allows for high performance）。

---

### Slide 16 · 共享地址空间并行机器中的跨地址顺序问题

![Slide 16：共享地址空间多核机器中经典生产者-消费者旗标同步示例](/assets/slides/20_consistency/slide-16.jpg)

- 在采用共享地址空间的并行机器（Parallel Machines with a Shared Address Space）中，**针对不同内存位置的访问之间的先后顺序变得至关重要**（Order between accesses to different locations becomes important）。
- 假设初始状态 `A = 0` 且 `Ready = 0`：

```c
// P1                          // P2
A = 1;                         while (Ready != 1);
Ready = 1;                     ... = A;
```

在单处理器视角下，`P1` 中的 `A = 1` 与 `Ready = 1` 访问的是两个互不相关的地址，重排它们不会影响 `P1` 自身的任何逻辑；然而在并行程序中，`P2` 依赖 `Ready == 1` 作为信号来判断 `A = 1` 是否已经就绪，因此跨地址访存顺序直接决定了程序的正确性。

---

### Slide 17 · 不安全重排如何发生：分布式内存与互连网络

![Slide 17：分布式内存与互连网络延迟导致按序发出的写操作被乱序观测](/assets/slides/20_consistency/slide-17.jpg)

**架构图示说明**：图中包含多个通过**互连网络**（Interconnection Network）相连的计算节点（每个节点包含 `Processor` 与本地 `Memory`）：
- 最左侧处理器按程序序依次发出 `A = 1;` 与 `Ready = 1;`；
- 变量 `A`（初值 `0`）存放在中间节点的内存中，发往该节点的粉红色消息 `A = 1;` 在互连网络中遭遇延迟与拥塞（以锯齿折线表示），尚未抵达；
- 变量 `Ready`（初值 `0`）存放在最右侧节点的内存中，蓝色消息 `Ready = 1;` 走过更快的网络路径率先到达，将其更新为 `Ready: 0 -> 1`；
- 最右侧处理器执行 `wait (Ready == 1); ... = A;`，看到 `Ready` 已变为 `1` 后退出等待并去读取 `A`，结果读到了尚未更新的旧值 `A = 0`！

- **核心要点**：
  - **内存资源的分布式布局**（Distribution of memory resources）：
    - 即使按顺序发出的访存请求，也可能被其他处理器以**乱序**方式观测到（accesses issued in order may be observed out of order）。

---

### Slide 18 · 缓存副本令问题更加复杂：三核因果传递失效

![Slide 18：三处理器私有缓存副本导致的写传播乱序与因果失效](/assets/slides/20_consistency/slide-18.jpg)

- **核心成因**：同一个内存位置在系统中存在**多个缓存副本**（Multiple copies of the same location）。
- **三核执行流程与架构图示说明**：图中三个计算节点（各自拥有 `Processor`、`Cache` 和 `Memory`）通过 `Interconnection Network` 相连，初始时各私有缓存均持有 `A = 0` 或 `B = 0` 的副本：

```c
// P1                // P2                    // P3
A = 1;               wait (A == 1);           wait (B == 1);
                     B = 1;                   ... = A;   // Oops! 读到旧值 A = 0
```

- **失效时序追踪**：
  1. 左侧处理器执行 `A = 1;`，本地缓存更新 `A: 0 -> 1`，并经互连网络向其他持有 `A` 副本的节点传播更新消息；
  2. 发往中间节点的粉红色 `A = 1;` 消息迅速到达，中间节点缓存更新 `A: 0 -> 1`，于是中间处理器退出 `wait (A == 1)`，紧接着执行 `B = 1;`（其缓存更新 `B: 0 -> 1`），并向右侧节点发送蓝色消息 `B = 1;`；
  3. 蓝色消息 `B = 1;` 迅速抵达右侧节点，使其缓存更新为 `B: 0 -> 1`；但与此同时，最初由左侧节点发往右侧节点的粉红色 `A = 1;` 消息却在互连网络中严重滞后（锯齿折线所示），尚未送达；
  4. 右侧处理器结束 `wait (B == 1)` 后立即读取本地缓存中的 `A`，此时其缓存仍显示 `A: 0`——程序意外读到了过期值（图中以红色 **Oops!** 标出）！

---

## 三、顺序一致性模型（SC）及其性能代价（Slides 19–26）

### Slide 19 · 我们的直觉模型：顺序一致性（SC）

![Slide 19：Lamport（1979）顺序一致性模型的单旋转开关共享内存示意图](/assets/slides/20_consistency/slide-19.jpg)

- 由 **Leslie Lamport（1979）** 形式化定义：
  - 每个处理器的访存操作均按照该处理器的**程序序**（program order）呈现；
  - 所有处理器的全部访存操作在全局呈现为一个统一的**顺序全序**（sequential order）。
- **图示说明**：上方黄色方框表示多个处理器 `P0`、`P1`、…、`Pn`，下方粉色方框表示共享 `Memory`；中间是一个红色旋转开关（switch），每次只能将内存与其中一个处理器接通，执行该处理器的下一条访存指令。
- **编程优势**：程序员隐式假设的任何访存顺序都会得到严格维持（Any order implicitly assumed by programmer is maintained）。

---

### Slide 20 · 顺序一致性示例一：简单旗标同步

![Slide 20：顺序一致性下简单旗标同步（Message Passing）的合法结果与反证推导](/assets/slides/20_consistency/slide-20.jpg)

**简单同步示例**（Simple Synchronization）：

```c
// P0                      // P1
A = 1;      // (a)         x = Ready;   // (c)
Ready = 1;  // (b)         y = A;       // (d)
```

- 假设所有内存位置初始值均为 `0`。
- `(x, y)` 的**可能合法结果**：
  - `(0, 0)`、`(0, 1)`、`(1, 1)`。
- **`(x, y) = (1, 0)` 不是可能的结果**（即观测到 `Ready = 1` 而 `A = 0`）：
  - 由各处理器自身的程序序可知 $a \to b$ 且 $c \to d$；
  - `x == 1` 说明 `P1` 读到了 `P0` 写入的 `Ready = 1`，即 $b \to c$，由传递性推出 $a \to b \to c \to d$，从而有 $a \to d$；
  - 然而 `y == 0` 意味着读 `A` 发生在写 `A` 之前，即 $d \to a$，这与 $a \to d$ 构成**矛盾**（contradiction）！
  - **现实警示**：*但真实硬件确实会产生这一结果！*（*but real hardware will do this!*）

---

### Slide 21 · 顺序一致性示例二：简化版双进程互斥锁

![Slide 21：顺序一致性下简化版双进程互斥锁（Dekker / Store Buffering）的反证推导](/assets/slides/20_consistency/slide-21.jpg)

**简化版双进程互斥锁**（Stripped-down version of a 2-process mutex，省去了轮转变量 turn-taking）：

```c
// P0                           // P1
want[0] = 1;    // (a)          want[1] = 1;    // (c)
x = want[1];    // (b)          y = want[0];    // (d)
```

- 假设所有内存位置初始值均为 `0`。
- `(x, y)` 的**可能合法结果**：
  - `(0, 1)`、`(1, 0)`、`(1, 1)`。
- **`(x, y) = (0, 0)` 不是可能的结果**（即同时观测到 `want[0] = 0` 与 `want[1] = 0`）：
  - 由程序序隐含 $a \to b$ 且 $c \to d$；
  - `x = 0` 意味着 `P0` 读取 `want[1]` 发生于 `P1` 写入 `want[1]` 之前，即 $b \to c$，由此串联推出 $a \to b \to c \to d$，即 $a \to d$；
  - $a \to d$ 必然要求 `y = 1`，与 `y = 0` 产生**矛盾**；
  - 对称地，`y = 0` 会推出 `x = 1`，同样产生矛盾。
  - **现实警示**：*但真实硬件确实会产生这一结果！*（*but real hardware will do this!*）

---

### Slide 22 · 实现顺序一致性的一种方法

![Slide 22：实现顺序一致性的两条充分条件与“访存完成”之问](/assets/slides/20_consistency/slide-22.jpg)

实现顺序一致性的一套直接方法包含两条核心规则：

1. **实现缓存一致性**（Implement cache coherence）
   - $\to$ 确保对**同一内存位置**的写操作被所有处理器以**相同的顺序**观测到。
2. **对每个处理器而言，推迟下一次内存访问的启动，直到前一次内存访问完成**（delay start of memory access until previous one completes）
   - $\to$ 每个处理器在任意时刻最多只有 **1 个在途**（outstanding）的内存访问请求。

- **引出关键问题**：究竟什么才叫一次内存访问“**完成**”（complete）？

---

### Slide 23 · 内存访问何时“完成”？内存读操作

![Slide 23：内存读操作的完成条件——返回值被绑定](/assets/slides/20_consistency/slide-23.jpg)

- **内存读操作**（Memory Reads）：
  - 当一次读操作的**返回值被绑定**（when its return value is bound）时，该读操作即告完成。
- **过程图示说明**：
  - 左侧指令框为 `load r1 <- X`；
  - 右侧分步示意：最初 `X = ???` $\to$ 向下箭头指向在存储系统中查找 `X`（*Find X in memory system*），定位到 `X = 17` $\to$ 箭头返回并绑定目标寄存器 `r1 = 17`，此时读操作完成。

---

### Slide 24 · 内存访问何时“完成”？内存写操作与“可见性”

![Slide 24：内存写操作的完成条件——新值提交至假设可串行化顺序（HSO）](/assets/slides/20_consistency/slide-24.jpg)

- **内存读操作**（Memory Reads）：
  - 当读操作的返回值被绑定时，即告完成。
- **内存写操作**（Memory Writes）：
  - 当新值对其他处理器变为“**可见**”（"visible" to other processors）时，该写操作即告完成。
  - **过程图示说明**：左侧指令框为 `store 23 -> X`；右侧示意 `X = 23` 经箭头提交至全局内存序——*Commit to memory order（亦称“串行化 / serialize”）*。
- **“可见”究竟意味着什么？**（What does "visible" mean?）
  - 它并**不**意味着其他处理器此时此刻必然已经读取或看到了该值；
  - 它的精确含义是：该新值已经**提交到假设可串行化顺序**（hypothetical serializable order, HSO）之中；
    - 凡是在 HSO 中排在该写操作之后的对 `X` 的读操作，都将看到这个新值或者更晚写入的值。
  - （为简化讨论，此处假设写操作是以原子方式发生的）。

---

### Slide 25 · 顺序一致性小结

![Slide 25：顺序一致性强制维持全部四种访存组合顺序与气球逐粒子拧结类比](/assets/slides/20_consistency/slide-25.jpg)

- **核心要求**：在每个处理器内部，严格维持所有共享访存操作之间的先后顺序。
- **四种受约束的访存序图示**：
  - `READ -> READ`、`READ -> WRITE`、`WRITE -> READ`、`WRITE -> WRITE` 四组方框之间全部由向下箭头强制锁定；
  - 右侧蓝色标注指向箭头：**在前一次访问完成之前不得启动下一次访问**（Don't start until previous access completes）。
- **气球类比**（Balloon analogy）：
  - 如同在气球里**每一个独立的（有序）气体粒子之间都拧上一个结**（下方配图为双手将一根紫色长条气球拧成一连串紧密相连的小气泡段）。
- **代价总结**：**严重限制了常见的硬件优化与编译器优化**（Severely restricts common hardware and compiler optimizations）。

---

### Slide 26 · 顺序一致性的性能表现

![Slide 26：ISCA 1991 经典实测——严格顺序一致性下 MP3D、LU 与 PTHOR 的执行时间分解](/assets/slides/20_consistency/slide-26.jpg)

- **执行特征**：处理器一次仅发射一条访存请求，并停顿等待其完成（issues accesses one-at-a-time and stalls for completion）。
- **堆叠柱状图详解**（纵轴为归一化执行时间 `Normalized Execution Time`，范围 `0`–`100`；数据来源：Gupta et al., *"Comparative evaluation of latency reducing and tolerating techniques."* ISCA '91）：
  - 每个基准测试的执行时间自底向上分解为四部分：**Busy**（蓝色，有效计算时间）、**Synch**（黑色，同步等待时间）、**Read**（红色，读停顿时间）、**Write**（绿色，写停顿时间）：
    - **MP3D**：有效计算 `Busy` 仅约 **17%**，同步 `Synch` 约 **3%–4%**，读停顿 `Read` 约 **46%**，写停顿 `Write` 约 **33%**；
    - **LU**：有效计算 `Busy` 最高约 **42%**，同步 `Synch` 约 **11%**，读停顿 `Read` 约 **38%**，写停顿 `Write` 约 **9%**；
    - **PTHOR**：有效计算 `Busy` 约 **17%**，同步 `Synch` 约 **20%**，读停顿 `Read` 约 **37%**，写停顿 `Write` 约 **26%**。
- **核心结论**：**即便配备了缓存，处理器有效利用率仍然极低（仅 17% – 42%）**（Low processor utilization (17% - 42%) even with caching）。

---

## 四、放松内存一致性模型：TSO、PSO 与弱序同步优化（Slides 27–32）

### Slide 27 · 顺序一致性的替代方案：TSO 与 PSO

![Slide 27：全存储序（TSO）与偏存储序（PSO）各自放松的访存定序约束](/assets/slides/20_consistency/slide-27.jpg)

- **核心思路**：**放松对内存顺序的约束**（Relax constraints on memory order）。
- **全存储序（Total Store Ordering, TSO，类似于 Intel 架构）**：
  - **图示对比**：保留 `READ -> READ`、`READ -> WRITE` 与 `WRITE -> WRITE` 三条向下箭头；**取消 `WRITE -> READ` 之间的箭头**（将 `WRITE` 与 `READ` 方框以黄色高亮标出，表示允许后续读操作越过先前写操作提前执行）。
  - **官方参考手册**：详见 *Intel® 64 and IA-32 Architectures Software Developer's Manual, Volume 3A: System Programming Guide, Part 1* 第 8.2 节（原课件链接：`http://www.intel.com/content/dam/www/public/us/en/documents/manuals/64-ia-32-architectures-software-developer-vol-3a-part-1-manual.pdf`）。
- **偏存储序（Partial Store Ordering, PSO）**：
  - **图示对比**：保留 `READ -> READ` 与 `READ -> WRITE` 两条向下箭头；**同时取消 `WRITE -> READ` 与 `WRITE -> WRITE` 之间的箭头**（两组方框均以黄色高亮，表示不仅允许读越过写，还允许发往不同地址的多个写操作彼此重排或合并）。

---

### Slide 28 · TSO 与 SC 的性能对比

![Slide 28：TSO（WR）对比 SC（Base）在 MP3D、LU 与 PTHOR 上的执行时间缩减效果](/assets/slides/20_consistency/slide-28.jpg)

- **分组堆叠柱状图详解**（纵轴 `Normalized Execution Time`，图例 `"Base" = SC`，`"WR" = TSO`；各色段分别为 `Write` 绿、`Read` 红、`Synch` 黑、`Busy` 蓝）：
  - **MP3D**：从 `Base`（100）降至 `WR`（约 **71**），原本占比约 33% 的绿色 `Write` 写停顿几乎**完全消失**；
  - **LU**：从 `Base`（100）降至 `WR`（约 **95**），绿色 `Write` 停顿缩减至极薄一层；
  - **PTHOR**：从 `Base`（100）降至 `WR`（约 **80**），原本约 26% 的绿色 `Write` 停顿同样几乎归零。
- **硬件结构图示（右下）**：`Processor` 经 `READS` 直连 `Cache`，经 `WRITES` 进入 `write buffer` 后再刷入 `Cache`。
- **核心收益**：
  - 允许使用**写缓冲**（Can use a write buffer）；
  - **写延迟得到有效隐藏**（Write latency is effectively hidden）。

---

### Slide 29 · 程序能否在更弱的内存序下正确运行？

![Slide 29：程序序（Program Order）与维持正确性所需的充分序（Sufficient Order）对比](/assets/slides/20_consistency/slide-29.jpg)

- **“正确性”的定义**：得到与**顺序一致性（SC）完全相同的结果**（same results as sequential consistency）。
- **关键洞察**：绝大多数程序并不需要（在所有时刻都）维持严格顺序就能保证“正确性”。
- **图示对比**：
  - 左侧 **程序序（Program Order）**：第一线程严格要求 `A = 1;` $\to$ `B = 1;` $\to$ `unlock L;`，第二线程严格要求 `lock L;` $\to$ `... = A;` $\to$ `... = B;`。
  - 右侧 **充分序（Sufficient Order）**：第一线程中 `A = 1;` 与 `B = 1;` 之间**无需顺序箭头**，只需两条箭头分别指向 `unlock L;`（确保两者都在解锁前完成即可）；第二线程中只需从 `lock L;` 分别画出两条箭头指向 `... = A;` 与 `... = B;`，而读取 `A` 与读取 `B` 之间**无需先后约束**。
- **核心追问**：但我们如何准确判定一个程序何时会在弱序硬件上表现正确？

---

### Slide 30 · 识别数据竞争与同步关系

![Slide 30：冲突访问、程序序（po）、依赖序（do）、数据竞争与合理同步程序的形式化定义](/assets/slides/20_consistency/slide-30.jpg)

- **冲突访问**（Conflicting Accesses）：两个内存访问构成**冲突**，当且仅当：
  1. 访问**同一个内存位置**（access same location），且
  2. 其中**至少有一个是写操作**（at least one is a write）。
- **用两种关系为访问定序**（Order accesses by）：
  - **程序序**（program order, `po`）：同一处理器上的先后指令顺序；
  - **依赖序**（dependence order, `do`）：若操作 `op2` 读取了操作 `op1` 写入的值，则记为 $\text{op}_1 \to \text{op}_2$。
- **偏序链示意图**：
  - 处理器 `P1`：`Write A` $\xrightarrow{\text{po}}$ `Write Flag`；
  - 跨核依赖：`P1` 的 `Write Flag` $\xrightarrow{\text{do}}$ `P2` 的 `Read Flag`；
  - 处理器 `P2`：`Read Flag` $\xrightarrow{\text{po}}$ `Read A`。
  - 通过这条 `po` 与 `do` 串联的有序链，`P1` 对 `A` 的写与 `P2` 对 `A` 的读被明确排定先后，不存在数据竞争。
- **数据竞争**（Data Race）：
  - 位于不同处理器上的**两个冲突访问**；
  - 彼此之间**没有通过居间的访问建立先后顺序**（not ordered by intervening accesses）。
- **合理同步程序**（Properly Synchronized Programs）：
  - 所有**同步操作都被显式标识**（all synchronizations are explicitly identified）；
  - 所有**数据访问都通过同步操作定序**（all data accesses are ordered through synchronization）。

---

### Slide 31 · 面向同步程序的优化直觉

![Slide 31：并行程序中由同步操作分隔的“私有”临界区与“公开”发布阶段](/assets/slides/20_consistency/slide-31.jpg)

- **核心直觉**：许多并行程序由“**私有**”（private）部分与“**公开**”（public）部分混合构成（见下方脚注 `*`）：
  - 其中“私有”部分必须受到**同步机制**（例如锁）的保护；
  - 我们能否**利用同步信息来提升性能**？
- **执行流图示与示例标注**：
  - 左侧竖向执行链依次为：`[READ/WRITE ... READ/WRITE]` $\to$ `[SYNCH]` $\to$ `[READ/WRITE ... READ/WRITE]` $\to$ `[SYNCH]` $\to$ `[READ/WRITE ... READ/WRITE]`。
  - 右侧以向数据结构插入节点为例进行对应说明：
    - 第一个 `SYNCH` $\leftarrow$ **获取锁**（Grab a lock）；
    - 中间的 `READ/WRITE` 块 $\leftarrow$ **向数据结构中插入节点**（Insert node into data structure）：本质上是一项“私有”活动，内部指令**允许重排**（reordering is ok）；
    - 第二个 `SYNCH` $\leftarrow$ **释放锁**（Release the lock）：此时才将修改结果向其他节点**公开**（make it "public" to the other nodes）。
- **脚注警示**（`*Caveat`）：*需要提醒的是，从底层内存空间来看，共享数据实际上始终对其他线程可见（shared data is in fact always visible to other threads），所谓“私有”只是由同步协议保障的逻辑独占。*

---

### Slide 32 · 利用同步信息：弱序模型（WO）

![Slide 32：弱序模型（Weak Ordering, WO）在同步边界间允许重排、在边界前后强制等待完成](/assets/slides/20_consistency/slide-32.jpg)

- **核心机制**：充分利用关于同步操作的信息（Exploit information about synchronization）。
- **执行流图示与规则标注**（左侧为与 Slide 31 相同的 `READ/WRITE` 与 `SYNCH` 交替链）：
  - **在同步操作之间**（Between synchronization operations，红箭头指向两个 `SYNCH` 之间的 `READ/WRITE` 块）：
    - 允许对内存操作进行**重排**（allow reordering of memory operations）；
    - *前提是必须维护线程内部的数据依赖*（*as long as intra-thread dependences are preserved*）。
  - **紧接在同步操作之前与之后**（Just before and just after synchronization operations，两条红箭头分别指向 `SYNCH` 上方与下方的衔接箭头）：
    - 线程必须**等待所有先前的操作全部完成**（thread must wait for all prior operations to complete）。
  - 该模型被称为**弱序模型**（"Weak Ordering", WO）。
- **正确性保证**：**合理同步的程序应当产生与顺序一致性（SC）机器完全相同的结果**（properly synchronized programs should yield the same result as on an SC machine）。

---

## 五、内存屏障指令、释放一致性与并发编程准则（Slides 33–40）

### Slide 33 · Intel 的 MFENCE（内存屏障）操作

![Slide 33：Intel MFENCE 双向内存屏障语义、气球拧结类比与 xchg 隐式屏障](/assets/slides/20_consistency/slide-33.jpg)

- 一条 **`MFENCE`**（Memory Fence）操作正好强制实现了上一页所示的弱序定序约束：
  - 在该线程**所有先前的读操作与写操作全部完成**之前，`MFENCE` 不会开始执行；
  - 在 `MFENCE` 完成之前，该线程**任何后续的读操作或写操作都不能启动**。
- **左图**：竖向执行链 `[READ/WRITE]` $\to$ `[MFENCE]` $\to$ `[READ/WRITE]` $\to$ `[MFENCE]` $\to$ `[READ/WRITE]`。
- **右图（气球类比）**：`MFENCE` 就是在长条气球上**拧出的一个结**（a twist in the balloon）——**没有任何气体粒子能够穿越这个结**（配图为 wikiHow 展示双手将黄色气球拧出分段气室的照片）。
- **工程好消息**：原子交换指令 **`xchg` 隐式包含这一完整内存屏障语义！**（Good news: `xchg` does this implicitly!）

---

### Slide 34 · ARM 处理器的放松一致性模型与参考资料

![Slide 34：ARM 极度放松内存一致性模型与权威技术文献链接](/assets/slides/20_consistency/slide-34.jpg)

- **ARM 处理器**采用了**非常放松的内存一致性模型**（a very relaxed consistency model）——相比 Intel x86 的 TSO 模型，ARM 默认放宽了更多跨地址读写重排约束。
- ARM 在其程序员参考手册中提供了极佳的示例与实战指南：
  - `http://infocenter.arm.com/help/topic/com.arm.doc.genc007826/Barrier_Litmus_Tests_and_Cookbook_A08.pdf`（*ARM Barrier Litmus Tests and Cookbook*）
- 关于放松内存一致性模型的全面综合资料清单（剑桥大学 Peter Sewell 团队维护）：
  - `http://www.cl.cam.ac.uk/~pes20/weakmemory/`

---

### Slide 35 · 对 MFENCE 的常见误解

![Slide 35：澄清对 MFENCE 的误解——不向其他线程推送数据，而是停顿自身以建立跨线程可观测偏序](/assets/slides/20_consistency/slide-35.jpg)

- **`MFENCE` 操作并不会把数值推送给其他线程**（do NOT push values out to other threads）：
  - 它并不是某种神奇的“让所有线程瞬间更新到最新状态”的操作（not a magic "make every thread up-to-date" operation）。
- **相反，它们仅仅是停顿执行 `MFENCE` 的当前线程自身**（simply stall the thread that performs the MFENCE）。
- **图示详解**：
  - 左侧为单线程视角下的 `[READ/WRITE] -> [MFENCE] -> [READ/WRITE] -> [MFENCE] -> [READ/WRITE]`；
  - 右侧沿用四线程长条气球模型（`Time` 向下）：
    - `Thread 0`（蓝色气球）在中间有一条红色虚线拧结，将上方的粒子 `{5, 2, 3}` 与下方的粒子 `{1, 4}` 严格隔离（上方三者不可越过屏障落入下方，下方两者也不可提前越过屏障进入上方）；
    - `Thread 2`（黄色气球）在顶部下方有一条红色虚线拧结，将粒子 `{1}` 与下方的 `{5, 3, 2, 4}` 隔开；
    - `Thread 1` 与 `Thread 3` 未执行屏障，其内部粒子依然自由混排。
- **核心结论**：`MFENCE` 操作建立的是**跨线程可观测的局部偏序关系**（create *partial orderings* that are observable across threads）。

---

### Slide 36 · 重温此前失效的示例：MFENCE 插入位置分析

![Slide 36：在简单旗标同步程序的 6 个候选位置中选择正确 MFENCE 插入点](/assets/slides/20_consistency/slide-36.jpg)

**思考题**：为了修复此前在弱内存模型下失效的旗标同步示例，我们究竟应该在以下哪些位置插入 `MFENCE` 操作？

```c
// P0                      // P1
[1: Here?]
A = 1;
[2: Here?]                 [4: Here?]
Ready = 1;                 x = Ready;
[3: Here?]                 [5: Here?]
                           y = A;
                           [6: Here?]
```

- **解析结论**：最小且完备的正确插入点是 **`[2]` 与 `[5]`**：
  - 在 **`[2]`** 处插入 `MFENCE`，确保 `P0` 对 `A = 1` 的写入完全提交（对其他核可见）之后，才启动 `Ready = 1` 的写入；
  - 在 **`[5]`** 处插入 `MFENCE`，确保 `P1` 完成 `x = Ready` 的读取绑定之后，才启动 `y = A` 的读取（防止处理器推测提前读取旧值 `A`）；
  - 仅在一侧插屏障，或在 `[1]`、`[3]`、`[4]`、`[6]` 处插屏障，均无法阻止关键指令对之间的跨屏障重排。

---

### Slide 37 · 利用同步的不对称性：释放一致性（RC）

![Slide 37：弱序模型（WO）与释放一致性（RC）对 LOCK/ACQUIRE 与 UNLOCK/RELEASE 的约束对比](/assets/slides/20_consistency/slide-37.jpg)

- **加锁操作**（Lock operation）：只是**获取**（"acquires"）访问共享数据的权限；
- **解锁操作**（Unlock operation）：只是**交出**（"releases"）访问共享数据的权限。
- **图示对比详解**：
  - **左侧：弱序模型（Weak Ordering, WO）**
    - 呈线性链条：区块 `1` $\to$ `LOCK` $\to$ 区块 `2` $\to$ `UNLOCK` $\to$ 区块 `3`；
    - 图中将区块 `1` 到 `LOCK` 之间的箭头，以及 `UNLOCK` 到区块 `3` 之间的箭头用粉色方块圈出，并标注为**过于保守**（Overly Conservative）——事实上，获取锁之前并不必等临界区外的普通访存 `1` 全部结束，释放锁之后也不必挡住后续不依赖锁的普通访存 `3` 提前启动。
  - **右侧：释放一致性（Release Consistency, RC）**
    - 将同步原语细分为单向的 **`ACQUIRE`** 与 **`RELEASE`**；
    - 临界区内部的区块 `2` 仍被严格约束在 `ACQUIRE` 之后、`RELEASE` 之前（`ACQUIRE` $\to$ `2` $\to$ `RELEASE`）；
    - 区块 `1` 直接以蓝色弧线指向 **`RELEASE`**（允许区块 `1` 的访存延迟并向下越过 `ACQUIRE`，只要在 `RELEASE` 之前完成即可）；
    - **`ACQUIRE`** 直接以蓝色弧线指向区块 `3`（允许区块 `3` 的访存提前并向上越过 `RELEASE`，只要在 `ACQUIRE` 之后启动即可）。

---

### Slide 38 · Intel 完整的内存屏障指令集

![Slide 38：Intel 三类内存屏障指令 MFENCE、LFENCE 与 SFENCE 的语义分工](/assets/slides/20_consistency/slide-38.jpg)

- 除了全能双向屏障 **`MFENCE`** 之外，Intel 还支持另外两种细粒度内存屏障操作：
  - **`LFENCE`**（Load Fence）：仅针对**加载（load）操作**进行串行化（不约束 store 操作！）；
  - **`SFENCE`**（Store Fence）：仅针对**存储（store）操作**进行串行化（不约束 load 操作！）。
- **补充说明**：这些指令的实际规范比上述概括还要略多一些（例如与推测执行或非临时写合并存储的交互），详见官方手册：
  - *Intel® 64 and IA-32 Architectures Software Developer's Manual, Volume 3A: System Programming Guide, Part 1* 第 **8.2.5** 节。
- **工程实践建议**：在实际开发中，你最可能用到的只有两条指令：
  - **`MFENCE`**
  - **`xchg`**

---

### Slide 39 · 内存一致性模型的核心编程准则与练习

![Slide 39：并发同步的“切勿/务必”黄金法则——Peterson 算法反例与 xchg 自旋锁正例](/assets/slides/20_consistency/slide-39.jpg)

- **切勿（DON'T）**：仅使用**普通内存读写操作**来实现线程同步！

```c
boolean want[2] = {false, false};
int turn = 0;

want[i] = true;
turn = j;
while (want[j] && turn == j)
    continue;
/* ... critical section ... */
want[i] = false;
```

> **读者练习**（原课件黄色提示框）：*应当在何处添加内存屏障（以及添加哪种类型的屏障）来修复上述 Peterson 互斥算法？*
>
> **参考思路**：在 TSO（如 x86）上，最关键的漏洞在于 `want[i] = true; turn = j;` 之后的 `while (want[j] ...)` 读操作可能通过写缓冲提前越过写操作，因此必须在 `turn = j;` 与 `while` 循环之间插入一条 **`MFENCE`**（在更弱的 ARM 模型上，还需在退出 `while` 进入临界区前施加 acquire 语义/屏障，并在临界区末尾 `want[i] = false;` 之前施加 release 语义/屏障）。

- **务必（DO）**：使用**显式同步操作**（例如 `xchg`）或**内存屏障**（fences）：

```c
while (!xchg(&lock_available, 0))
    continue;
/* ... critical section ... */
xchg(&lock_available, 1);
```

（注：原课件示例代码行 `while (!xchg(&lock_available, 0)` 笔误漏写了一个右括号，此处已按合法 C 语法补全。）

---

### Slide 40 · 总结：放松内存一致性

![Slide 40：放松内存一致性模型的动机、软件复杂度代价与工程封装总结](/assets/slides/20_consistency/slide-40.jpg)

- **核心动机**（Motivation）：
  - 通过允许对内存操作进行**重排**来获得**更高的性能**；
    - （而指令重排在顺序一致性模型中是被禁止的）。
- **主要代价是软件复杂度**（software complexity）：
  - 程序员或编译器必须显式**插入同步原语**（insert synchronization）；
    - 以在必要时刻确保特定的访存顺序。
- **工程实践**（In practice）：
  - 这些底层复杂性通常被封装在并发基础库中，向外提供直观的**原语**（primitives）；
    - 例如：加锁/解锁（`lock`/`unlock`）、栅栏（`barriers`），以及更底层的 `fence` 原语。
- **模型谱系本质**：不同的放松内存一致性模型，其核心区别在于**各自选择忽略了哪些内存定序约束**（Relaxed models differ in which memory ordering constraints they ignore）。
