本讲为卡内基梅隆大学（CMU）15-418/15-618（Fall 2026）《并行计算机体系结构与编程》（Parallel Computer Architecture and Programming）第 8 讲（课件文件 `07_progperf1`），共 47 页官方讲义。本讲开启「性能优化」系列的第一部分，系统剖析并行程序中的**工作分配与任务调度**（Work Distribution and Scheduling）。围绕负载均衡、通信缩减与额外开销控制三大核心目标之间的权衡，本讲依次探讨 Amdahl 定律视角下的负载失衡代价，对比静态、半静态与动态分配策略，深入分析任务粒度选择、长任务优先调度、分布式工作队列与任务依赖图，并进一步聚焦以 Cilk Plus 为代表的 Fork-Join 并行编程模型，完整拆解工作线程池、延续窃取（Continuation Stealing）与子任务窃取（Child Stealing）的本质差异，以及基于每线程双端队列（Deque）和随机窃取目标选择的局部性感知工作窃取调度器实现。

---

## 一、高性能并行编程的目标与负载均衡基础（Slides 01–04）

### Slide 01 · 课程封面：性能优化（一）——工作分配与任务调度

![Slide 01：课程封面 Lecture 8 Performance Optimization Part 1 Work Distribution and Scheduling](/assets/slides/07_progperf1/slide-01.jpg)

- **课程名称**：并行计算机体系结构与编程（Parallel Computer Architecture and Programming）
- **课程编号与学期**：CMU 15-418/15-618，2026 年秋季学期（Fall 2026）
- **讲次与主题**：第 8 讲（Lecture 8）——性能优化第一部分：工作分配与任务调度（Performance Optimization Part 1: Work Distribution and Scheduling）

### Slide 02 · 高性能并行编程的核心权衡

![Slide 02：高性能并行编程的迭代优化过程与三大核心目标](/assets/slides/07_progperf1/slide-02.jpg)

- 优化并行程序的性能是一个**迭代演进**的过程，需要不断打磨**分解**（decomposition）、**分配**（assignment）与**编排**（orchestration）三个阶段的设计抉择……
- **核心目标**（彼此之间往往存在冲突与制约）：
  - **均衡工作负载**（Balance workload）：将计算工作均匀分布到可用的执行资源上
  - **减少通信开销**（Reduce communication）：降低处理器或线程间的数据传输与同步交互，以避免执行停顿（stalls）
  - **控制额外工作与开销**（Reduce extra work / overhead）：尽量减少为了挖掘并行度、管理任务分配、削减通信等所引入的附加计算与管理成本
- 本讲将系统展开这一丰富的优化技术空间。

### Slide 03 · 工程准则 #1：先实现最简单方案，再测量优化

![Slide 03：TIP #1 先实现最简单的方案再通过测量决定是否优化](/assets/slides/07_progperf1/slide-03.jpg)

> **工程准则 #1（TIP #1）**：永远先实现最简单的方案，再通过实际性能测量来判断是否需要进一步优化。

- 「**我的方案具有良好的可扩展性**（My solution scales）」的真实含义是：你的代码能够扩展到实际需求所需的规模。
- （如果你预期程序只会运行在核心数较少的机器上，那么实现一套能够切分并管理成百上千个独立工作块的复杂方案，很可能是完全不必要的过度设计。）

### Slide 04 · 负载均衡与 Amdahl 定律的约束

![Slide 04：负载均衡示意图与 Amdahl 定律下 20% 负载失衡的影响](/assets/slides/07_progperf1/slide-04.jpg)

- **理想状态**：在程序运行的整个过程中，所有处理器都持续处于计算状态（它们同时开展并行计算，并在同一时刻完成各自承担的工作份额）。
- **回顾 Amdahl 定律（Amdahl's Law）**：哪怕只有极少量的负载不均衡，也会显著限制并行程序所能达到的最大加速比。
- **图示解析**（纵轴 `Time` 向下表示时间流逝，横向并列 4 个处理器 `P1`、`P2`、`P3`、`P4` 的深蓝色执行时间柱）：
  - `P1`、`P2`、`P3` 三者的深蓝色任务柱高度一致，在同一时刻完成工作；而 `P4` 的任务柱明显向下多出一截（右侧双向箭头标出这段多出的执行时间）。
  - `P4` 多承担了 **20%** 的工作量 $\rightarrow$ `P4` 需要多花 **20%** 的时间才能完成 $\rightarrow$ 并行程序总运行时间中有 **20%** 退化为串行执行（此时只有 `P4` 在工作，`P1`–`P3` 均处于空闲等待）。
  - （此处位于串行拖尾段的工作量约占整个程序总工作量的 **5%**，即在 Amdahl 定律公式中串行比例 $S = 0.05$。）

---

## 二、静态分配与半静态分配（Slides 05–08）

### Slide 05 · 静态分配（Static Assignment）

![Slide 05：静态分配概念及 2D 网格求解器的分块与交错划分对比](/assets/slides/07_progperf1/slide-05.jpg)

- 工作到线程的映射关系是**预先确定**的（pre-determined）：
  - 不一定必须在编译期写死（分配算法完全可以依赖运行时参数，例如输入数据规模、可用线程数量等）。
- 回顾此前课程中的网格求解器（solver）案例：为每个工作线程（worker）分配相等数量的网格单元（工作量）：
  - 我们讨论过两种典型的静态分配方案：**分块分配**（blocked）与**交错分配**（interleaved）。
- **图示解析**（网格点阵左右对照图，共 12 行网格点分配给 4 个处理器 `P1`–`P4`）：
  - 左侧为 **分块分配（Blocked Assignment）**：每连续 3 行网格点划分为一个水平区块，自上而下依次分配给 `P1`、`P2`、`P3`、`P4`。
  - 右侧为 **交错分配（Interleaved Assignment）**：以单行为粒度轮转分配，第 1–4 行依次分配给 `P1`、`P2`、`P3`、`P4`，第 5–8 行再次轮转分配给 `P1`、`P2`、`P3`、`P4`，第 9–12 行同理。
- **静态分配的优良特性**：实现简单，**运行时开销几乎为零**（在这个例子中，实现工作分配所需的全部额外工作仅仅是一点点数组下标索引算术运算）。

### Slide 06 · 静态分配的适用场景（一）：任务代价一致

![Slide 06：所有任务执行代价相同且预先已知时的静态分配](/assets/slides/07_progperf1/slide-06.jpg)

- 当每份工作的计算代价（执行时间）以及总工作量均**可预测**（predictable）时，静态分配适用（因此程序员可以提前规划出良好的分配方案）。
- **最简单的示例**：预先已知所有工作具有完全相同的执行代价。
- **图示解析**（左侧竖直向下的时间轴 `Time`，横向排列 4 个处理器 `P1`、`P2`、`P3`、`P4`，每个处理器下方均排列着 3 个等高的深蓝色矩形任务块）：
  - 在上述示例中，共有 **12 个任务**，且预先已知每个任务的执行代价完全相同。
  - **分配方案**：静态地为 4 个处理器各分配 3 个任务，使所有处理器获得完全均衡的工作量。

### Slide 07 · 静态分配的适用场景（二）：代价不等但可预测或统计已知

![Slide 07：任务代价不等但预先可知或统计规律已知时的静态分配](/assets/slides/07_progperf1/slide-07.jpg)

- 当工作量**可预测**，但并非所有作业都具有相同代价时（参见下图示例），静态分配同样适用。
- 当执行时间的**统计特性已知**（例如各项任务在平均意义上具有相同代价）时，静态分配也同样适用。
- **图示解析**（左侧竖直向下的时间轴 `Time`，横向以竖线分隔 `P1`、`P2`、`P3`、`P4` 四个处理器列）：
  - 每个处理器上方并列展示分配给它的 4 个深蓝色竖条，高度各不相同，代表执行代价不等的 4 个作业；
  - 其背后以浅蓝色纵向堆叠的矩形块表示该处理器依次执行这 4 个作业的总累计时间（白色水平细线分隔各作业阶段）。尽管单个作业长短不一，通过合理组合，4 个处理器的浅蓝色总高度几乎完全齐平。
- **底部总结**：作业具有不等但预先可知的执行代价——通过预先组合并静态分配给各个处理器，确保整体上实现良好的负载均衡。

### Slide 08 · 「半静态」分配（Semi-Static Assignment）

![Slide 08：半静态分配原理与粒子模拟、自适应网格案例](/assets/slides/07_progperf1/slide-08.jpg)

- 工作的计算代价在**近期未来**（near-term future）内是可预测的：
  - 核心思想：近期的历史表现是预测近期未来的良好依据。
- 应用程序**周期性地对自身进行性能剖析并重新调整分配方案**：
  - 在相邻两次重调整之间的时间间隔内，工作分配保持「静态」不变。
- **图示解析与典型应用案例**：
  - **左侧图——粒子模拟（Particle simulation）**：图中呈现一个基于空间四叉树（Quadtree）自适应细分的二维区域，黑点代表空间中的粒子，粒子密集区域被进一步细分为更小的子网格。随着模拟推进、粒子不断移动，系统周期性地重新分布粒子（如果粒子运动速度较慢，则无需频繁执行重分布）。
  - **右侧图——自适应网格（Adaptive mesh）**：图中展示绕机翼剖面流场模拟的非结构化三角形网格，机翼前沿及尾缘附近的流场剧烈变化区网格明显更密集，且整片网格按紫蓝、深蓝、正红、浅橙四种颜色划分为不同子区域。随着物体移动或绕流场发生变化，网格会随之动态调整，但演化过程较为缓慢（图中不同颜色表示网格的不同部分分别被分配给了哪些处理器）。
  - 图片来源：`http://typhon.sourceforge.net/spip/spip.php?article22`

---

## 三、动态分配、任务粒度与智能调度（Slides 09–20）

### Slide 09 · 动态分配（Dynamic Assignment）与素性检测示例

![Slide 09：动态分配概念及素性检测的串行与共享计数器并行代码对比](/assets/slides/07_progperf1/slide-09.jpg)

- 程序在**运行时动态确定工作分配**，以确保负载分布均衡（适用于单个任务的执行时间或任务总数**不可预测**的场景）。
- **左侧代码——串行程序（相互独立的循环迭代）**：

```cpp
int N = 1024;
int* x = new int[N];
bool* prime = new bool[N];

// initialize elements of x here

for (int i=0; i<N; i++)
{
    // unknown execution time
    is_prime[i] = test_primality(x[i]);
}
```

- **右侧代码——并行程序（多线程 SPMD 执行，共享地址空间模型）**：

```cpp
int N = 1024;
// assume allocations are only executed by 1 thread
int* x = new int[N];
bool* is_prime = new bool[N];

// initialize elements of x here

LOCK counter_lock;
int counter = 0;    // shared variable

while (1) {
    int i;
    lock(counter_lock);
    i = counter++;
    unlock(counter_lock);
    if (i >= N)
        break;
    is_prime[i] = test_primality(x[i]);
}
```

- **红色标注说明**：右侧代码中用红色高亮的三行临界区操作（`lock(counter_lock); i = counter++; unlock(counter_lock);`）由红色括号引出指向 `atomic_incr(counter);`，提示该加锁递增操作在工程中可直接替换为硬件原子自增指令。
- （注：原讲义左侧串行代码中数组声明为 `prime` 而循环体内写为 `is_prime`，此处忠实保留原课件代码写法，二者指代同一结果数组。）

### Slide 10 · 基于共享工作队列的动态分配

![Slide 10：基于共享工作队列的动态任务分配模型示意图](/assets/slides/07_progperf1/slide-10.jpg)

- **图示解析**（自上而下呈现三层结构）：
  - **顶层——子问题（Sub-problems，亦称「任务 / tasks」或「工作 / work」）**：两排长短不一的蓝色圆角矩形块，表示计算耗时各异的待处理子问题；向下箭头表示它们被放入队列。
  - **中层——共享工作队列（Shared work queue）**：一个纵向排列的白色多槽位列表，存放所有待完成的工作项（此处先假设每份工作彼此独立）。
  - **底层——工作线程（Worker threads）**：四个黄色虚线边框方块 `T1`、`T2`、`T3`、`T4`，队列底部有四条箭头分别指向它们。
- **工作线程行为**：
  - 从共享工作队列中**拉取**（pull）待处理任务/数据；
  - 当计算过程中产生新工作时，将其**推入**（push）共享队列。

### Slide 11 · 什么构成一份工作？细粒度划分的潜在问题

![Slide 11：细粒度任务划分代码与临界区串行开销示意图](/assets/slides/07_progperf1/slide-11.jpg)

- **核心问题**：这种实现方式存在什么潜在问题？
- **左侧代码**（动态素性检测，单元素粒度，图中 `lock(counter_lock);` 与 `unlock(counter_lock);` 以红色高亮）：

```cpp
const int N = 1024;
// assume allocations are only executed by 1 thread
float* x = new float[N];
bool* prime = new bool[N];

// initialize elements of x here

LOCK counter_lock;
int counter = 0;

while (1) {
    int i;
    lock(counter_lock);
    i = counter++;
    unlock(counter_lock);
    if (i >= N)
        break;
    is_prime[i] = test_primality(x[i]);
}
```

- （注：原课件此处将数组类型误写为 `float* x` 且结果数组声明为 `prime`、访问时写为 `is_prime`，此处忠实保留原讲义代码。）
- **细粒度划分（Fine granularity partitioning）**：1 个「任务」 = 1 个元素
  - 很可能获得**良好的负载均衡**（大量小任务便于动态填平负载差异）
  - 但可能带来**高昂的同步开销**（在临界区处发生串行化）
- **右侧时间条图示解析**：
  - 右侧为一列密集交替的深蓝色横条与白色细缝：每个深蓝色横条的高度代表单个任务的执行时间（如标注的 `Time in task 0`），相邻蓝条之间的每一条白色间隙代表进入临界区的时间（`Time in critical section`）。
  - **关键剖析**：
    - 这是原始串行程序中根本不存在的**额外开销**（overhead）；
    - 而且，这部分临界区属于**串行执行**（回顾 Amdahl 定律，串行段会严重限制整体可扩展性）。
  - **页面右下角发问**：那么……这**真的**构成问题吗？（取决于临界区时间相对于单个任务计算时间的比例：若单个 `test_primality` 耗时极长，则极短的临界区占比微不足道；反之若单任务很轻，临界区竞争将成为严重瓶颈。）

### Slide 12 · 增大任务粒度（Increasing Task Granularity）

![Slide 12：通过引入 GRANULARITY 常量增大任务粒度的代码与时间条对比](/assets/slides/07_progperf1/slide-12.jpg)

- **左侧代码**（引入 `GRANULARITY = 10`，每次进入临界区批量领取 10 个元素；修改处以红色高亮）：

```cpp
const int N = 1024;
const int GRANULARITY = 10;
// assume allocations are only executed by 1 thread

float* x = new float[N];
bool* prime = new bool[N];

// initialize elements of x here

LOCK counter_lock;
int counter = 0;

while (1) {
    int i;
    lock(counter_lock);
    i = counter;
    counter += GRANULARITY;
    unlock(counter_lock);
    if (i >= N)
        break;
    int end = min(i + GRANULARITY, N);
    for (int j=i; j<end; j++)
        is_prime[j] = test_primality(x[j]);
}
```

- **右侧时间条图示解析**：
  - 与上一页相比，深蓝色任务块的数量大幅减少、单个蓝块（如 `Time in task 0`）的高度显著拉长，而分隔它们的白色临界区间隙（`Time in critical section`）出现频次大幅降低，占比明显缩小。
- **粗粒度划分（Coarse granularity partitioning）**：1 个「任务」 = 10 个元素
  - **同步开销显著降低**（进入临界区的次数减少为原来的 1/10）
  - 更大的任务块增加了单次领取的计算量，但任务划分**过粗**又会导致负载均衡问题。

### Slide 13 · 如何选择任务粒度

![Slide 13：任务粒度选择的双向权衡](/assets/slides/07_progperf1/slide-13.jpg)

- 让任务数$^*$**远多于**处理器数量非常有用（大量小任务能够通过动态分配实现良好的负载均衡）：
  - 这促使我们选择**细粒度**（small granularity）任务。
- 但与此同时，我们又希望任务数量**尽可能少**，以最小化管理任务分配所带来的开销：
  - 这促使我们选择**粗粒度**（large granularity）任务。
- **理想的任务粒度**取决于诸多具体因素（贯穿本课程的共同主题：你必须深入理解自己的**工作负载**特性与目标**机器**架构）。
- **脚注**：$^*$ 讲者注：为了行文方便，我必须为一份工作（a piece of work）或一个子问题（a sub-problem）选定一个统一术语，即「任务（task）」。

### Slide 14 · 更智能的任务调度：长任务拖尾问题引入

![Slide 14：16 个任务队列中最后一个为超长任务的示意图](/assets/slides/07_progperf1/slide-14.jpg)

- 考虑通过共享工作队列进行动态调度的场景。
- **思考题**：如果系统按照**从左到右**的顺序将这些任务分配给工作线程，会发生什么？
- **图示解析**（左侧竖直向下的时间轴 `Time`，上方居中标注 `16 Tasks`）：
  - 横向排列 16 个深蓝色竖条，高度代表各任务的执行耗时。
  - 前 15 个任务柱均较短（高度略有起伏），唯有最右侧的第 16 个任务柱异常高大，其耗时远超其余任意单个任务。

### Slide 15 · 长任务置后引发的负载失衡与细化拆分局限

![Slide 15：长任务最后调度导致 P4 严重拖尾的负载失衡时间线](/assets/slides/07_progperf1/slide-15.jpg)

- **问题现象**：如果调度器把那个超长任务留到最后才运行，会发生什么？**极易引发严重的负载失衡！**
- **图示解析**（左侧时间轴 `Time` 向下，底部水平虚线标注整体完工时刻 `Done!`，横向四列为 `P1`–`P4`）：
  - 四个处理器各从队列中领取任务执行：`P1`、`P2`、`P3` 各自执行完 4 个短任务后便早早结束并陷入长期空闲；
  - `P4` 在执行完 3 个短任务后领到了排在队尾的超长任务，导致 `P4` 独自运行很长时间才抵达 `Done!` 虚线，拖慢了整个并行程序的完工时间。
- **解决失衡问题的一种可能方案**：将工作划分为**数量更多、粒度更小**的任务：
  - 理想情况下，「长杆（long pole）」任务相对于整体执行时间会变得更短；
  - 但这可能会**增加同步开销**；
  - 而且有时**根本无法拆分**（例如那个长任务在本质上就是不可并行化的串行计算）。

### Slide 16 · 优先调度长任务以消除尾部空转

![Slide 16：优先调度长任务后四个处理器几乎同时完工的时间线](/assets/slides/07_progperf1/slide-16.jpg)

- **核心策略**：**优先调度长任务**（Schedule long task first），以减少计算末尾的「拖尾余量（slop）」。
- **图示解析**（与 Slide 15 同样的 16 个任务与 4 个处理器 `P1`–`P4`，底部 `Done!` 虚线明显上移，总执行时间大幅缩短）：
  - `P4` 一开始便领到最长的那个大任务，随后再补做 1 个短任务（共仅执行 2 个任务）；
  - 与此同时，`P1`（5 个短任务）、`P2`（4 个短任务）、`P3`（5 个短任务）并行消化其余短任务。最终 4 个处理器几乎在同一时刻抵达 `Done!` 线。
- **另一种解决方案：更智能的调度（Smarter scheduling）**：
  - **优先调度长任务（Schedule long tasks first）**：
    - 执行长任务的线程虽然完成的任务**个数**更少，但承担的**总工作量**与其他线程大致相当；
    - 前提是需要具备一定的**工作负载先验知识**（即任务代价在一定程度上可预测）。

### Slide 17 · 使用分布式任务队列降低同步开销

![Slide 17：采用每线程独立工作队列与工作窃取机制降低同步开销](/assets/slides/07_progperf1/slide-17.jpg)

- 核心动机：**避免所有工作线程都在单一共享工作队列上进行同步竞争**。
- **图示解析**（三层结构对比 Slide 10 的单队列架构）：
  - **顶层——子问题（Subproblems，亦称「任务 / tasks」、「待做工作 / work to do」）**：两排长短不一的蓝色圆角任务块，分别经由 4 条向下箭头分发至 4 个队列。
  - **中层——一组工作队列（Set of work queues）**：通常为**每个工作线程配备一个专属队列**（图中 4 个并列的白色多槽位队列分别对应 `T1`、`T2`、`T3`、`T4`）。
  - **底层——工作线程（Worker threads `T1`–`T4`）**：各线程正常经由黑色竖直箭头访问自己对应的本地队列；图中特别绘出一条**紫色斜向箭头**标注 `Steal!`，从 `T1` 的队列指向 `T2`，表示当 `T2` 的本地队列耗尽时，从 `T1` 的队列中「窃取」任务。
- **工作线程行为规则**：
  - 从**自己的**（OWN）工作队列拉取任务/数据；
  - 将新产生的工作推入**自己的**（OWN）工作队列；
  - **当本地工作队列为空时……从其他线程的工作队列中窃取（STEAL）工作**。

### Slide 18 · 分布式工作队列的优势与实现挑战

![Slide 18：分布式工作队列的同步特性、局部性优势与四大实现挑战](/assets/slides/07_progperf1/slide-18.jpg)

- **高代价的同步与通信仅在发生窃取时才出现**：
  - 线程并非每次领取新任务都要付出跨核同步代价；
  - **仅在为维持良好负载均衡而确有必要时才触发窃取**。
- **带来更强的局部性（increased locality）**：
  - 常见情形下，线程会直接处理自己刚刚创建的任务（即良好的**生产者—消费者局部性**，producer-consumer locality，相关数据大概率仍驻留在当前核心的私有缓存中）。
- **实现层面的核心挑战**：
  - **向谁窃取？**（Who to steal from?）
  - **一次窃取多少工作？**（How much to steal?）
  - **如何检测整个程序何时终止？**（How to detect program termination?）
  - **如何确保本地队列访问足够快速**（同时仍需保证并发访问时的互斥正确性）？
- **右侧插图**：缩略复现分布式任务队列拓扑（子问题 $\rightarrow$ 4 个独立队列 $\rightarrow$ `T1`–`T4`）。

### Slide 19 · 任务队列中的工作不必相互独立（任务依赖图）

![Slide 19：支持显式任务依赖关系的任务管理系统与调度器示意图](/assets/slides/07_progperf1/slide-19.jpg)

- **图示解析**：
  - 左上角图例：红色虚线箭头表示**应用程序显式指定的依赖关系**（application-specified dependency）。
  - 右上方方框表示**任务管理系统：由调度器负责管理依赖关系**（Task management system: Scheduler manages dependencies）。框内包含三组蓝色圆角任务块构成的有向无环图（DAG）：左侧为单链依赖（1 指向 1），中间为扇出树结构（1 $\rightarrow$ 1 $\rightarrow$ 2），右侧为汇聚后再扇出结构（2 个前置任务同时指向 1 个长任务，该长任务再指向 1 个后续短任务）。
  - 方框下方由 4 条箭头分别将就绪任务派发给工作线程 `T1`、`T2`、`T3`、`T4`。
- **调度语义**：
  - 只有当某项任务的**全部前置依赖都已满足**后，该任务才会被从队列中取出并分配给工作线程执行。
  - 工作线程可以向任务系统提交新任务（并可选地附带显式依赖句柄）。
- **底部示例代码**：

```cpp
foo_handle = enqueue_task(foo);             // enqueue task foo (independent of all prior tasks)
bar_handle = enqueue_task(bar, foo_handle); // enqueue task bar, cannot run until foo is complete
```

### Slide 20 · 小结：负载均衡与静态/动态分配连续谱

![Slide 20：上半讲小结——负载均衡挑战与静态至动态分配的连续谱](/assets/slides/07_progperf1/slide-20.jpg)

- **核心挑战：实现良好的负载均衡**：
  - 希望所有处理器在运行期间始终处于工作状态（否则执行资源就会闲置浪费！）；
  - 但同时也希望以**低成本**的方案达成均衡：
    - 最小化计算开销（例如调度与任务分配逻辑本身的指令消耗）；
    - 最小化同步开销。
- **静态分配 vs. 动态分配**：
  - 实际上这并非非此即彼的二元抉择，而是一个**连续的策略谱系**（continuum of choices）；
  - 应尽可能充分利用关于工作负载的**先验知识**，以同时降低负载不均衡和任务管理/同步开销（在极端情况下，若系统对负载信息完全知晓，则直接采用完全静态分配）。
- 今天讨论的各项议题贯穿并行化流程中的**分解**（decomposition）、**分配**（assignment）与**编排**（orchestration）三个环节。

---

## 四、Fork-Join 并行模式与 Cilk Plus 编程模型（Slides 21–29）

### Slide 21 · 章节过渡：调度 Fork-Join 并行

![Slide 21：章节过渡页 Scheduling fork-join parallelism](/assets/slides/07_progperf1/slide-21.jpg)

- 本页为下半讲的章节标题页：**调度 Fork-Join 并行**（Scheduling fork-join parallelism），由此转入分治算法、Cilk Plus 编程抽象及其运行时工作窃取调度器的深入剖析。

### Slide 22 · 常见并行编程模式（一）：数据并行

![Slide 22：数据并行模式示意与 ISPC、CUDA、map、OpenMP 代码示例](/assets/slides/07_progperf1/slide-22.jpg)

- **数据并行（Data parallelism）**：对大量数据元素执行**相同的操作序列**。
- **右侧图示解析**：顶部一行 10 个蓝色方块代表输入数组元素 `A[0..N-1]`，经向下箭头统一送入中间灰色圆角矩形 `foo()` 处理，再经向下箭头输出底部一行 10 个绿色方块，代表输出数组元素 `B[0..N-1]`。
- **左侧五种主流编程接口示例**：

```cpp
// ISPC foreach
foreach (i=0 ... N) {
    B[i] = foo(A[i]);
}

// ISPC bulk task launch
launch[numTasks] myFooTask(A, B);

// CUDA bulk launch
foo<<<numBlocks, threadsPerBlock>>>(A, B);

// using higher-order function 'map'
map(foo, A, B);

// openMP parallel for
#pragma omp parallel for
for (int i=0; i<N; i++) {
    B[i] = foo(A[i]);
}
```

### Slide 23 · 常见并行编程模式（二）：使用线程显式管理并行性

![Slide 23：使用 pthreads 显式创建与汇合线程的代码示例](/assets/slides/07_progperf1/slide-23.jpg)

- **使用线程显式管理并行性**（Explicit management of parallelism with threads）：
  - 为每个执行单元（或按所需的并发度）显式创建一个线程。
  - 下方示例：使用 **pthreads** 的 C 代码：

```cpp
struct thread_args {
    float* A;
    float* B;
};

int thread_id[MAX_THREADS];
thread_args args;
args.A = A;
args.B = B;

for (int i=0; i<num_cores; i++) {
    pthread_create(&thread_id[i], NULL, myFunctionFoo, &args);
}

for (int i=0; i<num_cores; i++) {
    pthread_join(&thread_id[i]);
}
```

- （注：原课件示例中 `pthread_join(&thread_id[i]);` 为教学简写伪代码，标准 POSIX 签名为 `pthread_join(thread_id[i], NULL);`，此处忠实保留原讲义代码。）

### Slide 24 · 分治算法示例：快速排序与任务依赖树

![Slide 24：快速排序分治递归代码与依赖关系二叉树](/assets/slides/07_progperf1/slide-24.jpg)

- **分治算法（Divide-and-conquer algorithms）示例——快速排序（Quick sort）**：

```cpp
// sort elements from 'begin' up to (but not including) 'end'
void quick_sort(int* begin, int* end) {
    if (begin >= end-1)
        return;
    else {
        // choose partition key and partition elements
        // by key, return position of key as `middle`
        int* middle = partition(begin, end);
        quick_sort(begin, middle);
        quick_sort(middle+1, last);
    }
}
```

- （注：原课件中第二处递归调用参数笔误写作 `last`，实际应为 `end`；同时红色标注框「**独立工作！（independent work!）**」的本意是指向 `partition` 完成后彼此互不依赖的两个递归子调用 `quick_sort(begin, middle)` 与 `quick_sort(middle+1, end)`，原图排版时红框略微上移了半行。）
- **右侧图示——依赖关系（Dependencies）**：
  - 呈现一棵四层满二叉树：顶层 `quick_sort` 划分完成后，向左右两个子 `quick_sort` 节点引出有向依赖边；每个子 `quick_sort` 继续向下分裂出两个 `qs` 节点，进而再分裂出底层 8 个子任务块。同一层内各个子问题之间完全独立，可并行执行。

### Slide 25 · Fork-Join 模式与 Cilk Plus 原语

![Slide 25：Fork-Join 并行模式与 Cilk Plus 的 cilk_spawn 和 cilk_sync 语义](/assets/slides/07_progperf1/slide-25.jpg)

- **Fork-Join 模式**是表达分治算法中天然独立工作的直观方式。
- 本讲的代码示例将采用 **Cilk Plus**：
  - C++ 语言扩展；
  - 最初由麻省理工学院（MIT）研发，现已演进为开放标准（曾集成于 GCC、Intel ICC 等编译器）。
- **核心原语一：`cilk_spawn foo(args);`** $\longleftarrow$ 红色标注：**「fork」（创建新的逻辑控制流）**
  - **语义**：调用 `foo`，但与普通函数调用不同，调用者（caller）**可以与 `foo` 的执行异步并发地继续向前执行**（may continue executing asynchronously）。
- **核心原语二：`cilk_sync;`** $\longleftarrow$ 红色标注：**「join」（汇合同步）**
  - **语义**：**直到当前函数所派生的所有调用全部执行完毕后才返回**（与所有派生调用「同步汇合」）。
  - **重要说明**：每个包含 `cilk_spawn` 的函数末尾都存在一个**隐式的 `cilk_sync`**（其推论是：每当一个 Cilk 函数返回时，与该函数关联的所有派生工作必然已经全部完成）。

### Slide 26 · Cilk Plus 基础示例与执行图对比

![Slide 26：三个基础 Cilk Plus 派生/同步示例及其对应有向执行图](/assets/slides/07_progperf1/slide-26.jpg)

本页以左代码、右执行图的方式对比了三种基础写法（竖直主线表示调用者控制流，向右侧分叉的圆弧表示 `cilk_spawn`，向下汇回主线的圆弧表示在 `cilk_sync` 处汇合）：

1. **示例一：单次派生（`foo()` 与 `bar()` 可并行运行）**

```cpp
// foo() and bar() may run in parallel
cilk_spawn foo();
bar();
cilk_sync;
```

   - **右图**：主线在派生点向右分出 `foo()`，调用者沿主线直接执行 `bar()`，随后两者在底部的 `cilk_sync` 黑点汇合。

2. **示例二：双次派生（`foo()` 与 `bar()` 可并行运行，但开销可能更高）**

```cpp
// foo() and bar() may run in parallel
cilk_spawn foo();
cilk_spawn bar();
cilk_sync;
```

   - **右图**：主线连续两次分叉，先后派生出 `foo()` 与 `bar()`，主线自身对应的位置是一个空白占位框（不执行实际工作、直接等待同步），随后 `bar()` 与 `foo()` 在底部汇合。
   - **关键评注**：与第一个示例暴露出的独立工作量完全相同，但**潜在的运行时开销更高**（因为执行了两次 spawn，而示例一只需一次）。

3. **示例三：四路并行（`foo`、`bar`、`fizz`、`buzz` 可并行运行）**

```cpp
// foo, bar, fizz, buzz, may run in parallel
cilk_spawn foo();
cilk_spawn bar();
cilk_spawn fizz();
buzz();
cilk_sync;
```

   - **右图**：主线依次派生 `foo()`、`bar()`、`fizz()` 三条分支，并亲自沿主线执行 `buzz()`，四者并行后在底部 `cilk_sync` 节点全部汇合。

### Slide 27 · 抽象与实现的分离：`cilk_spawn` 与 `cilk_sync` 语义

![Slide 27：cilk_spawn 的抽象语义与 cilk_sync 的调度约束](/assets/slides/07_progperf1/slide-27.jpg)

- 请注意，**`cilk_spawn` 这一抽象并未规定被派生的调用究竟「如何」以及「何时」被调度执行**：
  - 它仅仅声明：被派生的调用**允许**与调用者（以及该调用者派生的其他所有调用）并发运行。
- 相比之下，**`cilk_sync` 确实对调度器施加了硬性约束**：
  - 在 `cilk_sync` 返回之前，所有先前派生的调用必须全部执行完毕。

### Slide 28 · Cilk Plus 并行快速排序与串行截止阈值

![Slide 28：Cilk Plus 并行快速排序代码、串行截止条件与递归调用执行图](/assets/slides/07_progperf1/slide-28.jpg)

- **左侧代码**（`if (begin >= end - PARALLEL_CUTOFF)` 与 `cilk_spawn quick_sort(begin, middle);` 以红色高亮）：

```cpp
void quick_sort(int* begin, int* end) {
    if (begin >= end - PARALLEL_CUTOFF)
        std::sort(begin, end);
    else {
        int* middle = partition(begin, end);
        cilk_spawn quick_sort(begin, middle);
        quick_sort(middle+1, last);
    }
}
```

- （注：第二处递归调用中的 `last` 同 Slide 24，为原讲义笔误，应指 `end`；同时函数末尾虽未显式写出 `cilk_sync;`，但由于包含 `cilk_spawn`，Cilk Plus 会在函数返回前自动执行隐式同步。）
- **红色箭头标注**：当问题规模足够小时，直接退化为串行排序 `std::sort`（因为此时 `spawn` 带来的调度开销超过了潜在并行化所能带来的收益）。
- **右侧嵌套执行图解析**：
  - 最顶部执行一次 `part()`（即 `partition`）后，在黑点处分叉为左右两个大型灰色 `quick_sort()` 方框；
  - 每个 `quick_sort()` 内部先执行 `part()` 再分叉为两个子 `part()` 框；
  - 继续细分至规模小于 `PARALLEL_CUTOFF` 后，最底层的 8 个叶子分支不再继续派生，而是各自直接调用串行的 `std::sort()`，随后沿各层隐式 `cilk_sync` 黑点逐级向左下方汇合返回。

### Slide 29 · 编写 Fork-Join 程序的经验法则与并行松弛度

![Slide 29：编写 Fork-Join 程序的经验法则与 Parallel Slack 概念](/assets/slides/07_progperf1/slide-29.jpg)

- **核心思想**：利用 `cilk_spawn` 向运行时系统暴露尽可能清晰的独立工作（潜在并行度）。
- **回顾并行编程的经验法则（rules of thumb）**：
  - 独立工作量**至少**应当与机器的并行执行能力相当（例如，程序至少应该派生出与核心数同样多的工作）；
  - 独立工作量应当**多于**机器的并行执行能力，从而允许调度器将全部工作均衡地映射到各个核心上；
  - **并行松弛度（parallel slack）** = 独立工作量与机器并行执行能力之比（在工程实践中，**约 8 倍**通常是一个良好的经验比例）；
  - 但也**不能**切分出过多的独立工作导致单份工作粒度过小（过高的松弛度会引入高昂的细粒度任务管理开销）。

---

## 五、工作窃取调度器与双端队列实现（Slides 30–47）

### Slide 30 · 调度 Fork-Join 程序：朴素 `pthread` 方案的缺陷

![Slide 30：将 cilk_spawn 直接映射为 pthread_create 的潜在性能问题](/assets/slides/07_progperf1/slide-30.jpg)

- 考虑一种极其简单的调度器实现思路：
  - 每遇到一个 `cilk_spawn`，就调用 `pthread_create` 启动一个新的操作系统线程；
  - 将 `cilk_sync` 翻译为对应的 `pthread_join` 调用。
- **这种方案存在哪些潜在性能问题？**
  - **极其沉重的派生（spawn）开销**（涉及操作系统内核态线程创建与资源分配）；
  - **同时活跃的线程数远超硬件核心数**；
  - 引发频繁的操作系统**上下文切换开销**（context switching overhead）；
  - 产生**远超必要规模的工作集**（working set），显著恶化**缓存局部性**（cache locality）。

### Slide 31 · 工作线程池（Pool of Worker Threads）

![Slide 31：Cilk Plus 运行时的工作线程池架构与主循环伪代码](/assets/slides/07_progperf1/slide-31.jpg)

- **Cilk Plus 运行时维护一个工作线程池（pool of worker threads）**：
  - 概念模型：可以认为**所有线程在应用程序启动时即已创建完毕**$^*$；
  - 线程数量**恰好等于机器中的硬件执行上下文数量**（execution contexts）。
- **图示解析**：
  - 左侧绘制 8 个灰底圆角矩形，标为 `Thread 0` 至 `Thread 7`（各含波浪线线程图标）；
  - 右侧示例说明：**面向搭载超线程（Hyper-Threading）的四核笔记本电脑的 8 线程工作池**（4 核 $\times$ 2 硬件线程 = 8 个执行上下文）。
- **每个工作线程的核心调度循环**：

```cpp
while (work_exists()) {
    work = get_new_work();
    work.run();
}
```

- **底部脚注**：$^*$ 从概念上这样理解完全没有问题；但在实际工程实现中，运行时系统往往采用**惰性初始化**（lazy）策略，直到程序首次执行 `cilk_spawn` 时才真正创建工作线程。（这是一种非常普遍的实现策略，ISPC 运行时管理执行 ISPC 任务的后台工作线程时同样如此。）

### Slide 32 · 剖析派生点：被派生子任务与延续（Continuation）

![Slide 32：cilk_spawn 派生点的子任务与延续划分示意图](/assets/slides/07_progperf1/slide-32.jpg)

- 考察如下代码片段的执行过程，**特别聚焦于 `foo()` 刚刚被派生的那一刻**：

```cpp
cilk_spawn foo();
bar();
cilk_sync;
```

- **图示解析**：
  - 左侧代码中用两个红色方框精确界定了两个概念：
    - 上方小红框框住 `foo();`，标注为 **被派生的子任务（spawned child）**；
    - 下方大红框框住紧随其后的 `bar();` 和 `cilk_sync;` 以及调用者剩余代码，标注为 **延续（continuation，即调用函数的剩余部分）**。
  - 右侧为对应的 Fork-Join 执行图，虚线箭头明确指向 `foo()` 刚刚派生出来的那个分叉黑点。
  - 页面底部列出两个工作线程 `Thread 0` 与 `Thread 1`，并抛出核心问题：**`foo()` 和 `bar()` 应当分别由哪个线程来执行？**

### Slide 33 · 串行实现分析：子任务优先与隐式调用栈

![Slide 33：串行实现中子任务优先执行与 Thread 1 空闲浪费的示意图](/assets/slides/07_progperf1/slide-33.jpg)

- 首先考虑一种**串行实现**：
  - **优先运行子任务**（Run child first）……直接通过一次普通的函数调用完成：
    - 线程先执行 `foo()`，从 `foo()` 返回后再继续执行 `bar()`；
    - 程序的**延续（continuation）隐式保存在该线程的调用栈中**。
- **图示解析**：
  - 左侧 `Thread 0` 内部画有调用栈方框（虚线箭头标注：**传统的线程调用栈**，指明返回后下一步将执行 `bar`），下方显示状态 `Executing foo()...`。
  - 右侧 `Thread 1` 此时无事可做，下方给出分析：
    - 如果在 `Thread 0` 执行 `foo()` 期间，`Thread 1` 陷入空闲会怎样……
    - **低效**：`Thread 1` 此时本来完全可以并行去执行 `bar()`！

### Slide 34 · 每线程私有工作队列存储待办工作

![Slide 34：Thread 0 将延续 bar() 压入本地工作队列并立即执行 foo()](/assets/slides/07_progperf1/slide-34.jpg)

- **核心机制**：当线程执行到 `cilk_spawn foo()` 时，它会将**延续**（continuation）放入自己的工作队列，随后立即开始执行 `foo()`。
- **图示解析**：
  - 左侧 `Thread 0` 上方新增了 `Thread 0 work queue`（四格灰色队列），最底部格子里以红字存入了 `bar()`；`Thread 0` 自身保留线程调用栈（`Thread call stack`），并处于 `Executing foo()...` 状态。
  - 右侧 `Thread 1` 上方对应有 `Thread 1 work queue`，最底部以红字标注 `Empty!`（空队列）。

### Slide 35 · 工作窃取步骤（一）：空闲线程窥探繁忙线程队列

![Slide 35：工作窃取第 1 步——空闲的 Thread 1 查看 Thread 0 的工作队列](/assets/slides/07_progperf1/slide-35.jpg)

- **核心规则**：如果 `Thread 1` 进入空闲状态（即它自己的工作队列中没有任务），它就会去查看 `Thread 0` 的队列以寻找可执行的工作。
- **图示解析**（三步动画演示的第 1 步）：
  - `Thread 0` 正在执行 `foo()...`，其工作队列底部存有 `bar()`；
  - 一条红色长箭头从空闲的 `Thread 1` 指向 `Thread 0 work queue` 中的 `bar()`，标注为：**1. 空闲线程查看繁忙线程的队列以寻找工作**（1. Idle thread looks in busy thread's queue for work）。

### Slide 36 · 工作窃取步骤（二）：从繁忙线程队列迁移工作

![Slide 36：工作窃取第 2 步——Thread 1 将 bar() 从 Thread 0 队列迁移至自身队列](/assets/slides/07_progperf1/slide-36.jpg)

- **核心规则**（续）：如果 `Thread 1` 进入空闲状态（即自身队列为空），它就会去查看 `Thread 0` 的队列并窃取工作。
- **图示解析**（三步动画演示的第 2 步）：
  - 在保留第 1 步箭头的基础上，新增一条水平向右的红色箭头，从 `Thread 0 work queue` 指向 `Thread 1 work queue`，标注为：**2. 空闲线程将工作从繁忙线程的队列迁移到自己的队列**（2. Idle thread moves work from busy thread's queue to its own queue）；
  - 此时 `Thread 0` 的队列变空，而 `bar()` 已出现在 `Thread 1` 的工作队列中；`Thread 0` 仍在继续执行 `foo()...`。

### Slide 37 · 工作窃取步骤（三）：窃取线程恢复并执行任务

![Slide 37：工作窃取第 3 步——Thread 1 取出 bar() 并与 Thread 0 并行执行](/assets/slides/07_progperf1/slide-37.jpg)

- **核心规则**（续）：空闲的 `Thread 1` 完成窃取后投入工作。
- **图示解析**（三步动画演示的第 3 步）：
  - 在完成第 1 步（窥探繁忙线程队列）与第 2 步（将任务迁入自身队列）后，`Thread 1` 将 `bar()` 取出队列（两个队列此时均为空），其下方状态更新为 `Executing bar()...`，并附红色标注：**3. 线程恢复执行**（3. Thread resumes execution）。
  - 至此，`Thread 0` 执行 `foo()` 与 `Thread 1` 执行 `bar()` 实现了真正的并行执行。

### Slide 38 · 关键抉择：派生时优先执行子任务还是延续？

![Slide 38：延续优先（子任务窃取）与子任务优先（延续窃取）两种策略对比](/assets/slides/07_progperf1/slide-38.jpg)

- 回到相同的派生代码与执行图：

```cpp
cilk_spawn foo();   // spawned child
bar();              // continuation (rest of calling function)
cilk_sync;
```

- 在遇到 `cilk_spawn` 时，存在两种截然不同的调度实现策略：
  1. **延续优先（Run continuation first）**：将**子任务**记录下来供稍后执行
     - 子任务暴露给其他线程窃取，称为 **「子任务窃取」（child stealing）**。
  2. **子任务优先（Run child first）**：将**延续**记录下来供稍后执行
     - 延续暴露给其他线程窃取，称为 **「延续窃取」（continuation stealing）**。
- **核心设问**：我们究竟应该选择哪一种实现？

### Slide 39 · 延续优先（子任务窃取）：广度优先遍历与 $O(N)$ 空间开销

![Slide 39：循环派生场景下延续优先（子任务窃取）的广度优先特征与 O(N) 队列空间](/assets/slides/07_progperf1/slide-39.jpg)

- 考察单线程执行如下循环派生代码的情形：

```cpp
for (int i=0; i<N; i++) {
    cilk_spawn foo(i);
}
cilk_sync;
```

- **右上方执行图**：主控制流沿竖线向下连续经过 $N$ 个分叉黑点，依次向右派生出 `foo(0)`、`foo(1)`、`foo(2)`、`foo(3)`、……、`foo(N-1)`。
- **采用延续优先（「子任务窃取」，child stealing）的后果**：
  - 调用线程会先一口气为**全部 $N$ 次迭代**派生并压入任务，然后才开始执行其中任何一个任务；
  - 直观类比：相当于对调用图进行**广度优先遍历**（breadth-first traversal），需要消耗 **$O(N)$ 空间**来存储所有已派生的待办工作（达到空间占用的最坏上界）；
  - 若未发生任何窃取，其实际执行顺序与去掉 `cilk_spawn` 后的串行程序**截然不同**。
- **右下角队列示意图**：`Thread 0 work queue` 被自上而下塞满了 `foo(0)`、`...`、`foo(N-2)`、`foo(N-1)` 共 $N$ 个任务项。

### Slide 40 · 子任务优先（延续窃取）：深度优先遍历与串行序一致

![Slide 40：循环派生场景下子任务优先（延续窃取）仅入队单一延续项的示意图](/assets/slides/07_progperf1/slide-40.jpg)

- 考察同样的循环派生代码与调用图：

```cpp
for (int i=0; i<N; i++) {
    cilk_spawn foo(i);
}
cilk_sync;
```

- **采用子任务优先（「延续窃取」，continuation stealing）的表现**：
  - 调用线程仅在队列中创建**唯一一个可供窃取的条目**（即代表所有剩余循环迭代的延续 `cont: i=0`）；
  - 如果没有发生窃取，线程在执行完 `foo(0)` 后会从队列弹出该延续，推进循环变量，再压入更新了 `i` 值的新延续，如此往复；
  - **执行顺序与移除 `cilk_spawn` 后的原始串行程序完全一致**；
  - 直观类比：相当于对调用图进行**深度优先遍历**（depth-first traversal）。
- **右下角队列示意图**：`Thread 0 work queue` 底部仅存放一项 `cont: i=0`，而 `Thread 0` 已在立即执行 `Executing foo(0)...`。

### Slide 41 · 子任务优先（延续窃取）下的窃取行为与栈空间上界

![Slide 41：延续窃取下 Thread 1 窃取循环延续并推进 i=1 及 T 倍栈空间上界定理](/assets/slides/07_progperf1/slide-41.jpg)

- 继续追踪上述循环在**子任务优先**（「延续窃取」，continuation stealing）策略下发生窃取时的行为：
  - 当 `Thread 0` 正在执行 `foo(0)...` 时，如果其队列中的延续被 `Thread 1` 窃取，窃取线程 `Thread 1` 会立即派生并开始执行下一次迭代（`Executing foo(1)...`）；
  - 与此同时，`Thread 1` 将循环变量 `i` 推进 1 后的新延续（`cont: i=1`）压入**自己**的工作队列中；
  - **核心空间界定理**：可以严格证明，在一个拥有 $T$ 个线程的系统中，延续窃取所需的总工作队列存储空间**绝不会超过单线程串行执行时调用栈空间的 $T$ 倍**（即若串行栈深为 $S_1$，则并行总空间上界为 $T \cdot S_1$）。
- **右下角状态图示**：`Thread 0 work queue` 现已为空，`Thread 0` 正在 `Executing foo(0)...`；`Thread 1 work queue` 底部存有 `cont: i=1`，`Thread 1` 正在 `Executing foo(1)...`。

### Slide 42 · 快速排序调度案例：200 个元素的队列状态

![Slide 42：200 元素快速排序在 Thread 0 递归深入后的工作队列状态](/assets/slides/07_progperf1/slide-42.jpg)

- 以包含 **200 个元素**的并行快速排序为例（沿用 Slide 28 的 Cilk Plus 代码）：

```cpp
void quick_sort(int* begin, int* end) {
    if (begin >= end - PARALLEL_CUTOFF)
        std::sort(begin, end);
    else {
        int* middle = partition(begin, end);
        cilk_spawn quick_sort(begin, middle);
        quick_sort(middle+1, last);
    }
}
```

- **底部队列状态解析**：
  - `Thread 0` 沿着左分支一路优先执行子任务（假设每次 `partition` 均大致平分），当前正在处理最底层区间 `Working on 0-25...`；
  - 在一路向下递归的过程中，`Thread 0 work queue` 从上（较早压入）到下（最新压入）依次积压了三个尚未执行的右半区延续：
    - 顶部：`cont: 101-200`（规模最大，100 个元素）
    - 中部：`cont: 51-100`（50 个元素）
    - 底部：`cont: 26-50`（规模最小，25 个元素）
  - 此时 `Thread 1`、……、`Thread 2` 的工作队列均为空。
- **右上角关键设问**：**其他空闲线程应当从该队列中窃取哪一份工作？**

### Slide 43 · 实现工作窃取：每线程双端队列（Deque）与窃取方向

![Slide 43：基于双端队列的工作窃取——本地线程操作尾部、远端线程从头部窃取](/assets/slides/07_progperf1/slide-43.jpg)

- **核心数据结构**：将每个工作线程的队列实现为一个**双端队列（deque，double ended queue）**（原课件拼写为 `dequeue`）：
  - **本地线程**从队列的「**尾部**」（tail / 底部）执行压入（push）和弹出（pop）操作（类似后进先出栈）；
  - **远端空闲线程**从队列的「**头部**」（head / 顶部）窃取工作（steal from "head"）；
  - 学术界与工业界已经存在高效的**无锁双端队列**（lock-free deque）实现（如著名的 Chase-Lev 工作窃取双端队列）。
- **底部动画图示解析**：
  - `Thread 0` 继续专注于 `Working on 0-25...`；
  - 两条标注 `Steal!` 的红色箭头从 `Thread 0 work queue` 的**顶部**（头部）依次将最大块任务窃取走：
    - `Thread 2` 窃取了最顶端的 `cont: 101-200`；
    - `Thread 1` 窃取了紧接着的 `cont: 51-100`；
  - `Thread 0 work queue` 底部仅保留与当前正在处理的 `0-25` 紧邻的 `cont: 26-50`。

### Slide 44 · 工作窃取推进：各线程并发拆分并填充各自队列

![Slide 44：Thread 0、Thread 1、Thread 2 各自并行划分并压入新延续的状态](/assets/slides/07_progperf1/slide-44.jpg)

- 延续上一页的双端队列规则（本地线程操作尾部、远端线程从头部窃取、存在高效无锁实现），观察窃取发生后的下一步演化：
- **底部图示解析**：
  - **`Thread 0`**：继续 `Working on 0-25...`，队列底部保留 `cont: 26-50`；
  - **`Thread 1`**：将窃取来的 `51-100` 划分后，优先执行左半子任务 `Working on 51-75...`，同时将右半延续 `cont: 76-100` 压入 `Thread 1 work queue`；
  - **`Thread 2`**：将窃取来的 `101-200` 划分后，优先执行左半子任务 `Working on 101-150...`，同时将右半延续 `cont: 151-200` 压入 `Thread 2 work queue`。
- 短短两次窃取之后，三个线程便各自拥有了独立且连续的数据分区，进入了高效无竞争的本地计算阶段。

### Slide 45 · 随机选择被窃取者与队列头部窃取的三大优势

![Slide 45：随机选择窃取目标与从双端队列顶部窃取的三大性能优势](/assets/slides/07_progperf1/slide-45.jpg)

- **目标选择策略**：空闲线程**随机选择**（randomly choose）一个其他线程（即「受害者 / victim」）尝试窃取工作。
- **从双端队列顶部（头部）窃取的三大核心优势**：
  1. **降低与本地线程的竞争（Reduces contention with local thread）**：本地线程始终在队列底部操作，与远端窃取线程访问队列顶部不在同一端（仅在队列只剩最后一个元素时才可能发生竞争）！
  2. **窃取调用树顶层的「大块」工作（Steals work at beginning of call tree）**：队列顶部的延续对应递归树更高层、规模更大的子树，因此一次窃取所付出的同步与通信代价能够被随后**更长时间的本地计算所均摊（amortized）**；
  3. **最大化局部性（Maximizes locality）**：与「子任务优先」策略协同配合，本地线程始终在调用树的局部相邻区域内深度耕作（缓存命中率极高）。
- **底部图示解析**（递归进一步深化后的三线程快照）：
  - **`Thread 0`**：正在 `Working on 0-12...`，队列自上而下存有 `cont: 26-50`、`cont: 13-25`；
  - **`Thread 1`**：正在 `Working on 51-63...`，队列自上而下存有 `cont: 76-100`、`cont: 64-75`；
  - **`Thread 2`**：正在 `Working on 101-113...`，队列自上而下存有 `cont: 151-200`、`cont: 126-150`、`cont: 114-125`。
  - 可以直观看出，每个线程不仅在本地队列上形成了连续的数据区间，而且每个队列顶端随时可供其他空闲核窃取的都是当前剩余规模最大的子区间。

### Slide 46 · 子任务优先工作窃取调度器期待分治并行结构

![Slide 46：平坦循环派生与递归二分分治派生在工作生成速率上的对比](/assets/slides/07_progperf1/slide-46.jpg)

- **核心洞见**：子任务优先（child-first）的工作窃取调度器在设计上**期待分治（divide-and-conquer）形式的并行结构**。
- **左侧写法——平坦的 `for` 循环串行派生**：

```cpp
for (int i=0; i<N; i++) {
    cilk_spawn foo(i);
}
cilk_sync;
```

  - **左下执行图**：单条主线串行地一次派生一个迭代 `foo(0)`、`foo(1)`、……、`foo(N-1)`。在延续窃取下，每次窃取只能把剩余循环的「主循环延续」交接给下一个线程，新线程也只能再拆出 1 个元素，工作生成呈**线性串行**速率，填满多核机器非常缓慢。

- **右侧写法——递归二分的 `recursive_for` 分治派生**：

```cpp
void recursive_for(int start, int end) {
    while (start <= end - GRANULARITY) {
        int mid = (end - start) / 2;
        cilk_spawn recursive_for(start, mid);
        start = mid;
    }
    for (int i=start; i<end; i++)
        foo(i);
}

recursive_for(0, N);
```

  - （注：原课件代码中 `int mid = (end - start) / 2;` 为教学笔误，实际工程实现中应写作 `int mid = start + (end - start) / 2;` 或 `(start + end) / 2`；另右下示意图中 `(N/2, 7N/8)` 为原图标签笔误，按二分逻辑对应 `(N/2, 3N/4)` 拆出的子区间。）
  - **右下执行图**：每次派生都将区间对半切分——先分出 `(0, N/2)` 与后半区，再在各子区内部并发继续二分出 `(0, N/4)`、`(N/4, 3N/8)`、`(N/2, 3N/4)` 等子块，形成一棵并行展开的分治树。
- **页面底部核心结论**：**右侧代码能够以并行方式生成工作，而左侧代码不能**（因此右侧的分治递归写法——也是 `cilk_for` 编译器底层展开所采用的方式——能以对数级深度迅速将整台多核机器填满！）。

### Slide 47 · 总结：Fork-Join 并行与局部性感知的工作窃取调度器

![Slide 47：本讲总结——Fork-Join 并行与 Cilk Plus 局部性感知工作窃取调度器](/assets/slides/07_progperf1/slide-47.jpg)

- **Fork-Join 并行（Fork-join parallelism）**：表达分治算法中并行性的自然方式
  - 本讲虽然以 **Cilk Plus** 为例展开讨论，但 **OpenMP** 等其他主流框架同样提供 Fork/Join 任务原语（如 OpenMP tasks）。
- **Cilk Plus 运行时**借助一套**局部性感知的工作窃取调度器**（locality-aware work stealing scheduler）来实现 `spawn`/`sync` 抽象：
  - **始终优先运行被派生的子任务**（即采用**延续窃取**，continuation stealing），配合每线程双端队列的头部窃取与随机目标选择，同时兼顾低同步竞争、有界栈空间与优异的缓存局部性。
